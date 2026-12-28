use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use portable_pty::PtySize;
use tauri::{AppHandle, Emitter, State};

use crate::forward::{self, RemoteTable};
use crate::localfs;
use crate::motd;
use crate::model::{
    AccountLists, ExitPayload, FileEntry, FileMeta, Forward, ForwardInfo, ImportResult, OpenInfo,
    RdpInfo, ServerTime, Session, ShellCommandList, TransferPayload, VncInfo,
};
use crate::pty;
use crate::rdp;
use crate::secrets::StoredSecret;
use crate::sftp;
use crate::stats::{parse_remote_snapshot, ClientStats, REMOTE_STATS_CMD};
use crate::ssh::{self, ClientHandle};
use crate::sshconfig;
use crate::state::{unb64, AppState, Conn, LocalHandles, Sink, SshHandle};
use crate::vnc;
use crate::x11;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn describe(f: &Forward) -> String {
    match f.kind.as_str() {
        "remote" => format!("{}:{} → {}:{}", f.bind_addr, f.bind_port, f.dest_host, f.dest_port),
        "dynamic" => format!("{}:{} (SOCKS5)", f.bind_addr, f.bind_port),
        _ => format!("{}:{} → {}:{}", f.bind_addr, f.bind_port, f.dest_host, f.dest_port),
    }
}

// ---------- 会话管理 ----------

#[tauri::command]
pub fn sessions_all(state: State<'_, AppState>) -> Vec<Session> {
    state.sessions.lock().unwrap().clone()
}

#[tauri::command]
pub fn session_save(state: State<'_, AppState>, mut session: Session) -> Result<Vec<Session>, String> {
    {
        let mut list = state.sessions.lock().unwrap();
        match list.iter_mut().find(|s| s.id == session.id) {
            Some(existing) => {
                // 编辑连接不改变手动排序位置
                if session.order == 0 {
                    session.order = existing.order;
                }
                *existing = session;
            }
            None => {
                if session.order == 0 {
                    session.order = list.iter().map(|s| s.order).max().unwrap_or(0) + 1;
                }
                list.push(session);
            }
        }
    }
    state.save_sessions().map_err(|e| e.to_string())?;
    Ok(state.sessions.lock().unwrap().clone())
}

/// 侧边栏拖拽排序：按给定 id 顺序写入 order 并保存。
#[tauri::command]
pub fn sessions_reorder(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<Vec<Session>, String> {
    {
        let mut list = state.sessions.lock().unwrap();
        for (i, id) in ids.iter().enumerate() {
            if let Some(s) = list.iter_mut().find(|s| &s.id == id) {
                s.order = i as i64 + 1;
            }
        }
    }
    state.save_sessions().map_err(|e| e.to_string())?;
    Ok(state.sessions.lock().unwrap().clone())
}

/// 导出全部会话为 JSON（只含连接配置，不导出密码 / 密钥内容）。
#[tauri::command]
pub fn sessions_export(state: State<'_, AppState>, path: String) -> Result<usize, String> {
    let list = state.sessions.lock().unwrap().clone();
    crate::store::write_json(std::path::Path::new(&path), &list)
        .map_err(|e| format!("导出失败：{e}"))?;
    Ok(list.len())
}

/// 把一批会话合并进现有列表（跳过已存在的 id），并清理失效跳板机引用。
fn merge_sessions(state: &State<'_, AppState>, parsed: Vec<Session>) -> Result<ImportResult, String> {
    let mut imported = 0usize;
    let mut skipped = 0usize;
    {
        let mut list = state.sessions.lock().unwrap();
        let mut next_order = list.iter().map(|s| s.order).max().unwrap_or(0);
        for mut s in parsed {
            if s.id.trim().is_empty() || list.iter().any(|x| x.id == s.id) {
                skipped += 1;
                continue;
            }
            if s.kind.is_empty() {
                s.kind = "ssh".into();
            }
            if s.port == 0 {
                s.port = match s.kind.as_str() {
                    "vnc" => 5900,
                    "rdp" => 3389,
                    _ => 22,
                };
            }
            if s.order == 0 {
                next_order += 1;
                s.order = next_order;
            }
            list.push(s);
            imported += 1;
        }
        // 清掉指向不存在会话的跳板机引用
        let ids: std::collections::HashSet<String> = list.iter().map(|s| s.id.clone()).collect();
        for s in list.iter_mut() {
            if !s.jump_id.is_empty() && !ids.contains(&s.jump_id) {
                s.jump_id.clear();
            }
        }
    }
    state.save_sessions().map_err(|e| e.to_string())?;
    Ok(ImportResult {
        sessions: state.sessions.lock().unwrap().clone(),
        imported,
        skipped,
    })
}

/// 从 JSON 导入会话（跳过已存在的 id），返回合并后的会话列表。
#[tauri::command]
pub fn sessions_import(state: State<'_, AppState>, path: String) -> Result<ImportResult, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    if meta.len() > CONFIG_BACKUP_MAX_BYTES {
        return Err("会话文件超过 8 MiB，无法导入".into());
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    let parsed: Vec<Session> =
        serde_json::from_str(&raw).map_err(|e| format!("不是有效的会话 JSON：{e}"))?;
    merge_sessions(&state, parsed)
}

/// 合并导入一批已解析的会话（供完整配置备份导入使用）。
#[tauri::command]
pub fn sessions_import_list(
    state: State<'_, AppState>,
    sessions: Vec<Session>,
) -> Result<ImportResult, String> {
    merge_sessions(&state, sessions)
}

/// 配置备份上限 8 MiB，避免误选超大文件卡住 WebView。
const CONFIG_BACKUP_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// 导出完整配置备份（内容由前端序列化为 JSON，不包含凭据）。
#[tauri::command]
pub fn config_export(path: String, json: String) -> Result<(), String> {
    if json.len() as u64 > CONFIG_BACKUP_MAX_BYTES {
        return Err("配置备份超过 8 MiB，无法导出".into());
    }
    crate::store::write_text(std::path::Path::new(&path), &json)
        .map_err(|e| format!("导出配置失败：{e}"))
}

/// 读取配置备份文件文本，由前端校验并应用。
#[tauri::command]
pub fn config_import(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("读取配置文件失败：{e}"))?;
    if meta.len() > CONFIG_BACKUP_MAX_BYTES {
        return Err("配置文件超过 8 MiB，无法导入".into());
    }
    std::fs::read_to_string(&path).map_err(|e| format!("读取配置文件失败：{e}"))
}

#[tauri::command]
pub fn session_delete(state: State<'_, AppState>, id: String) -> Result<Vec<Session>, String> {
    {
        let mut list = state.sessions.lock().unwrap();
        list.retain(|s| s.id != id);
        // 清掉指向它的跳板机引用，避免连不上还查不到原因
        for s in list.iter_mut() {
            if s.jump_id == id {
                s.jump_id.clear();
            }
        }
    }
    state.save_sessions().map_err(|e| e.to_string())?;
    // 同步清掉加密保存的密码，别让删除后的凭据残留在凭据库里
    if let Ok(mut vault) = state.secrets.lock() {
        let _ = vault.remove(&id);
    }
    Ok(state.sessions.lock().unwrap().clone())
}

// ---------- 加密凭据 ----------

#[tauri::command]
pub fn secret_get(state: State<'_, AppState>, session_id: String) -> Option<StoredSecret> {
    state.secrets.lock().ok().and_then(|v| v.get(&session_id))
}

