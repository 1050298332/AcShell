//! AcShell RDP 引擎：把 IronRDP 的画面/输入包装成 127.0.0.1 上的 WebSocket 服务。
//!
//! 主程序用 sidecar 方式启动本进程，读取 stdout 第一行的 `{port, token}`，
//! 再把 `ws://127.0.0.1:<port>/ws/<token>` 交给前端。密码从 stdin 读入，
//! 不出现在命令行参数里。

mod mock;
mod protocol;
mod session;

use std::io::Write;
use std::process::ExitCode;

use anyhow::{bail, Context, Result};
use tokio::io::AsyncBufReadExt;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::Message;

#[derive(Clone)]
pub struct Args {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub domain: Option<String>,
    pub width: u16,
    pub height: u16,
    pub mock: bool,
    /// 固定监听端口（默认 0 由系统分配）；联调 mock 时用
    pub listen: u16,
    /// 固定访问 token；联调 mock 时用
    pub token: Option<String>,
}

impl Args {
    fn usage() -> &'static str {
        "用法: acshell-rdp --host <地址> --port <端口> --user <用户名> \
         [--domain <域>] [--width <宽>] [--height <高>] [--mock] [--password-stdin] \
         [--listen <本地端口>] [--token <访问令牌>]"
    }
}

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build();
    let runtime = match runtime {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("[rdp] 无法创建运行时: {e}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("[rdp] {e:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<()> {
    let mut args = parse_args()?;
    if !args.mock && args.password.is_empty() {
        // 主程序通过 stdin 传密码，避免出现在进程列表里
        let mut line = String::new();
        tokio::io::BufReader::new(tokio::io::stdin())
            .read_line(&mut line)
            .await
            .context("读取密码失败")?;
        args.password = line.trim_end_matches(['\r', '\n']).to_string();
    }

    let token = args.token.clone().unwrap_or_else(random_token);
    let listener = TcpListener::bind(("127.0.0.1", args.listen))
        .await
        .context("无法在本机回环地址上启动 RDP 引擎")?;
    let port = listener.local_addr()?.port();

    // 主程序只读这一行，之后的日志都走 stderr
    println!("{}", serde_json::json!({ "port": port, "token": token }));
    std::io::stdout().flush().ok();

    let (stream, peer) = listener.accept().await.context("等待前端连接失败")?;
    eprintln!("[rdp] 前端已连接 {peer}");
    let expected = format!("/ws/{token}");
    let ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, resp: Response| {
        if req.uri().path() == expected {
            Ok(resp)
        } else {
            let mut denial = ErrorResponse::new(Some("forbidden".to_string()));
            *denial.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
            Err(denial)
        }
    })
    .await
    .context("WebSocket 握手失败")?;

    let result = if args.mock {
        mock::run(ws).await
    } else {
        session::run(ws, &args).await
    };
    if let Err(e) = &result {
        eprintln!("[rdp] 会话结束: {e:#}");
    }
    // 一个引擎只服务一个标签，会话结束就退出，由主程序回收
    Ok(())
}

fn parse_args() -> Result<Args> {
    let mut args = Args {
        host: String::new(),
        port: 3389,
        user: String::new(),
        password: String::new(),
        domain: None,
        width: 1280,
        height: 800,
        mock: false,
        listen: 0,
        token: None,
    };

    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let value = |it: &mut std::iter::Skip<std::env::Args>| -> Result<String> {
            it.next()
                .with_context(|| format!("{flag} 缺少参数值"))
        };
        match flag.as_str() {
            "--host" => args.host = value(&mut it)?,
            "--port" => args.port = value(&mut it)?.parse().context("端口不是数字")?,
            "--user" => args.user = value(&mut it)?,
            "--password" => args.password = value(&mut it)?,
            "--domain" => args.domain = Some(value(&mut it)?),
            "--width" => args.width = value(&mut it)?.parse().context("宽度不是数字")?,
            "--height" => args.height = value(&mut it)?.parse().context("高度不是数字")?,
            "--mock" => args.mock = true,
            "--listen" => args.listen = value(&mut it)?.parse().context("监听端口不是数字")?,
            "--token" => args.token = Some(value(&mut it)?),
            "--password-stdin" => {}
            "-h" | "--help" => {
                println!("{}", Args::usage());
                std::process::exit(0);
            }
            other => bail!("未知参数 {other}\n{}", Args::usage()),
        }
    }

    if !args.mock && (args.host.is_empty() || args.user.is_empty()) {
        bail!("缺少主机或用户名\n{}", Args::usage());
    }
    if args.width < 200 || args.height < 200 {
        bail!("桌面尺寸过小");
    }
    Ok(args)
}

fn random_token() -> String {
    use rand::Rng as _;
    let mut rng = rand::rng();
    (0..16)
        .map(|_| format!("{:02x}", rng.random::<u8>()))
        .collect()
}

pub fn status_message(state: &str, message: Option<&str>) -> Message {
    Message::text(
        serde_json::json!({
            "type": "status",
            "state": state,
            "message": message,
        })
        .to_string(),
    )
}

pub fn size_message(width: u16, height: u16) -> Message {
    Message::text(
        serde_json::json!({
            "type": "size",
            "width": width,
            "height": height,
        })
        .to_string(),
    )
}
