use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use russh::client::{self, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use tauri::{AppHandle, Emitter};

use crate::forward::RemoteTable;
use crate::model::{DataPayload, ExitPayload, Session};
use crate::state::b64;

/// 连接句柄在多处共享：转发 task、撤销远程监听都要用。
pub type ClientHandle = Arc<Handle<SshClient>>;

pub struct SshClient {
    expected: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
    /// -R 转发：服务端回连时用来查目标
    remote_forwards: RemoteTable,
    /// X11：本机 X 服务器 socket 路径
    x11_socket: Arc<Mutex<Option<String>>>,
}

impl client::Handler for SshClient {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fp = fingerprint(key);
        if let Ok(mut slot) = self.seen.lock() {
            *slot = Some(fp.clone());
        }
        Ok(match &self.expected {
            Some(expected) => {
                if expected == &fp {
                    true
                } else {
                    // 指纹不符直接拒绝；具体提示在 connect 里给出
                    false
                }
            }
            None => true,
        })
    }

    /// 服务端为 -R 转发打开的新通道。
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        let dest = crate::forward::find_remote(
            &self.remote_forwards,
            connected_port as u16,
            connected_address,
        );
        reply.accept().await;
        if let Some((host, port)) = dest {
            crate::forward::spawn_pump(channel, host, port);
        }
        Ok(())
    }

    /// 服务端为 X11 转发打开的新通道。
    async fn server_channel_open_x11(
        &mut self,
        channel: russh::Channel<client::Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        let socket = self.x11_socket.lock().ok().and_then(|g| g.clone());
        reply.accept().await;
        #[cfg(unix)]
        if let Some(path) = socket {
            crate::forward::spawn_x11_pump(channel, path);
        }
        #[cfg(not(unix))]
        let _ = socket;
        Ok(())
    }
}

pub fn fingerprint(key: &PublicKeyOrCertificate) -> String {
    use russh::keys::ssh_key::HashAlg;
    key.public_key()
        .fingerprint(HashAlg::Sha256)
        .to_string()
}

/// 建立 SSH 连接并完成认证。
/// `expected` 为 known_hosts 中记录的指纹；None 表示首次连接（TOFU）。
/// `jump` 为跳板机连接，走 direct-tcpip 连到目标主机。
pub async fn connect(
    session: &Session,
    password: Option<String>,
    passphrase: Option<String>,
    expected: Option<String>,
    jump: Option<&ClientHandle>,
    remote_forwards: RemoteTable,
) -> Result<(Handle<SshClient>, String)> {
    if session.host.trim().is_empty() {
        bail!("主机地址为空");
    }

    let seen = Arc::new(Mutex::new(None));
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        ..Default::default()
    });
    let x11_socket = x11_socket_path(session.x11);
    let handler = SshClient {
        expected: expected.clone(),
        seen: seen.clone(),
        remote_forwards,
        x11_socket: Arc::new(Mutex::new(x11_socket)),
    };

    let connected = match jump {
        Some(jh) => {
            // 跳板机：借它的 direct-tcpip 通道连目标（等同于 ssh -J）
            let channel = jh
                .channel_open_direct_tcpip(session.host.as_str(), session.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| anyhow!("通过跳板机连接 {}:{} 失败：{e}", session.host, session.port))?;
            client::connect_stream(config, channel.into_stream(), handler).await
        }
        None => {
            client::connect(config, (session.host.as_str(), session.port), handler).await
        }
    };

    let mut handle = match connected {
        Ok(h) => h,
        Err(e) => {
            if let Some(fp) = seen.lock().unwrap().clone() {
                if let Some(exp) = expected {
                    if exp != fp {
                        bail!(
                            "主机密钥不匹配！\n服务器当前指纹：{fp}\n本地记录指纹：{exp}\n\
                             这可能是中间人攻击，也可能是服务器重装过。确认无误后，请在「已知主机」中删除该记录再连接。"
                        );
                    }
                }
            }
            return Err(anyhow!("连接 {}:{} 失败：{e}", session.host, session.port));
        }
    };

    let user = session.user.clone();
    let host_key = seen
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| "unknown".into());

    let authed = match session.auth.as_str() {
        "key" => {
            if session.key_path.trim().is_empty() {
                bail!("未配置私钥路径");
            }
            let key = load_secret_key(&session.key_path, passphrase.as_deref())
                .map_err(|e| anyhow!("读取私钥失败：{e}（如果私钥有口令，请填写私钥口令）"))?;
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            handle
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await?
                .success()
        }
        "agent" => auth_with_agent(&mut handle, &user).await?,
        _ => {
            let pw = password.unwrap_or_default();
            if pw.is_empty() {
                bail!("需要密码才能登录");
            }
            let mut ok = handle.authenticate_password(user.clone(), pw.clone()).await?.success();
            if !ok {
                // 不少老服务器（含部分国产设备）只开 keyboard-interactive
                match handle
                    .authenticate_keyboard_interactive_start(user.clone(), None::<String>)
                    .await?
                {
                    KeyboardInteractiveAuthResponse::Success => ok = true,
                    KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                        let answers = vec![pw.clone(); prompts.len()];
                        ok = matches!(
                            handle.authenticate_keyboard_interactive_respond(answers).await?,
                            KeyboardInteractiveAuthResponse::Success
                        );
                    }
                    _ => {}
                }
            }
            ok
        }
    };

    if !authed {
        bail!("认证失败：用户名、密码或密钥不正确");
    }

    Ok((handle, host_key))
}