#[tauri::command]
pub fn secret_save(
    state: State<'_, AppState>,
    session_id: String,
    password: String,
    username: Option<String>,
) -> Result<(), String> {
    let username = username
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty());
    state
        .secrets
        .lock()
        .map_err(|_| "凭据库不可用".to_string())?
        .set(
            &session_id,
            StoredSecret {
                password,
                username,
            },
        )
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn secret_delete(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    state
        .secrets
        .lock()
        .map_err(|_| "凭据库不可用".to_string())?
        .remove(&session_id)
        .map_err(|e| format!("{e:#}"))
}

// ---------- 客户端资源监视 ----------

/// 底部状态栏轮询：返回主程序 + RDP 引擎的 CPU / 内存以及系统网络吞吐。
#[tauri::command]
pub fn client_stats(state: State<'_, AppState>) -> ClientStats {
    let mut pids = vec![std::process::id()];
    {
        let rdps = state.rdps.lock().unwrap();
        for engine in rdps.values() {
            if let Some(pid) = engine.pid() {
                pids.push(pid);
            }
        }
    }
    let mut monitor = state.stats.lock().unwrap();
    monitor.sample(&pids)
}

/// SSH 终端轮询：通过一次远端命令读取服务器 CPU / 内存 / 网络 / 磁盘。
#[tauri::command]
pub async fn server_stats(
    state: State<'_, AppState>,
    term_id: String,
) -> Result<ClientStats, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 连接".to_string())?;
    let out = tokio::time::timeout(
        Duration::from_secs(4),
        ssh::exec(&ssh.handle, REMOTE_STATS_CMD),
    )
    .await
    .map_err(|_| "读取服务器资源超时".to_string())?
    .map_err(|e| format!("读取服务器资源失败：{e}"))?;
    let snap = parse_remote_snapshot(&out.stdout).ok_or_else(|| {
        if out.stderr.is_empty() {
            "服务器未提供可识别的资源信息（需要 Linux /proc）".to_string()
        } else {
            format!("读取服务器资源失败：{}", out.stderr)
        }
    })?;
    let mut map = state.remote_stats.lock().unwrap();
    let monitor = map.entry(term_id).or_default();
    Ok(monitor.apply(snap))
}

#[tauri::command]
pub fn known_hosts_all(state: State<'_, AppState>) -> Vec<(String, String)> {
    let mut list: Vec<(String, String)> = state
        .known_hosts
        .lock()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    list.sort();
    list
}

#[tauri::command]
pub fn known_hosts_forget(state: State<'_, AppState>, host: String) -> Result<(), String> {
    state.known_hosts.lock().unwrap().remove(&host);
    state.save_known_hosts().map_err(|e| e.to_string())
}

/// 导入 `~/.ssh/config`，已存在（同主机 + 端口 + 用户）的会话会跳过。
#[tauri::command]
pub fn ssh_config_import(state: State<'_, AppState>) -> Result<ImportResult, String> {
    let path = sshconfig::default_path().ok_or_else(|| "找不到用户主目录".to_string())?;
    if !path.exists() {
        return Err(format!(
            "没有找到 {}。可以在该路径写一份 SSH 配置再导入。",
            path.display()
        ));
    }
    let imported = sshconfig::import(&path)
        .map_err(|e| format!("解析 {} 失败：{e}", path.display()))?;
    if imported.is_empty() {
        return Err("配置里没有可导入的 Host（通配符条目会被忽略）".into());
    }

    let mut list = state.sessions.lock().unwrap();
    let mut remap = std::collections::HashMap::new();
    let mut pending_jump: Vec<(String, String)> = Vec::new();
    let mut added = 0usize;
    let mut skipped = 0usize;
    for mut s in imported {
        let dup = list
            .iter()
            .find(|x| x.kind == "ssh" && x.host == s.host && x.port == s.port && x.user == s.user)
            .map(|x| x.id.clone());
        if let Some(existing_id) = dup {
            remap.insert(s.id.clone(), existing_id);
            skipped += 1;
            continue;
        }
        let old_id = s.id.clone();
        if !s.jump_id.is_empty() {
            pending_jump.push((old_id.clone(), s.jump_id.clone()));
        }
        s.jump_id.clear();
        remap.insert(old_id, s.id.clone());
        list.push(s);
        added += 1;
    }
    // 第二遍：把 ProxyJump 里的原始 id 换成导入后的真实 id
    for (sid, old_jump) in pending_jump {
        if let Some(target) = remap.get(&old_jump) {
            if let Some(s) = list.iter_mut().find(|s| s.id == sid) {
                if s.id != *target {
                    s.jump_id = target.clone();
                }
            }
        }
    }
    drop(list);
    state.save_sessions().map_err(|e| e.to_string())?;
    Ok(ImportResult {
        sessions: state.sessions.lock().unwrap().clone(),
        imported: added,
        skipped,
    })
}

// ---------- 终端连接 ----------

/// 连跳板机（只支持私钥 / agent）。返回的句柄要保持到目标连接结束。
async fn connect_jump(
    state: &AppState,
    jump: &Session,
    passphrase: Option<String>,
) -> Result<ClientHandle, String> {
    if jump.auth == "password" {
        return Err(format!(
            "跳板机「{}」目前只支持私钥 / ssh-agent 认证，请在会话设置里改认证方式。",
            jump.name
        ));
    }
    let no_forwards: RemoteTable = Arc::new(Mutex::new(Vec::new()));
    let expected = state.known_hosts.lock().unwrap().get(&jump.host_key_id()).cloned();
    let (handle, fp) = ssh::connect(jump, None, passphrase, expected.clone(), None, no_forwards, None)
        .await
        .map_err(|e| format!("跳板机「{}」连接失败：{e:#}", jump.name))?;
    if expected.is_none() {
        state
            .known_hosts
            .lock()
            .unwrap()
            .insert(jump.host_key_id(), fp);
        let _ = state.save_known_hosts();
    }
    Ok(Arc::new(handle))
}

