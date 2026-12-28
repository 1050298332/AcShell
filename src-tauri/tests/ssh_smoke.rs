//! 端到端 SSH 冒烟测试：连接、认证、shell、SFTP、端口转发。
//!
//! 需要一个可连接的测试服务器，通过环境变量提供：
//!   ACSHELL_TEST_HOST / ACSHELL_TEST_PORT / ACSHELL_TEST_USER / ACSHELL_TEST_KEY
//! 未设置时跳过（cargo test 仍然为绿）。
//!
//! 本地自测可以这样起一个临时 sshd：
//!   ssh-keygen -t ed25519 -N '' -f /tmp/acshell_test/host_ed25519
//!   sshd -D -f /tmp/acshell_test/sshd_config -p 2222

use std::sync::{Arc, Mutex};
use std::time::Duration;

use acshell_lib::forward::{self, RemoteTable};
use acshell_lib::model::Session;
use acshell_lib::{sftp, ssh};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct TestTarget {
    session: Session,
}

fn target() -> Option<TestTarget> {
    let host = std::env::var("ACSHELL_TEST_HOST").ok()?;
    let port: u16 = std::env::var("ACSHELL_TEST_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(22);
    let user = std::env::var("ACSHELL_TEST_USER").unwrap_or_else(|_| "root".into());
    let key_path = std::env::var("ACSHELL_TEST_KEY").expect("需要 ACSHELL_TEST_KEY");
    Some(TestTarget {
        session: Session {
            id: "smoke".into(),
            name: "smoke".into(),
            kind: "ssh".into(),
            host,
            port,
            user,
            auth: "key".into(),
            key_path,
            ..Default::default()
        },
    })
}

async fn connect(
    t: &TestTarget,
) -> (ssh::ClientHandle, RemoteTable) {
    let table: RemoteTable = Arc::new(Mutex::new(Vec::new()));
    let (handle, fingerprint) =
        ssh::connect(&t.session, None, None, None, None, table.clone(), None)
            .await
            .expect("SSH 连接失败");
    assert!(fingerprint.starts_with("SHA256:"), "指纹格式异常: {fingerprint}");
    (Arc::new(handle), table)
}

/// 读一小段数据，够看到 SSH banner 即可。
async fn read_banner(stream: &mut tokio::net::TcpStream) -> String {
    let mut buf = vec![0u8; 64];
    let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
        .await
        .expect("读超时")
        .expect("读取失败");
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

#[tokio::test]
async fn ssh_connect_shell_and_sftp() {
    let Some(t) = target() else {
        eprintln!("跳过：未设置 ACSHELL_TEST_HOST");
        return;
    };
    let (handle, _table) = connect(&t).await;

    let _channel = ssh::open_shell(&handle, 80, 24, None)
        .await
        .expect("打开 shell 失败");

    let sftp = ssh::open_sftp(&handle).await.expect("SFTP 子系统不可用");
    let home = sftp::home(&sftp).await;
    let dir = home.unwrap_or_else(|| ".".into());
    let entries = sftp::list(&sftp, &dir).await.expect("列目录失败");
    println!("home={dir} entries={}", entries.len());
    assert!(!entries.is_empty(), "home 目录为空，可能不对");
}

#[tokio::test]
async fn local_forward_reaches_target() {
    let Some(t) = target() else {
        eprintln!("跳过：未设置 ACSHELL_TEST_HOST");
        return;
    };
    let (handle, table) = connect(&t).await;

    // 用 sshd 自己当目标：转发到 127.0.0.1:<ssh 端口> 后应能读到 SSH banner
    let (bound, task) = forward::start_local(
        handle.clone(),
        "127.0.0.1",
        0,
        t.session.host.clone(),
        t.session.port,
    )
    .await
    .expect("启动本地转发失败");
    assert!(bound > 0, "应分配到实际端口");

    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", bound))
        .await
        .expect("连不上转发端口");
    let banner = read_banner(&mut stream).await;
    assert!(banner.starts_with("SSH-"), "转发没拿到 banner：{banner:?}");

    // 停止后端口应关闭
    task.abort();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", bound)).await.is_err(),
        "转发停止后端口仍然可连"
    );
    drop(table);
}

#[tokio::test]
async fn dynamic_forward_speaks_socks5() {
    let Some(t) = target() else {
        eprintln!("跳过：未设置 ACSHELL_TEST_HOST");
        return;
    };
    let (handle, _table) = connect(&t).await;

    let (bound, task) = forward::start_dynamic(handle.clone(), "127.0.0.1", 0)
        .await
        .expect("启动 SOCKS5 失败");

    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", bound))
        .await
        .expect("连不上 SOCKS5 端口");
    // 问候：VER=5, NMETHODS=1, METHOD=0(无认证)
    stream.write_all(&[5, 1, 0]).await.unwrap();
    let mut reply = [0u8; 2];
    stream.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, [5, 0], "SOCKS5 握手失败");

    // CONNECT 127.0.0.1:<ssh 端口>
    let port = t.session.port.to_be_bytes();
    let mut req = vec![5, 1, 0, 1, 127, 0, 0, 1];
    req.extend_from_slice(&port);
    stream.write_all(&req).await.unwrap();

    let mut head = [0u8; 10];
    stream.read_exact(&mut head).await.unwrap();
    assert_eq!(head[0], 5);
    assert_eq!(head[1], 0, "SOCKS5 拒绝 CONNECT: {head:?}");

    let banner = read_banner(&mut stream).await;
    assert!(banner.starts_with("SSH-"), "SOCKS5 没拿到 banner：{banner:?}");
    task.abort();
}

#[tokio::test]
async fn remote_forward_listens_on_server() {
    let Some(t) = target() else {
        eprintln!("跳过：未设置 ACSHELL_TEST_HOST");
        return;
    };
    // 只在测试服务器就是本机时才有意义（否则要跳到服务器上去连）
    if t.session.host != "127.0.0.1" && t.session.host != "localhost" {
        eprintln!("跳过：远程转发测试需要 127.0.0.1 目标");
        return;
    }
    let (handle, table) = connect(&t).await;

    // 先占一个空闲端口再释放给 sshd 监听
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let task = forward::start(
        handle.clone(),
        table.clone(),
        "remote",
        "127.0.0.1",
        port,
        &t.session.host,
        t.session.port,
    )
    .await
    .expect("服务端拒绝远程转发");

    // 服务端监听 → 回到本机 SSH 端口
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("连不上远程转发端口");
    let banner = read_banner(&mut stream).await;
    assert!(banner.starts_with("SSH-"), "远程转发没拿到 banner：{banner:?}");

    forward::stop(&handle, &table, task).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err(),
        "撤销后端口仍然可连"
    );
}
