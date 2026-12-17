//! 假 RDP 桌面：没有 Windows 主机时用来联调前端（画面、输入、缩放、重连）。
//!
//! 用法：`acshell-rdp --mock`，主程序或 mock.html 通过 WebSocket 连接即可。

use std::time::Duration;

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

use crate::protocol::{self, FrameDiff};
use crate::session::Ws;
use crate::{size_message, status_message};

const W: u16 = 1280;
const H: u16 = 800;

pub async fn run(ws: Ws) -> Result<()> {
    let (mut tx, mut rx) = ws.split();

    let base = paint_desktop();
    let mut fb = base.clone();
    let mut diff = FrameDiff::new();
    let mut mouse = (W / 2, H / 2);
    let mut block = (W / 3, H / 3);

    tx.send(size_message(W, H)).await?;
    tx.send(status_message("open", None)).await?;
    for rect in diff.diff(&fb, W, H) {
        tx.send(Message::binary(protocol::encode_image(rect, &fb, W)))
            .await?;
    }

    let mut tick = tokio::time::interval(Duration::from_millis(120));
    loop {
        tokio::select! {
            _ = tick.tick() => {
                // 每帧从静态桌面重建，保证鼠标/方块移走后能擦干净
                fb.copy_from_slice(&base);
                block.0 = (block.0 + 24) % (W - 160);
                block.1 = 120 + ((block.1 as i32 - 120 + 12) % (i32::from(H) - 320).max(1)) as u16;
                paint_block(&mut fb, block.0, block.1);
                paint_cursor(&mut fb, mouse.0, mouse.1);
                for rect in diff.diff(&fb, W, H) {
                    tx.send(Message::binary(protocol::encode_image(rect, &fb, W)))
                        .await.context("发送画面失败")?;
                }
            }
            msg = rx.next() => {
                match msg {
                    Some(Ok(Message::Binary(data))) => {
                        match protocol::parse_input(&data) {
                            Some(protocol::Input::Move { x, y }) => mouse = (x.min(W - 1), y.min(H - 1)),
                            Some(protocol::Input::Button { x, y, pressed, .. }) => {
                                mouse = (x.min(W - 1), y.min(H - 1));
                                if pressed {
                                    eprintln!("[mock] 鼠标点击 {},{}", mouse.0, mouse.1);
                                }
                            }
                            Some(protocol::Input::CtrlAltDel) => eprintln!("[mock] Ctrl+Alt+Del"),
                            Some(protocol::Input::Resize { width, height }) => {
                                eprintln!("[mock] 请求调整到 {width}x{height}（模拟桌面固定 {W}x{H}）");
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e).context("WebSocket 读取失败"),
                }
            }
        }
    }
    Ok(())
}

fn paint_desktop() -> Vec<u32> {
    let mut fb = vec![0u32; usize::from(W) * usize::from(H)];
    for y in 0..H {
        for x in 0..W {
            let t = u32::from(y) * 100 / u32::from(H);
            let color = if y < 40 {
                0x0016_1b22 // 顶部条
            } else if y > H - 56 {
                0x0010_141a // 任务栏
            } else {
                let r = 8 + t;
                let g = 12 + t / 2;
                let b = 18 + t / 3;
                (r << 16) | (g << 8) | b
            };
            fb[usize::from(y) * usize::from(W) + usize::from(x)] = color;
        }
    }
    // 两个“窗口”和一条任务栏高亮
    fill(&mut fb, 120, 140, 520, 340, 0x001c_232c);
    fill(&mut fb, 160, 170, 440, 60, 0x0023_2b36);
    fill(&mut fb, 700, 220, 440, 300, 0x001b_222a);
    fill(&mut fb, 180, H - 44, 120, 28, 0x0024_8f6e);
    for i in 0..4 {
        fill(&mut fb, 120 + i * 60, 170, 18, 18, [0x00e0_6c75, 0x00e5_b567, 0x0062_c48a, 0x0062_9fe0][i as usize]);
    }
    fb
}

fn fill(fb: &mut [u32], x: u16, y: u16, w: u16, h: u16, color: u32) {
    for row in y..(y + h).min(H) {
        let start = usize::from(row) * usize::from(W);
        for col in x..(x + w).min(W) {
            fb[start + usize::from(col)] = color;
        }
    }
}

fn paint_block(fb: &mut [u32], x: u16, y: u16) {
    fill(fb, x, y, 140, 90, 0x0038_6fd0);
    fill(fb, x + 12, y + 12, 116, 26, 0x009a_c4ff);
    fill(fb, x + 12, y + 50, 82, 10, 0x00b8_d8ff);
    fill(fb, x + 12, y + 66, 60, 10, 0x00b8_d8ff);
}

fn paint_cursor(fb: &mut [u32], x: u16, y: u16) {
    fill(fb, x.saturating_sub(8), y, 17, 1, 0x00ff_5f56);
    fill(fb, x, y.saturating_sub(8), 1, 17, 0x00ff_5f56);
}