#[tauri::command]
pub async fn terminal_open(
    app: AppHandle,
    state: State<'_, AppState>,
    term_id: String,
    session_id: String,
    password: Option<String>,
    passphrase: Option<String>,
    cols: u16,
    rows: u16,
    motd_enabled: Option<bool>,
) -> Result<OpenInfo, String> {
    let session = {
        let mut list = state.sessions.lock().unwrap();
        let found = list
            .iter_mut()
            .find(|s| s.id == session_id)
            .ok_or_else(|| "会话不存在".to_string())?;
        found.last_used = now();
        found.clone()
    };
    let _ = state.save_sessions();

    if session.kind == "local" {
        let shell = pty::resolve_shell(Some(session.shell.clone()));
        let local = pty::open_local(Some(shell.clone()), cols, rows)
            .map_err(|e| format!("启动本地终端失败：{e}"))?;
        let child = Arc::new(Mutex::new(local.child));
        let conn = Arc::new(Conn {
            sink: Sink::Local(Mutex::new(local.writer)),
            local: Some(LocalHandles {
                master: Mutex::new(local.master),
                child: child.clone(),
                shell: shell.clone(),
            }),
            ssh: None,
        });
        state.conns.lock().unwrap().insert(term_id.clone(), conn);
        let preamble = if motd_enabled.unwrap_or(true) {
            let summary = motd::local_summary(&session, &shell);
            Some(motd::MotdDisplay::from_summary(&summary, cols, true))
        } else {
            None
        };
        pty::spawn_reader(app.clone(), term_id.clone(), local.reader, preamble);
        pty::spawn_waiter(app, term_id, child);
        return Ok(OpenInfo {
            shell: Some(shell),
            ..Default::default()
        });
    }

    // 跳板机（可选）
    let jump_handle = if session.jump_id.trim().is_empty() {
        None
    } else {
        let jump = state
            .sessions
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.id == session.jump_id)
            .cloned()
            .ok_or_else(|| "跳板机会话不存在，请在会话设置里重新选择".to_string())?;
        Some(connect_jump(&state, &jump, passphrase.clone()).await?)
    };

    // X11 转发：优先使用 AcShell 管理的内置 / 本机 X 服务器；失败时回退到环境中的外部显示。
    let mut x11_session = None;
    let mut x11_pre_warning = None;
    if session.x11 {
        match x11::acquire_for_session(&state.x11, &app, &term_id).await {
            Ok((sess, _status)) => x11_session = Some(sess),
            Err((err, _status)) => {
                if let Some(ambient) = x11::ambient_session() {
                    x11_session = Some(ambient);
                } else {
                    x11_pre_warning = Some(format!(
                        "X11 转发未启用：{err}。{}",
                        x11::client_hint()
                    ));
                }
            }
        }
    }

    // 目标主机：先做主机指纹校验（TOFU）
    let sftp_session_cfg = session.clone();
    let sftp_password = password.clone();
    let sftp_passphrase = passphrase.clone();
    let remote_table: RemoteTable = Arc::new(Mutex::new(Vec::new()));
    let key_id = session.host_key_id();
    let expected = state.known_hosts.lock().unwrap().get(&key_id).cloned();
    let connected = ssh::connect(
        &session,
        password,
        passphrase,
        expected.clone(),
        jump_handle.as_ref(),
        remote_table.clone(),
        x11_session.as_ref().map(|s| s.endpoint.clone()),
    )
    .await;
    let (handle, fingerprint) = match connected {
        Ok(v) => v,
        Err(e) => {
            if session.x11 {
                x11::release_for_session(&state.x11, &app, &term_id).await;
            }
            return Err(format!("{e:#}"));
        }
    };

    let host_key_new = expected.is_none();
    if host_key_new {
        state
            .known_hosts
            .lock()
            .unwrap()
            .insert(key_id, fingerprint.clone());
        let _ = state.save_known_hosts();
    }

    // 为 SFTP 单独建立一条 SSH/TCP 连接：终端交互与上传大流量彻底分离，
    // 避免弱网上传时按键 / 回显被 SFTP 数据阻塞在同一个连接缓冲区里。
    // 建立失败或服务器限制多连接时自动回退到主连接共享。
    let sftp_expected = Some(fingerprint.clone());
    let sftp_jump = jump_handle.clone();
    let (sftp_tx, sftp_rx) = tokio::sync::oneshot::channel();
    let sftp_task = tokio::spawn(async move {
        let connect_fut = async {
            let (h, _) = ssh::connect(
                &sftp_session_cfg,
                sftp_password,
                sftp_passphrase,
                sftp_expected,
                sftp_jump.as_ref(),
                Arc::new(Mutex::new(Vec::new())),
                None,
            )
            .await
            .ok()?;
            let sess = ssh::open_sftp(&h).await?;
            Some((Arc::new(h), Arc::new(sess)))
        };
        let result = match tokio::time::timeout(Duration::from_secs(10), connect_fut).await {
            Ok(v) => v,
            Err(_) => None,
        };
        let _ = sftp_tx.send(result);
    });

    let opened = ssh::open_shell(&handle, cols, rows, x11_session.as_ref()).await;
    let (channel, x11_warning) = match opened {
        Ok(v) => v,
        Err(e) => {
            sftp_task.abort();
            if session.x11 {
                x11::release_for_session(&state.x11, &app, &term_id).await;
            }
            return Err(format!("打开远程 Shell 失败：{e}"));
        }
    };
    let (read, write) = channel.split();

    let sftp_session = ssh::open_sftp(&handle).await.map(Arc::new);
    let mut start_dir = match &sftp_session {
        Some(s) => sftp::home(s).await,
        None => None,
    };
    if !session.remote_dir.trim().is_empty() {
        if let Some(s) = &sftp_session {
            if s.canonicalize(session.remote_dir.clone()).await.is_ok() {
                start_dir = Some(session.remote_dir.clone());
            }
        }
    }

    let ssh_handle = Arc::new(SshHandle {
        handle: Arc::new(handle),
        _jump: jump_handle,
        sftp: tokio::sync::Mutex::new(sftp_session),
        _sftp_conn: Mutex::new(None),
        sftp_init: tokio::sync::Mutex::new(Some(sftp_rx)),
        forwards: Mutex::new(std::collections::HashMap::new()),
        remote_table,
    });
    state.conns.lock().unwrap().insert(
        term_id.clone(),
        Arc::new(Conn {
            sink: Sink::Ssh(write),
            local: None,
            ssh: Some(ssh_handle.clone()),
        }),
    );
    let preamble = if motd_enabled.unwrap_or(true) {
        let summary = motd::remote_summary(&ssh_handle.handle, &session).await;
        Some(motd::MotdDisplay::from_summary(&summary, cols, true))
    } else {
        None
    };
    ssh::spawn_reader(app, term_id, read, preamble);

    // 自动启动会话里勾选了「自动」的转发
    let mut warnings = Vec::new();
    if let Some(warning) = x11_pre_warning {
        warnings.push(warning);
    }
    if let Some(warning) = x11_warning {
        warnings.push(warning);
    }
    let autos: Vec<Forward> = session
        .forwards
        .iter()
        .filter(|f| f.auto_start)
        .cloned()
        .collect();
    for f in autos {
        let spec = f.clone();
        let started = forward::start(
            ssh_handle.handle.clone(),
            ssh_handle.remote_table.clone(),
            &spec.kind,
            &spec.bind_addr,
            spec.bind_port,
            &spec.dest_host,
            spec.dest_port,
        )
        .await;
        match started {
            Ok(task) => {
                ssh_handle.forwards.lock().unwrap().insert(spec.id.clone(), (spec, task));
            }
            Err(e) => warnings.push(format!("转发「{}」未启动：{e}", describe(&f))),
        }
    }

    Ok(OpenInfo {
        host_key: Some(fingerprint),
        host_key_new,
        home: start_dir,
        shell: None,
        warnings,
    })
}

/// 获取当前 SFTP 会话；若独立连接仍在建立，首次传输前等待其完成（最多约 10 秒），
/// 失败则继续使用主连接上的 SFTP 会话。
async fn sftp_for_transfer(ssh: &SshHandle) -> Option<Arc<russh_sftp::client::SftpSession>> {
    let mut init = ssh.sftp_init.lock().await;
    if let Some(rx) = init.take() {
        if let Ok(Ok(Some((handle, sess)))) =
            tokio::time::timeout(Duration::from_secs(10), rx).await
        {
            *ssh._sftp_conn.lock().unwrap() = Some(handle);
            *ssh.sftp.lock().await = Some(sess.clone());
        }
    }
    drop(init);
    ssh.sftp.lock().await.clone()
}

