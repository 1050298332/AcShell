/** 终端外观等本机偏好：字号与行时间戳，保存在 localStorage。 */

const FONT_SCALE_KEY = "acshell.termFontScale";
/** 0.1.4 早期版本按整数 px 存储，读取时平滑迁移为百分比档位。 */
const LEGACY_FONT_SIZE_KEY = "acshell.termFontSize";
export const TERM_FONT_EVENT = "acshell:term-font";
/** 终端默认字号：100% 对应 13px，与连接列表 / 文件管理统一为 5% 档位。 */
export const TERM_FONT_BASE_PX = 13;
export const TERM_SCALE_MIN = 0.7;
export const TERM_SCALE_MAX = 2;
export const TERM_SCALE_STEP = 0.05;
export const TERM_SCALE_DEFAULT = 1;

function clampToStep(scale: number, min: number, max: number, step: number): number {
  const safe = Number.isFinite(scale) ? scale : min;
  const clamped = Math.min(max, Math.max(min, safe));
  const snapped = Math.round(clamped / step) * step;
  return Math.round(snapped * 100) / 100;
}

function clampTermScale(scale: number): number {
  return clampToStep(scale, TERM_SCALE_MIN, TERM_SCALE_MAX, TERM_SCALE_STEP);
}

function termScaleToPx(scale: number): number {
  return Math.round(TERM_FONT_BASE_PX * scale * 10) / 10;
}

/** 由百分比比例换算终端像素字号。 */
export function termFontSizeForScale(scale: number): number {
  return termScaleToPx(scale);
}

export function getTermFontScale(): number {
  try {
    const raw = localStorage.getItem(FONT_SCALE_KEY);
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) {
        return clampTermScale(n);
      }
    }
    const legacy = Number(localStorage.getItem(LEGACY_FONT_SIZE_KEY));
    if (Number.isFinite(legacy) && legacy > 0) {
      const migrated = clampTermScale(legacy / TERM_FONT_BASE_PX);
      localStorage.setItem(FONT_SCALE_KEY, String(migrated));
      localStorage.removeItem(LEGACY_FONT_SIZE_KEY);
      return migrated;
    }
  } catch {
    // 忽略禁用本地存储的情况
  }
  return TERM_SCALE_DEFAULT;
}

/** 供 xterm 与展示使用的实际像素字号（随百分比换算，可含一位小数）。 */
export function getTermFontSize(): number {
  return termScaleToPx(getTermFontScale());
}

