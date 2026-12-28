import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Terminal, type IMarker, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import type { OpenInfo, Session, Tab, TabStatus } from "../types";
import { api, errText } from "../lib/api";
import { attachTerm, bytesToB64 } from "../lib/bus";
import {
  getTermFontScale,
  getTermFontSize,
  getTermMotdEnabled,
  getTermTimestamps,
  resetTermFontScale,
  setTermFontScale,
  TERM_FONT_EVENT,
  TERM_SCALE_MAX,
  TERM_SCALE_MIN,
  TERM_SCALE_STEP,
  TERM_STAMP_EVENT,
  termFontSizeForScale,
  toggleTermTimestamps,
} from "../lib/prefs";
import {
  computeCommandHint,
  flavorOfSession,
  type CommandInfo,
  type ShellFlavor,
} from "../lib/commands";
import {
  analyzeCommandRisk,
  stripShellPrompt,
  type CommandRiskResult,
} from "../lib/commandRisk";
import { CommandRiskDialog } from "./CommandRiskDialog";
import { readClipboard, writeClipboard } from "../lib/clipboard";
import {
  getThemePalette,
  hexToRgba,
  isLightPalette,
  mixHex,
  THEME_EVENT,
  type ThemePalette,
} from "../lib/theme";
import { copyToClipboard, openContextMenu } from "./ContextMenu";
import {
  IconBook,
  IconClock,
  IconClose,
  IconCopy,
  IconFolder,
  IconPaste,
  IconPower,
} from "./Icons";

interface HintState {
  mode: "prefix" | "usage";
  items: CommandInfo[];
  command: CommandInfo | null;
  /** 当前用上下键选中的候选项索引；未手动选择时默认 0（首项） */
  selected: number;
  /** 相对终端区域左上角的定位 */
  left: number;
  top: number;
  above: boolean;
}

/** 固定选区配色：不取自主题 accent，切换任何主题预设都保持一致的高对比选区。 */
const TERM_SELECTION: Pick<
  ITheme,
  "selectionBackground" | "selectionInactiveBackground" | "selectionForeground"
> = {
  selectionBackground: "#2563eb",
  selectionInactiveBackground: "#1d4ed8",
  selectionForeground: "#ffffff",
};

export const FOCUS_TERMINAL_EVENT = "acshell:focus-terminal";

/** 请求键盘焦点回到当前活动终端（弹窗关闭、状态栏操作后调用）。 */
export function focusActiveTerminal() {
  window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT));
}

/** 自动聚焦终端前检查：弹窗打开或用户正在终端查找框输入时不要抢焦点。 */
function canAutoFocusTerminal(active: boolean): boolean {
  if (!active) return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return true;
  if (el.closest(".modal-mask")) return false;
  if (el.classList.contains("xterm-helper-textarea")) return true;
  if (el.closest(".term-search")) return false;
  // 新建连接后即使用户曾在侧栏搜索框输入，也应把焦点交给刚就绪的终端
  return true;
}

function terminalThemeFor(palette: ThemePalette): ITheme {
  if (isLightPalette(palette)) {
    // 浅色终端使用深色 ANSI 色，避免亮色文字在白底上看不清。
    return {
      background: palette.bg,
      foreground: palette.text,
      cursor: palette.accent,
      cursorAccent: palette.bg,
      ...TERM_SELECTION,
      black: palette.text,
      red: palette.danger,
      green: palette.accent,
      yellow: palette.warn,
      blue: palette.info,
      magenta: "#8a3fb0",
      cyan: "#0b6f82",
      white: palette.muted,
      brightBlack: palette.muted,
      brightRed: mixHex(palette.danger, "#000000", 0.18),
      brightGreen: mixHex(palette.accent, "#000000", 0.16),
      brightYellow: mixHex(palette.warn, "#000000", 0.16),
      brightBlue: mixHex(palette.info, "#000000", 0.16),
      brightMagenta: "#77309b",
      brightCyan: "#09596a",
      brightWhite: palette.textDim,
    };
  }
  return {
    background: palette.bg,
    foreground: palette.text,
    cursor: palette.accent,
    cursorAccent: palette.bg,
    ...TERM_SELECTION,
    black: palette.line,
    red: palette.danger,
    green: palette.accent,
    yellow: palette.warn,
    blue: palette.info,
    magenta: "#c792ea",
    cyan: mixHex(palette.accent, palette.info, 0.55),
    white: palette.textDim,
    brightBlack: palette.muted,
    brightRed: mixHex(palette.danger, "#ffffff", 0.28),
    brightGreen: mixHex(palette.accent, "#ffffff", 0.28),
    brightYellow: mixHex(palette.warn, "#ffffff", 0.22),
    brightBlue: mixHex(palette.info, "#ffffff", 0.22),
    brightMagenta: "#dbb2ff",
    brightCyan: mixHex(mixHex(palette.accent, palette.info, 0.55), "#ffffff", 0.2),
    brightWhite: mixHex(palette.text, "#ffffff", 0.22),
  };
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

const MONO =
  '"JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, "Noto Sans Mono CJK SC", monospace';

/** sudo / su / ssh / 中文提示等密码输入提示（只看输出当前行末尾） */
const PASSWORD_PROMPT_RE =
  /(?:password|passphrase|passwd|\bpin\b|verification code|one[- ]time (?:code|password)|\botp\b|密码|口令|验证码)[^\r\n]{0,120}[:：]\s*$/i;

function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/\x1b[@-_]/g, "");
}

