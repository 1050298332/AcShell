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
  files: { side: "left", mode: "pinned" },
};

export function isDefaultManagerLayout(layout: ManagerLayout): boolean {
  return (
    layout.sessions.side === DEFAULT_MANAGER_LAYOUT.sessions.side &&
    layout.sessions.mode === DEFAULT_MANAGER_LAYOUT.sessions.mode &&
    layout.files.side === DEFAULT_MANAGER_LAYOUT.files.side &&
    layout.files.mode === DEFAULT_MANAGER_LAYOUT.files.mode
  );
}
