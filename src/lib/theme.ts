/**
 * 全局配色主题：文字、模块背景与边框色都保存在本机 localStorage，
 * 通过根元素 CSS 变量即时生效。
 */

export const THEME_TEXT_KEYS = [
  "text",
  "textDim",
  "muted",
  "textFaint",
  "accent",
  "info",
  "warn",
  "danger",
] as const;

export const THEME_SURFACE_KEYS = [
  "bg",
  "sidebarBg",
  "filesBg",
  "tabbarBg",
  "statusBg",
  "panelBg",
  "controlBg",
  "hoverBg",
] as const;

export const THEME_BORDER_KEYS = [
  "line",
  "lineStrong",
  "sidebarLine",
  "filesLine",
  "tabbarLine",
  "panelLine",
] as const;

export const THEME_COLOR_KEYS = [
  ...THEME_TEXT_KEYS,
  ...THEME_SURFACE_KEYS,
  ...THEME_BORDER_KEYS,
] as const;

export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];
export type ThemePalette = Record<ThemeColorKey, string>;

export interface ThemePreset {
  id: string;
  name: string;
  description: string;
  colors: ThemePalette;
}

export const THEME_EVENT = "acshell:theme";
const THEME_STORAGE_KEY = "acshell.theme.palette";

export const DEFAULT_THEME: ThemePalette = {
  // 全局文字与语义色
  text: "#dde4ee",
  textDim: "#9aa8ba",
  muted: "#6d7d91",
  textFaint: "#5f6f83",
  accent: "#38d9a9",
  info: "#8fd6ff",
  warn: "#ffb454",
  danger: "#ff6b6b",
  // 模块背景
  bg: "#080b10",
  sidebarBg: "#0b0f16",
  filesBg: "#0b0f16",
  tabbarBg: "#0b0f16",
  statusBg: "#0b0f16",
  panelBg: "#0e141d",
  controlBg: "#101722",
  hoverBg: "#1a2636",
  // 模块边框与分隔线
  line: "#1b2431",
  lineStrong: "#263445",
  sidebarLine: "#1b2431",
  filesLine: "#1b2431",
  tabbarLine: "#1b2431",
  panelLine: "#2a3d52",
};

export const LIGHT_THEME: ThemePalette = {
  // 明亮主题：浅色背景、深色文字，语义色保持足够对比度
  text: "#1a2330",
  textDim: "#44526a",
  muted: "#5c6b80",
  textFaint: "#6b7a90",
  accent: "#087459",
  info: "#1d6fa5",
  warn: "#a65b00",
  danger: "#c93b3b",
  bg: "#f6f8fb",
  sidebarBg: "#eef2f7",
  filesBg: "#f1f5f9",
  tabbarBg: "#eef2f7",
  statusBg: "#eef2f7",
  panelBg: "#ffffff",
  controlBg: "#ffffff",
  hoverBg: "#dfe7f0",
  line: "#d8e0ea",
  lineStrong: "#bfcbda",
  sidebarLine: "#d8e0ea",
  filesLine: "#d8e0ea",
  tabbarLine: "#d8e0ea",
  panelLine: "#c4d0df",
};

function presetColors(overrides: Partial<ThemePalette>): ThemePalette {
  return { ...DEFAULT_THEME, ...overrides };
}

