//! VNC 中继：本机 WebSocket ↔ TCP，给前端 noVNC 用。
//!
//! 浏览器里的 noVNC 只能通过 WebSocket 说话，而 VNC 服务器监听的是裸 TCP。
//! 这里在 `127.0.0.1` 的临时端口上做协议转换，只监听回环地址：
//! 每个 WebSocket 连接对应一条到 VNC 服务器的 TCP 连接，数据原样搬运。

use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse, Request, Response,
};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

const DIAL_TIMEOUT: Duration = Duration::from_secs(8);
/// VNC 的一帧画面可能很大（4K 原始像素约 33 MiB），放宽 WebSocket 单帧上限
const MAX_WS_FRAME: usize = 128 << 20;

/// 一个正在运行的 VNC 中继。Drop 或 [`VncRelay::shutdown`] 都会停止监听。
#[derive(Debug)]
pub struct VncRelay {
    /// 给前端连接的本地端口（127.0.0.1）
    pub port: u16,
    /// 每次启动生成的访问令牌；前端连接 `ws://127.0.0.1:<port>/ws/<token>`
    pub token: String,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl VncRelay {
    pub fn shutdown(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        self.task.abort();
    }
}

impl Drop for VncRelay {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

/// 拨号到 VNC 服务器，并在本机回环地址上开启 WebSocket 中继。
///
/// 先建立第一条 TCP 连接再返回，这样地址写错、端口不通时会立刻报错，
/// 而不是等前端连上 WebSocket 后才看到一个没有原因的断开。
pub async fn start(host: &str, port: u16) -> Result<VncRelay> {
    let first = timeout_connect(host, port)
        .await
        .with_context(|| format!("无法连接 VNC 服务 {host}:{port}，请检查地址、端口和网络"))?;

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .context("无法在本机回环地址上创建 VNC 中继")?;
    let bound = listener.local_addr()?.port();
    let host = host.to_string();
    let token = uuid::Uuid::new_v4().simple().to_string();
    let task_token = token.clone();
    let (tx, mut rx) = tokio::sync::oneshot::channel();

    let task = tokio::spawn(async move {
        let mut conns: JoinSet<()> = JoinSet::new();
        let first = std::sync::Arc::new(tokio::sync::Mutex::new(Some(first)));
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    match accepted {
                        Ok((client, _)) => {
                            let host = host.clone();
                            let token = task_token.clone();
                            let server = first.clone();
                            conns.spawn(async move {
                                if let Err(e) = bridge(client, &host, port, server, &token).await {
                                    eprintln!("[vnc] 中继连接结束：{e:#}");
                                }
                            });
                        }
                        Err(e) => {
                            eprintln!("[vnc] 接受本机 WebSocket 失败：{e}");
                            break;
                        }
                    }
                }
                Some(_) = conns.join_next(), if !conns.is_empty() => {}
            }
        }
        conns.abort_all();
    });

    Ok(VncRelay {
        port: bound,
        token,
        stop: Some(tx),
        task,
    })
}

async fn timeout_connect(host: &str, port: u16) -> Result<TcpStream> {
    let stream = tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| anyhow!("连接超时（{} 秒）", DIAL_TIMEOUT.as_secs()))??;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

async fn bridge(
    client: TcpStream,
    host: &str,
    port: u16,
    server: std::sync::Arc<tokio::sync::Mutex<Option<TcpStream>>>,
    token: &str,
) -> Result<()> {
    let _ = client.set_nodelay(true);
    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(MAX_WS_FRAME);
    config.max_frame_size = Some(MAX_WS_FRAME);
    let expected = format!("/ws/{token}");
    let ws = tokio_tungstenite::accept_hdr_async_with_config(
        client,
        move |req: &Request, resp: Response| {
            if req.uri().path() == expected {
                Ok(resp)
            } else {
                let mut denial = ErrorResponse::new(Some("forbidden".to_string()));
                *denial.status_mut() = StatusCode::FORBIDDEN;
                Err(denial)
            }
        },
        Some(config),
    )
    .await
    .context("WebSocket 握手失败")?;

    // 仅在 WebSocket token 校验通过后取用预连接，避免未授权连接消耗首条预连接
    let preconnected = server.lock().await.take();
    let tcp = match preconnected {
        Some(tcp) => tcp,
        None => timeout_connect(host, port)
            .await
            .with_context(|| format!("无法连接 VNC 服务 {host}:{port}"))?,
    };
    let _ = tcp.set_nodelay(true);

    let (mut ws_tx, mut ws_rx) = ws.split();
    let (mut tcp_rx, mut tcp_tx) = tcp.into_split();
    let mut buf = vec![0u8; 64 * 1024];

    loop {
        tokio::select! {
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => tcp_tx.write_all(&data).await?,
                    Some(Ok(Message::Text(text))) => tcp_tx.write_all(text.as_bytes()).await?,
                    Some(Ok(Message::Ping(payload))) => {
                        ws_tx.send(Message::Pong(payload)).await?;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e).context("WebSocket 读取失败"),
                }
            }
            read = tcp_rx.read(&mut buf) => {
                let n = read.context("读取 VNC 服务器失败")?;
                if n == 0 {
                    break;
                }
                ws_tx
                    .send(Message::binary(buf[..n].to_vec()))
                    .await
                    .context("发送到 WebSocket 失败")?;
            }
        }
    }

    let _ = tcp_tx.shutdown().await;
    let _ = ws_tx.send(Message::Close(None)).await;
    Ok(())
}