#[tauri::command]
pub async fn terminal_write(
    state: State<'_, AppState>,
    term_id: String,
    data: String,
) -> Result<(), String> {
    let bytes = unb64(&data)?;
    if bytes.is_empty() {
        return Ok(());
    }
    let conn = state.conn(&term_id)?;
    match &conn.sink {
        Sink::Local(writer) => {
            let mut guard = writer.lock().map_err(|_| "终端写入锁失效".to_string())?;
            guard.write_all(&bytes).map_err(|e| e.to_string())?;
            guard.flush().ok();
        }
        Sink::Ssh(writer) => {
            writer
                .data_bytes(bytes)
                .await
                .map_err(|e| format!("发送失败：{e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_resize(
    state: State<'_, AppState>,
    term_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let conn = state.conn(&term_id)?;
    match &conn.sink {
        Sink::Local(_) => {
            if let Some(local) = &conn.local {
                local
                    .master
                    .lock()
                    .map_err(|_| "PTY 已被释放".to_string())?
                    .resize(PtySize {
                        rows: rows.max(2),
                        cols: cols.max(2),
                        pixel_width: 0,
                        pixel_height: 0,
                    })
                    .map_err(|e| e.to_string())?;
            }
        }
        Sink::Ssh(writer) => {
            writer
                .window_change(cols.max(2) as u32, rows.max(2) as u32, 0, 0)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_close(
    app: AppHandle,
    state: State<'_, AppState>,
    term_id: String,
) -> Result<(), String> {
    let conn = state.conns.lock().unwrap().remove(&term_id);
    state.remote_stats.lock().unwrap().remove(&term_id);
    if let Some(conn) = conn {
        if let Some(local) = &conn.local {
            if let Ok(mut child) = local.child.lock() {
                let _ = child.kill();
            }
        }
        if let Some(ssh) = &conn.ssh {
            // 先停转发，远程转发要通知服务端撤销监听
            let tasks: Vec<(Forward, forward::Task)> = {
                let mut map = ssh.forwards.lock().unwrap();
                map.drain().map(|(_, v)| v).collect()
            };
            for (_, task) in tasks {
                forward::stop(&ssh.handle, &ssh.remote_table, task).await;
            }
        }
        if let Sink::Ssh(writer) = &conn.sink {
            let _ = writer.close().await;
        }
    }
    let _ = app.emit(
        "term://closed",
        ExitPayload {
            term_id: term_id.clone(),
            code: None,
            message: Some("终端已关闭".into()),
        },
    );
    x11::release_for_session(&state.x11, &app, &term_id).await;
    Ok(())
}

// ---------- 端口转发 ----------

#[tauri::command]
pub async fn forward_list(
    state: State<'_, AppState>,
    term_id: String,
) -> Result<Vec<ForwardInfo>, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let map = ssh.forwards.lock().unwrap();
    Ok(map
        .values()
        .map(|(spec, task)| ForwardInfo {
            forward: spec.clone(),
            running: true,
            bound_port: task.bound_port,
            error: None,
        })
        .collect())
}

#[tauri::command]
pub async fn forward_start(
    state: State<'_, AppState>,
    term_id: String,
    forward: Forward,
) -> Result<ForwardInfo, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    {
        let map = ssh.forwards.lock().unwrap();
        if map.contains_key(&forward.id) {
            return Err("这条转发已经在运行".into());
        }
    }
    let task = forward::start(
        ssh.handle.clone(),
        ssh.remote_table.clone(),
        &forward.kind,
        &forward.bind_addr,
        forward.bind_port,
        &forward.dest_host,
        forward.dest_port,
    )
    .await
    .map_err(|e| format!("{e:#}"))?;
    let bound = task.bound_port;
    ssh.forwards
        .lock()
        .unwrap()
        .insert(forward.id.clone(), (forward.clone(), task));
    Ok(ForwardInfo {
        forward,
        running: true,
        bound_port: bound,
        error: None,
    })
}

#[tauri::command]
pub async fn forward_stop(
    state: State<'_, AppState>,
    term_id: String,
    id: String,
) -> Result<(), String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let task = ssh.forwards.lock().unwrap().remove(&id);
    if let Some((_, task)) = task {
        forward::stop(&ssh.handle, &ssh.remote_table, task).await;
    }
    Ok(())
}

// ---------- VNC ----------

/// 为一个 VNC 标签启动本机 WebSocket 中继，返回需要连接的端口。
#[tauri::command]
pub async fn vnc_start(
    state: State<'_, AppState>,
    term_id: String,
    session_id: String,
) -> Result<VncInfo, String> {
    let session = {
        let mut list = state.sessions.lock().unwrap();
        let found = list
            .iter_mut()
            .find(|s| s.id == session_id)
            .ok_or_else(|| "会话不存在".to_string())?;
        if found.kind != "vnc" {
            return Err("当前会话不是 VNC 连接".into());
        }
        found.last_used = now();
        found.clone()
    };
    let _ = state.save_sessions();

    let host = session.host.trim();
    if host.is_empty() {
        return Err("VNC 主机地址为空".into());
    }
    let port = if session.port == 0 { 5900 } else { session.port };
    let relay = vnc::start(host, port)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let ws_port = relay.port;
    let token = relay.token.clone();

    let previous = state.vncs.lock().unwrap().insert(term_id, relay);
    if let Some(previous) = previous {
        previous.shutdown();
    }
    Ok(VncInfo { ws_port, token })
}

/// 关闭某个标签的 VNC 中继（标签关闭或重连前调用）。
#[tauri::command]
pub async fn vnc_stop(state: State<'_, AppState>, term_id: String) -> Result<(), String> {
    let relay = state.vncs.lock().unwrap().remove(&term_id);
    if let Some(relay) = relay {
        relay.shutdown();
    }
    Ok(())
}

// ---------- RDP ----------

/// 为一个 RDP 标签拉起独立的 RDP 引擎，返回本机 WebSocket 地址与访问 token。
#[tauri::command]
pub async fn rdp_start(
    state: State<'_, AppState>,
    term_id: String,
    session_id: String,
    user: Option<String>,
    password: Option<String>,
    width: Option<u16>,
    height: Option<u16>,
) -> Result<RdpInfo, String> {
    let session = {
        let mut list = state.sessions.lock().unwrap();
        let found = list
            .iter_mut()
            .find(|s| s.id == session_id)
            .ok_or_else(|| "会话不存在".to_string())?;
        if found.kind != "rdp" {
            return Err("当前会话不是 RDP 连接".into());
        }
        found.last_used = now();
        found.clone()
    };
    let _ = state.save_sessions();

    let engine = rdp::start(
        &session,
        user.as_deref(),
        password.as_deref(),
        width.unwrap_or(1280),
        height.unwrap_or(800),
    )
    .await
    .map_err(|e| format!("{e:#}"))?;

    let info = RdpInfo {
        ws_port: engine.ws_port,
        token: engine.token.clone(),
    };
    let previous = state.rdps.lock().unwrap().insert(term_id, engine);
    if let Some(previous) = previous {
        drop(previous); // 结束上一个引擎进程
    }
    Ok(info)
}

/// 关闭某个标签的 RDP 引擎（标签关闭或重连前调用）。
#[tauri::command]
pub async fn rdp_stop(state: State<'_, AppState>, term_id: String) -> Result<(), String> {
    let engine = state.rdps.lock().unwrap().remove(&term_id);
    drop(engine);
    Ok(())
}

// ---------- SFTP ----------

/// 取出当前终端的 SFTP 会话并执行一段异步逻辑。
/// 用宏而不是返回 guard 的函数，避免和 tokio 锁的生命周期打架。
macro_rules! with_sftp {
    ($state:expr, $term_id:expr, $s:ident => $body:expr) => {{
        let conn = $state.conn(&$term_id)?;
        let ssh = conn.ssh.clone().ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
        // 取出共享句柄后立即释放锁，允许列表/传输等 SFTP 请求并发执行
        let session = ssh.sftp.lock().await.clone();
        let $s = session
            .as_ref()
            .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
        $body.await.map_err(|e| format!("{e:#}"))
    }};
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<Vec<FileEntry>, String> {
    with_sftp!(state, term_id, s => sftp::list(s, &path))
}

#[tauri::command]
pub async fn sftp_home(
    state: State<'_, AppState>,
    term_id: String,
) -> Result<Option<String>, String> {
    with_sftp!(state, term_id, s => async { Ok::<_, anyhow::Error>(sftp::home(s).await) })
}

#[tauri::command]
pub fn sftp_cancel(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    if let Some(flag) = state.transfers.lock().unwrap().get(&id) {
        flag.store(true, Ordering::Relaxed);
        Ok(true)
    } else {
        Ok(false)
    }
}

fn local_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn parse_utc_offset(raw: &str) -> Option<i32> {
    // 形如 +0800 / -0530 / +08:00
    let s = raw.trim();
    let (neg, rest) = match s.chars().next()? {
        '+' => (false, &s[1..]),
        '-' => (true, &s[1..]),
        _ => return None,
    };
    let digits: String = rest.chars().filter(|c| *c != ':').collect();
    if digits.len() == 4 && digits.chars().all(|c| c.is_ascii_digit()) {
        let hh: i32 = digits[0..2].parse().ok()?;
        let mm: i32 = digits[2..4].parse().ok()?;
        let v = hh * 60 + mm;
        return Some(if neg { -v } else { v });
    }
    None
}

/// 读取当前会话所在服务器的时间供底部状态栏显示时钟。
#[tauri::command]
pub async fn server_time(
    state: State<'_, AppState>,
    term_id: String,
) -> Result<ServerTime, String> {
    let conn = state.conn(&term_id)?;
    if let Some(ssh) = conn.ssh.clone() {
        let cmd = "date '+%s|%Z|%z'";
        if let Ok(Ok(out)) =
            tokio::time::timeout(Duration::from_secs(4), ssh::exec(&ssh.handle, cmd)).await
        {
            if out.code == 0 {
                let mut parts = out.stdout.trim().split('|');
                if let Some(secs) = parts.next().and_then(|s| s.trim().parse::<i64>().ok()) {
                    let zone = parts.next().unwrap_or("").trim().to_string();
                    let offset = parts.next().and_then(parse_utc_offset);
                    return Ok(ServerTime {
                        epoch_ms: secs * 1000,
                        zone,
                        utc_offset_minutes: offset,
                        remote: true,
                    });
                }
            }
        }
    }
    Ok(ServerTime {
        epoch_ms: local_epoch_ms(),
        zone: String::new(),
        utc_offset_minutes: None,
        remote: false,
    })
}

// ---------- 动态命令枚举 ----------

const MAX_SHELL_COMMANDS: usize = 5000;

const POSIX_ENUM_CMD: &str = r#"bash -lc 'compgen -c' 2>/dev/null || zsh -lc 'print -l ${(k)builtins} ${(k)aliases} ${(k)commands} ${(k)functions}' 2>/dev/null || { printf '%s\n' "$PATH" | tr ':' '\n' | while IFS= read -r d; do [ -d "$d" ] && find "$d" -maxdepth 1 \( -type f -o -type l \) -perm -u+x -exec basename {} \; 2>/dev/null; done; }"#;
const PS_ENUM_SCRIPT: &str = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Command -CommandType Cmdlet,Function,Alias,Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }";
const CMD_ENUM_SCRIPT: &str = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Command -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }";

/// 读取当前会话所在 shell 实际可用的全部命令，用于命令速查的动态搜索。
/// 远端通过 SSH exec 执行枚举；本机直接调用对应 shell 或扫描 PATH。
#[tauri::command]
pub async fn shell_commands(
    state: State<'_, AppState>,
    term_id: String,
    flavor: String,
) -> Result<ShellCommandList, String> {
    let conn = state.conn(&term_id)?;
    let flavor = match flavor.as_str() {
        "cmd" | "powershell" => flavor.as_str(),
        _ => "posix",
    };

    let mut names: Vec<String> = Vec::new();
    let mut error: Option<String> = None;
    let source;

    if let Some(ssh) = conn.ssh.clone() {
        source = "remote";
        let cmd = match flavor {
            "powershell" => format!(
                r#"powershell -NoProfile -NonInteractive -Command "{}""#,
                PS_ENUM_SCRIPT
            ),
            "cmd" => format!(
                r#"powershell -NoProfile -NonInteractive -Command "{}""#,
                CMD_ENUM_SCRIPT
            ),
            _ => POSIX_ENUM_CMD.to_string(),
        };
        match tokio::time::timeout(Duration::from_secs(12), ssh::exec(&ssh.handle, &cmd)).await {
            Ok(Ok(out)) => {
                names.extend(out.stdout.lines().map(|l| l.trim().to_string()));
                if out.code != 0 && out.stdout.trim().is_empty() {
                    error = Some(if out.stderr.trim().is_empty() {
                        "远端命令枚举失败".to_string()
                    } else {
                        out.stderr.trim().to_string()
                    });
                }
            }
            Ok(Err(e)) => error = Some(format!("远端命令枚举失败：{e}")),
            Err(_) => error = Some("远端命令枚举超时".to_string()),
        }
    } else if let Some(local) = conn.local.as_ref() {
        source = "local";
        let shell = local.shell.clone();
        let base = shell
            .replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or(&shell)
            .to_lowercase();

        if flavor == "posix" {
            if base.starts_with("wsl") {
                match run_local(&shell, &["-e", "bash", "-lc", "compgen -c"], 6).await {
                    Ok(out) => names.extend(out.lines().map(|l| l.trim().to_string())),
                    Err(e) => error = Some(e),
                }
            } else {
                let enum_script = if base.starts_with("bash") {
                    Some("compgen -c 2>/dev/null")
                } else if base == "zsh" {
                    Some(
                        r#"print -l ${(k)builtins} ${(k)aliases} ${(k)commands} ${(k)functions}"#,
                    )
                } else {
                    None
                };
                if let Some(script) = enum_script {
                    if let Ok(out) = run_local(&shell, &["-lc", script], 6).await {
                        names.extend(out.lines().map(|l| l.trim().to_string()));
                    }
                }
                names.extend(path_commands());
            }
        } else if flavor == "powershell" {
            let program = if base.starts_with("powershell") || base.starts_with("pwsh") {
                shell.clone()
            } else if cfg!(windows) {
                "powershell.exe".to_string()
            } else {
                "pwsh".to_string()
            };
            match run_local(
                &program,
                &["-NoProfile", "-NonInteractive", "-Command", PS_ENUM_SCRIPT],
                8,
            )
            .await
            {
                Ok(out) => {
                    names.extend(out.lines().map(|l| l.trim().to_string()));
                    if out.trim().is_empty() {
                        names.extend(path_commands());
                    }
                }
                Err(e) => {
                    error = Some(e);
                    names.extend(path_commands());
                }
            }
        } else {
            if base.starts_with("cmd") {
                if let Ok(out) = run_local(&shell, &["/c", "help"], 4).await {
                    names.extend(parse_cmd_help(&out));
                }
            }
            names.extend(path_commands());
        }
    } else {
        return Err("当前终端不支持命令枚举".to_string());
    }

    let (commands, truncated) = finalize_commands(names);
    if commands.is_empty() {
        if let Some(msg) = &error {
            return Ok(ShellCommandList {
                flavor: flavor.to_string(),
                source: source.to_string(),
                commands,
                truncated,
                error: Some(msg.clone()),
            });
        }
    }
    Ok(ShellCommandList {
        flavor: flavor.to_string(),
        source: source.to_string(),
        commands,
        truncated,
        error,
    })
}

async fn run_local(program: &str, args: &[&str], secs: u64) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).kill_on_drop(true);
    match tokio::time::timeout(Duration::from_secs(secs), cmd.output()).await {
        Ok(Ok(out)) => {
            if out.status.success() || !out.stdout.is_empty() {
                Ok(String::from_utf8_lossy(&out.stdout).into_owned())
            } else {
                Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
            }
        }
        Ok(Err(e)) => Err(format!("无法执行 {program}：{e}")),
        Err(_) => Err(format!("执行 {program} 超时")),
    }
}

/// 解析 `cmd /c help` 输出中的内置命令名（通常为大写英文单词）。
fn parse_cmd_help(out: &str) -> Vec<String> {
    let mut result = Vec::new();
    for line in out.lines() {
        let mut parts = line.split_whitespace();
        let Some(token) = parts.next() else { continue };
        if token.len() > 20 {
            continue;
        }
        let upper = token.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
        if upper && token.chars().any(|c| c.is_ascii_alphabetic()) && parts.next().is_some() {
            result.push(token.to_string());
        }
    }
    result
}

#[cfg(windows)]
fn strip_pathext(name: String) -> String {
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    let lower = name.to_lowercase();
    for ext in exts.split(';') {
        let ext = ext.trim().to_lowercase();
        if !ext.is_empty() && lower.ends_with(&ext) {
            return name[..name.len() - ext.len()].to_string();
        }
    }
    name
}

#[cfg(not(windows))]
fn strip_pathext(name: String) -> String {
    name
}

/// 扫描本机 PATH 中的可执行文件（不依赖任何外部命令）。
fn path_commands() -> Vec<String> {
    let mut out = Vec::new();
    let Some(path) = std::env::var_os("PATH") else {
        return out;
    };
    for dir in std::env::split_paths(&path) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            // 跟随符号链接：Linux 的 alternatives、macOS 的 Homebrew 常见链接命令
            let Ok(meta) = std::fs::metadata(ent.path()) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    continue;
                }
            }
            let name = ent.file_name().to_string_lossy().into_owned();
            out.push(strip_pathext(name));
        }
    }
    out
}