/** 预设示例：同时调整文字、模块背景与边框，保持同一套可读的明暗关系。 */
export const THEME_PRESETS: ThemePreset[] = [
  {
    id: "default",
    name: "深海青绿",
    description: "默认配色",
    colors: DEFAULT_THEME,
  },
  {
    id: "light",
    name: "明亮日间",
    description: "清爽浅色",
    colors: LIGHT_THEME,
  },
  {
    id: "aurora",
    name: "极光蓝",
    description: "清冷深海蓝",
    colors: presetColors({
      text: "#e6f3ff",
      textDim: "#a6c1df",
      muted: "#778fa9",
      textFaint: "#647a93",
      accent: "#5aa9ff",
      info: "#9bd8ff",
      warn: "#ffc857",
      danger: "#ff7a8a",
      bg: "#070d17",
      sidebarBg: "#0a1320",
      filesBg: "#09121e",
      tabbarBg: "#0a1320",
      statusBg: "#0a1320",
      panelBg: "#0d1828",
      controlBg: "#112036",
      hoverBg: "#1b3150",
      line: "#1b2e48",
      lineStrong: "#294566",
      sidebarLine: "#1b2e48",
      filesLine: "#1b2e48",
      tabbarLine: "#1b2e48",
      panelLine: "#2d4a6d",
    }),
  },
  {
    id: "amber",
    name: "暖阳琥珀",
    description: "温暖棕黑",
    colors: presetColors({
      text: "#f8ead8",
      textDim: "#ceb79a",
      muted: "#a08b72",
      textFaint: "#856f58",
      accent: "#ff9f43",
      info: "#9ad4ff",
      warn: "#ffd166",
      danger: "#ff8066",
      bg: "#100c08",
      sidebarBg: "#17120d",
      filesBg: "#16110c",
      tabbarBg: "#17120d",
      statusBg: "#17120d",
      panelBg: "#1c1610",
      controlBg: "#241c14",
      hoverBg: "#35291c",
      line: "#35291c",
      lineStrong: "#4b3a28",
      sidebarLine: "#35291c",
      filesLine: "#35291c",
      tabbarLine: "#35291c",
      panelLine: "#57432e",
    }),
  },
  {
    id: "sakura",
    name: "樱花紫",
    description: "柔和樱紫",
    colors: presetColors({
      text: "#f8ebff",
      textDim: "#cbb6df",
      muted: "#9a83ae",
      textFaint: "#806b93",
      accent: "#d59bf2",
      info: "#9ccfff",
      warn: "#ffcf8a",
      danger: "#ff7f9e",
      bg: "#100a14",
      sidebarBg: "#170f1d",
      filesBg: "#160e1c",
      tabbarBg: "#170f1d",
      statusBg: "#170f1d",
      panelBg: "#1c1324",
      controlBg: "#251a30",
      hoverBg: "#362545",
      line: "#35243f",
      lineStrong: "#4b355a",
      sidebarLine: "#35243f",
      filesLine: "#35243f",
      tabbarLine: "#35243f",
      panelLine: "#583d69",
    }),
  },
  {
    id: "forest",
    name: "森林绿",
    description: "沉静林绿",
    colors: presetColors({
      text: "#e8f5ea",
      textDim: "#aac7b2",
      muted: "#7f9b89",
      textFaint: "#698271",
      accent: "#63d69b",
      info: "#8fd6d5",
      warn: "#e6c76f",
      danger: "#ff7d7d",
      bg: "#07100c",
      sidebarBg: "#0a1611",
      filesBg: "#091510",
      tabbarBg: "#0a1611",
      statusBg: "#0a1611",
      panelBg: "#0d1c16",
      controlBg: "#11251c",
      hoverBg: "#1b3829",
      line: "#1b3327",
      lineStrong: "#294b3a",
      sidebarLine: "#1b3327",
      filesLine: "#1b3327",
      tabbarLine: "#1b3327",
      panelLine: "#2e5742",
    }),
  },
  {
    id: "graphite",
    name: "极简灰白",
    description: "低调中性灰",
    colors: presetColors({
      text: "#f2f4f7",
      textDim: "#b8c1cc",
      muted: "#8995a3",
      textFaint: "#707c8b",
      accent: "#dbe3ec",
      info: "#b8d8ff",
      warn: "#e8d298",
      danger: "#ff8a8a",
      bg: "#0b0c0e",
      sidebarBg: "#111214",
      filesBg: "#101113",
      tabbarBg: "#111214",
      statusBg: "#111214",
      panelBg: "#15171a",
      controlBg: "#1d2024",
      hoverBg: "#2b2f35",
      line: "#26292e",
      lineStrong: "#383d45",
      sidebarLine: "#26292e",
      filesLine: "#26292e",
      tabbarLine: "#26292e",
      panelLine: "#444a54",
    }),
  },
];

