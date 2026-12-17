//! 真正连 RDP 服务端的会话循环。

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use ironrdp::client::config::{ConfigBuilder, Destination};
use ironrdp::client::rdp::{RdpClient, RdpInputEvent, RdpOutputEvent};
use ironrdp::pdu::rdp::capability_sets::MajorPlatformType;
use ironrdp_input::Database;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::protocol::{self, FrameDiff};
use crate::{size_message, status_message, Args};

pub type Ws = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

pub async fn run(ws: Ws, args: &Args) -> Result<()> {
    let config = build_config(args)?;
    let (out_tx, mut out_rx) = mpsc::channel(1);
    let client = RdpClient::new(config, out_tx);
    let input = client.input_sender();
    // IronRDP 的连接 future 不是 Send，不能丢进 spawn；和事件循环放在同一个任务里跑
    let run = client.run();
    tokio::pin!(run);
    let mut run_done = false;

    let (mut tx, mut rx) = ws.split();
    let mut db = Database::new();
    let mut diff = FrameDiff::new();
    let mut ready = false;
    let mut last_size: Option<(u16, u16)> = None;

    let result = loop {
        tokio::select! {
            // 连接 future 结束后不要立刻退出：它可能刚把 ConnectionFailure 放进通道，
            // 先把队列里的事件处理完，等 out_rx 返回 None 再收尾
            _ = &mut run, if !run_done => {
                run_done = true;
            }
            event = out_rx.recv() => {
                let Some(event) = event else { break Ok(()) };
                match event {
                    RdpOutputEvent::Image { buffer, width, height } => {
                        let (w, h) = (width.get(), height.get());
                        // 桌面被远端或本端 Resize 改变后要重新通知前端，否则画布尺寸对不上
                        if last_size != Some((w, h)) {
                            last_size = Some((w, h));
                            tx.send(size_message(w, h)).await.context("发送桌面尺寸失败")?;
                        }
                        if !ready {
                            ready = true;
                            tx.send(status_message("open", None)).await.context("发送状态失败")?;
                        }
                        for rect in diff.diff(&buffer, w, h) {
                            let msg = protocol::encode_image(rect, &buffer, w);
                            tx.send(Message::binary(msg)).await.context("发送画面失败")?;
                        }
                    }
                    RdpOutputEvent::PointerHidden | RdpOutputEvent::PointerDefault => {}
                    RdpOutputEvent::PointerPosition { .. } | RdpOutputEvent::PointerBitmap(_) => {}
                    RdpOutputEvent::ConnectionFailure(err) => {
                        let message = describe_error(&err, &args.host, args.port);
                        let _ = tx.send(status_message("error", Some(&message))).await;
                        break Ok(());
                    }
                    RdpOutputEvent::Terminated(Ok(reason)) => {
                        let message = format!("RDP 会话已结束（{reason:?}）");
                        let _ = tx.send(status_message("closed", Some(&message))).await;
                        break Ok(());
                    }
                    RdpOutputEvent::Terminated(Err(err)) => {
                        let message = format!("RDP 会话中断：{err}");
                        let _ = tx.send(status_message("error", Some(&message))).await;
                        break Ok(());
                    }
                }
            }
            msg = rx.next() => {
                match msg {
                    Some(Ok(Message::Binary(data))) => {
                        if let Err(e) = apply_input(&data, &mut db, &input).await {
                            break Err(e);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break Ok(()),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break Err(e).context("WebSocket 读取失败"),
                }
            }
        }
    };

    let _ = input.send(RdpInputEvent::Close);
    let _ = tx.close().await;
    result
}

async fn apply_input(
    data: &[u8],
    db: &mut Database,
    input: &mpsc::UnboundedSender<RdpInputEvent>,
) -> Result<()> {
    let Some(parsed) = protocol::parse_input(data) else {
        return Ok(());
    };

    match parsed {
        protocol::Input::Resize { width, height } => {
            // scale_factor 用 100 表示 100%，服务端会按物理像素处理
            let _ = input.send(RdpInputEvent::Resize {
                width,
                height,
                scale_factor: 100,
                physical_size: None,
            });
        }
        protocol::Input::ReleaseAll => {
            let events = db.release_all();
            if !events.is_empty() {
                let _ = input.send(RdpInputEvent::FastPath(events));
            }
        }
        protocol::Input::CtrlAltDel => {
            use ironrdp_input::{Operation, Scancode};
            let ctrl = Scancode::from_u16(0x1D);
            let alt = Scancode::from_u16(0x38);
            let del = Scancode::from_u16(0xE053);
            let events = db.apply([
                Operation::KeyPressed(ctrl),
                Operation::KeyPressed(alt),
                Operation::KeyPressed(del),
                Operation::KeyReleased(del),
                Operation::KeyReleased(alt),
                Operation::KeyReleased(ctrl),
            ]);
            let _ = input.send(RdpInputEvent::FastPath(events));
        }
        protocol::Input::Text(text) => {
            // 输入法上屏 / 粘贴：按 Unicode 键逐字发给远端，绕开远端键盘布局
            use ironrdp_input::Operation;
            let mut ops = Vec::with_capacity(text.chars().count() * 2);
            for ch in text.chars() {
                if ch.is_control() {
                    continue;
                }
                ops.push(Operation::UnicodeKeyPressed(ch));
                ops.push(Operation::UnicodeKeyReleased(ch));
            }
            if !ops.is_empty() {
                let events = db.apply(ops);
                if !events.is_empty() {
                    let _ = input.send(RdpInputEvent::FastPath(events));
                }
            }
        }
        other => {
            if let Some(ops) = protocol::operations(other) {
                let events = db.apply(ops);
                if !events.is_empty() {
                    let _ = input.send(RdpInputEvent::FastPath(events));
                }
            }
        }
    }
    Ok(())
}

fn describe_error(err: &ironrdp::connector::ConnectorError, host: &str, port: u16) -> String {
    use ironrdp::connector::ConnectorErrorKind;

    // ConnectorError 的 Display 只有 "[上下文] 错误类型"，真正的底层原因在 source 链里
    let mut chain: Vec<String> = Vec::new();
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = cur {
        let text = e.to_string();
        if !text.is_empty() && chain.last() != Some(&text) {
            chain.push(text);
        }
        cur = e.source();
    }
    let detail = chain.join("：");
    let raw = err.to_string();

    match err.kind() {
        ConnectorErrorKind::AccessDenied => {
            "RDP 登录失败：用户名或密码错误，或该账号没有远程登录权限，请点击重试重新输入".to_string()
        }
        ConnectorErrorKind::Credssp(_) => {
            format!("RDP 认证失败：{detail}。请检查用户名、密码和域是否正确")
        }
        ConnectorErrorKind::Custom if raw.contains("TCP connect") => format!(
            "无法连接 {host}:{port}，请检查地址、端口、防火墙以及远程桌面是否已开启"
        ),
        _ => format!("连接 RDP 服务器 {host}:{port} 失败：{detail}"),
    }
}

fn build_config(args: &Args) -> Result<ironrdp::client::config::Config> {
    let mut builder = ConfigBuilder::new()
        .with_destination(Destination::new(format!("{}:{}", args.host, args.port))?)
        .with_username(&args.user)
        .with_password(&args.password)
        .with_client_build(22621)
        .with_client_dir("C:\\Windows\\system32")
        .with_client_name("AcShell")
        .with_platform(MajorPlatformType::WINDOWS)
        .with_desktop_width(args.width)
        .with_desktop_height(args.height)
        .with_autologon(true);

    if let Some(domain) = &args.domain {
        builder = builder.with_domain(domain);
    }

    builder.build().context("RDP 连接参数不完整")
}