fn finalize_commands(names: Vec<String>) -> (Vec<String>, bool) {
    use std::collections::HashSet;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in names {
        let name = raw.trim();
        if name.is_empty() || name.len() > 80 {
            continue;
        }
        if name.starts_with('-')
            || name.contains('/')
            || name.contains('\\')
            || name.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            continue;
        }
        if !seen.insert(name.to_lowercase()) {
            continue;
        }
        out.push(name.to_string());
    }
    out.sort_by_cached_key(|s| s.to_lowercase());
    let truncated = out.len() > MAX_SHELL_COMMANDS;
    if truncated {
        out.truncate(MAX_SHELL_COMMANDS);
    }
    (out, truncated)
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    term_id: String,
    id: String,
    remote: String,
    local: String,
) -> Result<(), String> {
    let name = sftp::basename(&remote);
    let cancel = Arc::new(AtomicBool::new(false));
    state
        .transfers
        .lock()
        .unwrap()
        .insert(id.clone(), cancel.clone());
    let emit = |st: &str, bytes: u64, total: u64, message: Option<String>| {
        let _ = app.emit(
            "sftp://transfer",
            TransferPayload {
                id: id.clone(),
                term_id: term_id.clone(),
                name: name.clone(),
                kind: "download".into(),
                state: st.into(),
                bytes,
                total,
                message,
            },
        );
    };
    emit("start", 0, 0, None);
    let last = Mutex::new(Instant::now() - Duration::from_secs(1));
    let seen = Mutex::new((0u64, 0u64));
    let progress = |bytes: u64, total: u64| {
        *seen.lock().unwrap() = (bytes, total);
        let mut l = last.lock().unwrap();
        if bytes >= total || l.elapsed() >= Duration::from_millis(120) {
            *l = Instant::now();
            drop(l);
            emit("progress", bytes, total, None);
        }
    };
    let result: Result<(), String> = async {
        let conn = state.conn(&term_id)?;
        let ssh = conn
            .ssh
            .clone()
            .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
        let session = sftp_for_transfer(&ssh).await;
        let s = session
            .as_ref()
            .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
        sftp::download(s, &remote, &local, &cancel, &progress)
            .await
            .map_err(|e| format!("{e:#}"))
    }
    .await;
    state.transfers.lock().unwrap().remove(&id);
    let (bytes, total) = *seen.lock().unwrap();
    let cancelled = cancel.load(Ordering::Relaxed);
    match &result {
        Ok(_) => emit("done", bytes.max(total), total.max(bytes), None),
        Err(_) if cancelled => emit("cancelled", bytes, total, Some("已取消".into())),
        Err(e) => emit("error", bytes, total, Some(e.clone())),
    }
    result
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    term_id: String,
    id: String,
    local: String,
    remote_dir: String,
) -> Result<String, String> {
    let name = sftp::basename(&local);
    let cancel = Arc::new(AtomicBool::new(false));
    state
        .transfers
        .lock()
        .unwrap()
        .insert(id.clone(), cancel.clone());
    let emit = |st: &str, bytes: u64, total: u64, message: Option<String>| {
        let _ = app.emit(
            "sftp://transfer",
            TransferPayload {
                id: id.clone(),
                term_id: term_id.clone(),
                name: name.clone(),
                kind: "upload".into(),
                state: st.into(),
                bytes,
                total,
                message,
            },
        );
    };
    emit("start", 0, 0, None);
    let last = Mutex::new(Instant::now() - Duration::from_secs(1));
    let seen = Mutex::new((0u64, 0u64));
    let progress = |bytes: u64, total: u64| {
        *seen.lock().unwrap() = (bytes, total);
        let mut l = last.lock().unwrap();
        if bytes >= total || l.elapsed() >= Duration::from_millis(120) {
            *l = Instant::now();
            drop(l);
            emit("progress", bytes, total, None);
        }
    };
    let result: Result<String, String> = async {
        let conn = state.conn(&term_id)?;
        let ssh = conn
            .ssh
            .clone()
            .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
        let session = sftp_for_transfer(&ssh).await;
        let s = session
            .as_ref()
            .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
        sftp::upload(s, &local, &remote_dir, &cancel, &progress)
            .await
            .map_err(|e| format!("{e:#}"))
    }
    .await;
    state.transfers.lock().unwrap().remove(&id);
    let (bytes, total) = *seen.lock().unwrap();
    let cancelled = cancel.load(Ordering::Relaxed);
    match &result {
        Ok(_) => emit("done", bytes.max(total), total.max(bytes), None),
        Err(_) if cancelled => emit("cancelled", bytes, total, Some("已取消".into())),
        Err(e) => emit("error", bytes, total, Some(e.clone())),
    }
    result
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => async {
        s.create_dir(path).await?;
        Ok::<_, anyhow::Error>(())
    })
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    term_id: String,
    from: String,
    to: String,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => async {
        s.rename(from, to).await?;
        Ok::<_, anyhow::Error>(())
    })
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => sftp::remove_recursive(s, &path))
}

