use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use portable_pty::{Child, MasterPty};
use russh::client;
use russh_sftp::client::SftpSession;

use crate::forward::{RemoteTable, Task};
use crate::model::Forward;
use crate::model::Session;
use crate::rdp::RdpSession;
use crate::secrets::SecretVault;
use crate::ssh::ClientHandle;
use crate::stats::{RemoteStatsMonitor, StatsMonitor};
use crate::vnc::VncRelay;
use crate::x11::X11Service;

/// 终端输入的去向：本地 PTY 或 SSH 通道。
pub enum Sink {
    Local(Mutex<Box<dyn Write + Send>>),
    Ssh(russh::ChannelWriteHalf<client::Msg>),
}

pub struct LocalHandles {
    pub master: Mutex<Box<dyn MasterPty + Send>>,
    pub child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    /// 本机终端实际启动的 shell 路径，动态枚举命令时使用
    pub shell: String,
}

pub struct SshHandle {
    /// 保留连接句柄，Drop 时关闭 SSH 会话
    pub handle: ClientHandle,
    /// 跳板机连接，必须和目标连接同生命周期
    pub _jump: Option<ClientHandle>,
    pub sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
    /// 后台建立的独立 SFTP 连接句柄（仅用于保持连接存活，避免 SFTP 流量挤占终端连接）
    pub _sftp_conn: Mutex<Option<ClientHandle>>,
    /// 独立 SFTP 连接初始化结果；首次传输前等待一次，完成或失败后置空
    pub sftp_init: tokio::sync::Mutex<
        Option<tokio::sync::oneshot::Receiver<Option<(ClientHandle, Arc<SftpSession>)>>>,
    >,
    /// 正在运行的端口转发：规则 id -> (规则, 任务)
    pub forwards: Mutex<HashMap<String, (Forward, Task)>>,
    /// -R 转发的规则表，供 handler 查询
    pub remote_table: RemoteTable,
}

pub struct Conn {
    pub sink: Sink,
    pub local: Option<LocalHandles>,
    pub ssh: Option<Arc<SshHandle>>,
}

pub struct AppState {
    pub dir: PathBuf,
    pub sessions: Mutex<Vec<Session>>,
    pub conns: Mutex<HashMap<String, Arc<Conn>>>,
    /// 标签 id -> 正在运行的 VNC 中继（WebSocket ↔ TCP）
    pub vncs: Mutex<HashMap<String, VncRelay>>,
    /// 标签 id -> 正在运行的 RDP 引擎进程
    pub rdps: Mutex<HashMap<String, RdpSession>>,
    /// host:port -> SHA256 指纹
    pub known_hosts: Mutex<HashMap<String, String>>,
    /// 加密保存的登录凭据（AES-256-GCM，仅用户主动勾选「记住密码」时写入）
    pub secrets: Mutex<SecretVault>,
    /// 底部资源监视的采样状态（CPU / 网络需要保留上次采样）
    pub stats: Mutex<StatsMonitor>,
    /// SSH 终端的远端资源采样状态：termId -> 上次计数
    pub remote_stats: Mutex<HashMap<String, RemoteStatsMonitor>>,
    /// 正在进行的 SFTP 传输：传输 id -> 取消标记
    pub transfers: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// 内置 / 本机 X 服务器服务
    pub x11: Arc<Mutex<X11Service>>,
}

impl AppState {
    pub fn load(dir: PathBuf) -> Self {
        let sessions: Vec<Session> = crate::store::read_json(&dir.join("sessions.json"));
        let known_hosts: HashMap<String, String> =
            crate::store::read_json(&dir.join("known_hosts.json"));
        let secrets = SecretVault::load(dir.clone());
        let x11 = Arc::new(Mutex::new(X11Service::new(dir.clone())));
        Self {
            dir,
            sessions: Mutex::new(sessions),
            conns: Mutex::new(HashMap::new()),
            vncs: Mutex::new(HashMap::new()),
            rdps: Mutex::new(HashMap::new()),
            known_hosts: Mutex::new(known_hosts),
            secrets: Mutex::new(secrets),
            stats: Mutex::new(StatsMonitor::new()),
            remote_stats: Mutex::new(HashMap::new()),
            transfers: Mutex::new(HashMap::new()),
            x11,
        }
    }

    pub fn save_sessions(&self) -> anyhow::Result<()> {
        let list = self.sessions.lock().unwrap().clone();
        crate::store::write_json(&self.dir.join("sessions.json"), &list)
    }

    pub fn save_known_hosts(&self) -> anyhow::Result<()> {
        let map = self.known_hosts.lock().unwrap().clone();
        crate::store::write_json(&self.dir.join("known_hosts.json"), &map)
    }

    pub fn conn(&self, term_id: &str) -> Result<Arc<Conn>, String> {
        self.conns
            .lock()
            .unwrap()
            .get(term_id)
            .cloned()
            .ok_or_else(|| format!("终端 {term_id} 不存在或已关闭"))
    }
}

pub fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn unb64(data: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("数据解码失败: {e}"))
}
