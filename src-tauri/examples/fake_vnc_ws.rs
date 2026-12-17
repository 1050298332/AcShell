//! 开发期用的假 VNC 服务器（WebSocket + RFB 3.8）。
//!
//! 只用于 UI 预览和联调：接受任意 VNC 密码（安全类型 2），
//! 回复一张 1280x800 的模拟桌面。正式打包不会包含 example。
//!
//! 用法：`cargo run --example fake_vnc_ws -- 5999`
//! 然后让 mock 页面（或前端）连接 `ws://127.0.0.1:5999`。

use std::time::Duration;

use anyhow::{bail, Context, Result};
use futures_util::stream::SplitStream;
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const W: usize = 1280;
const H: usize = 800;

struct Reader {
    stream: SplitStream<WebSocketStream<TcpStream>>,
    buf: Vec<u8>,
    pos: usize,
}

impl Reader {
    fn new(stream: SplitStream<WebSocketStream<TcpStream>>) -> Self {
        Self {
            stream,
            buf: Vec::new(),
            pos: 0,
        }
    }

    async fn read_exact(&mut self, n: usize) -> Result<Vec<u8>> {
        while self.buf.len() - self.pos < n {
            match self.stream.next().await {
                Some(Ok(Message::Binary(data))) => self.buf.extend_from_slice(&data),
                Some(Ok(Message::Text(text))) => self.buf.extend_from_slice(text.as_bytes()),
                Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None => bail!("客户端已关闭连接"),
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(e).context("WebSocket 读取失败"),
            }
        }
        let out = self.buf[self.pos..self.pos + n].to_vec();
        self.pos += n;
        if self.pos > 64 * 1024 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
        Ok(out)
    }

    async fn u8(&mut self) -> Result<u8> {
        Ok(self.read_exact(1).await?[0])
    }