#[tauri::command]
pub async fn sftp_create_file(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => sftp::create_file(s, &path))
}

#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<String, String> {
    with_sftp!(state, term_id, s => sftp::read_text(s, &path))
}

#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
    content: String,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => sftp::write_text(s, &path, &content))
}

#[tauri::command]
pub async fn sftp_sha256(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<String, String> {
    with_sftp!(state, term_id, s => sftp::sha256_remote(s, &path))
}

/// 读取远端 /etc/passwd 与 /etc/group，生成本次会话可用的候选用户 / 组列表。
async fn remote_accounts(ssh: &crate::state::SshHandle) -> AccountLists {
    let cmd = "cat /etc/passwd 2>/dev/null; echo '::ACSHELL_GROUPS::'; cat /etc/group 2>/dev/null";
    match ssh::exec(&ssh.handle, cmd).await {
        Ok(out) if out.code == 0 || !out.stdout.is_empty() => {
            let (passwd, group) = match out.stdout.split_once("::ACSHELL_GROUPS::") {
                Some((a, b)) => (a, b),
                None => (out.stdout.as_str(), ""),
            };
            AccountLists {
                users: localfs::parse_accounts(passwd),
                groups: localfs::parse_accounts(group),
            }
        }
        _ => AccountLists::default(),
    }
}

async fn resolve_remote_uid(
    ssh: &crate::state::SshHandle,
    lists: &AccountLists,
    raw: &str,
) -> Result<u32, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("所有者不能为空".to_string());
    }
    if let Ok(id) = name.parse::<u32>() {
        return Ok(id);
    }
    if let Some(acc) = lists.users.iter().find(|a| a.name == name) {
        return Ok(acc.id);
    }
    if let Ok(out) = ssh::exec(&ssh.handle, &format!("id -u {}", sh_quote(name))).await {
        if out.code == 0 {
            if let Ok(id) = out.stdout.trim().parse::<u32>() {
                return Ok(id);
            }
        }
    }
    Err(format!(
        "远端找不到用户：{name}（可填写 /etc/passwd 中的用户名或数字 UID）"
    ))
}

