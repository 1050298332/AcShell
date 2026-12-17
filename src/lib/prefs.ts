/** 终端外观等本机偏好：字号与行时间戳，保存在 localStorage。 */

const FONT_KEY = "acshell.termFontSize";
export const TERM_FONT_EVENT = "acshell:term-font";
export const TERM_FONT_MIN = 9;
export const TERM_FONT_MAX = 28;

export function getTermFontSize(): number {
  const raw = Number(localStorage.getItem(FONT_KEY));
  return Number.isFinite(raw) && raw >= TERM_FONT_MIN && raw <= TERM_FONT_MAX
    ? raw
    : 13;
}

/** 修改字号并广播给所有已打开的终端；返回实际生效的值。 */
export function setTermFontSize(size: number): number {
  const next = Math.min(TERM_FONT_MAX, Math.max(TERM_FONT_MIN, Math.round(size)));
  localStorage.setItem(FONT_KEY, String(next));
  window.dispatchEvent(new CustomEvent(TERM_FONT_EVENT, { detail: next }));
  return next;
}

export function resetTermFontSize(): number {
  return setTermFontSize(13);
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
