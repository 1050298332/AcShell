use serde::{Deserialize, Serialize};

/// 一条可持久化的连接配置。注意：这里 **不保存任何密码**。
/// 用户勾选「记住密码」时，密码经 AES-256-GCM 加密后单独存入凭据库
/// （`credentials.enc`），不会出现在 `sessions.json` 里。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// "local" | "ssh" | "vnc"
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    /// "password" | "key" | "agent"
    #[serde(default = "default_auth")]
    pub auth: String,
    /// 私钥路径（auth = key 时使用）
    #[serde(default)]
    pub key_path: String,
    /// 分组名，空串表示未分组
    #[serde(default)]
    pub group: String,
    /// 会话标识色（可空）
    #[serde(default)]
    pub color: String,
    /// 登录后自动进入的远端目录
    #[serde(default)]
    pub remote_dir: String,
    /// 本机终端指定的 shell，空串表示自动探测
    #[serde(default)]
    pub shell: String,
    /// 跳板机会话 id（空串表示直连）
    #[serde(default)]
    pub jump_id: String,
    /// 连接后开启 X11 转发（需要本机 X 服务器）
    #[serde(default)]
    pub x11: bool,
    /// 端口转发规则
    #[serde(default)]
    pub forwards: Vec<Forward>,
    #[serde(default)]
    pub last_used: i64,
    /// 侧边栏手动排序位置（0 表示未设置，按名称排序）
    #[serde(default)]
    pub order: i64,
}

/// 一条端口转发规则。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub id: String,
    /// "local"（-L）| "remote"（-R）| "dynamic"（-D，SOCKS5）
    #[serde(default)]
    pub kind: String,
    /// 监听地址，本地/动态转发时是本机，远程转发时是远端
    #[serde(default)]
    pub bind_addr: String,
    pub bind_port: u16,
    /// 目标主机（dynamic 转发时为空，由 SOCKS5 请求决定）
    #[serde(default)]
    pub dest_host: String,
    pub dest_port: u16,
    /// 终端一连接就自动启动
    #[serde(default)]
    pub auto_start: bool,
}

/// 转发规则的运行状态。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ForwardInfo {
    pub forward: Forward,
    pub running: bool,
    /// 实际监听端口（本地/动态转发在端口填 0 时会由系统分配）
    pub bound_port: u16,
    pub error: Option<String>,
}

fn default_kind() -> String {
    "ssh".into()
}
fn default_port() -> u16 {
    22
}
fn default_auth() -> String {
    "password".into()
}

impl Session {
    pub fn host_key_id(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub modified: i64,
}

/// 文件权限与所有者信息（本机 Unix 与远端 SFTP 共用）。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    /// Unix 权限位（0–0o7777）；Windows 本机为只读 / 可读写合成值
    pub mode: u32,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub owner: String,
    pub group: String,
    pub size: u64,
    pub modified: i64,
    pub is_dir: bool,
    pub is_link: bool,
    /// 是否支持 Unix 权限位与所有者设置（Windows 本机为 false）
    pub unix: bool,
}

/// 可分配的用户或用户组（供权限弹窗的候选列表使用）。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub name: String,
    pub id: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountLists {
    pub users: Vec<Account>,
    pub groups: Vec<Account>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    /// 本次连接使用的主机指纹（SHA256）
    pub host_key: Option<String>,
    /// 是否是首次连接（已自动记录到 known_hosts）
    pub host_key_new: bool,
    /// 远端 home 目录（SFTP 可用时）
    pub home: Option<String>,
    /// 本机终端实际启动的 shell（用于前端选择 CMD / PowerShell 命令提示）
    #[serde(default)]
    pub shell: Option<String>,
    /// 自动启动转发失败等非致命提示
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// VNC 中继启动信息。前端用它构造 `ws://127.0.0.1:<port>`。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VncInfo {
    pub ws_port: u16,
    pub token: String,
}

/// RDP 引擎启动信息。前端用它构造 `ws://127.0.0.1:<port>/ws/<token>`。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RdpInfo {
    pub ws_port: u16,
    pub token: String,
}

/// `~/.ssh/config` 导入结果。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub sessions: Vec<Session>,
    pub imported: usize,
    pub skipped: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DataPayload {
    pub term_id: String,
    pub data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExitPayload {
    pub term_id: String,
    pub code: Option<i32>,
    pub message: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TransferPayload {
    pub id: String,
    pub term_id: String,
    pub name: String,
    pub kind: String,
    /// start | progress | done | error | cancelled
    pub state: String,
    pub bytes: u64,
    pub total: u64,
    pub message: Option<String>,
}

/// 底部状态栏的当前服务器时钟（SSH 会话取远端 `date`，本机 / 其它取本地时间）。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ServerTime {
    pub epoch_ms: i64,
    /// 远端时区缩写（如 CST / UTC），本机为空
    pub zone: String,
    /// 远端 UTC 偏移（分钟），本机为 null
    pub utc_offset_minutes: Option<i32>,
    /// 是否确实来自远端服务器
    pub remote: bool,
}

/// 当前会话实际可用命令（动态枚举结果），用于命令速查的全量搜索。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ShellCommandList {
    /// posix / cmd / powershell
    pub flavor: String,
    /// local / remote
    pub source: String,
    pub commands: Vec<String>,
    /// 命令过多时只保留前 N 条
    pub truncated: bool,
    pub error: Option<String>,
}
