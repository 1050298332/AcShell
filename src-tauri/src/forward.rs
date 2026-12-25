//! 端口转发引擎：本地（-L）、SOCKS5 动态（-D）、远程（-R）。
//!
//! 每条转发都跑在独立 task 上，停止时 abort；远程转发额外需要通知服务端撤销监听。

use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use russh::client::Msg;
use russh::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::ssh::ClientHandle;

/// 远程转发规则：服务端监听 `bind`，流量转发到 `dest`。
#[derive(Clone, Debug)]
pub struct RemoteSpec {
    pub bind_addr: String,
    pub bind_port: u16,
    pub dest_host: String,
    pub dest_port: u16,
}

/// 把 SSH 通道和一条本地 TCP 连接对接起来。
async fn splice(mut tcp: TcpStream, channel: Channel<Msg>) -> Result<()> {
    let mut stream = channel.into_stream();
    tokio::io::copy_bidirectional(&mut tcp, &mut stream).await?;
    Ok(())
}

/// 服务端反向连进来时调用：把通道流量接到内网目标。
pub async fn pump_channel_to_tcp(channel: Channel<Msg>, host: &str, port: u16) -> Result<()> {
    let tcp = TcpStream::connect((host, port)).await?;
    splice(tcp, channel).await
}

/// 把通道接到本机 Unix socket（X11 用）。
#[cfg(unix)]
pub async fn pump_channel_to_unix(channel: Channel<Msg>, path: &str) -> Result<()> {
    let mut sock = tokio::net::UnixStream::connect(path).await?;
    let mut stream = channel.into_stream();
    tokio::io::copy_bidirectional(&mut sock, &mut stream).await?;
    Ok(())
}

/// 启动本地转发：监听 `bind`，每个连接开一条 direct-tcpip 通道到目标。
pub async fn start_local(
    handle: ClientHandle,
    bind_addr: &str,
    bind_port: u16,
    dest_host: String,
    dest_port: u16,
) -> Result<(u16, JoinHandle<()>)> {
    let listener = TcpListener::bind((bind_addr, bind_port))
        .await
        .map_err(|e| anyhow!("监听 {bind_addr}:{bind_port} 失败：{e}"))?;
    let bound = listener.local_addr()?.port();

    let task = tokio::spawn(async move {
        loop {
            let Ok((tcp, peer)) = listener.accept().await else {
                break;
            };
            let handle = handle.clone();
            let dest = dest_host.clone();
            tokio::spawn(async move {
                let origin = peer.ip().to_string();
                match handle
                    .channel_open_direct_tcpip(dest, dest_port as u32, origin, peer.port() as u32)
                    .await
                {
                    Ok(channel) => {
                        let _ = splice(tcp, channel).await;
                    }
                    Err(_) => {}
                }
            });
        }
    });
    Ok((bound, task))
}

/// 启动 SOCKS5 动态转发（只支持 CONNECT，足够覆盖日常代理场景）。
pub async fn start_dynamic(
    handle: ClientHandle,
    bind_addr: &str,
    bind_port: u16,
) -> Result<(u16, JoinHandle<()>)> {
    let listener = TcpListener::bind((bind_addr, bind_port))
        .await
        .map_err(|e| anyhow!("监听 {bind_addr}:{bind_port} 失败：{e}"))?;
    let bound = listener.local_addr()?.port();

    let task = tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                break;
            };
            let handle = handle.clone();
            tokio::spawn(async move {
                let _ = socks5_serve(tcp, handle).await;
            });
        }
    });
    Ok((bound, task))
}