/// Windows 上没有 Unix socket：先试 Windows OpenSSH 的 agent 命名管道，
/// 再回退到 PuTTY 的 Pageant。
#[cfg(windows)]
async fn connect_windows_agent(
) -> Result<
    russh::keys::agent::client::AgentClient<
        Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin>,
    >,
    russh::keys::Error,
> {
    use russh::keys::agent::client::AgentClient;
    // Windows 自带的 ssh-agent 服务
    if let Ok(client) =
        AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await
    {
        return Ok(client.dynamic());
    }
    // PuTTY Pageant
    AgentClient::connect_pageant().await.map(|c| c.dynamic())
}

/// 用本机 ssh-agent 认证：逐个尝试 agent 里的密钥，第一个成功的即返回。
async fn auth_with_agent(handle: &mut Handle<SshClient>, user: &str) -> Result<bool> {
    use russh::keys::agent::AgentIdentity;
    #[cfg(unix)]
    let mut agent = {
        use russh::keys::agent::client::AgentClient;
        AgentClient::connect_env().await.map_err(|e| {
            anyhow!("连接 ssh-agent 失败：{e}（检查 SSH_AUTH_SOCK 是否已设置、agent 是否在运行）")
        })?
    };
    #[cfg(windows)]
    let mut agent = connect_windows_agent()
        .await
        .map_err(|e| anyhow!("连接本机 SSH 代理失败：{e}（请确认 Windows OpenSSH 代理服务或 Pageant 正在运行）"))?;
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| anyhow!("读取 ssh-agent 密钥失败：{e}"))?;
    if identities.is_empty() {
        bail!("ssh-agent 中没有密钥，请先 ssh-add");
    }

    let hash = handle.best_supported_rsa_hash().await?.flatten();
    let mut tried = 0usize;
    for identity in identities {
        tried += 1;
        let result = match identity {
            AgentIdentity::PublicKey { key, .. } => {
                handle
                    .authenticate_publickey_with(user, key.clone(), hash, &mut agent)
                    .await
            }
            AgentIdentity::Certificate { certificate, .. } => {
                handle
                    .authenticate_certificate_with(user, certificate.clone(), hash, &mut agent)
                    .await
            }
        };
        match result {
            Ok(res) if res.success() => return Ok(true),
            Ok(_) => {}
            // 某把钥匙签名失败（例如 agent 不持有）不影响继续试下一把
            Err(e) => eprintln!("[acshell] agent 密钥认证失败，继续尝试：{e}"),
        }
    }
    if tried == 0 {
        bail!("ssh-agent 中没有可用的密钥");
    }
    Ok(false)
}

/// 打开一个交互式 shell 通道。
pub async fn open_shell(
    handle: &Handle<SshClient>,
    cols: u16,
    rows: u16,
    x11: bool,
) -> Result<russh::Channel<client::Msg>> {
    let channel = handle.channel_open_session().await?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            cols.max(2) as u32,
            rows.max(2) as u32,
            0,
            0,
            &[],
        )
        .await?;
    if x11 {
        // cookie 必须与本地 X 服务器认的那个一致，否则远端 X 客户端过不了认证
        let (proto, cookie, screen) = x11_auth();
        channel
            .request_x11(true, false, proto, cookie, screen)
            .await?;
    }
    channel.request_shell(true).await?;
    Ok(channel)
}

/// 打开 SFTP 通道。服务器未启用 sftp 子系统时返回 None。
pub async fn open_sftp(handle: &Handle<SshClient>) -> Option<russh_sftp::client::SftpSession> {
    let channel = handle.channel_open_session().await.ok()?;
    channel.request_subsystem(true, "sftp").await.ok()?;
    russh_sftp::client::SftpSession::new(channel.into_stream())
        .await
        .ok()
}

/// 在远端执行一条非交互命令，收集 stdout / stderr / 退出码。
/// 用于远端压缩解压等需要在服务器上调用 zip / tar 的快捷操作。
pub struct ExecOutput {
    pub code: u32,
    pub stdout: String,
    pub stderr: String,
}

