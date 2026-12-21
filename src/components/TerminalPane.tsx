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
  /** 相对终端区域左上角的定位 */
  left: number;
  top: number;
  above: boolean;
}

function terminalThemeFor(palette: ThemePalette): ITheme {
  return {
    background: palette.bg,
    foreground: palette.text,
    cursor: palette.accent,
    cursorAccent: palette.bg,
    selectionBackground: hexToRgba(palette.accent, 0.28),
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
    const drawStamps = () => {
      if (!stampsOn) {
        for (const d of stampPool) d.style.display = "none";
        return;
      }
      const b = term.buffer.active;
      if (b.type === "alternate") {
        for (const d of stampPool) d.style.display = "none";
        return;
      }
      const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
      if (!screen) return;
      const hr = host.getBoundingClientRect();
      const sr = screen.getBoundingClientRect();
      const rowH = sr.height / Math.max(1, term.rows);
      const top0 = sr.top - hr.top;
      const fontPx = Math.max(9, Math.min(11, (term.options.fontSize ?? 13) - 2));
      const viewportY = b.viewportY;
      let used = 0;
      for (let row = 0; row < term.rows; row++) {
        const abs = viewportY + row;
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

    const scheduleDraw = () => {
      if (drawScheduled) return;
      drawScheduled = true;
      requestAnimationFrame(() => {
        drawScheduled = false;
        drawStamps();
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
    const stampSubs = [
      term.onLineFeed(onLineFeed),
      term.onWriteParsed(onWriteParsed),
      term.onRender(() => scheduleDraw()),
      term.onScroll(() => scheduleDraw()),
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
      if (!passMode && PASSWORD_PROMPT_RE.test(lastLine)) {
        passMode = true;
        outTail = "";
        lineRef.current = "";
        applyHint(null);
      }
    };

    const offTerm = attachTerm(tab.id, {
      data: (bytes) => {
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
      api
        .terminalWrite(tab.id, bytesToB64(new TextEncoder().encode(text)))
        .catch(() => {});
    };

    const refreshHint = () => {
      const line = lineRef.current;
      const found = computeCommandHint(line, flavorRef.current);
      if (!found) {
        applyHint(null);
        return;
      }
      const rootRect = host.getBoundingClientRect();
      const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
      let left = 12;
      let top = 42;
      let above = false;
      if (screen) {
        const sr = screen.getBoundingClientRect();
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
      applyHint({ ...found, left, top, above });
    };

    const trackLine = (data: string) => {
      if (passMode) {
        // 密码输入期间不跟踪、不弹命令提示；回车 / Ctrl+C 后退出密码状态
        if (/[\r\n\x03]/.test(data)) {
          passMode = false;
          outTail = "";
          lineRef.current = "";
          refreshHint();
        }
        return;
      }
      let changed = false;
      for (let i = 0; i < data.length; i++) {
        const ch = data[i];
        if (ch === "\x1b") {
          // 忽略方向键 / 粘贴边界等 CSI / SS3 转义序列
          if (i + 1 < data.length && (data[i + 1] === "[" || data[i + 1] === "O")) {
            i += 2;
            while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++;
          }
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          lineRef.current = "";
          changed = true;
        } else if (ch === "\x7f" || ch === "\b") {
          lineRef.current = lineRef.current.slice(0, -1);
          changed = true;
        } else if (ch === "\x03" || ch === "\x15") {
          lineRef.current = "";
          changed = true;
        } else if (ch === "\x17") {
          lineRef.current = lineRef.current.replace(/\S+\s*$/, "");
          changed = true;
        } else if (ch === "\t") {
          // 未触发内置提示时 Tab 交给远端 shell 自己的补全；
          // 补全内容不会进入 lineRef，继续保留提示框会一直挡住终端，直接隐藏。
          applyHint(null);
        } else if (ch.charCodeAt(0) < 32) {
          // 其他控制字符不影响当前行跟踪
        } else {
          lineRef.current += ch;
          changed = true;
        }
      }
      if (changed) refreshHint();
    };

    const completeCommand = (name: string) => {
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

    // 当前终端光标所在行的输入内容（用于识别上下键调出的历史命令）
    const readBufferInput = () => {
      try {
        const buf = term.buffer.active;
        if (buf.type !== "normal") return "";
        const line = buf.getLine(buf.baseY + buf.cursorY);
        if (!line) return "";
        const text = line.translateToString(false, 0, Math.max(0, buf.cursorX));
        return stripShellPrompt(text);
      } catch {
        return "";
      }
    };

    // 模拟应用 input 后实际会执行的各行命令（回车 / 粘贴多行），保持与 trackLine 相同的光标规则
    const collectExecutedLines = (data: string): string[] => {
      const executed: string[] = [];
      let temp = lineRef.current;
      for (let i = 0; i < data.length; i++) {
        const ch = data[i];
        if (ch === "\x1b") {
          if (i + 1 < data.length && (data[i + 1] === "[" || data[i + 1] === "O")) {
            i += 2;
            while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++;
            // 上下键切换历史命令时，shell 会替换当前行；清空跟踪内容，
            // 回车时再由终端缓冲区读取真实命令行。
            if (data[i] === "A" || data[i] === "B") temp = "";
          }
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          executed.push(temp);
          temp = "";
        } else if (ch === "\x7f" || ch === "\b") {
          temp = temp.slice(0, -1);
        } else if (ch === "\x03" || ch === "\x15") {
          temp = "";
        } else if (ch === "\x17") {
          temp = temp.replace(/\S+\s*$/, "");
        } else if (ch === "\t" || ch.charCodeAt(0) < 32) {
          // ignore
        } else {
          temp += ch;
        }
      }
      return executed;
    };

    const detectRisk = (data: string): CommandRiskResult | null => {
      if (passMode) return null;
      const executed = collectExecutedLines(data);
      for (const line of executed) {
        const command = stripShellPrompt(line.trim());
        if (!command) {
          // 当前行没有可跟踪的输入（例如上下键调出历史命令），
          // 回车时从终端缓冲区读取光标所在行的真实命令。
          const buffered = readBufferInput();
          if (buffered) {
            const risk = analyzeCommandRisk(buffered);
            if (risk) return risk;
          }
          continue;
        }
        const risk = analyzeCommandRisk(command);
        if (risk) return risk;
      }
      return null;
    };

    let pendingRiskData: string | null = null;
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
            trackLine(pending);
            writeClient(pending);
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

    const dispData = term.onData((data) => {
      if (riskOpenRef.current) return;
      const risk = detectRisk(data);
      if (risk) {
        showRiskPrompt(risk, data);
        return;
      }
      if (/[\r\n]/.test(data)) markInputExecuted();
      trackLine(data);
      writeClient(data);
    });

    // 从「常用命令速查」插入命令文本（不自动执行）
    const onInsert = (ev: Event) => {
      const detail = (ev as CustomEvent<{ termId: string; text: string }>).detail;
      if (!detail || detail.termId !== tab.id || !detail.text) return;
      if (riskOpenRef.current) return;
      writeClient(detail.text);
      lineRef.current += detail.text;
      refreshHint();
      term.focus();
    };
    window.addEventListener("acshell:terminal-insert", onInsert);

    // macOS 用 ⌘C/⌘V；Windows / Linux 用 Ctrl+Shift+C/V，
    // 保证 Ctrl+C（SIGINT）、Ctrl+V 等原样传给远端 shell。
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (
        e.key === "Tab" &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const h = hintRef.current;
        if (h && h.mode === "prefix" && h.items.length > 0) {
          e.preventDefault();
          completeCommand(h.items[0].name);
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
      })
      .then((info) => {
        // 后端返回实际启动的 shell（本机终端），据此切换到 CMD / PowerShell 提示
        flavorRef.current = flavorOfSession(session.kind, info.shell, session.shell);
        cbRef.current.onInfo(tab.id, info);
        cbRef.current.onStatus(tab.id, "open");
        tryFit();
        term.focus();
      })
      .catch((e) => {
        const msg = errText(e);
        cbRef.current.onStatus(tab.id, "error", msg);
        cbRef.current.onFailed(tab.id, msg);
      });

    return () => {
      window.removeEventListener("acshell:terminal-insert", onInsert);
      window.removeEventListener(TERM_FONT_EVENT, onFont);
      window.removeEventListener(TERM_STAMP_EVENT, onStampPref);
      window.removeEventListener(THEME_EVENT, onThemeChange);
      stampSubs.forEach((d) => d.dispose());
      if (stampSentinel && !stampSentinel.isDisposed) stampSentinel.dispose();
      stampLayer.remove();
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
        term.focus();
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
                <span className="cmd-hint-key">Tab 补全首项</span>
              </div>
              <div className="cmd-hint-list">
                {hint.items.map((c, i) => (
                  <button
                    key={c.name}
                    type="button"
                    className={`cmd-hint-row ${i === 0 ? "first" : ""}`}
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
                    {i === 0 && <em>Tab</em>}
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
