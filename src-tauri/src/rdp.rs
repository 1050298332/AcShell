//! RDP 引擎进程管理。
//!
//! IronRDP 依赖的 RustCrypto 预发布版本和主程序里的 russh 冲突，无法在同一个
//! Cargo 依赖图里共存，所以 RDP 引擎单独编译成一个 sidecar（`src-tauri/rdp-helper`），
//! 由主程序按标签拉起。引擎在本机回环地址上开一个带随机 token 的 WebSocket，
//! 前端直接连它收发画面与输入；主程序只负责进程生命周期和密码投递。
//!
//! 密码走 stdin 而不是命令行参数，避免出现在进程列表 / 崩溃日志里。

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::model::Session;

const START_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_PORT: u16 = 3389;

/// 一个正在运行的 RDP 引擎。Drop 时结束子进程。
pub struct RdpSession {
    pub ws_port: u16,
    pub token: String,
    child: tokio::process::Child,
}

impl RdpSession {
    /// 引擎进程 pid，用于底部资源监视汇总 CPU / 内存占用。
    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }
}

impl Drop for RdpSession {
    fn drop(&mut self) {
        // 标签关闭 / 重连 / 退出应用时，引擎不能残留
        let _ = self.child.start_kill();
    }
}

#[derive(Deserialize)]
struct Startup {
    port: u16,
    token: String,
}

/// 为会话启动 RDP 引擎。
///
/// `user` 为空时使用会话里保存的用户名；支持 `DOMAIN\user` 写法，
/// 域名会拆出来单独传给引擎。`password` 只用于本次进程。
pub async fn start(
    session: &Session,
    user: Option<&str>,
    password: Option<&str>,
    width: u16,
    height: u16,
) -> Result<RdpSession> {
    let exe = helper_path().ok_or_else(|| {
        anyhow!(
            "找不到 RDP 引擎 acshell-rdp。开发环境请先执行 `npm run build:rdp`；\
             安装包中应自带该程序。"
        )
    })?;

    let host = session.host.trim();
    if host.is_empty() {
        bail!("RDP 主机地址为空");
    }
    let port = if session.port == 0 {
        DEFAULT_PORT
    } else {
        session.port
    };

    let raw_user = user
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| session.user.trim());
    let (domain, account) = split_user(raw_user);
    if account.is_empty() {
        bail!("RDP 用户名不能为空");
    }

    let mut cmd = Command::new(&exe);
    cmd.arg("--host")
        .arg(host)
        .arg("--port")
        .arg(port.to_string())
        .arg("--user")
        .arg(&account)
        .arg("--width")
        .arg(width.clamp(640, 4096).to_string())
        .arg("--height")
        .arg(height.clamp(480, 4096).to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(domain) = domain {
        cmd.arg("--domain").arg(domain);
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动 RDP 引擎 {}", exe.display()))?;

    // 引擎日志走 stderr；不读掉的话管道写满会把子进程卡死
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("[rdp] {line}");
            }
        });
    }

    // 密码从 stdin 投递，写完立刻关闭，引擎读完就只剩空管道
    if let Some(mut stdin) = child.stdin.take() {
        let mut payload = password.unwrap_or("").as_bytes().to_vec();
        payload.push(b'\n');
        let _ = stdin.write_all(&payload).await;
        let _ = stdin.shutdown().await;
        drop(stdin);
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("RDP 引擎没有输出通道"))?;
    let mut lines = BufReader::new(stdout).lines();
    let first = tokio::time::timeout(START_TIMEOUT, lines.next_line()).await;
    let line = match first {
        Err(_) => {
            let _ = child.start_kill();
            bail!("RDP 引擎启动超时（{} 秒）", START_TIMEOUT.as_secs());
        }
        Ok(Err(e)) => {
            let _ = child.start_kill();
            return Err(e).context("读取 RDP 引擎启动信息失败");
        }
        Ok(Ok(None)) => {
            let status = child.wait().await.ok();
            bail!(
                "RDP 引擎启动后立即退出了{}，请查看日志",
                status
                    .map(|s| format!("（{s}）"))
                    .unwrap_or_default()
            );
        }
        Ok(Ok(Some(line))) => line,
    };

    let startup: Startup = serde_json::from_str(&line)
        .with_context(|| format!("RDP 引擎返回了无法识别的启动信息：{line}"))?;

    // 启动行之后 stdout 不会再有输出，但仍然读掉，避免管道异常
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            eprintln!("[rdp] {line}");
        }
    });

    Ok(RdpSession {
        ws_port: startup.port,
        token: startup.token,
        child,
    })
}