/** 按百分比档位设置终端字号并广播给所有已打开的终端；返回生效的比例。 */
export function setTermFontScale(scale: number): number {
  const next = clampTermScale(scale);
  try {
    localStorage.setItem(FONT_SCALE_KEY, String(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(TERM_FONT_EVENT, { detail: next }));
  return next;
}

export function resetTermFontScale(): number {
  return setTermFontScale(TERM_SCALE_DEFAULT);
}

const STAMP_KEY = "acshell.termTimestamps";
export const TERM_STAMP_EVENT = "acshell:term-stamps";

/** 是否在终端每行输出左侧显示时间戳（默认开启）。 */
export function getTermTimestamps(): boolean {
  return localStorage.getItem(STAMP_KEY) !== "0";
}

/** 修改行时间戳开关并广播给所有已打开的终端。 */
export function setTermTimestamps(on: boolean): boolean {
  localStorage.setItem(STAMP_KEY, on ? "1" : "0");
  window.dispatchEvent(new CustomEvent(TERM_STAMP_EVENT, { detail: on }));
  return on;
}

/* ---------------- 终端启动 MOTD ---------------- */

const MOTD_ENABLED_KEY = "acshell.termMotdEnabled";

/** 新建终端时是否输出 MOTD 与系统状态摘要（默认开启，艺术字样式由应用内置固定）。 */
export function getTermMotdEnabled(): boolean {
  try {
    return localStorage.getItem(MOTD_ENABLED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setTermMotdEnabled(on: boolean): boolean {
  try {
    localStorage.setItem(MOTD_ENABLED_KEY, on ? "1" : "0");
  } catch {
    // 忽略禁用本地存储的情况
  }
  return on;
}

export function toggleTermTimestamps(): boolean {
  return setTermTimestamps(!getTermTimestamps());
}

/* ---------------- 分区文字缩放（连接列表 / 文件管理） ---------------- */

export type UiFontRegion = "sidebar" | "files";
export type ZoomRegion = "terminal" | UiFontRegion;

export const UI_SCALE_MIN = 0.8;
export const UI_SCALE_MAX = 1.6;
export const UI_SCALE_STEP = 0.05;
export const UI_SCALE_DEFAULT = 1;

const UI_SCALE_KEY_PREFIX = "acshell.fontScale.";

export function getUiFontScale(region: UiFontRegion): number {
  try {
    const raw = Number(localStorage.getItem(`${UI_SCALE_KEY_PREFIX}${region}`));
    if (Number.isFinite(raw) && raw > 0) {
      return clampToStep(raw, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_STEP);
    }
  } catch {
    // 忽略禁用本地存储的情况
  }
  return UI_SCALE_DEFAULT;
}

export function setUiFontScale(region: UiFontRegion, scale: number): number {
  const next = clampToStep(scale, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_STEP);
  try {
    localStorage.setItem(`${UI_SCALE_KEY_PREFIX}${region}`, String(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  return next;
}

export function resetUiFontScale(region: UiFontRegion): number {
  return setUiFontScale(region, UI_SCALE_DEFAULT);
}

/* ---------------- 管理器停靠与显示方式（连接列表 / 文件管理） ---------------- */

export type ManagerId = "sessions" | "files";
export type ManagerSide = "left" | "right";
export type ManagerMode = "pinned" | "auto";

export interface ManagerPlacement {
  side: ManagerSide;
  mode: ManagerMode;
}

export interface ManagerLayout {
  sessions: ManagerPlacement;
  files: ManagerPlacement;
}

export const DEFAULT_MANAGER_LAYOUT: ManagerLayout = {
  sessions: { side: "left", mode: "pinned" },
  files: { side: "right", mode: "pinned" },
};

export function isDefaultManagerLayout(layout: ManagerLayout): boolean {
  return (
    layout.sessions.side === DEFAULT_MANAGER_LAYOUT.sessions.side &&
    layout.sessions.mode === DEFAULT_MANAGER_LAYOUT.sessions.mode &&
    layout.files.side === DEFAULT_MANAGER_LAYOUT.files.side &&
    layout.files.mode === DEFAULT_MANAGER_LAYOUT.files.mode
  );
}

/* ---------------- JAR 配置保存前备份 ---------------- */

export interface JarBackupSettings {
  /** 覆盖保存 JAR 前是否生成同目录备份（默认开启） */
  enabled: boolean;
  /** 备份文件名模板，支持 {name} / {date} / {time} / {datetime} / {seq} */
  template: string;
}

export const JAR_BACKUP_KEY = "acshell.jarBackup";
export const JAR_BACKUP_EVENT = "acshell:jar-backup";
export const JAR_BACKUP_TEMPLATE_DEFAULT = "{name}.bak.{date}";
export const JAR_BACKUP_VARS = ["name", "date", "time", "datetime", "seq"] as const;

export const DEFAULT_JAR_BACKUP_SETTINGS: JarBackupSettings = {
  enabled: true,
  template: JAR_BACKUP_TEMPLATE_DEFAULT,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function jarBackupTokens(date: Date): { date: string; time: string; datetime: string } {
  const day = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  const time = `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return { date: day, time, datetime: `${day}-${time}` };
}

/** 按模板生成备份文件名（不含目录）。 */
export function renderJarBackupName(
  template: string,
  jarName: string,
  date: Date = new Date(),
  seq = 1,
): string {
  const tokens = jarBackupTokens(date);
  return template
    .trim()
    .replaceAll("{name}", jarName)
    .replaceAll("{date}", tokens.date)
    .replaceAll("{time}", tokens.time)
    .replaceAll("{datetime}", tokens.datetime)
    .replaceAll("{seq}", String(seq));
}

/** 校验备份模板；返回 null 表示有效，否则返回中文错误提示。规则与后端保持一致。 */
export function validateJarBackupTemplate(template: string, jarName = "app.jar"): string | null {
  const t = template.trim();
  if (!t) return "备份文件名模板不能为空";
  if ([...t].length > 180) return "备份文件名模板过长（最多 180 个字符）";
  if (t.includes("/") || t.includes("\\")) return "备份文件名模板不能包含路径分隔符 / 或 \\";
  for (const ch of t) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || '<>:"|?*'.includes(ch)) {
      return `备份文件名模板包含不允许的字符：${ch}`;
    }
  }
  let inVar = false;
  let varName = "";
  for (const ch of t) {
    if (ch === "{") {
      if (inVar) return "备份文件名模板中的花括号不匹配";
      inVar = true;
      varName = "";
    } else if (ch === "}") {
      if (!inVar) return "备份文件名模板中的花括号不匹配";
      if (!(JAR_BACKUP_VARS as readonly string[]).includes(varName)) {
        return `备份文件名模板包含未知变量：{${varName}}（支持 {name}、{date}、{time}、{datetime}、{seq}）`;
      }
      inVar = false;
    } else if (inVar) {
      varName += ch;
    }
  }
  if (inVar) return "备份文件名模板中的花括号不匹配";
  const rendered = renderJarBackupName(t, jarName);
  if (!rendered || rendered === "." || rendered === "..") return "备份文件名无效";
  if ([...rendered].length > 240) return "备份文件名过长";
  if (rendered.endsWith(".") || rendered.endsWith(" ")) return "备份文件名不能以点或空格结尾";
  if (rendered.toLowerCase() === jarName.toLowerCase()) {
    return "备份文件名不能与目标 JAR 相同";
  }
  return null;
}

function normalizeJarBackup(value: unknown): JarBackupSettings {
  const base = { ...DEFAULT_JAR_BACKUP_SETTINGS };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return base;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled === "boolean") base.enabled = record.enabled;
  if (typeof record.template === "string" && !validateJarBackupTemplate(record.template)) {
    base.template = record.template.trim();
  }
  return base;
}

export function getJarBackupSettings(): JarBackupSettings {
  try {
    const raw = localStorage.getItem(JAR_BACKUP_KEY);
    if (!raw) return { ...DEFAULT_JAR_BACKUP_SETTINGS };
    return normalizeJarBackup(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_JAR_BACKUP_SETTINGS };
  }
}

export function setJarBackupSettings(patch: Partial<JarBackupSettings>): JarBackupSettings {
  const current = getJarBackupSettings();
  const next: JarBackupSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    template:
      typeof patch.template === "string" && !validateJarBackupTemplate(patch.template)
        ? patch.template.trim()
        : current.template,
  };
  try {
    localStorage.setItem(JAR_BACKUP_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(JAR_BACKUP_EVENT, { detail: next }));
  return next;
}

export function resetJarBackupSettings(): JarBackupSettings {
  const next = { ...DEFAULT_JAR_BACKUP_SETTINGS };
  try {
    localStorage.setItem(JAR_BACKUP_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(JAR_BACKUP_EVENT, { detail: next }));
  return next;
}

export function isDefaultJarBackupSettings(settings: JarBackupSettings): boolean {
  return (
    settings.enabled === DEFAULT_JAR_BACKUP_SETTINGS.enabled &&
    settings.template === DEFAULT_JAR_BACKUP_SETTINGS.template
  );
}

/* ---------------- 高风险命令二次确认 ---------------- */

export interface CommandRiskSettings {
  /** 是否启用回车前的高风险命令二次确认 */
  enabled: boolean;
  /** 除内置危险模式外，额外要求二次确认的命令名 */
  commands: string[];
}

export const COMMAND_RISK_KEY = "acshell.commandRisk";
export const COMMAND_RISK_EVENT = "acshell:command-risk";
export const DEFAULT_COMMAND_RISK_COMMANDS = [
  "rm",
  "shred",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "sh",
  "bash",
];

export const DEFAULT_COMMAND_RISK_SETTINGS: CommandRiskSettings = {
  enabled: true,
  commands: [...DEFAULT_COMMAND_RISK_COMMANDS],
};

/** 将用户输入的命令名规范化为小写命令名；无效时返回空字符串。 */
export function normalizeCommandRiskName(raw: string): string {
  let s = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!s) return "";
  s = s.replace(/\\/g, "/").split("/").pop() || s;
  s = s.toLowerCase();
  s = s.replace(/\.(?:exe|com|cmd|bat)$/, "");
  if (!s || s.length > 64 || !/^[a-z0-9_.-]+$/.test(s)) return "";
  return s;
}

/** 校验新增命令名；返回 null 表示有效，否则返回中文错误提示。 */
export function validateCommandRiskName(raw: string, existing: string[] = []): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "请输入命令名";
  if (/\s/.test(trimmed)) return "只填写命令名，不要包含参数或空格";
  const name = normalizeCommandRiskName(trimmed);
  if (!name) return "命令名只能包含字母、数字、点、下划线和连字符";
  if (existing.includes(name)) return `命令「${name}」已在列表中`;
  return null;
}

export function normalizeCommandRiskList(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_COMMAND_RISK_COMMANDS];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = normalizeCommandRiskName(item);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= 100) break;
  }
  return out;
}

function normalizeCommandRisk(value: unknown): CommandRiskSettings {
  const base = {
    enabled: DEFAULT_COMMAND_RISK_SETTINGS.enabled,
    commands: [...DEFAULT_COMMAND_RISK_SETTINGS.commands],
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return base;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled === "boolean") base.enabled = record.enabled;
  if (Array.isArray(record.commands)) base.commands = normalizeCommandRiskList(record.commands);
  return base;
}

export function getCommandRiskSettings(): CommandRiskSettings {
  try {
    const raw = localStorage.getItem(COMMAND_RISK_KEY);
    if (!raw) return {
      enabled: DEFAULT_COMMAND_RISK_SETTINGS.enabled,
      commands: [...DEFAULT_COMMAND_RISK_SETTINGS.commands],
    };
    return normalizeCommandRisk(JSON.parse(raw));
  } catch {
    return {
      enabled: DEFAULT_COMMAND_RISK_SETTINGS.enabled,
      commands: [...DEFAULT_COMMAND_RISK_SETTINGS.commands],
    };
  }
}

export function setCommandRiskSettings(
  patch: Partial<CommandRiskSettings>,
): CommandRiskSettings {
  const current = getCommandRiskSettings();
  const next: CommandRiskSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    commands: Array.isArray(patch.commands)
      ? normalizeCommandRiskList(patch.commands)
      : current.commands,
  };
  try {
    localStorage.setItem(COMMAND_RISK_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(COMMAND_RISK_EVENT, { detail: next }));
  return next;
}

export function resetCommandRiskSettings(): CommandRiskSettings {
  const next = {
    enabled: DEFAULT_COMMAND_RISK_SETTINGS.enabled,
    commands: [...DEFAULT_COMMAND_RISK_SETTINGS.commands],
  };
  try {
    localStorage.setItem(COMMAND_RISK_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(COMMAND_RISK_EVENT, { detail: next }));
  return next;
}

export function isDefaultCommandRiskSettings(settings: CommandRiskSettings): boolean {
  return (
    settings.enabled === DEFAULT_COMMAND_RISK_SETTINGS.enabled &&
    settings.commands.length === DEFAULT_COMMAND_RISK_SETTINGS.commands.length &&
    settings.commands.every((c, i) => c === DEFAULT_COMMAND_RISK_SETTINGS.commands[i])
  );
}