function parseHex(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const value = parseInt(match[1], 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex(rgb: number[]): string {
  return `#${rgb
    .map((channel) =>
      Math.max(0, Math.min(255, Math.round(channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function relativeLuminance(color: string): number {
  const rgb = parseHex(color) ?? [0, 0, 0];
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * linear(rgb[0]) +
    0.7152 * linear(rgb[1]) +
    0.0722 * linear(rgb[2])
  );
}

/** 根据工作区底色判断当前是否为浅色主题。 */
export function isLightPalette(palette: ThemePalette): boolean {
  return relativeLuminance(palette.bg || DEFAULT_THEME.bg) > 0.5;
}

export function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

/** 将用户输入规范为小写 #rrggbb；非法值返回 null。 */
export function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  return isHexColor(trimmed) ? trimmed.toLowerCase() : null;
}

/** 按比例把颜色向另一颜色混合，用于生成悬停、边框等派生色。 */
export function mixHex(color: string, other: string, amount: number): string {
  const from = parseHex(color) ?? [0, 0, 0];
  const to = parseHex(other) ?? [255, 255, 255];
  const t = Math.max(0, Math.min(1, amount));
  return toHex(from.map((channel, index) => channel + (to[index] - channel) * t));
}

export function rgbChannels(color: string): string {
  return (parseHex(color) ?? [0, 0, 0]).join(", ");
}

export function hexToRgba(color: string, alpha: number): string {
  return `rgba(${rgbChannels(color)}, ${Math.max(0, Math.min(1, alpha))})`;
}

/** 强调色背景上的文字：亮色用深墨色，暗色改用浅色，保证可读。 */
function accentInk(color: string): string {
  return relativeLuminance(color) > 0.32 ? "#04231b" : "#f2f7f5";
}

export function normalizeThemePalette(input: unknown): ThemePalette {
  const source =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>)
      : {};
  const next = { ...DEFAULT_THEME };
  for (const key of THEME_COLOR_KEYS) {
    const value = source[key];
    if (typeof value === "string" && isHexColor(value)) {
      next[key] = value.toLowerCase();
    }
  }
  return next;
}

export function getThemePalette(): ThemePalette {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw) return normalizeThemePalette(JSON.parse(raw));
  } catch {
    // 忽略损坏的本地存储或禁用存储的情况
  }
  return { ...DEFAULT_THEME };
}

export function applyThemePalette(
  palette: ThemePalette,
  root: HTMLElement = document.documentElement,
): void {
  const next = normalizeThemePalette(palette);
  const light = isLightPalette(next);
  const set = (name: string, value: string) => root.style.setProperty(name, value);

  root.style.colorScheme = light ? "light" : "dark";
  root.dataset.themeTone = light ? "light" : "dark";

  // 全局文字与语义色
  set("--text", next.text);
  set("--text-dim", next.textDim);
  set("--muted", next.muted);
  set("--text-faint", next.textFaint);
  set("--accent", next.accent);
  set("--accent-rgb", rgbChannels(next.accent));
  if (!light && next.accent === DEFAULT_THEME.accent) {
    // 默认强调色沿用原有按钮渐变与深色文字，保持初始观感不变。
    set("--accent-light", "#2fd6a5");
    set("--accent-dim", "#1f9d7d");
    set("--accent-light-hover", "#43e5b3");
    set("--accent-dim-hover", "#22be92");
    set("--accent-ink", "#04231b");
  } else if (light) {
    // 浅色背景上的主按钮：压低渐变亮度，保证浅色文字可读。
    set("--accent-light", mixHex(next.accent, "#ffffff", 0.06));
    set("--accent-dim", mixHex(next.accent, "#000000", 0.2));
    set("--accent-light-hover", mixHex(next.accent, "#ffffff", 0.1));
    set("--accent-dim-hover", mixHex(next.accent, "#000000", 0.14));
    set("--accent-ink", accentInk(next.accent));
  } else {
    set("--accent-light", mixHex(next.accent, "#ffffff", 0.1));
    set("--accent-dim", mixHex(next.accent, "#000000", 0.28));
    set("--accent-light-hover", mixHex(next.accent, "#ffffff", 0.22));
    set("--accent-dim-hover", mixHex(next.accent, "#000000", 0.18));
    set("--accent-ink", accentInk(next.accent));
  }
  set("--info", next.info);
  set("--info-rgb", rgbChannels(next.info));
  set("--warn", next.warn);
  set("--warn-rgb", rgbChannels(next.warn));
  set("--danger", next.danger);
  set("--danger-rgb", rgbChannels(next.danger));

  // 模块背景：按模块使用各自的变量，避免改动一处牵连全部区域。
  set("--bg", next.bg);
  set("--sidebar-bg", next.sidebarBg);
  set("--files-bg", next.filesBg);
  set("--tabbar-bg", next.tabbarBg);
  set("--status-bg", next.statusBg);
  set("--panel-bg", next.panelBg);
  set("--control-bg", next.controlBg);
  set("--hover-bg", next.hoverBg);
  // 兼容旧样式仍引用的语义变量
  set("--bg-1", next.panelBg);
  set("--bg-2", next.controlBg);
  set("--bg-3", next.hoverBg);

  // 边框与分隔线
  set("--line", next.line);
  set("--line-2", next.lineStrong);
  set("--sidebar-line", next.sidebarLine);
  set("--files-line", next.filesLine);
  set("--tabbar-line", next.tabbarLine);
  set("--panel-line", next.panelLine);

  // 由主题色自动派生的悬停、选中与遮罩色，兼容深浅背景。
  set("--sidebar-hover", mixHex(next.sidebarBg, next.text, 0.08));
  set("--files-hover", mixHex(next.filesBg, next.text, 0.07));
  set("--files-raised", mixHex(next.filesBg, next.text, 0.04));
  set("--tabbar-hover", mixHex(next.tabbarBg, next.text, 0.08));
  set("--tabbar-active", mixHex(next.tabbarBg, next.text, 0.14));
  set("--panel-hover", mixHex(next.panelBg, next.text, 0.07));
  set("--panel-active", mixHex(next.panelBg, next.text, 0.12));
  const panelLight = relativeLuminance(next.panelBg) > 0.5;
  set(
    "--panel-sunken",
    panelLight
      ? mixHex(next.panelBg, next.text, 0.05)
      : relativeLuminance(next.panelBg) < 0.35
        ? mixHex(next.panelBg, "#000000", 0.18)
        : mixHex(next.panelBg, "#ffffff", 0.55),
  );
  set("--bg-raised", mixHex(next.bg, next.text, 0.04));
  set("--line-hover", mixHex(next.lineStrong, next.text, 0.12));
  set("--scroll-thumb", mixHex(next.lineStrong, next.text, 0.06));
  set("--scroll-thumb-hover", mixHex(next.lineStrong, next.text, 0.2));
  set("--modal-mask", light ? "rgba(15, 23, 42, 0.32)" : hexToRgba(next.bg, 0.68));
  set("--term-overlay-bg", hexToRgba(next.bg, 0.94));

  // 浅色主题使用更柔和的阴影；先用深色文字形成对比，避免白底上出现黑块。
  set("--shadow-soft", light ? "rgba(15, 23, 42, 0.12)" : "rgba(0, 0, 0, 0.45)");
  set("--shadow-pop", light ? "rgba(15, 23, 42, 0.16)" : "rgba(0, 0, 0, 0.58)");
  set("--shadow-modal", light ? "rgba(15, 23, 42, 0.22)" : "rgba(0, 0, 0, 0.6)");
  set("--contrast-rgb", light ? "15, 23, 42" : "255, 255, 255");
  set("--inline-mask", light ? "rgba(15, 23, 42, 0.24)" : "rgba(0, 0, 0, 0.42)");
  set("--drop-mask", light ? "rgba(15, 23, 42, 0.3)" : "rgba(4, 7, 11, 0.68)");
  set(
    "--drop-zone-bg",
    light ? "rgba(255, 255, 255, 0.88)" : "rgba(14, 20, 29, 0.62)",
  );
  set("--drop-veil-bg", hexToRgba(next.bg, light ? 0.9 : 0.86));
  set(
    "--drop-text-shadow",
    light ? "none" : "0 2px 12px rgba(0, 0, 0, 0.6)",
  );
}

export function setThemePalette(palette: ThemePalette): ThemePalette {
  const next = normalizeThemePalette(palette);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  applyThemePalette(next);
  window.dispatchEvent(
    new CustomEvent<ThemePalette>(THEME_EVENT, { detail: next }),
  );
  return next;
}

export function resetThemePalette(): ThemePalette {
  return setThemePalette(DEFAULT_THEME);
}

/** 返回当前配色对应的预设 id；经过微调后返回 null。 */
export function themePresetIdFor(palette: ThemePalette): string | null {
  const normalized = normalizeThemePalette(palette);
  const matched = THEME_PRESETS.find((preset) =>
    THEME_COLOR_KEYS.every((key) => preset.colors[key] === normalized[key]),
  );
  return matched?.id ?? null;
}