export function TerminalPane({
  tab,
  session,
  active,
  showFiles,
  onInfo,
  onStatus,
  onFailed,
  onRetry,
  onCloseTab,
  onToggleFiles,
  onShowCommands,
  onToast,
}: {
  tab: Tab;
  session: Session;
  active: boolean;
  showFiles: boolean;
  onInfo: (termId: string, info: OpenInfo) => void;
  onStatus: (termId: string, status: TabStatus, error?: string) => void;
  onFailed: (termId: string, message: string) => void;
  onRetry: (termId: string) => void;
  onCloseTab: (termId: string) => void;
  onToggleFiles: () => void;
  onShowCommands: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const cbRef = useRef({ onInfo, onStatus, onFailed });
  cbRef.current = { onInfo, onStatus, onFailed };

  // 终端内查找
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ index: number; count: number } | null>(null);
  const [termScale, setTermScale] = useState(getTermFontScale());
  const [stampsOn, setStampsOn] = useState(getTermTimestamps());
  const [riskPrompt, setRiskPrompt] = useState<CommandRiskResult | null>(null);
  const riskOpenRef = useRef(false);
  const riskActionsRef = useRef<{ confirm: () => void; cancel: () => void } | null>(null);

  // 输入行跟踪与命令中文提示
  const lineRef = useRef("");
  const hintRef = useRef<HintState | null>(null);
  const completeRef = useRef<(name: string) => void>(() => {});
  const [hint, setHint] = useState<HintState | null>(null);
  // 当前终端该用哪套命令提示：Linux / CMD / PowerShell
  const flavorRef = useRef<ShellFlavor>(
    flavorOfSession(session.kind, tab.shell, session.shell),
  );
  flavorRef.current = flavorOfSession(session.kind, tab.shell, session.shell);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    lineRef.current = "";
    hintRef.current = null;
    riskOpenRef.current = false;
    riskActionsRef.current = null;
    setRiskPrompt(null);
    setHint(null);

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      cursorInactiveStyle: "bar",
      fontSize: getTermFontSize(),
      lineHeight: 1.25,
      fontFamily: MONO,
      theme: terminalThemeFor(getThemePalette()),
      scrollback: 20000,
      macOptionIsMeta: true,
      allowTransparency: false,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    const search = new SearchAddon();
    term.loadAddon(search);
    searchRef.current = search;
    const searchSub = search.onDidChangeResults((ev) => {
      setResult(
        ev.resultCount > 0
          ? { index: ev.resultIndex, count: ev.resultCount }
          : { index: -1, count: 0 },
      );
    });
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    const tryFit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch {
        /* 面板隐藏时忽略 */
      }
    };
    tryFit();

    const applyHint = (next: HintState | null) => {
      if (!hintRef.current && !next) return;
      hintRef.current = next;
      setHint(next);
    };

    // ---- 每行输出时间戳：只用一个锚点标记追踪滚动裁剪，时间戳按绝对行号记录 ----
    let stampsOn = getTermTimestamps();
    const stampMap = new Map<number, number>();
    let stampTrim = 0;
    let stampSentinel: IMarker | null = null;
    let stampSentinelBuf = 0;
    let stampSentinelTrim = 0;

    const stampLayer = document.createElement("div");
    stampLayer.className = "term-stamps";
    host.appendChild(stampLayer);
    const stampPool: HTMLDivElement[] = [];
    let screenEl = host.querySelector(".xterm-screen") as HTMLElement | null;
    const getScreenEl = () =>
      (screenEl ??= host.querySelector(".xterm-screen") as HTMLElement | null);

    // 自绘竖线光标：不依赖 xterm 在空单元格上宽度为 0 的光标节点，行尾也能稳定显示并闪烁
    const caretEl = document.createElement("div");
    caretEl.className = "term-caret";
    caretEl.setAttribute("aria-hidden", "true");
    host.appendChild(caretEl);
    // 记录最近一次可用的单元格尺寸，供空格 / 空单元格光标节点包围盒异常时回退计算
    let caretCellW = 0;
    let caretCellH = 0;
    const drawCaret = (hr: DOMRect, sr: DOMRect | null) => {
      if (hr.width <= 0 || hr.height <= 0) {
        caretEl.style.display = "none";
        return;
      }
      // xterm 隐藏光标（滚动回看、备用屏幕应用关闭光标）时不会渲染 .xterm-cursor，此时不显示自绘光标
      const cursorEl = host.querySelector(".xterm-cursor") as HTMLElement | null;
      if (!cursorEl) {
        caretEl.style.display = "none";
        return;
      }
      const cr = cursorEl.getBoundingClientRect();
      if (cr.height > 0) {
        if (cr.width > 0) {
          caretCellW = cr.width;
          caretCellH = cr.height;
        }
        // 正常情况直接跟随 xterm 光标节点，与该渲染行字体、字距和 DPI 精确对齐
        caretEl.style.display = "block";
        caretEl.style.left = `${cr.left - hr.left}px`;
        caretEl.style.top = `${cr.top - hr.top}px`;
        caretEl.style.height = `${cr.height}px`;
        return;
      }
      // 空格 / 行尾空单元格上 xterm 的光标节点可能高度为 0，改用屏幕矩形与
      // 缓冲区光标行列计算位置，保证输入空格时竖线光标仍然可见。
      if (!sr || sr.width <= 0 || sr.height <= 0) {
        caretEl.style.display = "none";
        return;
      }
      const cols = Math.max(1, term.cols);
      const rows = Math.max(1, term.rows);
      const buf = term.buffer.active;
      const cellW = caretCellW > 0 ? caretCellW : sr.width / cols;
      const cellH = caretCellH > 0 ? caretCellH : sr.height / rows;
      const cx = Math.max(0, Math.min(buf.cursorX, cols - 1));
      const cy = Math.max(0, Math.min(buf.cursorY, rows - 1));
      caretEl.style.display = "block";
      caretEl.style.left = `${sr.left - hr.left + cx * cellW}px`;
      caretEl.style.top = `${sr.top - hr.top + cy * cellH}px`;
      caretEl.style.height = `${cellH}px`;
    };

    const anchorStampSentinel = (cur: number, trim: number) => {
      if (stampSentinel && !stampSentinel.isDisposed) {
        try {
          stampSentinel.dispose();
        } catch {
          /* ignore */
        }
      }
      stampSentinelBuf = cur;
      stampSentinelTrim = trim;
      try {
        stampSentinel = term.registerMarker(0);
      } catch {
        stampSentinel = null;
      }
    };

    const syncStampTrim = () => {
      const b = term.buffer.active;
      const cur = b.baseY + b.cursorY;
      if (!stampSentinel || stampSentinel.isDisposed || stampSentinel.line < 0) {
        // 标记被清屏等操作移除，无法计算裁剪量：重置时间戳并重新锚定
        stampMap.clear();
        stampTrim = 0;
        anchorStampSentinel(cur, 0);
        return;
      }
      stampTrim = stampSentinelTrim + Math.max(0, stampSentinelBuf - stampSentinel.line);
      if (stampSentinel.line < 128) {
        anchorStampSentinel(cur, stampTrim);
      }
      if (stampMap.size > 24000) {
        for (const k of stampMap.keys()) {
          if (k < stampTrim) stampMap.delete(k);
          else if (stampMap.size > 21000) stampMap.delete(k);
          else break;
        }
      }
    };

    let drawScheduled = false;
    let stampsDirty = true;
    let caretDirty = true;
    const drawStamps = (hr: DOMRect, sr: DOMRect | null) => {
      if (!stampsOn) {
        for (const d of stampPool) d.style.display = "none";
        return;
      }
      const b = term.buffer.active;
      if (b.type === "alternate") {
        for (const d of stampPool) d.style.display = "none";
        return;
      }
      if (!sr) {
        for (const d of stampPool) d.style.display = "none";
        return;
      }
      const rowH = sr.height / Math.max(1, term.rows);
      const top0 = sr.top - hr.top;
      const fontPx = Math.max(9, Math.min(11, (term.options.fontSize ?? 13) - 2));
      const viewportY = b.viewportY;
      // 当前光标所在行是正在输入的当前行（或尚未写完的输出行），不显示时间戳，
      // 避免输入期间时间一直停在提示符出现时刻造成误导。
      const curAbs = b.baseY + b.cursorY;
      let curStart = curAbs;
      while (curStart > 0) {
        const curLine = b.getLine(curStart);
        if (!curLine || !curLine.isWrapped) break;
        curStart--;
      }
      let used = 0;
      for (let row = 0; row < term.rows; row++) {
        const abs = viewportY + row;
        if (abs >= curStart && abs <= curAbs) continue;
        const ts = stampMap.get(abs + stampTrim);
        if (!ts) continue;
        const line = b.getLine(abs);
        if (!line || line.isWrapped) continue;
        if (!line.translateToString(true).trim()) continue;
        let el = stampPool[used];
        if (!el) {
          el = document.createElement("div");
          el.className = "term-stamp-row";
          stampLayer.appendChild(el);
          stampPool.push(el);
        }
        el.style.display = "block";
        el.style.top = `${top0 + row * rowH}px`;
        el.style.height = `${rowH}px`;
        el.style.lineHeight = `${rowH}px`;
        el.style.fontSize = `${fontPx}px`;
        const d = new Date(ts);
        const text = `[${String(d.getHours()).padStart(2, "0")}:${String(
          d.getMinutes(),
        ).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}]`;
        if (el.textContent !== text) el.textContent = text;
        used++;
      }
      for (let i = used; i < stampPool.length; i++) stampPool[i].style.display = "none";
    };

    const scheduleDraw = (stamps = true, caret = true) => {
      if (stamps) stampsDirty = true;
      if (caret) caretDirty = true;
      if (drawScheduled) return;
      drawScheduled = true;
      requestAnimationFrame(() => {
        drawScheduled = false;
        const doStamps = stampsDirty;
        const doCaret = caretDirty;
        stampsDirty = false;
        caretDirty = false;
        if (!doStamps && !doCaret) return;
        const hr = host.getBoundingClientRect();
        const s = getScreenEl();
        const sr = s ? s.getBoundingClientRect() : null;
        if (doStamps) drawStamps(hr, sr);
        if (doCaret) drawCaret(hr, sr);
      });
    };

    // 换行时给刚结束的那一行补上时间戳（若尚未记录）
    const onLineFeed = () => {
      const b = term.buffer.active;
      if (b.type !== "alternate") {
        syncStampTrim();
        const cur = b.baseY + b.cursorY;
        const prevId = cur - 1 + stampTrim;
        if (cur > 0 && prevId >= stampTrim && !stampMap.has(prevId)) {
          stampMap.set(prevId, Date.now());
        }
      }
      scheduleDraw();
    };

    const onWriteParsed = () => {
      const b = term.buffer.active;
      if (b.type !== "alternate") {
        syncStampTrim();
        const cur = b.baseY + b.cursorY;
        const id = cur + stampTrim;
        if (!stampMap.has(id)) stampMap.set(id, Date.now());
      }
      scheduleDraw();
    };

    const setStampsEnabled = (on: boolean) => {
      stampsOn = on;
      scheduleDraw();
      requestAnimationFrame(() => {
        tryFit();
        api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
        scheduleDraw();
      });
    };

    const onStampPref = (ev: Event) => {
      const on = !!(ev as CustomEvent<boolean>).detail;
      setStampsOn(on);
      setStampsEnabled(on);
    };
    window.addEventListener(TERM_STAMP_EVENT, onStampPref);

    anchorStampSentinel(term.buffer.active.baseY + term.buffer.active.cursorY, 0);
    let lastCaretRow = -1;
    const stampSubs = [
      term.onLineFeed(onLineFeed),
      term.onWriteParsed(onWriteParsed),
      term.onRender(() => scheduleDraw()),
      term.onScroll(() => scheduleDraw()),
      term.onCursorMove(() => {
        const row = term.buffer.active.cursorY;
        if (row !== lastCaretRow) {
          lastCaretRow = row;
          scheduleDraw(true, true);
        } else {
          scheduleDraw(false, true);
        }
      }),
    ];

    // 字号变化（本面板或其它面板触发）时同步重排
    const onFont = (ev: Event) => {
      const scale = (ev as CustomEvent<number>).detail;
      if (!Number.isFinite(scale)) return;
      term.options.fontSize = termFontSizeForScale(scale);
      setTermScale(scale);
      tryFit();
      api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
      if (hintRef.current) refreshHint();
      scheduleDraw();
    };
    window.addEventListener(TERM_FONT_EVENT, onFont);

    // 主题文字配色变化时立即刷新终端与搜索高亮
    const onThemeChange = () => {
      try {
        term.options.theme = terminalThemeFor(getThemePalette());
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch {
        /* 终端未就绪时忽略 */
      }
    };
    window.addEventListener(THEME_EVENT, onThemeChange);

    // 密码提示检测：远端 / 本地 shell 读取密码时关闭回显，
    // 根据输出末尾提示进入密码输入状态，期间清空并屏蔽命令提示框。
    const decoder = new TextDecoder("utf-8");
    let outTail = "";
    let passMode = false;
    // 方向键 / 历史命令 / Tab 补全 / 光标移动后，lineRef 不再可靠；回车时改为读取终端缓冲区
    let lineUnsynced = false;
    // 当前输入行开始处的提示符快照（含颜色被过滤后的纯文本），用于从终端缓冲区安全剥离提示符，
    // 避免自定义 / 多主题提示符导致提取出的命令行不完整而漏检风险命令。
    let promptPrefix = "";
    // 记录最近一次输入 / 终端输出时间，用于在读取缓冲区前等待 shell 回显追上输入
    let lastInputAt = 0;
    let lastOutputAt = 0;
    let disposed = false;
    let settleTimer = 0;
    const inspectOutput = (bytes: Uint8Array) => {
      const piece = decoder.decode(bytes, { stream: true });
      const clearAt = piece.search(/\x1b\[(?:2|3)J/);
      const altAt = piece.search(/\x1b\[\?1049h/);
      if (clearAt >= 0) {
        const b = term.buffer.active;
        // 只处理普通屏幕内的清屏；进入备用屏幕（vim / top 等）时的重绘不动历史时间戳
        if (b.type !== "alternate" && !(altAt >= 0 && altAt < clearAt)) {
          for (let row = 0; row < term.rows; row++) {
            stampMap.delete(b.baseY + row + stampTrim);
          }
        }
      }
      outTail += piece;
      if (outTail.length > 600) outTail = outTail.slice(-600);
      const plain = stripAnsi(outTail);
      const lastLine = plain
        .slice(Math.max(plain.lastIndexOf("\n"), plain.lastIndexOf("\r")) + 1)
        .trimEnd();
      if (PASSWORD_PROMPT_RE.test(lastLine)) {
        if (!passMode) {
          passMode = true;
          outTail = "";
          lineRef.current = "";
          lineUnsynced = false;
          promptPrefix = "";
          applyHint(null);
        }
      } else if (passMode && /[\r\n]/.test(piece) && lastLine.trim()) {
        // 密码提示之后已出现新的输出 / 提示符，退出密码模式，
        // 避免后续命令因残留的 passMode 跳过二次确认。
        passMode = false;
      }
    };

    const offTerm = attachTerm(tab.id, {
      data: (bytes) => {
        lastOutputAt = performance.now();
        inspectOutput(bytes);
        term.write(bytes);
      },
      exit: (code, message) => {
        if (message) term.writeln(`\r\n\x1b[90m[${message}]\x1b[0m`);
        else if (code != null)
          term.writeln(`\r\n\x1b[90m[会话已结束 · 退出码 ${code}]\x1b[0m`);
        else term.writeln(`\r\n\x1b[90m[会话已结束]\x1b[0m`);
        cbRef.current.onStatus(tab.id, "closed");
      },
    });

    // 回车执行命令时刷新当前输入行的时间戳：避免提示符出现很久后才发出的命令
    // 仍显示为最初输入行出现的时间。
    const markInputExecuted = () => {
      const b = term.buffer.active;
      if (b.type === "alternate") return;
      syncStampTrim();
      const cur = b.baseY + b.cursorY;
      if (cur < 0) return;
      const now = Date.now();
      let start = cur;
      while (start > 0) {
        const line = b.getLine(start);
        if (!line || !line.isWrapped) break;
        start--;
      }
      for (let l = start; l <= cur; l++) stampMap.set(l + stampTrim, now);
      scheduleDraw();
    };

    const writeClient = (text: string) => {
      lastInputAt = performance.now();
      api
        .terminalWrite(tab.id, bytesToB64(new TextEncoder().encode(text)))
        .catch(() => {});
    };

    const refreshHintNow = () => {
      // lineRef 未同步时（Tab 补全 / 历史命令 / 光标编辑）不再显示提示或做内置补全，
      // 避免基于不完整的行内容给出错误提示或误替换真实命令行。
      if (lineUnsynced) {
        applyHint(null);
        return;
      }
      const line = lineRef.current;
      const found = computeCommandHint(line, flavorRef.current);
      if (!found) {
        applyHint(null);
        return;
      }
      const rootRect = host.getBoundingClientRect();
      let left = 12;
      let top = 42;
      let above = false;
      const sr = getScreenEl()?.getBoundingClientRect();
      if (sr) {
        const cw = sr.width / Math.max(1, term.cols);
        const ch = sr.height / Math.max(1, term.rows);
        const cx = Math.max(0, Math.min(term.buffer.active.cursorX, term.cols - 1));
        const cy = Math.max(0, Math.min(term.buffer.active.cursorY, term.rows - 1));
        left = sr.left - rootRect.left + cx * cw;
        const cursorTop = sr.top - rootRect.top + cy * ch;
        const cursorBottom = cursorTop + ch;
        const estHeight =
          found.mode === "usage" ? 128 : Math.min(found.items.length, 6) * 36 + 40;
        const availBelow = rootRect.height - cursorBottom;
        above = availBelow < estHeight + 12 && cursorTop > availBelow;
        top = above ? cursorTop - 5 : cursorBottom + 5;
      }
      left = Math.max(8, Math.min(left, Math.max(8, rootRect.width - 340)));
      applyHint({ ...found, selected: 0, left, top, above });
    };

    // 提示计算与定位涉及 DOM 测量，合并到下一帧执行，避免每个按键同步强制布局阻塞输入发送
    let hintRaf = 0;
    const refreshHint = () => {
      if (hintRaf) return;
      hintRaf = requestAnimationFrame(() => {
        hintRaf = 0;
        refreshHintNow();
      });
    };

    const trackLine = (data: string) => {
      if (passMode) {
        // 密码输入期间不跟踪、不弹命令提示；回车 / Ctrl+C 后退出密码状态
        if (/[\r\n\x03]/.test(data)) {
          passMode = false;
          outTail = "";
          lineRef.current = "";
          lineUnsynced = false;
          promptPrefix = "";
          refreshHint();
        }
        return;
      }
      let changed = false;
      for (let i = 0; i < data.length; i++) {
        const ch = data[i];
        if (ch === "\x1b") {
          // 方向键 / 历史命令 / 光标移动 / 粘贴边界等转义序列
          if (i + 1 >= data.length) {
            lineRef.current = "";
            lineUnsynced = true;
            changed = true;
            continue;
          }
          if (data[i + 1] === "[" || data[i + 1] === "O") {
            const start = i;
            i += 2;
            while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++;
            const final = data[i];
            const params = data.slice(start + 2, i);
            // 括号粘贴的起止标记本身不改变当前行内容
            if (final === "~" && (params === "200" || params === "201")) continue;
            // shell 可能替换或移动了当前行内容，清空跟踪并标记需要从缓冲区读取
            lineRef.current = "";
            lineUnsynced = true;
            changed = true;
          } else {
            // Alt+按键等单字符转义序列（如 Alt+Backspace 删除单词）
            i++;
            lineRef.current = "";
            lineUnsynced = true;
            changed = true;
          }
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          lineRef.current = "";
          lineUnsynced = false;
          promptPrefix = "";
          changed = true;
        } else if (ch === "\x7f" || ch === "\b") {
          if (!lineUnsynced) lineRef.current = lineRef.current.slice(0, -1);
          changed = true;
        } else if (ch === "\x03" || ch === "\x15") {
          lineRef.current = "";
          lineUnsynced = false;
          promptPrefix = "";
          changed = true;
        } else if (ch === "\x17") {
          // Ctrl+W 的删词规则依赖 shell 设置，统一改为从缓冲区读取
          lineRef.current = "";
          lineUnsynced = true;
          changed = true;
        } else if (ch === "\t") {
          // Tab 交给远端 shell 补全；补全结果不会进入 lineRef，
          // 清空跟踪并标记未同步，避免后续风险确认展示不完整的命令。
          applyHint(null);
          lineRef.current = "";
          lineUnsynced = true;
          changed = true;
        } else if (ch.charCodeAt(0) < 32) {
          // 其他控制字符（Ctrl+A / Ctrl+E / Ctrl+K / Ctrl+R 等）可能移动光标或编辑当前行
          lineRef.current = "";
          lineUnsynced = true;
          changed = true;
        } else if (!lineUnsynced) {
          lineRef.current += ch;
          changed = true;
        }
      }
      if (changed) refreshHint();
    };

    const completeCommand = (name: string) => {
      // 当前行未同步时不能按 lineRef 发送退格，否则会破坏 shell 中真实的命令行
      if (lineUnsynced) return;
      const current = lineRef.current;
      if (current.includes(" ")) return;
      const target = `${name} `;
      const erase = "\x7f".repeat(current.length);
      writeClient(erase + target);
      lineRef.current = target;
      refreshHint();
      term.focus();
    };
    completeRef.current = completeCommand;

    // 在开始输入当前行前记录提示符文本；之后从终端缓冲区读取命令行时优先按精确提示符剥离。
    const capturePromptPrefix = () => {
      if (promptPrefix) return;
      try {
        const buf = term.buffer.active;
        if (buf.type !== "normal") return;
        const curRow = buf.baseY + buf.cursorY;
        if (curRow < 0) return;
        let startRow = curRow;
        while (startRow > 0) {
          const line = buf.getLine(startRow);
          if (!line || !line.isWrapped) break;
          startRow--;
        }
        let text = "";
        for (let r = startRow; r <= curRow; r++) {
          const line = buf.getLine(r);
          if (!line) continue;
          if (r === curRow) {
            const cx = Math.max(0, buf.cursorX);
            text += line.translateToString(false, 0, cx);
          } else {
            text += line.translateToString(false);
          }
        }
        promptPrefix = text;
      } catch {
        /* ignore */
      }
    };

    // 当前终端光标所在逻辑行的完整文本（含自动折行）
    const readBufferLine = (insertText = "") => {
      try {
        const buf = term.buffer.active;
        if (buf.type !== "normal") return "";
        const curRow = buf.baseY + buf.cursorY;
        if (curRow < 0) return "";
        const curLine = buf.getLine(curRow);
        if (!curLine) return "";
        // 读取整条逻辑行（含自动折行），而不是只读到光标位置：
        // 光标左移后按回车执行的仍是整行命令。
        let startRow = curRow;
        while (startRow > 0) {
          const line = buf.getLine(startRow);
          if (!line || !line.isWrapped) break;
          startRow--;
        }
        let endRow = curRow;
        while (endRow + 1 < buf.length) {
          const next = buf.getLine(endRow + 1);
          if (!next || !next.isWrapped) break;
          endRow++;
        }
        let full = "";
        let cursorOffset = 0;
        const cols = term.cols;
        for (let r = startRow; r <= endRow; r++) {
          const line = buf.getLine(r);
          if (!line) continue;
          if (r === curRow) {
            const cx = Math.max(0, Math.min(buf.cursorX, cols));
            // 光标所在行按光标位置拆分，保留光标前的尾随空格，同时避免把右侧空白补进命令
            const before = line.translateToString(false, 0, cx);
            const after = line.translateToString(true, cx, cols);
            cursorOffset = full.length + before.length;
            full += before + after;
          } else {
            full += line.translateToString(r === endRow);
          }
        }
        if (insertText) {
          const at = Math.max(0, Math.min(cursorOffset, full.length));
          full = full.slice(0, at) + insertText + full.slice(at);
        }
        return full;
      } catch {
        return "";
      }
    };

    // 当前终端光标所在逻辑行的输入内容（用于识别 Tab 补全 / 上下键历史 / 光标移动后的输入）
    const readBufferInput = (insertText = "") => {
      const full = readBufferLine(insertText);
      if (!full) return "";
      let s = full;
      if (promptPrefix) {
        if (s.startsWith(promptPrefix)) {
          s = s.slice(promptPrefix.length);
        } else {
          const trimmedPrompt = promptPrefix.replace(/\s+$/, "");
          if (trimmedPrompt && s.startsWith(trimmedPrompt)) {
            s = s.slice(trimmedPrompt.length);
          }
        }
      }
      return stripShellPrompt(s);
    };

    // 缓冲区提取出的命令行再做风险分析；提示符识别失败的兜底见下。
    const analyzeBufferCommand = (command: string) => {
      const direct = analyzeCommandRisk(command);
      if (direct) return { command, risk: direct };
      // 极少数自定义提示符无法被 stripShellPrompt 识别时，首 token 往往明显像提示符
      // （含 @、提示符符号或 PS 等）；逐个尝试其后缀，宁可误报也不能漏掉高风险命令。
      const tokens = command.split(/\s+/).filter(Boolean);
      const first = tokens[0] ?? "";
      const promptLike =
        first.includes("@") ||
        /^[➜❯λ✔✗]+$/.test(first) ||
        /[$#%>]$/.test(first) ||
        /^(?:ps|cmd)$/i.test(first);
      if (promptLike && tokens.length > 1) {
        for (let i = 1; i < tokens.length; i++) {
          const candidate = tokens.slice(i).join(" ");
          const risk = analyzeCommandRisk(candidate);
          if (risk) return { command: candidate, risk };
        }
      }
      return { command, risk: null };
    };

    // 模拟应用 input 后实际会执行的各行命令（回车 / 粘贴多行），保持与 trackLine 相同的规则
    const collectExecutedLines = (
      data: string,
    ): { text: string; synced: boolean }[] => {
      const executed: { text: string; synced: boolean }[] = [];
      let synced = !lineUnsynced;
      let text = synced ? lineRef.current : "";
      for (let i = 0; i < data.length; i++) {
        const ch = data[i];
        if (ch === "\x1b") {
          if (i + 1 >= data.length) {
            text = "";
            synced = false;
            continue;
          }
          if (data[i + 1] === "[" || data[i + 1] === "O") {
            const start = i;
            i += 2;
            while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++;
            const final = data[i];
            const params = data.slice(start + 2, i);
            if (final === "~" && (params === "200" || params === "201")) continue;
            // 上下键切换历史命令、移动光标或其它编辑序列：当前行需要从终端缓冲区读取
            text = "";
            synced = false;
          } else {
            i++;
            text = "";
            synced = false;
          }
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          executed.push({ text, synced });
          text = "";
          synced = true;
        } else if (ch === "\x7f" || ch === "\b") {
          if (synced) text = text.slice(0, -1);
        } else if (ch === "\x03" || ch === "\x15") {
          text = "";
          synced = true;
        } else if (ch === "\x17" || ch === "\t") {
          text = "";
          synced = false;
        } else if (ch.charCodeAt(0) < 32) {
          text = "";
          synced = false;
        } else {
          text += ch;
        }
      }
      return executed;
    };

    const detectRisk = (data: string): CommandRiskResult | null => {
      if (passMode) return null;
      const executed = collectExecutedLines(data);
      const lines: string[] = [];
      const risks: CommandRiskResult[] = [];
      for (let idx = 0; idx < executed.length; idx++) {
        const entry = executed[idx];
        let command = "";
        let risk: CommandRiskResult | null = null;
        if (entry.synced) {
          command = stripShellPrompt(entry.text.trim());
          if (command) risk = analyzeCommandRisk(command);
        } else if (idx === 0) {
          // Tab 补全 / 历史命令 / 光标编辑后，当前行以终端缓冲区中的真实命令为准；
          // 若同一批数据里还输入了新文本，按光标位置合并到缓冲区当前行。
          command = readBufferInput(entry.text).trim();
          if (command) {
            const analyzed = analyzeBufferCommand(command);
            command = analyzed.command;
            risk = analyzed.risk;
          }
        } else {
          command = stripShellPrompt(entry.text.trim());
          if (command) risk = analyzeCommandRisk(command);
        }
        if (!command) continue;
        lines.push(command);
        if (risk) risks.push(risk);
      }
      if (risks.length === 0) return null;
      if (risks.length === 1 && lines.length <= 1) return risks[0];
      // 多行粘贴时汇总所有风险，并展示完整待发送命令，避免确认首条却执行后续未展示命令
      const findings: CommandRiskResult["findings"] = [];
      const seen = new Set<string>();
      let level: CommandRiskResult["level"] = "medium";
      for (const risk of risks) {
        if (risk.level === "high") level = "high";
        for (const f of risk.findings) {
          const key = `${f.title}|${f.detail}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push(f);
        }
      }
      return {
        level,
        command: lines.join("\n"),
        findings,
      };
    };

    let pendingRiskData: string | null = null;
    let deferredData: string | null = null;
    const deferredQueue: string[] = [];
    const showRiskPrompt = (risk: CommandRiskResult, data: string) => {
      pendingRiskData = data;
      riskOpenRef.current = true;
      riskActionsRef.current = {
        confirm: () => {
          const pending = pendingRiskData;
          pendingRiskData = null;
          riskOpenRef.current = false;
          riskActionsRef.current = null;
          setRiskPrompt(null);
          if (pending != null) {
            if (/[\r\n]/.test(pending)) markInputExecuted();
            writeClient(pending);
            trackLine(pending);
          }
          try {
            term.focus();
          } catch {
            /* ignore */
          }
        },
        cancel: () => {
          pendingRiskData = null;
          riskOpenRef.current = false;
          riskActionsRef.current = null;
          setRiskPrompt(null);
          try {
            term.focus();
          } catch {
            /* ignore */
          }
        },
      };
      setRiskPrompt(risk);
    };

    // 等待终端回显追上最近一次输入，避免 Tab 补全 / 历史命令的缓冲区内容滞后导致确认框显示旧命令；
    // 返回 false 表示超时仍无法确认缓冲区已同步，调用方必须走安全确认而不是直接发送回车。
    const settleBuffer = () =>
      new Promise<boolean>((resolve) => {
        const started = performance.now();
        const quiet = 35;
        const maxWait = 1500;
        const tick = () => {
          if (disposed) {
            resolve(false);
            return;
          }
          const now = performance.now();
          const elapsed = now - started;
          const caughtUp = lastOutputAt >= lastInputAt;
          const quietOk = now - Math.max(lastOutputAt, lastInputAt) >= quiet;
          if (caughtUp && quietOk) {
            resolve(true);
            return;
          }
          if (elapsed >= maxWait) {
            resolve(false);
            return;
          }
          settleTimer = window.setTimeout(tick, 8);
        };
        tick();
      });

    const submitInput = (data: string) => {
      if (riskOpenRef.current || disposed) return;
      if (deferredData !== null) {
        deferredQueue.push(data);
        return;
      }
      if (lineRef.current === "" && !lineUnsynced) capturePromptPrefix();
      if (lineUnsynced && /[\r\n]/.test(data)) {
        deferredData = data;
        const held = data;
        void settleBuffer().then((settled) => {
          if (disposed || deferredData !== held) return;
          deferredData = null;
          if (riskOpenRef.current) {
            deferredQueue.length = 0;
            return;
          }
          if (!settled) {
            // 终端未回显最近输入时不能猜测命令行，更不能用回车直接执行；
            // 弹出安全确认，由用户确认后才能继续。
            deferredQueue.length = 0;
            const visible = readBufferInput().trim();
            showRiskPrompt(
              {
                level: "high",
                command: visible || "（终端尚未回显当前命令）",
                findings: [
                  {
                    level: "high",
                    title: "无法确认当前命令内容",
                    detail:
                      "终端尚未回显最近输入，AcShell 已暂停发送回车。请先确认终端中显示的完整命令，再选择是否执行。",
                  },
                ],
              },
              held,
            );
            return;
          }
          const risk = detectRisk(held);
          if (risk) {
            deferredQueue.length = 0;
            showRiskPrompt(risk, held);
            return;
          }
          if (/[\r\n]/.test(held)) markInputExecuted();
          writeClient(held);
          trackLine(held);
          const queued = deferredQueue.splice(0);
          for (const item of queued) submitInput(item);
        });
        return;
      }
      // 普通输入字符不会立即执行命令，只有回车 / 粘贴换行才需要做风险分析；
      // 先通过检测后立刻发送按键，避免提示计算与布局测量拖慢输入回显。
      const hasNewline = /[\r\n]/.test(data);
      const risk = hasNewline ? detectRisk(data) : null;
      if (risk) {
        deferredQueue.length = 0;
        showRiskPrompt(risk, data);
        return;
      }
      if (hasNewline) markInputExecuted();
      writeClient(data);
      trackLine(data);
    };

    const dispData = term.onData((data) => {
      submitInput(data);
    });

    // 从「常用命令速查」插入命令文本（不自动执行）；同样经过风险检测，防止片段内换行绕过确认
    const onInsert = (ev: Event) => {
      const detail = (ev as CustomEvent<{ termId: string; text: string }>).detail;
      if (!detail || detail.termId !== tab.id || !detail.text) return;
      if (riskOpenRef.current || deferredData !== null) return;
      submitInput(detail.text);
      term.focus();
    };
    window.addEventListener("acshell:terminal-insert", onInsert);

    // 弹窗关闭或状态栏操作后把键盘焦点还给当前终端
    const onFocusRequest = () => {
      if (disposed || !activeRef.current) return;
      const el = document.activeElement as HTMLElement | null;
      if (el?.closest?.(".modal-mask")) return;
      try {
        term.focus();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);

    // 应用窗口重新获得激活时，若焦点落空则交还给活动终端
    const onWindowFocus = () => {
      if (disposed || !activeRef.current) return;
      const el = document.activeElement as HTMLElement | null;
      if (el?.closest?.(".modal-mask")) return;
      if (!el || el === document.body) {
        try {
          term.focus();
        } catch {
          /* ignore */
        }
      }
    };
    window.addEventListener("focus", onWindowFocus);

    // macOS 用 ⌘C/⌘V；Windows / Linux 用 Ctrl+Shift+C/V，
    // 保证 Ctrl+C（SIGINT）、Ctrl+V 等原样传给远端 shell。
    const moveHintSelection = (delta: number) => {
      const h = hintRef.current;
      if (!h || h.mode !== "prefix" || h.items.length === 0) return false;
      const count = h.items.length;
      const current = Math.max(0, Math.min(h.selected, count - 1));
      const selected = (current + delta + count) % count;
      applyHint({ ...h, selected });
      return true;
    };

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const plainKey = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (plainKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const h = hintRef.current;
        if (h && h.mode === "prefix" && h.items.length > 0) {
          e.preventDefault();
          moveHintSelection(e.key === "ArrowDown" ? 1 : -1);
          return false;
        }
        return true;
      }
      if (e.key === "Tab" && plainKey) {
        const h = hintRef.current;
        if (h && h.mode === "prefix" && h.items.length > 0) {
          const selected = h.items[h.selected] ?? h.items[0];
          e.preventDefault();
          completeCommand(selected.name);
          return false;
        }
        return true;
      }
      const chord = IS_MAC ? e.metaKey : e.ctrlKey && e.shiftKey;
      if (!chord) return true;
      const key = e.key.toLowerCase();
      if (key === "f") {
        e.preventDefault();
        openSearch();
        return false;
      }
      if (key === "c" && term.hasSelection()) {
        writeClipboard(term.getSelection()).catch(() => {});
        return false;
      }
      if (key === "v") {
        readClipboard()
          .then((text) => text && term.paste(text))
          .catch(() => {});
        return false;
      }
      return true;
    });

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        tryFit();
        api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
        if (hintRef.current) refreshHint();
        scheduleDraw();
      });
    });
    ro.observe(host);

    api
      .terminalOpen({
        termId: tab.id,
        sessionId: session.id,
        password: tab.password,
        passphrase: tab.passphrase,
        cols: term.cols,
        rows: term.rows,
        motdEnabled: getTermMotdEnabled(),
      })
      .then((info) => {
        // 后端返回实际启动的 shell（本机终端），据此切换到 CMD / PowerShell 提示
        flavorRef.current = flavorOfSession(session.kind, info.shell, session.shell);
        cbRef.current.onInfo(tab.id, info);
        cbRef.current.onStatus(tab.id, "open");
        tryFit();
        // 后台标签页连接完成时不能抢走当前终端的键盘焦点
        if (!disposed && canAutoFocusTerminal(activeRef.current)) {
          try {
            term.focus();
          } catch {
            /* ignore */
          }
        }
      })
      .catch((e) => {
        const msg = errText(e);
        cbRef.current.onStatus(tab.id, "error", msg);
        cbRef.current.onFailed(tab.id, msg);
      });

    return () => {
      disposed = true;
      window.clearTimeout(settleTimer);
      cancelAnimationFrame(hintRaf);
      window.removeEventListener("acshell:terminal-insert", onInsert);
      window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener(TERM_FONT_EVENT, onFont);
      window.removeEventListener(TERM_STAMP_EVENT, onStampPref);
      window.removeEventListener(THEME_EVENT, onThemeChange);
      stampSubs.forEach((d) => d.dispose());
      if (stampSentinel && !stampSentinel.isDisposed) stampSentinel.dispose();
      stampLayer.remove();
      caretEl.remove();
      searchSub.dispose();
      searchRef.current = null;
      offTerm();
      dispData.dispose();
      ro.disconnect();
      cancelAnimationFrame(raf);
      api.terminalClose(tab.id).catch(() => {});
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      hintRef.current = null;
    };
    // 标签 id 或重试次数变化时重建连接
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.attempt]);

  useEffect(() => {
    if (!active) {
      hintRef.current = null;
      setHint(null);
      setSearchOpen(false);
      setResult(null);
      searchRef.current?.clearDecorations();
      return;
    }
    const host = hostRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!host || !term || !fit) return;
    const id = window.setTimeout(() => {
      try {
        fit.fit();
        api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
        if (canAutoFocusTerminal(activeRef.current)) term.focus();
      } catch {
        /* ignore */
      }
    }, 30);
    return () => window.clearTimeout(id);
  }, [active, tab.id]);

  const runSearch = (text: string, backwards = false, incremental = false) => {
    const search = searchRef.current;
    if (!search) return;
    if (!text) {
      search.clearDecorations();
      setResult(null);
      return;
    }
    const palette = getThemePalette();
    const options = {
      caseSensitive: false,
      wholeWord: false,
      incremental,
      decorations: {
        matchBackground: hexToRgba(palette.accent, 0.28),
        matchOverviewRuler: palette.accent,
        activeMatchBackground: palette.warn,
        activeMatchColorOverviewRuler: palette.warn,
      },
    };
    if (backwards) search.findPrevious(text, options);
    else search.findNext(text, options);
  };

  const openSearch = () => {
    setSearchOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 0);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setResult(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  const showFontToast = (scale: number) => {
    onToast(`终端字号 ${Math.round(scale * 100)}%`);
  };

  const zoomFont = (delta: number) => {
    showFontToast(setTermFontScale(getTermFontScale() + delta));
  };

  const handleContextMenu = (ev: ReactMouseEvent) => {
    const term = termRef.current;
    if (!term) return;
    const selection = term.hasSelection() ? term.getSelection() : "";
    const copyChord = IS_MAC ? "⌘C" : "Ctrl+Shift+C";
    const pasteChord = IS_MAC ? "⌘V" : "Ctrl+Shift+V";
    const findChord = IS_MAC ? "⌘F" : "Ctrl+Shift+F";
    const isSsh = session.kind === "ssh";

    const copyAllOutput = () => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : "");
      }
      const text = lines.join("\n").replace(/\s+$/, "");
      if (!text.trim()) {
        onToast("终端还没有可复制的输出", "info");
        return;
      }
      copyToClipboard(text, onToast);
    };

    openContextMenu(
      ev,
      [
        {
          label: selection ? "复制选中内容" : "复制（请先选中文本）",
          icon: <IconCopy size={13} />,
          shortcut: copyChord,
          disabled: !selection,
          onSelect: () => copyToClipboard(selection, onToast),
        },
        {
          label: "粘贴",
          icon: <IconPaste size={13} />,
          shortcut: pasteChord,
          onSelect: () => {
            readClipboard()
              .then((text) => {
                if (!text) return;
                term.focus();
                term.paste(text);
              })
              .catch(() => onToast("读取剪贴板失败", "error"));
          },
        },
        {
          label: "全选",
          onSelect: () => {
            term.selectAll();
            term.focus();
          },
        },
        {
          label: "中断当前命令",
          shortcut: "Ctrl+C",
          disabled: tab.status !== "open",
          onSelect: () => {
            api
              .terminalWrite(tab.id, bytesToB64(new TextEncoder().encode("\x03")))
              .then(() => {
                lineRef.current = "";
                hintRef.current = null;
                setHint(null);
                term.focus();
              })
              .catch(() => {});
          },
        },
        { separator: true },
        { label: "复制全部输出", onSelect: copyAllOutput },
        {
          label: "清屏",
          onSelect: () => {
            term.clear();
            term.focus();
          },
        },
        { separator: true },
        {
          label: "查找…",
          shortcut: findChord,
          onSelect: openSearch,
        },
        {
          label: `放大字号（${Math.round(termScale * 100)}%）`,
          disabled: termScale >= TERM_SCALE_MAX - 1e-6,
          onSelect: () => zoomFont(TERM_SCALE_STEP),
        },
        {
          label: "缩小字号",
          disabled: termScale <= TERM_SCALE_MIN + 1e-6,
          onSelect: () => zoomFont(-TERM_SCALE_STEP),
        },
        {
          label: "重置字号",
          disabled: Math.abs(termScale - 1) < 1e-6,
          onSelect: () => showFontToast(resetTermFontScale()),
        },
        {
          label: stampsOn ? "行时间戳：已开启" : "行时间戳：已关闭",
          icon: <IconClock size={13} />,
          onSelect: () => toggleTermTimestamps(),
        },
        { separator: true },
        {
          label: "常用命令速查",
          icon: <IconBook size={13} />,
          onSelect: onShowCommands,
        },
        {
          label: showFiles
            ? "收起文件面板"
            : isSsh
              ? "打开 SFTP 文件面板"
              : "打开本机文件面板",
          icon: <IconFolder size={13} />,
          onSelect: onToggleFiles,
        },
        { separator: true },
        {
          label: "重新连接",
          icon: <IconPower size={13} />,
          disabled: tab.status === "open" || tab.status === "connecting",
          onSelect: () => onRetry(tab.id),
        },
        {
          label: "关闭标签",
          icon: <IconClose size={13} />,
          danger: true,
          onSelect: () => onCloseTab(tab.id),
        },
      ],
      {
        title: tab.title,
        note: isSsh && session.host ? `${session.user ? `${session.user}@` : ""}${session.host}:${session.port}` : undefined,
      },
    );
  };

  return (
    <>
      <div
        className={`term-host${stampsOn ? " with-stamps" : ""}`}
        ref={hostRef}
        onPointerDown={(ev) => {
          if (ev.button !== 0 && ev.button !== 2) return;
          const term = termRef.current;
          if (!term) return;
          const target = ev.target as HTMLElement | null;
          // 点击终端内边距、空白区域时也把焦点交给 xterm 的输入框，
          // 避免看起来在终端里却无法输入键盘字符。
          if (target?.closest?.(".xterm-helper-textarea")) return;
          try {
            term.focus();
          } catch {
            /* ignore */
          }
        }}
        onContextMenu={handleContextMenu}
      />
      {active && searchOpen && (
        <div className="term-search">
          <input
            ref={searchInputRef}
            className="term-search-input"
            value={query}
            placeholder="查找终端内容"
            spellCheck={false}
            onChange={(e) => {
              const text = e.target.value;
              setQuery(text);
              runSearch(text, false, true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                runSearch(query, e.shiftKey);
              } else if (e.key === "F3") {
                e.preventDefault();
                runSearch(query, e.shiftKey);
              }
            }}
          />
          <span className={`term-search-count ${result?.count === 0 ? "empty" : ""}`}>
            {result
              ? result.count === 0
                ? "无匹配"
                : result.index < 0
                  ? `${result.count} 项`
                  : `${result.index + 1}/${result.count}`
              : ""}
          </span>
          <button type="button" title="上一个（Shift+Enter）" onClick={() => runSearch(query, true)}>
            ↑
          </button>
          <button type="button" title="下一个（Enter）" onClick={() => runSearch(query)}>
            ↓
          </button>
          <button
            type="button"
            className="term-search-close"
            title="关闭（Esc）"
            onClick={closeSearch}
          >
            ✕
          </button>
        </div>
      )}
      {active && hint && (
        <div
          className={`cmd-hint ${hint.above ? "above" : "below"}`}
          style={{ left: hint.left, top: hint.top }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {hint.mode === "prefix" ? (
            <>
              <div className="cmd-hint-head">
                <span>命令提示</span>
                <span className="cmd-hint-key">↑↓ 选择 · Tab 补全</span>
              </div>
              <div className="cmd-hint-list">
                {hint.items.map((c, i) => (
                  <button
                    key={c.name}
                    type="button"
                    className={`cmd-hint-row ${i === (hint.selected ?? 0) ? "selected" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      completeRef.current(c.name);
                    }}
                  >
                    <code>{c.name}</code>
                    {c.aliases && c.aliases.length > 0 && (
                      <span className="cmd-hint-alias">{c.aliases.slice(0, 3).join(" / ")}</span>
                    )}
                    <span>{c.desc}</span>
                    {i === (hint.selected ?? 0) && <em>Tab</em>}
                  </button>
                ))}
              </div>
            </>
          ) : (
            hint.command && (
              <>
                <div className="cmd-hint-usage-head">
                  <code>{hint.command.name}</code>
                  <span>{hint.command.desc}</span>
                </div>
                {hint.command.aliases && hint.command.aliases.length > 0 && (
                  <div className="cmd-hint-alias-line">
                    别名：{hint.command.aliases.join(" / ")}
                  </div>
                )}
                {hint.command.tip && (
                  <div className="cmd-hint-tip">{hint.command.tip}</div>
                )}
                <div className="cmd-hint-example">
                  <span>示例</span>
                  <code>{hint.command.example}</code>
                </div>
              </>
            )
          )}
        </div>
      )}
      {tab.status === "connecting" && (
        <div className="term-overlay">
          <span className="spinner" />
          正在连接 {session.name || session.host}…
        </div>
      )}
      {tab.status === "closed" && (
        <button
          className="term-reconnect"
          onClick={() => onRetry(tab.id)}
          title="用当前会话重新连接"
        >
          ↻ 重新连接
        </button>
      )}
      {tab.status === "error" && (
        <div className="term-overlay error">
          <div className="term-error">
            <div className="term-error-title">连接失败</div>
            <pre className="term-error-msg">{tab.error}</pre>
            <div className="term-error-actions">
              <button className="btn primary" onClick={() => onRetry(tab.id)}>
                重试
              </button>
              <button className="btn" onClick={() => onCloseTab(tab.id)}>
                关闭标签
              </button>
            </div>
          </div>
        </div>
      )}
      {riskPrompt && (
        <CommandRiskDialog
          risk={riskPrompt}
          onConfirm={() => riskActionsRef.current?.confirm()}
          onClose={() => riskActionsRef.current?.cancel()}
        />
      )}
    </>
  );
}