pub async fn exec(handle: &Handle<SshClient>, command: &str) -> Result<ExecOutput> {
    let mut channel = handle.channel_open_session().await?;
    channel.exec(true, command.as_bytes().to_vec()).await?;
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut code: Option<u32> = None;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => out.extend_from_slice(&data),
            Some(ChannelMsg::ExtendedData { data, .. }) => err.extend_from_slice(&data),
            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    Ok(ExecOutput {
        code: code.unwrap_or(0),
        stdout: String::from_utf8_lossy(&out).trim().to_string(),
        stderr: String::from_utf8_lossy(&err).trim().to_string(),
    })
}

/// 读取 SSH 通道输出并转发到前端。
pub fn spawn_reader(app: AppHandle, term_id: String, mut read: russh::ChannelReadHalf) {
    tauri::async_runtime::spawn(async move {
        let mut exit_code: Option<i32> = None;
        loop {
            match read.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    let _ = app.emit(
                        "term://data",
                        DataPayload {
                            term_id: term_id.clone(),
                            data: b64(&data),
                        },
                    );
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    let _ = app.emit(
                        "term://data",
                        DataPayload {
                            term_id: term_id.clone(),
                            data: b64(&data),
                        },
                    );
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    exit_code = Some(exit_status as i32);
                }
                Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
        // 给前端一点时间把最后的数据渲染出来
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = app.emit(
            "term://exit",
            ExitPayload {
                term_id,
                code: exit_code,
                message: None,
            },
        );
    });
}

// ---------- X11 辅助 ----------

fn display_from_env() -> Option<(u32, String)> {
    let display = std::env::var("DISPLAY").ok()?;
    // 形如 :0、:0.0、localhost:10.0
    let after = display.rsplit(':').next()?;
    let num = after.split('.').next()?.parse::<u32>().ok()?;
    Some((num, display))
}

#[cfg(unix)]
fn x11_socket_path(enabled: bool) -> Option<String> {
    if !enabled {
        return None;
    }
    let (num, _) = display_from_env().unwrap_or((0, ":0".into()));
    let path = format!("/tmp/.X11-unix/X{num}");
    if std::path::Path::new(&path).exists() {
        Some(path)
    } else {
        None
    }
}

#[cfg(not(unix))]
fn x11_socket_path(enabled: bool) -> Option<String> {
    // Windows 上需要 X 服务器监听 TCP 6000，暂不支持
    let _ = enabled;
    None
}

/// 从 `~/.Xauthority` 取 MIT-MAGIC-COOKIE-1。
fn x11_auth() -> (String, String, u32) {
    let (num, _) = display_from_env().unwrap_or((0, ":0".into()));
    let cookie = read_xauthority(num).unwrap_or_default();
    ("MIT-MAGIC-COOKIE-1".to_string(), cookie, 0)
}

/// 极简 Xauthority 解析：大端长度前缀的条目列表。
#[cfg(unix)]
fn read_xauthority(display: u32) -> Option<String> {
    let home = dirs::home_dir()?;
    let raw = std::fs::read(home.join(".Xauthority")).ok()?;
    let mut i = 0usize;
    let read_u16 = |buf: &[u8], i: &mut usize| -> Option<u16> {
        if *i + 2 > buf.len() {
            return None;
        }
        let v = u16::from_be_bytes([buf[*i], buf[*i + 1]]);
        *i += 2;
        Some(v)
    };
    let mut fallback = None;
    while i < raw.len() {
        let _family = read_u16(&raw, &mut i)?;
        let addr_len = read_u16(&raw, &mut i)? as usize;
        i = i.checked_add(addr_len)?;
        let num_len = read_u16(&raw, &mut i)? as usize;
        if i + num_len > raw.len() {
            return None;
        }
        let number = String::from_utf8_lossy(&raw[i..i + num_len]).into_owned();
        i += num_len;
        let name_len = read_u16(&raw, &mut i)? as usize;
        if i + name_len > raw.len() {
            return None;
        }
        let name = String::from_utf8_lossy(&raw[i..i + name_len]).into_owned();
        i += name_len;
        let data_len = read_u16(&raw, &mut i)? as usize;
        if i + data_len > raw.len() {
            return None;
        }
        let data = &raw[i..i + data_len];
        i += data_len;

        if name == "MIT-MAGIC-COOKIE-1" {
            let hex = data.iter().map(|b| format!("{b:02x}")).collect::<String>();
            if number == display.to_string() {
                return Some(hex);
            }
            if fallback.is_none() {
                fallback = Some(hex);
            }
        }
    }
    fallback
}

#[cfg(not(unix))]
fn read_xauthority(_display: u32) -> Option<String> {
    None
}