/// `DOMAIN\user` → ("DOMAIN", "user")；没有域名时原样返回。
fn split_user(raw: &str) -> (Option<String>, String) {
    match raw.split_once('\\') {
        Some((domain, account)) if !domain.trim().is_empty() => {
            (Some(domain.trim().to_string()), account.trim().to_string())
        }
        Some((_, account)) => (None, account.trim().to_string()),
        None => (None, raw.trim().to_string()),
    }
}

/// 找到 sidecar 可执行文件。打包后它和主程序同目录；开发时在
/// `src-tauri/rdp-helper/target/{debug,release}` 下。
fn helper_path() -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "acshell-rdp.exe"
    } else {
        "acshell-rdp"
    };

    // 发布包只信任安装目录内的 sidecar
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 安装包：macOS 在 Contents/MacOS，Windows / Linux 在可执行文件旁边
            if let Some(found) = find_in_dir(dir) {
                return Some(found);
            }
            // macOS 若作为 resource 打包
            if let Some(found) = find_in_dir(&dir.join("..").join("Resources")) {
                return Some(found);
            }
        }
    }

    // 开发调试：环境变量与源码目录回退仅在 debug 构建启用
    #[cfg(debug_assertions)]
    {
        if let Some(path) = std::env::var_os("ACSHELL_RDP_HELPER") {
            let path = PathBuf::from(path);
            if path.is_file() {
                return Some(path);
            }
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                // 开发：target/debug/acshell → src-tauri/rdp-helper/target/debug/acshell-rdp
                for profile in ["debug", "release"] {
                    candidates.push(
                        dir.join("../../rdp-helper/target")
                            .join(profile)
                            .join(name),
                    );
                }
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            for rel in [
                "rdp-helper/target/debug",
                "rdp-helper/target/release",
                "src-tauri/rdp-helper/target/debug",
                "src-tauri/rdp-helper/target/release",
            ] {
                candidates.push(cwd.join(rel).join(name));
            }
        }
        return candidates.into_iter().find(|p| p.is_file());
    }

    #[cfg(not(debug_assertions))]
    {
        None
    }
}

/// 在同目录里找 sidecar。兼容 Tauri 打包后去掉目标三元组后缀（`acshell-rdp`）
/// 与保留后缀（`acshell-rdp-aarch64-apple-darwin`）两种情况。
fn find_in_dir(dir: &std::path::Path) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "acshell-rdp.exe"
    } else {
        "acshell-rdp"
    };
    let exact = dir.join(name);
    if exact.is_file() {
        return Some(exact);
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(fname) = file_name.to_str() else {
            continue;
        };
        let suffix_ok = if cfg!(windows) {
            fname.starts_with("acshell-rdp-") && fname.ends_with(".exe")
        } else {
            fname.starts_with("acshell-rdp-") && !fname.ends_with(".exe")
        };
        if suffix_ok {
            let path = entry.path();
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_domain_user() {
        assert_eq!(
            split_user("CORP\\alice"),
            (Some("CORP".into()), "alice".into())
        );
        assert_eq!(split_user("alice"), (None, "alice".into()));
        assert_eq!(split_user("\\alice"), (None, "alice".into()));
    }
}
