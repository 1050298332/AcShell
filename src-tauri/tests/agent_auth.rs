//! ssh-agent 认证的端到端验证。
//!
//! 独立成一个测试二进制：它会临时设置 `SSH_AUTH_SOCK`，避免污染其他测试。
//! 只在设置了 ACSHELL_TEST_HOST 时运行。

use std::process::Command;

use acshell_lib::forward::RemoteTable;
use acshell_lib::model::Session;
use acshell_lib::ssh;
use std::sync::{Arc, Mutex};

fn env_target() -> Option<Session> {
    let host = std::env::var("ACSHELL_TEST_HOST").ok()?;
    let port: u16 = std::env::var("ACSHELL_TEST_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(22);
    let user = std::env::var("ACSHELL_TEST_USER").unwrap_or_else(|_| "root".into());
    let key_path = std::env::var("ACSHELL_TEST_KEY").expect("需要 ACSHELL_TEST_KEY");
    Some(Session {
        id: "agent".into(),
        name: "agent".into(),
        kind: "ssh".into(),
        host,
        port,
        user,
        auth: "agent".into(),
        key_path,
        ..Default::default()
    })
}

fn set(name: &str, value: &str) {
    std::env::set_var(name, value);
}

#[tokio::test]
async fn agent_auth_completes() {
    let Some(session) = env_target() else {
        eprintln!("跳过：未设置 ACSHELL_TEST_HOST");
        return;
    };

    // 起一个私有 agent，把测试私钥装进去
    let out = Command::new("ssh-agent")
        .arg("-s")
        .output()
        .expect("无法启动 ssh-agent");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let sock = text
        .split(';')
        .find_map(|part| part.trim().strip_prefix("SSH_AUTH_SOCK="))
        .expect("没有拿到 SSH_AUTH_SOCK")
        .trim()
        .to_string();
    let pid = text
        .split(';')
        .find_map(|part| part.trim().strip_prefix("SSH_AGENT_PID="))
        .unwrap_or("")
        .trim()
        .to_string();

    set("SSH_AUTH_SOCK", &sock);
    let added = Command::new("ssh-add")
        .arg(&session.key_path)
        .status()
        .expect("ssh-add 执行失败");
    assert!(added.success(), "ssh-add 失败");

    let table: RemoteTable = Arc::new(Mutex::new(Vec::new()));
    let result = ssh::connect(&session, None, None, None, None, table, None).await;

    // 无论成败都收掉 agent
    if !pid.is_empty() {
        let _ = Command::new("kill").arg(&pid).status();
    }

    let (handle, fingerprint) = result.expect("agent 认证失败");
    assert!(fingerprint.starts_with("SHA256:"));
    drop(handle);
}
