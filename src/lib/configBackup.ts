/**
 * 本机配置备份：连接、分组（随连接的 group 字段保存）、主题配色、界面设置、
 * 快捷片段与命令收藏。密码、密钥口令与主机指纹不会写入备份文件。
 */
import { emptySession, type AuthKind, type Forward, type Session, type SessionKind } from "../types";
import { normalizeThemePalette, type ThemePalette } from "./theme";
import {
  normalizeCommandFavorites,
  normalizeSnippets,
  type CommandFavorite,
  type CommandSnippet,
} from "./snippets";
import {
  TERM_SCALE_MAX,
  TERM_SCALE_MIN,
  TERM_SCALE_STEP,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_STEP,
  normalizeCommandRiskList,
  validateJarBackupTemplate,
  type CommandRiskSettings,
  type JarBackupSettings,
  type ManagerMode,
  type ManagerSide,
} from "./prefs";

export const CONFIG_KIND = "acshell-config";
export const CONFIG_VERSION = 1;

export interface ConfigSnapshot {
  theme: ThemePalette;
  termFontScale: number;
  termTimestamps: boolean;
  uiFontScale: { sidebar: number; files: number };
  tabLayout: "scroll" | "wrap";
  filePanelSide: ManagerSide;
  filePanelMode: ManagerMode;
  sidebarOpen: boolean;
  sidebarSide: ManagerSide;
  sidebarMode: ManagerMode;
  sidebarWidth: number;
  fileWidth: number;
  snippets: CommandSnippet[];
  commandFavorites: CommandFavorite[];
  jarBackup: JarBackupSettings;
  commandRisk: CommandRiskSettings;
}

export interface ConfigBackupSettings {
  theme?: ThemePalette;
  prefs?: {
    termFontScale?: number;
    termTimestamps?: boolean;
    uiFontScale?: Partial<Record<"sidebar" | "files", number>>;
  };
  layout?: {
    tabLayout?: "scroll" | "wrap";
    filePanelSide?: ManagerSide;
    filePanelMode?: ManagerMode;
    sidebarOpen?: boolean;
    sidebarSide?: ManagerSide;
    sidebarMode?: ManagerMode;
    sidebarWidth?: number;
    fileWidth?: number;
  };
  snippets?: CommandSnippet[];
  commandFavorites?: CommandFavorite[];
  jarBackup?: Partial<JarBackupSettings>;
  commandRisk?: Partial<CommandRiskSettings>;
}

export interface ParsedConfigBackup {
  /** 旧版会话 JSON（顶层为数组） */
  legacySessions: boolean;
  sessions: Session[];
  settings: ConfigBackupSettings;
}

export interface ConfigBackupFile {
  kind: typeof CONFIG_KIND;
  version: typeof CONFIG_VERSION;
  exportedAt: string;
  app: string;
  sessions: Session[];
  settings: ConfigBackupSettings;
}

function cloneForward(f: Forward): Forward {
  return {
    id: f.id,
    kind: f.kind,
    bindAddr: f.bindAddr,
    bindPort: f.bindPort,
    destHost: f.destHost,
    destPort: f.destPort,
    autoStart: f.autoStart,
  };
}

function cloneSession(s: Session): Session {
  return {
    ...s,
    forwards: (s.forwards ?? []).map(cloneForward),
  };
}