    async fn u16(&mut self) -> Result<u16> {
        let b = self.read_exact(2).await?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    async fn u32(&mut self) -> Result<u32> {
        let b = self.read_exact(4).await?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
}

fn put_px(frame: &mut [u8], x: usize, y: usize, r: u8, g: u8, b: u8) {
    if x >= W || y >= H {
        return;
    }
    let i = (y * W + x) * 4;
    frame[i] = r;
    frame[i + 1] = g;
    frame[i + 2] = b;
    frame[i + 3] = 0;
}

fn fill(frame: &mut [u8], x0: usize, y0: usize, w: usize, h: usize, r: u8, g: u8, b: u8) {
    for y in y0..(y0 + h).min(H) {
        for x in x0..(x0 + w).min(W) {
            put_px(frame, x, y, r, g, b);
        }
    }
}

fn border(frame: &mut [u8], x0: usize, y0: usize, w: usize, h: usize, r: u8, g: u8, b: u8) {
    for x in x0..(x0 + w).min(W) {
        put_px(frame, x, y0, r, g, b);
        put_px(frame, x, (y0 + h - 1).min(H - 1), r, g, b);
    }
    for y in y0..(y0 + h).min(H) {
        put_px(frame, x0, y, r, g, b);
        put_px(frame, (x0 + w - 1).min(W - 1), y, r, g, b);
    }
}

/// 画一张简单的“远程桌面”：渐变壁纸 + 顶栏 + 一个带假代码的窗口
fn render() -> Vec<u8> {
    let mut frame = vec![0u8; W * H * 4];

    for y in 0..H {
        let t = y as f32 / H as f32;
        let r = (12.0 + 10.0 * t) as u8;
        let g = (24.0 + 34.0 * t) as u8;
        let b = (34.0 + 30.0 * t) as u8;
        fill(&mut frame, 0, y, W, 1, r, g, b);
    }

    // 顶部菜单栏
    fill(&mut frame, 0, 0, W, 30, 14, 20, 28);
    fill(&mut frame, 14, 11, 10, 10, 94, 234, 196);
    fill(&mut frame, 340, 13, 26, 4, 150, 170, 190);
    fill(&mut frame, 382, 13, 20, 4, 110, 130, 152);
    fill(&mut frame, 418, 13, 32, 4, 110, 130, 152);
    fill(&mut frame, W - 120, 12, 8, 8, 255, 180, 84);

    // 窗口阴影
    fill(&mut frame, 176, 132, 944, 580, 4, 8, 12);
    // 窗口本体与标题栏
    fill(&mut frame, 160, 116, 960, 580, 22, 30, 42);
    fill(&mut frame, 160, 116, 960, 34, 31, 43, 60);
    for (i, (r, g, b)) in [(255, 107, 107), (255, 180, 84), (127, 224, 140)]
        .iter()
        .enumerate()
    {
        for y in 0..10 {
            for x in 0..10 {
                put_px(&mut frame, 178 + i * 18 + x, 128 + y, *r, *g, *b);
            }
        }
    }
    fill(&mut frame, 410, 131, 180, 4, 100, 120, 145);

    // 侧栏
    fill(&mut frame, 160, 150, 180, 546, 17, 24, 34);
    for i in 0..7 {
        let y = 176 + i * 34;
        fill(&mut frame, 180, y, 8, 8, 94, 234, 196);
        fill(&mut frame, 198, y + 2, 90 - (i as usize % 3) * 12, 4, 92, 108, 128);
    }

    // 假代码行
    let colors: [(u8, u8, u8); 5] = [
        (199, 146, 234),
        (90, 169, 255),
        (127, 224, 140),
        (255, 180, 84),
        (120, 140, 165),
    ];
    for i in 0..14 {
        let y = 176 + i * 32;
        let indent = (i % 4) * 18;
        fill(&mut frame, 372 + indent, y + 4, 26, 4, 84, 100, 120);
        let mut x = 412 + indent;
        for j in 0..(3 + i % 4) {
            let w = 46 + ((i * 7 + j * 13) % 90);
            let (r, g, b) = colors[(i + j) % colors.len()];
            fill(&mut frame, x, y + 2, w, 7, r, g, b);
            x += w + 12;
            if x > 1050 {
                break;
            }
        }
    }

    // 模拟终端窗口（右下角）
    fill(&mut frame, 700, 470, 390, 196, 8, 11, 16);
    border(&mut frame, 700, 470, 390, 196, 46, 60, 78);
    fill(&mut frame, 700, 470, 390, 24, 22, 30, 42);
    for i in 0..5 {
        let y = 508 + i * 26;
        fill(&mut frame, 718, y, 22, 5, 94, 234, 196);
        fill(&mut frame, 748, y, 160 + (i * 31) % 130, 5, 170, 186, 205);
    }
    fill(&mut frame, 718, 640, 10, 14, 94, 234, 196);
    fill(&mut frame, 732, 640, 10, 14, 24, 32, 44);
    fill(&mut frame, 746, 640, 10, 14, 94, 234, 196);

    // 鼠标指针
    for i in 0..14 {
        for j in 0..8 {
            if j <= (14 - i) / 2 {
                put_px(&mut frame, 620 + i, 380 + j, 240, 246, 255);
            }
        }
    }

    frame
}

async fn handshake(tx: &mut futures_util::stream::SplitSink<WebSocketStream<TcpStream>, Message>, rx: &mut Reader) -> Result<()> {
    tx.send(Message::binary(b"RFB 003.008\n".to_vec())).await?;
    let version = rx.read_exact(12).await?;
    if !version.starts_with(b"RFB 003.") {
        bail!("客户端版本异常: {:?}", String::from_utf8_lossy(&version));
    }
    eprintln!("[fake-vnc] 客户端版本 {:?}", String::from_utf8_lossy(&version));

    // 只提供 VNC 认证（类型 2），方便联调凭据输入框
    tx.send(Message::binary(vec![1, 2])).await?;
    let chosen = rx.u8().await?;
    if chosen != 2 {
        bail!("客户端选择了不支持的安全类型 {chosen}");
    }
    eprintln!("[fake-vnc] 安全类型 {chosen}，发送 challenge");
    tx.send(Message::binary((0u8..16).collect::<Vec<_>>()))
        .await?;
    let _response = rx.read_exact(16).await?; // 任意密码都接受
    eprintln!("[fake-vnc] 收到认证响应，返回成功");
    tx.send(Message::binary(vec![0, 0, 0, 0])).await?;

    let shared = rx.u8().await?;
    eprintln!("[fake-vnc] ClientInit shared={shared}，发送 ServerInit");

    let name = b"AcShell Demo VNC";
    let mut init = Vec::with_capacity(24 + name.len());
    init.extend_from_slice(&(W as u16).to_be_bytes());
    init.extend_from_slice(&(H as u16).to_be_bytes());
    // 32bpp / 24 depth / 小端 / true-color / RGB max 255 / shift 0,8,16 / 3 字节 padding
    init.extend_from_slice(&[32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0]);
    init.extend_from_slice(&(name.len() as u32).to_be_bytes());
    init.extend_from_slice(name);
    let init_len = init.len();
    tx.send(Message::binary(init)).await?;
    eprintln!("[fake-vnc] 握手完成（ServerInit {init_len} 字节）");
    Ok(())
}

async fn serve(stream: TcpStream) -> Result<()> {
    eprintln!("[fake-vnc] 收到 TCP 连接");
    let ws = tokio_tungstenite::accept_async(stream)
        .await
        .context("WebSocket 握手失败")?;
    eprintln!("[fake-vnc] WebSocket 握手完成");
    let (mut tx, rx) = ws.split();
    let mut rx = Reader::new(rx);
    handshake(&mut tx, &mut rx).await?;

    let frame = render();
    let mut update = Vec::with_capacity(16 + frame.len());
    update.extend_from_slice(&[0, 0, 0, 1]); // FramebufferUpdate, 1 个矩形
    update.extend_from_slice(&0u16.to_be_bytes());
    update.extend_from_slice(&0u16.to_be_bytes());
    update.extend_from_slice(&(W as u16).to_be_bytes());
    update.extend_from_slice(&(H as u16).to_be_bytes());
    update.extend_from_slice(&0i32.to_be_bytes()); // Raw
    update.extend_from_slice(&frame);

    loop {
        let msg_type = match tokio::time::timeout(Duration::from_secs(3600), rx.u8()).await {
            Err(_) => bail!("空闲超时"),
            Ok(Ok(t)) => t,
            Ok(Err(e)) => return Err(e),
        };
        match msg_type {
            0 => {
                let _ = rx.read_exact(19).await?;
            }
            2 => {
                let _pad = rx.u8().await?;
                let count = rx.u16().await? as usize;
                let _ = rx.read_exact(count * 4).await?;
            }
            3 => {
                let _ = rx.read_exact(9).await?;
                tx.send(Message::binary(update.clone())).await?;
            }
            4 => {
                let _ = rx.read_exact(7).await?;
            }
            5 => {
                let _ = rx.read_exact(5).await?;
            }
            6 => {
                let _ = rx.read_exact(3).await?;
                let len = rx.u32().await? as usize;
                let _ = rx.read_exact(len).await?;
            }
            other => bail!("未知客户端消息类型 {other}"),
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let port = std::env::args()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(5999);
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    println!("假 VNC 服务器已启动：ws://127.0.0.1:{port}");
    loop {
        let (stream, _) = listener.accept().await?;
        tokio::spawn(async move {
            if let Err(e) = serve(stream).await {
                eprintln!("[fake-vnc] {e:#}");
            }
        });
    }
}
