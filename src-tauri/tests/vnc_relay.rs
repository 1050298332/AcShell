//! VNC 中继的端到端测试：WebSocket ⇄ TCP，不依赖真实 VNC 服务。

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

async fn echo_server() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 16 * 1024];
                loop {
                    let n = match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    if sock.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test]
async fn relay_bridges_websocket_and_tcp() {
    let target = echo_server().await;
    let relay = acshell_lib::vnc::start("127.0.0.1", target).await.unwrap();
    let port = relay.port;

    // 没有正确 token 的连接必须被拒绝
    let denied = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/"))
        .await;
    match denied {
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            assert_eq!(resp.status(), tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN);
        }
        other => panic!("缺少访问令牌时应返回 403，实际为 {other:?}"),
    }

    // token 不匹配同样必须被拒绝
    let wrong = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{port}/ws/wrong-token"
    ))
    .await;
    match wrong {
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            assert_eq!(resp.status(), tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN);
        }
        other => panic!("错误访问令牌时应返回 403，实际为 {other:?}"),
    }

    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{port}/ws/{}",
        relay.token
    ))
    .await
    .expect("携带正确 token 应能连接到本机中继");

    ws.send(Message::binary(b"hello vnc".to_vec()))
        .await
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(reply.into_data().as_ref(), b"hello vnc");

    // 大于 WebSocket 默认单帧上限（16 MiB）以外的普通大块也应完整搬运
    let big = vec![7u8; 1 << 20];
    ws.send(Message::binary(big.clone())).await.unwrap();
    let mut received = Vec::new();
    while received.len() < big.len() {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        received.extend_from_slice(&msg.into_data());
    }
    assert_eq!(received, big);

    let token = relay.token.clone();
    drop(ws);
    relay.shutdown();
    tokio::time::sleep(Duration::from_millis(120)).await;

    let again = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/ws/{token}")).await;
    assert!(again.is_err(), "中继停止后不应再接受连接");
}

#[tokio::test]
async fn start_reports_unreachable_target() {
    // 占一个端口再释放，确保测试期间没有服务在监听
    let probe = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let err = acshell_lib::vnc::start("127.0.0.1", port)
        .await
        .expect_err("连接不存在的 VNC 服务应报错");
    let text = format!("{err:#}");
    assert!(text.contains("VNC 服务"), "错误信息应说明目标：{text}");
}