async fn socks5_serve(mut tcp: TcpStream, handle: ClientHandle) -> Result<()> {
    // 1) 问候：VER NMETHODS METHODS…
    let mut head = [0u8; 2];
    tcp.read_exact(&mut head).await?;
    if head[0] != 5 {
        return Err(anyhow!("不是 SOCKS5 请求"));
    }
    let mut methods = vec![0u8; head[1] as usize];
    tcp.read_exact(&mut methods).await?;
    // 不支持认证：有「无认证」就选它，否则拒绝
    if !methods.contains(&0) {
        tcp.write_all(&[5, 0xff]).await?;
        return Ok(());
    }
    tcp.write_all(&[5, 0]).await?;

    // 2) 请求：VER CMD RSV ATYP DST.ADDR DST.PORT
    let mut req = [0u8; 4];
    tcp.read_exact(&mut req).await?;
    if req[0] != 5 {
        return Err(anyhow!("SOCKS5 版本不匹配"));
    }
    if req[1] != 1 {
        // 只支持 CONNECT
        tcp.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        return Ok(());
    }

    let host = match req[3] {
        1 => {
            let mut ip = [0u8; 4];
            tcp.read_exact(&mut ip).await?;
            std::net::Ipv4Addr::from(ip).to_string()
        }
        3 => {
            let mut len = [0u8; 1];
            tcp.read_exact(&mut len).await?;
            let mut name = vec![0u8; len[0] as usize];
            tcp.read_exact(&mut name).await?;
            String::from_utf8_lossy(&name).into_owned()
        }
        4 => {
            let mut ip = [0u8; 16];
            tcp.read_exact(&mut ip).await?;
            std::net::Ipv6Addr::from(ip).to_string()
        }
        _ => {
            tcp.write_all(&[5, 8, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            return Ok(());
        }
    };
    let mut port = [0u8; 2];
    tcp.read_exact(&mut port).await?;
    let port = u16::from_be_bytes(port);

    // 3) 挂到 SSH 通道上
    match handle
        .channel_open_direct_tcpip(host.as_str(), port as u32, "127.0.0.1", 0)
        .await
    {
        Ok(channel) => {
            tcp.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            splice(tcp, channel).await?;
        }
        Err(_) => {
            // 0x05 = Connection refused
            tcp.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        }
    }
    Ok(())
}

/// 远程转发的规则表，供 SSH handler 在服务端回连时查询。
pub type RemoteTable = Arc<Mutex<Vec<RemoteSpec>>>;

pub fn find_remote(table: &RemoteTable, port: u16, addr: &str) -> Option<(String, u16)> {
    let list = table.lock().ok()?;
    list.iter()
        .find(|f| {
            f.bind_port == port
                && (f.bind_addr == addr
                    || f.bind_addr == "0.0.0.0"
                    || f.bind_addr == "::"
                    || f.bind_addr == "[::]")
        })
        .map(|f| (f.dest_host.clone(), f.dest_port))
}

/// 运行中的转发任务。
pub struct Task {
    pub bound_port: u16,
    /// local / dynamic 的监听 task；remote 没有本地 task
    pub join: Option<JoinHandle<()>>,
    /// remote 转发需要记录服务端监听地址
    pub remote: Option<RemoteSpec>,
}

impl Task {
    pub fn stop(self) {
        if let Some(j) = self.join {
            j.abort();
        }
    }
}

fn is_loopback_bind(addr: &str) -> bool {
    let a = addr.trim().trim_start_matches('[').trim_end_matches(']');
    if a.eq_ignore_ascii_case("localhost") {
        return true;
    }
    a.parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// 统一入口，按 kind 启动。
pub async fn start(
    handle: ClientHandle,
    remote_table: RemoteTable,
    kind: &str,
    bind_addr: &str,
    bind_port: u16,
    dest_host: &str,
    dest_port: u16,
) -> Result<Task> {
    let addr = if bind_addr.trim().is_empty() {
        if kind == "remote" {
            "127.0.0.1"
        } else {
            "127.0.0.1"
        }
    } else {
        bind_addr.trim()
    };

    match kind {
        "local" => {
            if dest_host.trim().is_empty() || dest_port == 0 {
                return Err(anyhow!("本地转发需要填写目标主机和端口"));
            }
            let (bound, join) = start_local(
                handle,
                addr,
                bind_port,
                dest_host.trim().to_string(),
                dest_port,
            )
            .await?;
            Ok(Task {
                bound_port: bound,
                join: Some(join),
                remote: None,
            })
        }
        "dynamic" => {
            if !is_loopback_bind(addr) {
                return Err(anyhow!(
                    "SOCKS5 动态转发仅允许绑定本机回环地址（127.0.0.1 或 ::1），避免无认证代理暴露到网络"
                ));
            }
            let (bound, join) = start_dynamic(handle, addr, bind_port).await?;
            Ok(Task {
                bound_port: bound,
                join: Some(join),
                remote: None,
            })
        }
        "remote" => {
            if dest_host.trim().is_empty() || dest_port == 0 {
                return Err(anyhow!("远程转发需要填写目标主机和端口"));
            }
            handle
                .tcpip_forward(addr, bind_port as u32)
                .await
                .map_err(|e| anyhow!("服务端拒绝监听 {addr}:{bind_port}：{e}"))?;
            let spec = RemoteSpec {
                bind_addr: addr.to_string(),
                bind_port,
                dest_host: dest_host.trim().to_string(),
                dest_port,
            };
            if let Ok(mut list) = remote_table.lock() {
                list.push(spec.clone());
            }
            Ok(Task {
                bound_port: bind_port,
                join: None,
                remote: Some(spec),
            })
        }
        other => Err(anyhow!("未知的转发类型：{other}")),
    }
}

/// 停止一条转发（远程的要先撤销服务端监听）。
pub async fn stop(handle: &ClientHandle, remote_table: &RemoteTable, task: Task) {
    let Task {
        join,
        remote,
        bound_port: _,
    } = task;
    if let Some(spec) = remote {
        let _ = handle
            .cancel_tcpip_forward(spec.bind_addr.as_str(), spec.bind_port as u32)
            .await;
        if let Ok(mut list) = remote_table.lock() {
            list.retain(|f| !(f.bind_port == spec.bind_port && f.bind_addr == spec.bind_addr));
        }
    }
    if let Some(j) = join {
        j.abort();
    }
}

/// 供 handler 使用：把服务端打开的通道接到目标。
pub fn spawn_pump(channel: Channel<Msg>, host: String, port: u16) {
    tokio::spawn(async move {
        let _ = pump_channel_to_tcp(channel, &host, port).await;
    });
}

/// X11：把服务端打开的通道接到本机 X 服务器（Unix socket 或 TCP）。
pub fn spawn_x11_pump(channel: Channel<Msg>, endpoint: crate::x11::X11Endpoint) {
    tokio::spawn(async move {
        match endpoint {
            #[cfg(unix)]
            crate::x11::X11Endpoint::Unix(path) => {
                if let Err(e) = pump_channel_to_unix(channel, &path).await {
                    eprintln!("[acshell] X11 通道转发失败（{path}）：{e}");
                }
            }
            crate::x11::X11Endpoint::Tcp { host, port } => {
                if let Err(e) = pump_channel_to_tcp(channel, &host, port).await {
                    eprintln!("[acshell] X11 通道转发失败（{host}:{port}）：{e}");
                }
            }
        }
    });
}
