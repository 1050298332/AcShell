export type SessionKind = "local" | "ssh" | "vnc" | "rdp";
export type AuthKind = "password" | "key" | "agent";

export interface Session {
  id: string;
  name: string;
  kind: SessionKind;
  host: string;
  port: number;
  user: string;
  auth: AuthKind;
  keyPath: string;
  group: string;
  color: string;
  remoteDir: string;
  shell: string;
  /** 跳板机会话 id，空串表示直连 */
  jumpId: string;
  /** 连接后开启 X11 转发 */
  x11: boolean;
  forwards: Forward[];
  lastUsed: number;
  /** 侧边栏手动排序位置（0 表示未设置） */
  order?: number;
}

/** 端口转发规则 */
export interface Forward {
  id: string;
  kind: "local" | "remote" | "dynamic";
  bindAddr: string;
  bindPort: number;
  destHost: string;
  destPort: number;
  autoStart: boolean;
}

export interface ForwardInfo {
  forward: Forward;
  running: boolean;
  boundPort: number;
  error?: string | null;
}

/** 会话合并导入结果 */
export interface SessionImportResult {
  sessions: Session[];
  imported: number;
  skipped: number;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  modified: number;
}

/** 文件权限与所有者信息（本机 Unix 与远端 SFTP 共用） */
export interface FileMeta {
  /** Unix 权限位（0–0o7777）；Windows 本机为只读 / 可读写合成值 */
  mode: number;
  uid: number | null;
  gid: number | null;
  owner: string;
  group: string;
  size: number;
  modified: number;
  isDir: boolean;
  isLink: boolean;
  /** 是否支持 Unix 权限位与所有者设置（Windows 本机为 false） */
  unix: boolean;
}

export interface Account {
  name: string;
  id: number;
}

export interface AccountLists {
  users: Account[];
  groups: Account[];
}

export interface OpenInfo {
  hostKey?: string | null;
  hostKeyNew: boolean;
  home?: string | null;
  /** 本机终端实际启动的 shell，用于选择命令提示风格 */
  shell?: string | null;
  warnings?: string[];
}

/** 内置 / 本机 X 服务器状态与配置 */
export interface X11Status {
  platform: string;
  available: boolean;
  running: boolean;
  managed: boolean;
  bundled: boolean;
  serverKind: string;
  /** bundled | installed | system | missing */
  source: string;
  display: string;
  endpoint: string;
  authFile?: string | null;
  pid?: number | null;
  canStart: boolean;
  canStop: boolean;
  /** macOS 缺少 XQuartz 且随包附带官方安装包时可一键安装 */
  canInstall: boolean;
  mode: string;
  options: string[];
  autoStop: boolean;
  detail: string;
  hint: string;
}

/** X 服务启动测试结果：output 可直接复制反馈 */
export interface X11TestResult {
  ok: boolean;
  status: X11Status;
  output: string;
}

/** VNC 中继启动信息 */
export interface VncInfo {
  wsPort: number;
  token: string;
}

/** RDP 引擎启动信息 */
export interface RdpInfo {
  wsPort: number;
  token: string;
}

/** VNC 认证凭据（只在内存中保留到标签关闭） */
export interface VncCredentials {
  username?: string;
  password?: string;
  target?: string;
}

/** 客户端资源使用统计（后端每分钟/每次轮询采样） */
export interface ClientStats {
  processCpu: number;
  processMemMb: number;
  systemCpu: number;
  systemMemUsedMb: number;
  systemMemTotalMb: number;
  netRxBps: number;
  netTxBps: number;
  disks: DiskStats[];
  remote: boolean;
}

export interface DiskStats {
  mount: string;
  usedMb: number;
  totalMb: number;
}

/** 加密保存在本机的登录凭据（后端 AES-256-GCM 凭据库） */
export interface StoredSecret {
  password: string;
  username?: string | null;
}

export type TabStatus = "connecting" | "open" | "closed" | "error";

export interface Tab {
  id: string;
  sessionId: string;
  title: string;
  status: TabStatus;
  error?: string;
  /** 仅存在于内存，用于建立连接 */
  password?: string;
  passphrase?: string;
  showSftp: boolean;
  /** 连接尝试次数，失败重试时自增，驱动终端重连 */
  attempt: number;
  /** VNC 凭据，仅存在于内存 */
  credentials?: VncCredentials;
  /** RDP 登录用户名覆盖（支持 DOMAIN\\user），仅存在于内存 */
  loginUser?: string;
  home?: string | null;
  hostKey?: string | null;
  /** 本机终端实际启动的 shell（由 terminal_open 返回） */
  shell?: string | null;
}

export interface Toast {
  id: string;
  text: string;
  tone: "info" | "ok" | "error";
}

export interface TransferEvent {
  id: string;
  termId: string;
  name: string;
  kind: "upload" | "download";
  state: "start" | "progress" | "done" | "error" | "cancelled";
  bytes: number;
  total: number;
  message?: string | null;
}

/** 底部状态栏当前服务器时钟 */
export interface ServerTime {
  epochMs: number;
  zone: string;
  utcOffsetMinutes: number | null;
  remote: boolean;
}

/** 当前会话实际可用命令（动态枚举） */
export interface ShellCommandList {
  flavor: "posix" | "cmd" | "powershell";
  source: "local" | "remote";
  commands: string[];
  truncated: boolean;
  error?: string | null;
}

export function emptySession(): Session {
  return {
    id: "",
    name: "",
    kind: "ssh",
    host: "",
    port: 22,
    user: "root",
    auth: "password",
    keyPath: "",
    group: "",
    color: "",
    remoteDir: "",
    shell: "",
    jumpId: "",
    x11: false,
    forwards: [],
    lastUsed: 0,
    order: 0,
  };
}

/* ---------------- JAR 浏览、配置编辑与反编译 ---------------- */

export type JarEntryKind = "class" | "yaml" | "text" | "nestedJar" | "binary";

export interface JarEntryInfo {
  path: string;
  name: string;
  size: number;
  compressedSize: number;
  kind: JarEntryKind;
  editable: boolean;
  decompilable: boolean;
  note?: string | null;
}

export interface JarInfo {
  path: string;
  name: string;
  size: number;
  modified: number;
  entries: JarEntryInfo[];
  springBoot: boolean;
  signed: boolean;
  nestedJars: number;
  warnings: string[];
}

export interface JarText {
  path: string;
  entry: string;
  content: string;
  size: number;
  bom: boolean;
  lineEnding: "lf" | "crlf";
  editable: boolean;
  kind: JarEntryKind;
}

export interface JarSaveOptions {
  backupEnabled: boolean;
  backupTemplate: string;
}

export interface JarSaveResult {
  path: string;
  entry: string;
  size: number;
  modified: number;
  backupPath?: string | null;
  signed: boolean;
}

export interface JarDecompileResult {
  path: string;
  entry: string;
  className: string;
  source: string;
  cached: boolean;
  decompiler: string;
}