async fn resolve_remote_gid(
    ssh: &crate::state::SshHandle,
    lists: &AccountLists,
    raw: &str,
) -> Result<u32, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("所属组不能为空".to_string());
    }
    if let Ok(id) = name.parse::<u32>() {
        return Ok(id);
    }
    if let Some(acc) = lists.groups.iter().find(|a| a.name == name) {
        return Ok(acc.id);
    }
    let cmd = format!(
        "getent group {} 2>/dev/null | cut -d: -f3",
        sh_quote(name)
    );
    if let Ok(out) = ssh::exec(&ssh.handle, &cmd).await {
        if out.code == 0 {
            if let Ok(id) = out.stdout.trim().parse::<u32>() {
                return Ok(id);
            }
        }
    }
    Err(format!(
        "远端找不到用户组：{name}（可填写 /etc/group 中的组名或数字 GID）"
    ))
}

#[tauri::command]
pub async fn sftp_accounts(
    state: State<'_, AppState>,
    term_id: String,
) -> Result<AccountLists, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    Ok(remote_accounts(&ssh).await)
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<FileMeta, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let session = ssh.sftp.lock().await.clone();
    let s = session
        .as_ref()
        .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
    let mut meta = sftp::stat(s, &path).await.map_err(|e| format!("{e:#}"))?;
    // stat 返回的数字 UID / GID 用远端账号表补全为用户名 / 组名
    if meta.owner.is_empty()
        || meta.group.is_empty()
        || meta
            .uid
            .map(|u| meta.owner == u.to_string())
            .unwrap_or(false)
        || meta
            .gid
            .map(|g| meta.group == g.to_string())
            .unwrap_or(false)
    {
        let lists = remote_accounts(&ssh).await;
        if let Some(uid) = meta.uid {
            if let Some(acc) = lists.users.iter().find(|a| a.id == uid) {
                meta.owner = acc.name.clone();
            } else if meta.owner.is_empty() {
                meta.owner = uid.to_string();
            }
        }
        if let Some(gid) = meta.gid {
            if let Some(acc) = lists.groups.iter().find(|a| a.id == gid) {
                meta.group = acc.name.clone();
            } else if meta.group.is_empty() {
                meta.group = gid.to_string();
            }
        }
    }
    Ok(meta)
}

#[tauri::command]
pub async fn sftp_set_perms(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
    mode: u32,
    recursive: bool,
) -> Result<(), String> {
    with_sftp!(state, term_id, s => sftp::set_perms(s, &path, mode, recursive))
}

#[tauri::command]
pub async fn sftp_set_owner(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
    owner: Option<String>,
    group: Option<String>,
    recursive: bool,
) -> Result<(), String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let lists = if owner.is_some() || group.is_some() {
        remote_accounts(&ssh).await
    } else {
        AccountLists::default()
    };
    let uid = match owner {
        Some(raw) => Some(resolve_remote_uid(&ssh, &lists, &raw).await?),
        None => None,
    };
    let gid = match group {
        Some(raw) => Some(resolve_remote_gid(&ssh, &lists, &raw).await?),
        None => None,
    };
    if uid.is_none() && gid.is_none() {
        return Err("没有指定要修改的所有者或所属组".to_string());
    }
    let session = ssh.sftp.lock().await.clone();
    let s = session
        .as_ref()
        .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
    sftp::set_owner(s, &path, uid, gid, recursive)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_copy(
    state: State<'_, AppState>,
    term_id: String,
    sources: Vec<String>,
    dest_dir: String,
) -> Result<Vec<String>, String> {
    with_sftp!(state, term_id, s => sftp::paste(s, sources, &dest_dir, false))
}

#[tauri::command]
pub async fn sftp_move(
    state: State<'_, AppState>,
    term_id: String,
    sources: Vec<String>,
    dest_dir: String,
) -> Result<Vec<String>, String> {
    with_sftp!(state, term_id, s => sftp::paste(s, sources, &dest_dir, true))
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 远端压缩：优先用 zip（生成同名 .zip），远端没有 zip 时退化用 tar.gz。
#[tauri::command]
pub async fn sftp_compress(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
) -> Result<String, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let session = ssh.sftp.lock().await.clone();
    let s = session
        .as_ref()
        .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
    let clean = sftp::absolute_remote(s, path.trim()).await;
    if clean == "/" || clean.is_empty() {
        return Err("不能压缩根目录".to_string());
    }
    let meta = s
        .symlink_metadata(clean.to_string())
        .await
        .map_err(|e| format!("远端路径不存在：{e}"))?;
    let is_dir = meta.file_type().is_dir();
    let name = sftp::basename(&clean);
    let parent = sftp::parent_of(&clean);
    let stem = if is_dir {
        name.clone()
    } else {
        std::path::Path::new(&name)
            .file_stem()
            .map(|x| x.to_string_lossy().to_string())
            .filter(|x| !x.is_empty())
            .unwrap_or_else(|| name.clone())
    };
    let parent_q = sh_quote(&parent);
    let name_q = sh_quote(&name);

    let zip_path = sftp::unique_remote(s, &parent, &format!("{stem}.zip"))
        .await
        .map_err(|e| format!("{e:#}"))?;
    let zip_cmd = format!(
        "cd {parent_q} && zip -r -q {} {name_q}",
        sh_quote(&zip_path)
    );
    let first_err = match ssh::exec(&ssh.handle, &zip_cmd).await {
        Ok(out) if out.code == 0 => return Ok(zip_path),
        Ok(out) => {
            let msg = if !out.stderr.is_empty() {
                out.stderr
            } else {
                format!("zip 退出码 {}", out.code)
            };
            msg
        }
        Err(e) => format!("{e}"),
    };

    // 退化方案：远端通常自带 tar
    let tar_path = sftp::unique_remote(s, &parent, &format!("{name}.tar.gz"))
        .await
        .map_err(|e| format!("{e:#}"))?;
    let tar_cmd = format!(
        "cd {parent_q} && tar -czf {} {name_q}",
        sh_quote(&tar_path)
    );
    match ssh::exec(&ssh.handle, &tar_cmd).await {
        Ok(out) if out.code == 0 => Ok(tar_path),
        Ok(out) => {
            let msg = if !out.stderr.is_empty() {
                out.stderr
            } else {
                first_err
            };
            Err(format!(
                "压缩失败：{msg}（远端可能需要安装 zip 或 tar）"
            ))
        }
        Err(e) => Err(format!("无法在远端执行压缩命令：{e}")),
    }
}