/** 生成可写入 JSON 文件的完整配置对象（不含任何凭据）。 */
export function buildConfigBackup(
  sessions: Session[],
  snapshot: ConfigSnapshot,
): ConfigBackupFile {
  return {
    kind: CONFIG_KIND,
    version: CONFIG_VERSION,
    exportedAt: new Date().toISOString(),
    app: "AcShell",
    sessions: sessions.map(cloneSession),
    settings: {
      theme: normalizeThemePalette(snapshot.theme),
      prefs: {
        termFontScale: snapshot.termFontScale,
        termTimestamps: snapshot.termTimestamps,
        uiFontScale: {
          sidebar: snapshot.uiFontScale.sidebar,
          files: snapshot.uiFontScale.files,
        },
      },
      layout: {
        tabLayout: snapshot.tabLayout,
        filePanelSide: snapshot.filePanelSide,
        filePanelMode: snapshot.filePanelMode,
        sidebarOpen: snapshot.sidebarOpen,
        sidebarSide: snapshot.sidebarSide,
        sidebarMode: snapshot.sidebarMode,
        sidebarWidth: snapshot.sidebarWidth,
        fileWidth: snapshot.fileWidth,
      },
      snippets: normalizeSnippets(snapshot.snippets),
      commandFavorites: normalizeCommandFavorites(snapshot.commandFavorites),
      jarBackup: {
        enabled: snapshot.jarBackup.enabled,
        template: snapshot.jarBackup.template,
      },
      commandRisk: {
        enabled: snapshot.commandRisk.enabled,
        commands: normalizeCommandRiskList(snapshot.commandRisk.commands),
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clampPort(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(65535, Math.round(n)));
}

function clampScale(value: unknown, min: number, max: number, step: number): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const clamped = Math.min(max, Math.max(min, n));
  const snapped = Math.round(clamped / step) * step;
  return Math.round(snapped * 100) / 100;
}

function clampDockWidth(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(760, Math.max(280, Math.round(n)));
}

function normalizeForwards(value: unknown): Forward[] {
  if (!Array.isArray(value)) return [];
  const out: Forward[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const kind = item.kind === "remote" || item.kind === "dynamic" ? item.kind : "local";
    out.push({
      id: text(item.id).trim() || crypto.randomUUID(),
      kind,
      bindAddr: text(item.bindAddr).trim() || "127.0.0.1",
      bindPort: clampPort(item.bindPort, 0),
      destHost: text(item.destHost).trim(),
      destPort: clampPort(item.destPort, 0),
      autoStart: Boolean(item.autoStart),
    });
  }
  return out;
}

const SESSION_KINDS: SessionKind[] = ["local", "ssh", "vnc", "rdp"];
const AUTH_KINDS: AuthKind[] = ["password", "key", "agent"];

function normalizeImportedSession(value: unknown): Session | null {
  if (!isRecord(value)) return null;
  const id = text(value.id).trim();
  if (!id) return null;
  const base = emptySession();
  const kind = SESSION_KINDS.includes(value.kind as SessionKind)
    ? (value.kind as SessionKind)
    : base.kind;
  const auth = AUTH_KINDS.includes(value.auth as AuthKind)
    ? (value.auth as AuthKind)
    : base.auth;
  const defaultPort = kind === "vnc" ? 5900 : kind === "rdp" ? 3389 : 22;
  const port = clampPort(value.port, defaultPort) || defaultPort;
  const lastUsed = Number(value.lastUsed);
  const order = Number(value.order);
  return {
    ...base,
    id,
    name: text(value.name).trim(),
    kind,
    host: text(value.host).trim(),
    port,
    user: text(value.user).trim(),
    auth,
    keyPath: text(value.keyPath).trim(),
    group: text(value.group).trim(),
    color: text(value.color).trim(),
    remoteDir: text(value.remoteDir).trim(),
    shell: text(value.shell).trim(),
    jumpId: text(value.jumpId).trim(),
    x11: Boolean(value.x11),
    forwards: normalizeForwards(value.forwards),
    lastUsed: Number.isFinite(lastUsed) ? lastUsed : 0,
    order: Number.isFinite(order) ? order : 0,
  };
}

function normalizeImportedSessions(value: unknown): Session[] {
  if (!Array.isArray(value)) return [];
  const out: Session[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const session = normalizeImportedSession(item);
    if (!session || seen.has(session.id)) continue;
    seen.add(session.id);
    out.push(session);
  }
  return out;
}

function parseSettings(value: unknown): ConfigBackupSettings {
  const settings: ConfigBackupSettings = {};
  if (!isRecord(value)) return settings;
  if (isRecord(value.theme)) {
    settings.theme = normalizeThemePalette(value.theme);
  }
  if (isRecord(value.prefs)) {
    const prefs: NonNullable<ConfigBackupSettings["prefs"]> = {};
    const termScale = clampScale(
      value.prefs.termFontScale,
      TERM_SCALE_MIN,
      TERM_SCALE_MAX,
      TERM_SCALE_STEP,
    );
    if (termScale !== undefined) prefs.termFontScale = termScale;
    if (typeof value.prefs.termTimestamps === "boolean") {
      prefs.termTimestamps = value.prefs.termTimestamps;
    }
    if (isRecord(value.prefs.uiFontScale)) {
      const sidebar = clampScale(
        value.prefs.uiFontScale.sidebar,
        UI_SCALE_MIN,
        UI_SCALE_MAX,
        UI_SCALE_STEP,
      );
      const files = clampScale(
        value.prefs.uiFontScale.files,
        UI_SCALE_MIN,
        UI_SCALE_MAX,
        UI_SCALE_STEP,
      );
      if (sidebar !== undefined || files !== undefined) {
        prefs.uiFontScale = {
          ...(sidebar !== undefined ? { sidebar } : {}),
          ...(files !== undefined ? { files } : {}),
        };
      }
    }
    if (Object.keys(prefs).length > 0) settings.prefs = prefs;
  }
  if (isRecord(value.layout)) {
    const layout: NonNullable<ConfigBackupSettings["layout"]> = {};
    if (value.layout.tabLayout === "scroll" || value.layout.tabLayout === "wrap") {
      layout.tabLayout = value.layout.tabLayout;
    }
    if (value.layout.filePanelSide === "left" || value.layout.filePanelSide === "right") {
      layout.filePanelSide = value.layout.filePanelSide;
    }
    if (value.layout.filePanelMode === "pinned" || value.layout.filePanelMode === "auto") {
      layout.filePanelMode = value.layout.filePanelMode;
    }
    if (value.layout.sidebarSide === "left" || value.layout.sidebarSide === "right") {
      layout.sidebarSide = value.layout.sidebarSide;
    }
    if (value.layout.sidebarMode === "pinned" || value.layout.sidebarMode === "auto") {
      layout.sidebarMode = value.layout.sidebarMode;
    }
    if (typeof value.layout.sidebarOpen === "boolean") {
      layout.sidebarOpen = value.layout.sidebarOpen;
    }
    const sidebarWidth = clampDockWidth(value.layout.sidebarWidth);
    if (sidebarWidth !== undefined) layout.sidebarWidth = sidebarWidth;
    const fileWidth = clampDockWidth(value.layout.fileWidth);
    if (fileWidth !== undefined) layout.fileWidth = fileWidth;
    if (Object.keys(layout).length > 0) settings.layout = layout;
  }
  if (Array.isArray(value.snippets)) {
    settings.snippets = normalizeSnippets(value.snippets);
  }
  if (Array.isArray(value.commandFavorites)) {
    settings.commandFavorites = normalizeCommandFavorites(value.commandFavorites);
  }
  if (isRecord(value.jarBackup)) {
    const jarBackup: Partial<JarBackupSettings> = {};
    if (typeof value.jarBackup.enabled === "boolean") {
      jarBackup.enabled = value.jarBackup.enabled;
    }
    if (typeof value.jarBackup.template === "string") {
      const template = value.jarBackup.template.trim();
      if (template && !validateJarBackupTemplate(template)) {
        jarBackup.template = template;
      }
    }
    if (Object.keys(jarBackup).length > 0) settings.jarBackup = jarBackup;
  }
  if (isRecord(value.commandRisk)) {
    const commandRisk: Partial<CommandRiskSettings> = {};
    if (typeof value.commandRisk.enabled === "boolean") {
      commandRisk.enabled = value.commandRisk.enabled;
    }
    if (Array.isArray(value.commandRisk.commands)) {
      commandRisk.commands = normalizeCommandRiskList(value.commandRisk.commands);
    }
    if (Object.keys(commandRisk).length > 0) settings.commandRisk = commandRisk;
  }
  return settings;
}

/** 解析配置文件；同时兼容旧版顶层为会话数组的 JSON。 */
export function parseConfigBackup(raw: string): ParsedConfigBackup {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("配置文件不是有效的 JSON");
  }
  if (Array.isArray(data)) {
    return {
      legacySessions: true,
      sessions: normalizeImportedSessions(data),
      settings: {},
    };
  }
  if (!isRecord(data)) {
    throw new Error("不是有效的 AcShell 配置文件");
  }
  if (data.kind !== CONFIG_KIND) {
    throw new Error("不是 AcShell 配置文件（缺少 kind: acshell-config）");
  }
  const version = Number(data.version);
  if (!Number.isFinite(version) || version < 1) {
    throw new Error("配置文件版本无效");
  }
  if (version > CONFIG_VERSION) {
    throw new Error(`配置文件版本较新（v${version}），请升级 AcShell 后再导入`);
  }
  return {
    legacySessions: false,
    sessions: normalizeImportedSessions(data.sessions),
    settings: parseSettings(data.settings),
  };
}

/** 统计一份已解析配置里是否有可应用的内容。 */
export function configImportSummary(plan: ParsedConfigBackup): {
  sessions: number;
  hasSettings: boolean;
  hasTheme: boolean;
  hasPrefs: boolean;
  hasLayout: boolean;
  hasSnippets: boolean;
  hasFavorites: boolean;
  hasJarBackup: boolean;
  hasCommandRisk: boolean;
} {
  const s = plan.settings;
  return {
    sessions: plan.sessions.length,
    hasSettings: Object.keys(s).length > 0,
    hasTheme: Boolean(s.theme),
    hasPrefs: Boolean(s.prefs),
    hasLayout: Boolean(s.layout),
    hasSnippets: Boolean(s.snippets),
    hasFavorites: Boolean(s.commandFavorites),
    hasJarBackup: Boolean(s.jarBackup),
    hasCommandRisk: Boolean(s.commandRisk),
  };
}