/// 远端解压：调用服务器上的 unzip / tar / gzip。
#[tauri::command]
pub async fn sftp_extract(
    state: State<'_, AppState>,
    term_id: String,
    path: String,
    dest: Option<String>,
) -> Result<String, String> {
    let conn = state.conn(&term_id)?;
    let ssh = conn
        .ssh
        .clone()
        .ok_or_else(|| "当前终端不是 SSH 会话".to_string())?;
    let session = ssh.sftp.lock().await.clone();
    let s = session
        .as_ref()
        .ok_or_else(|| "服务器未启用 SFTP 子系统".to_string())?;
    let clean = sftp::absolute_remote(s, path.trim()).await;
    if clean == "/" || clean.is_empty() {
        return Err("不能解压根目录".to_string());
    }
    let name = sftp::basename(&clean);
    let kind = localfs::archive_kind(&name).ok_or_else(|| {
        "不支持的压缩格式（支持 zip / tar / tar.gz / tgz / gz）".to_string()
    })?;
    let meta = s
        .metadata(clean.clone())
        .await
        .map_err(|e| format!("远端压缩包不存在：{e}"))?;
    if meta.file_type().is_dir() {
        return Err("只能解压文件，不能解压目录".to_string());
    }
    let parent = sftp::parent_of(&clean);
    let dest_dir = match dest.filter(|d| !d.trim().is_empty()) {
        Some(d) => sftp::absolute_remote(s, d.trim()).await,
        None => {
            let stem = localfs::archive_stem(&name);
            sftp::unique_remote(s, &parent, &stem)
                .await
                .map_err(|e| format!("{e:#}"))?
        }
    };
    let dest_q = sh_quote(&dest_dir);
    let archive_q = sh_quote(&clean);
    let cmd = match kind {
        localfs::ArchiveKind::Zip => {
            format!("mkdir -p {dest_q} && unzip -n -q {archive_q} -d {dest_q}")
        }
        localfs::ArchiveKind::Tar | localfs::ArchiveKind::TarGz => {
            format!("mkdir -p {dest_q} && tar -xf {archive_q} -C {dest_q}")
        }
        localfs::ArchiveKind::Gz => {
            let out_name = localfs::archive_stem(&name);
            let out_path = sftp::join(&dest_dir, &out_name);
            format!(
                "mkdir -p {dest_q} && gzip -dc {archive_q} > {}",
                sh_quote(&out_path)
            )
        }
    };
    match ssh::exec(&ssh.handle, &cmd).await {
        Ok(out) if out.code == 0 => Ok(dest_dir),
        Ok(out) => {
            let msg = if !out.stderr.is_empty() {
                out.stderr
            } else {
                format!("命令退出码 {}", out.code)
            };
            let hint = if msg.contains("not found") || msg.contains("No such file") {
                "（远端可能需要安装 unzip / tar / gzip）"
            } else {
                ""
            };
            Err(format!("解压失败：{msg}{hint}"))
        }
        Err(e) => Err(format!("无法在远端执行解压命令：{e}")),
    }
}

// ---------- 本机终端文件面板 ----------

fn local_err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tauri::command]
pub async fn local_home() -> Result<String, String> {
    Ok(localfs::home())
}

#[tauri::command]
pub async fn local_list(path: String) -> Result<Vec<FileEntry>, String> {
    localfs::list(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_mkdir(path: String) -> Result<(), String> {
    localfs::mkdir(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_rename(from: String, to: String) -> Result<(), String> {
    localfs::rename(&from, &to).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_remove(path: String) -> Result<(), String> {
    localfs::remove(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_import(
    sources: Vec<String>,
    dest_dir: String,
) -> Result<Vec<String>, String> {
    localfs::import(sources, &dest_dir).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_export(src: String, dest: String) -> Result<(), String> {
    localfs::export(&src, &dest).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_create_file(path: String) -> Result<(), String> {
    localfs::create_file(&path).await.map_err(local_err)
}

#[tauri::command]
pub fn local_open(path: String) -> Result<(), String> {
    localfs::open_with_default(&path).map_err(local_err)
}

#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    localfs::open_url(&url).map_err(local_err)
}

#[tauri::command]
pub fn local_reveal(path: String) -> Result<(), String> {
    localfs::reveal(&path).map_err(local_err)
}

#[tauri::command]
pub async fn local_read_text(path: String) -> Result<String, String> {
    localfs::read_text(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_write_text(path: String, content: String) -> Result<(), String> {
    localfs::write_text(&path, &content).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_sha256(path: String) -> Result<String, String> {
    localfs::sha256_file(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_stat(path: String) -> Result<FileMeta, String> {
    localfs::stat(&path).await.map_err(local_err)
}

#[tauri::command]
pub async fn local_set_perms(path: String, mode: u32, recursive: bool) -> Result<(), String> {
    localfs::set_perms(&path, mode, recursive)
        .await
        .map_err(local_err)
}

#[tauri::command]
pub async fn local_set_owner(
    path: String,
    owner: Option<String>,
    group: Option<String>,
    recursive: bool,
) -> Result<(), String> {
    localfs::set_owner(&path, owner, group, recursive)
        .await
        .map_err(local_err)
}

#[tauri::command]
pub async fn local_accounts() -> Result<AccountLists, String> {
    tokio::task::spawn_blocking(localfs::accounts)
        .await
        .map_err(|e| format!("读取账号列表失败：{e}"))
}

#[tauri::command]
pub async fn local_copy(sources: Vec<String>, dest_dir: String) -> Result<Vec<String>, String> {
    localfs::paste(sources, &dest_dir, false)
        .await
        .map_err(local_err)
}

#[tauri::command]
pub async fn local_move(sources: Vec<String>, dest_dir: String) -> Result<Vec<String>, String> {
    localfs::paste(sources, &dest_dir, true)
        .await
        .map_err(local_err)
}

async fn local_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> anyhow::Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("后台任务失败：{e}"))?
        .map_err(local_err)
}

#[tauri::command]
pub async fn local_compress(paths: Vec<String>, dest: Option<String>) -> Result<String, String> {
    local_blocking(move || localfs::compress_zip(paths, dest)).await
}

#[tauri::command]
pub async fn local_extract(archive: String, dest: Option<String>) -> Result<String, String> {
    local_blocking(move || localfs::extract_archive(&archive, dest)).await
}

#[cfg(test)]
mod tests {
    use super::{finalize_commands, parse_cmd_help, parse_utc_offset};

    #[test]
    fn parses_remote_timezone_offsets() {
        assert_eq!(parse_utc_offset("+0800"), Some(480));
        assert_eq!(parse_utc_offset("-0530"), Some(-330));
        assert_eq!(parse_utc_offset("+08:00"), Some(480));
        assert_eq!(parse_utc_offset("UTC"), None);
        assert_eq!(parse_utc_offset("+08"), None);
    }

    #[test]
    fn finalizes_dynamic_command_names() {
        let names = vec![
            " git ".to_string(),
            "Git".to_string(),
            "grep".to_string(),
            "/usr/bin/ls".to_string(),
            "bad name".to_string(),
            "-flag".to_string(),
            "".to_string(),
            "zstd".to_string(),
        ];
        let (out, truncated) = finalize_commands(names);
        assert!(!truncated);
        assert_eq!(out, vec!["git", "grep", "zstd"]);
    }

    #[test]
    fn parses_cmd_help_builtins() {
        let out = "CD             Displays the name of or changes the current directory.\n\
FOR            Runs a specified command for each file in a set of files.\n\
For more information on a specific command, type HELP command-name\n\
    SETLOCAL    Begins localization of environment changes in a batch file.\n";
        let parsed = parse_cmd_help(out);
        assert_eq!(parsed, vec!["CD", "FOR", "SETLOCAL"]);
    }
}
