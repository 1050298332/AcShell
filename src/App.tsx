import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { BrandMark, Sidebar } from "./components/Sidebar";
import { TerminalPane } from "./components/TerminalPane";
import { SftpPanel } from "./components/SftpPanel";
import { LocalFilesPanel } from "./components/LocalFilesPanel";
import { ForwardDialog } from "./components/ForwardDialog";
import { SessionDialog, type SessionSecretInput } from "./components/SessionDialog";
import { VncCredDialog } from "./components/VncCredDialog";
import { RdpCredDialog } from "./components/RdpCredDialog";
import { ResourceMonitor } from "./components/ResourceMonitor";
import { ServerClock } from "./components/ServerClock";
import { CommandSheet } from "./components/CommandSheet";
import { TabSwitcher } from "./components/TabSwitcher";
import { KnownHostsDialog } from "./components/KnownHostsDialog";
import { AboutDialog } from "./components/AboutDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { ConfirmDialog, PromptDialog } from "./components/Modal";
import { readClipboard, writeClipboard } from "./lib/clipboard";
import {
  ContextMenuHost,
  copyToClipboard,
  openContextMenu,
  type MenuItem,
} from "./components/ContextMenu";
import {
  IconBook,
  IconChevron,
  IconClose,
  IconFolder,
  IconPlus,
  IconScrollRow,
  IconShield,
  IconTerminal,
  IconWrap,
} from "./components/Icons";
import { api, errText } from "./lib/api";
import { initBus } from "./lib/bus";
import { flavorOfSession } from "./lib/commands";
import type {
  OpenInfo,
  Session,
  Tab,
  TabStatus,
  Toast,
  VncCredentials,
} from "./types";
import { emptySession } from "./types";
import { sessionSubtitle } from "./lib/format";
import {
  getTermFontScale,
  getUiFontScale,
  resetTermFontScale,
  resetUiFontScale,
  setTermFontScale,
  setUiFontScale,
  TERM_SCALE_STEP,
  UI_SCALE_STEP,
  type UiFontRegion,
  type ZoomRegion,
} from "./lib/prefs";
import { tabDisplayNames } from "./lib/tabs";

// noVNC 体积较大，且只在打开 VNC 标签时才需要
const VncPane = lazy(() =>
  import("./components/VncPane").then((m) => ({ default: m.VncPane })),
);
// RDP 组件同样按需加载
const RdpPane = lazy(() =>
  import("./components/RdpPane").then((m) => ({ default: m.RdpPane })),
);

type AskState =
  | { mode: "password" | "passphrase"; session: Session }
  | { mode: "rdp"; session: Session }
  | {
      mode: "vnc";
      session: Session;
      termId: string;
      types: string[];
      resolve: (creds: VncCredentials | null) => void;
    }
  | null;

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? "⌘" : "Ctrl+";
type TabLayout = "scroll" | "wrap";
const TAB_LAYOUT_KEY = "acshell.tabLayout";
const SIDEBAR_OPEN_KEY = "acshell.sidebar.open";
const SIDEBAR_WIDTH_KEY = "acshell.sidebar.width";
const FILE_WIDTH_KEY = "acshell.filePanel.width";
const LEGACY_DOCK_WIDTH_KEY = "acshell.leftDock.width";
const DOCK_MIN_W = 280;
const DOCK_MAX_W = 760;
const DOCK_DEFAULT_W = 420;
const FILE_SIDE_KEY = "acshell.filePanel.side";
type FilePanelSide = "left" | "right";
type DockResizeTarget = "sidebar" | "file";

function loadDockWidth(key: string): number {
  try {
    const raw = localStorage.getItem(key) ?? localStorage.getItem(LEGACY_DOCK_WIDTH_KEY);
    if (raw != null) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= DOCK_MIN_W) return Math.min(DOCK_MAX_W, Math.round(n));
    }
  } catch {
    // 忽略禁用本地存储的情况
  }
  return DOCK_DEFAULT_W;
}

/** 把剪贴板文本插到输入框 / 可编辑区域的光标处，并触发 React 的 onChange。 */
function insertIntoEditable(el: HTMLElement, text: string) {
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const next = el.value.slice(0, start) + text + el.value.slice(end);
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, next);
    else el.value = next;
    el.setSelectionRange(start + text.length, start + text.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  document.execCommand("insertText", false, text);
}

/** 通用右键菜单：普通文本 / 输入框上的复制、粘贴、全选。 */
function genericMenu(target: EventTarget | null): MenuItem[] {
  const el = target instanceof HTMLElement ? target : null;
  const editable = el?.closest<HTMLElement>(
    "input, textarea, [contenteditable='true']",
  );
  const inputSelection =
    editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement
      ? editable.value.slice(editable.selectionStart ?? 0, editable.selectionEnd ?? 0)
      : "";
  const selection = window.getSelection()?.toString() || inputSelection;
  return [
    {
      label: "复制",
      shortcut: `${MOD}C`,
      disabled: !selection,
      onSelect: () => void writeClipboard(selection).catch(() => {}),
    },
    {
      label: "粘贴",
      shortcut: `${MOD}V`,
      disabled: !editable,
      onSelect: () => {
        if (!editable) return;
        readClipboard()
          .then((text) => text && insertIntoEditable(editable, text))
          .catch(() => {});
      },
    },
    {
      label: "全选",
      shortcut: `${MOD}A`,
      onSelect: () => {
        if (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) {
          editable.focus();
          editable.select();
          return;
        }
        const range = document.createRange();
        range.selectNodeContents(editable ?? document.body);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      },
    },
  ];
}

export default function App() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Session | "new" | null>(null);
  const [ask, setAsk] = useState<AskState>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | undefined>();
  const [askRemember, setAskRemember] = useState(true);
  const [deleting, setDeleting] = useState<Session | null>(null);
  const [showKnownHosts, setShowKnownHosts] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [showForwards, setShowForwards] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tabLayout, setTabLayout] = useState<TabLayout>(() => {
    try {
      return localStorage.getItem(TAB_LAYOUT_KEY) === "wrap" ? "wrap" : "scroll";
    } catch {
      return "scroll";
    }
  });
  const [tabSwitcherOpen, setTabSwitcherOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_OPEN_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const [sidebarWidth, setSidebarWidth] = useState(() => loadDockWidth(SIDEBAR_WIDTH_KEY));
  const [fileWidth, setFileWidth] = useState(() => loadDockWidth(FILE_WIDTH_KEY));
  const [dockResizing, setDockResizing] = useState<DockResizeTarget | null>(null);
  const [filePanelSide, setFilePanelSide] = useState<FilePanelSide>(() => {
    try {
      return localStorage.getItem(FILE_SIDE_KEY) === "right" ? "right" : "left";
    } catch {
      return "left";
    }
  });
  const [uiScales, setUiScales] = useState(() => ({
    sidebar: getUiFontScale("sidebar"),
    files: getUiFontScale("files"),
  }));
  const [tabScroll, setTabScroll] = useState({
    left: false,
    right: false,
    overflow: false,
  });

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeId;
  const sessionsRef = useRef<Session[]>([]);
  sessionsRef.current = sessions;
  const tabbarRef = useRef<HTMLDivElement>(null);
  const tabElsRef = useRef(new Map<string, HTMLDivElement>());
  const pointerRef = useRef({ x: -1, y: -1 });
  const tabNames = useMemo(() => tabDisplayNames(tabs), [tabs]);

  const changeUiScale = useCallback((region: UiFontRegion, next: number) => {
    setUiScales((prev) => (prev[region] === next ? prev : { ...prev, [region]: next }));
  }, []);

  const toast = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const id = crypto.randomUUID();
    setToasts((t) => [...t, { id, text, tone }]);
    window.setTimeout(() => {
      setToasts((t) => t.filter((x) => x.id !== id));
    }, 4600);
  }, []);

  useEffect(() => {
    initBus().catch(() => {});
    api
      .sessions()
      .then(setSessions)
      .catch((e) => toast(errText(e), "error"));
  }, [toast]);

  const patchTab = useCallback((id: string, patch: Partial<Tab>) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const closeTab = useCallback((id: string) => {
    const prev = tabsRef.current;
    const idx = prev.findIndex((t) => t.id === id);
    const next = prev.filter((t) => t.id !== id);
    setTabs(next);
    if (activeRef.current === id) {
      const fallback = next[Math.min(idx, next.length - 1)];
      setActiveId(fallback ? fallback.id : null);
    }
  }, []);

  const closeOtherTabs = useCallback((keepId: string) => {
    setTabs((prev) => prev.filter((t) => t.id === keepId));
    setActiveId(keepId);
  }, []);

  const closeTabsRight = useCallback((id: string) => {
    const prev = tabsRef.current;
    const idx = prev.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const next = prev.slice(0, idx + 1);
    setTabs(next);
    if (activeRef.current && !next.some((t) => t.id === activeRef.current)) {
      setActiveId(id);
    }
  }, []);

  const closeAllTabs = useCallback(() => {
    setTabs([]);
    setActiveId(null);
  }, []);

  const selectTab = useCallback((id: string) => {
    setActiveId(id);
    setTabSwitcherOpen(false);
  }, []);

  const cycleTab = useCallback((dir: 1 | -1) => {
    const list = tabsRef.current;
    if (list.length < 2) return;
    const idx = list.findIndex((t) => t.id === activeRef.current);
    const next =
      idx < 0 ? (dir > 0 ? 0 : list.length - 1) : (idx + dir + list.length) % list.length;
    setActiveId(list[next].id);
    setTabSwitcherOpen(false);
  }, []);

  const selectTabByIndex = useCallback((index: number) => {
    const tab = tabsRef.current[index];
    if (!tab) return;
    setActiveId(tab.id);
    setTabSwitcherOpen(false);
  }, []);

  const scrollTabs = useCallback((dir: 1 | -1) => {
    const el = tabbarRef.current;
    if (!el) return;
    el.scrollBy({
      left: dir * Math.max(180, el.clientWidth * 0.6),
      behavior: "smooth",
    });
  }, []);

  const syncTabScroll = useCallback(() => {
    const el = tabbarRef.current;
    if (!el) return;
    const max = Math.max(0, el.scrollWidth - el.clientWidth);
    const overflow = max > 2;
    const left = overflow && el.scrollLeft > 2;
    const right = overflow && el.scrollLeft < max - 2;
    setTabScroll((prev) =>
      prev.left === left && prev.right === right && prev.overflow === overflow
        ? prev
        : { left, right, overflow },
    );
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(TAB_LAYOUT_KEY, tabLayout);
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [tabLayout]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_OPEN_KEY, sidebarOpen ? "1" : "0");
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [sidebarOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [sidebarWidth]);

  useEffect(() => {
    try {
      localStorage.setItem(FILE_WIDTH_KEY, String(fileWidth));
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [fileWidth]);

  useEffect(() => {
    try {
      localStorage.setItem(FILE_SIDE_KEY, filePanelSide);
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [filePanelSide]);

  useLayoutEffect(() => {
    syncTabScroll();
  }, [tabs, tabLayout, syncTabScroll]);

  useEffect(() => {
    const el = tabbarRef.current;
    if (!el) return;
    const observer = new ResizeObserver(syncTabScroll);
    observer.observe(el);
    window.addEventListener("resize", syncTabScroll);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncTabScroll);
    };
  }, [syncTabScroll, tabLayout]);

  // 切换 / 新建窗口后确保当前标签滚动到可见区域
  useEffect(() => {
    if (!activeId) return;
    tabElsRef.current
      .get(activeId)
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [activeId, tabLayout, tabs.length]);

  useEffect(() => {
    if (tabs.length === 0 && tabSwitcherOpen) setTabSwitcherOpen(false);
  }, [tabs.length, tabSwitcherOpen]);

  const openEditor = useCallback((target: Session | "new") => {
    setShowForwards(false);
    setShowKnownHosts(false);
    setEditing(target);
  }, []);

  const spawnTab = useCallback(
    (
      s: Session,
      creds: {
        password?: string;
        passphrase?: string;
        username?: string;
        credentials?: VncCredentials;
      },
    ) => {
      if (s.kind === "ssh" && s.auth === "agent") {
        toast("ssh-agent 尚未接入，请在会话设置里改用密码或私钥", "error");
        return;
      }
      const dup = tabsRef.current.find(
        (t) => t.sessionId === s.id && t.status === "connecting",
      );
      if (dup) {
        setActiveId(dup.id);
        return;
      }
      const id = crypto.randomUUID();
      const tab: Tab = {
        id,
        sessionId: s.id,
        title: s.name || s.host || "本机终端",
        status: "connecting",
        showSftp: s.kind === "ssh" || s.kind === "local",
        password: creds.password,
        passphrase: creds.passphrase,
        loginUser: creds.username,
        credentials: creds.credentials,
        attempt: 0,
      };
      setTabs((prev) => [...prev, tab]);
      setActiveId(id);
    },
    [toast],
  );

  const openSession = useCallback(
    async (s: Session) => {
      const loadSecret = async () => {
        try {
          return await api.secretGet(s.id);
        } catch {
          return null;
        }
      };
      if (s.kind === "vnc") {
        const sec = await loadSecret();
        spawnTab(
          s,
          sec
            ? {
                credentials: {
                  username: sec.username || undefined,
                  password: sec.password,
                },
              }
            : {},
        );
        return;
      }
      if (s.kind === "rdp") {
        const sec = await loadSecret();
        if (sec) {
          spawnTab(s, {
            password: sec.password,
            username: sec.username || s.user || undefined,
          });
          return;
        }
        setAskError(undefined);
        setAsk({ session: s, mode: "rdp" });
        return;
      }
      if (s.kind === "ssh" && s.auth === "password") {
        const sec = await loadSecret();
        if (sec) {
          spawnTab(s, { password: sec.password });
          return;
        }
        setAskError(undefined);
        setAsk({ session: s, mode: "password" });
        return;
      }
      spawnTab(s, {});
    },
    [spawnTab],
  );

  const quickLocal = useCallback(async () => {
    const local = sessionsRef.current.find((s) => s.kind === "local");
    if (local) {
      spawnTab(local, {});
      return;
    }
    const s: Session = {
      ...emptySession(),
      id: crypto.randomUUID(),
      name: "本机终端",
      kind: "local",
      group: "",
      color: "#7fe08c",
    };
    try {
      const list = await api.saveSession(s);
      setSessions(list);
      spawnTab(s, {});
    } catch (e) {
      toast(errText(e), "error");
    }
  }, [spawnTab, toast]);

  const duplicateSession = useCallback(
    async (s: Session) => {
      const copy: Session = {
        ...s,
        id: crypto.randomUUID(),
        name: `${s.name || "未命名"} 副本`,
        lastUsed: Date.now(),
        order: 0,
      };
      try {
        const list = await api.saveSession(copy);
        setSessions(list);
        toast(`已创建「${copy.name}」`, "ok");
      } catch (e) {
        toast(errText(e), "error");
      }
    },
    [toast],
  );

  const handleInfo = useCallback(
    (termId: string, info: OpenInfo) => {
      patchTab(termId, {
        home: info.home ?? null,
        hostKey: info.hostKey ?? null,
        shell: info.shell ?? null,
      });
      for (const w of info.warnings ?? []) toast(w, "error");
      if (info.hostKeyNew && info.hostKey) {
        toast(`首次连接，已记录主机指纹\n${info.hostKey}`, "ok");
      }
    },
    [patchTab, toast],
  );

  const handleStatus = useCallback(
    (termId: string, status: TabStatus, error?: string) => {
      patchTab(termId, { status, error });
    },
    [patchTab],
  );

  const handleFailed = useCallback(
    (termId: string, message: string) => {
      const tab = tabsRef.current.find((t) => t.id === termId);
      if (!tab) return;
      const session = sessionsRef.current.find((s) => s.id === tab.sessionId);
      if (!session) return;
      if (
        session.auth === "key" &&
        !tab.passphrase &&
        /口令|passphrase|decrypt|encrypted|bcrypt/i.test(message)
      ) {
        closeTab(termId);
        setAskError(undefined);
        setAsk({ session, mode: "passphrase" });
      }
    },
    [closeTab],
  );

  const retryTab = useCallback(
    (termId: string) => {
      const tab = tabsRef.current.find((t) => t.id === termId);
      if (!tab) return;
      const session = sessionsRef.current.find((s) => s.id === tab.sessionId);
      if (!session) return;
      const msg = tab.error || "";
      if (session.kind === "vnc") {
        // 认证失败时清掉旧凭据和已保存密码，下次连接会重新弹出输入框
        const authIssue = /认证|密码|凭据|password|credential/i.test(msg);
        if (authIssue) api.secretDelete(session.id).catch(() => {});
        patchTab(termId, {
          status: "connecting",
          error: undefined,
          attempt: (tab.attempt ?? 0) + 1,
          ...(authIssue ? { credentials: undefined } : {}),
        });
        return;
      }
      if (session.kind === "rdp") {
        // 登录被拒时清掉已保存密码并重新弹出用户名/密码框，别拿旧密码再撞一次
        if (/认证失败|登录失败|密码|凭据|password|credential|logon|login/i.test(msg)) {
          api.secretDelete(session.id).catch(() => {});
          closeTab(termId);
          setAskError(msg);
          setAskRemember(true);
          setAsk({ session, mode: "rdp" });
          return;
        }
        patchTab(termId, {
          status: "connecting",
          error: undefined,
          attempt: (tab.attempt ?? 0) + 1,
        });
        return;
      }
      // 密码错了：清掉已保存密码并重新询问，别拿旧密码再撞一次
      if (session.auth === "password" && /认证失败|密码|permission denied/i.test(msg)) {
        api.secretDelete(session.id).catch(() => {});
        closeTab(termId);
        setAskError(msg);
        setAskRemember(true);
        setAsk({ session, mode: "password" });
        return;
      }
      patchTab(termId, {
        status: "connecting",
        error: undefined,
        attempt: (tab.attempt ?? 0) + 1,
      });
    },
    [closeTab, patchTab],
  );

  const saveRememberedSecret = useCallback(
    (sessionId: string, password: string, username?: string) => {
      api
        .secretSave(sessionId, password, username)
        .then(() => toast("凭据已加密保存到本机", "ok"))
        .catch((e) => toast(`凭据保存失败：${errText(e)}`, "error"));
    },
    [toast],
  );

  const submitCredential = useCallback(
    (value: string) => {
      if (!ask || ask.mode === "vnc" || ask.mode === "rdp") return;
      setAskBusy(true);
      setAskError(undefined);
      const creds =
        ask.mode === "password" ? { password: value } : { passphrase: value };
      if (ask.mode === "password") {
        if (askRemember) saveRememberedSecret(ask.session.id, value);
        else api.secretDelete(ask.session.id).catch(() => {});
      }
      spawnTab(ask.session, creds);
      setAskBusy(false);
      setAsk(null);
    },
    [ask, askRemember, saveRememberedSecret, spawnTab],
  );

  /// VncPane 在服务器要求凭据时调用，返回 null 表示用户取消。
  const requestVncCredentials = useCallback(
    (termId: string, types: string[]) => {
      const tab = tabsRef.current.find((t) => t.id === termId);
      const session = tab
        ? sessionsRef.current.find((s) => s.id === tab.sessionId)
        : undefined;
      if (!session) return Promise.resolve<VncCredentials | null>(null);
      return new Promise<VncCredentials | null>((resolve) => {
        setAsk({
          mode: "vnc",
          session,
          termId,
          types: types.length ? types : ["password"],
          resolve: (creds) => {
            if (creds) patchTab(termId, { credentials: creds });
            resolve(creds);
          },
        });
      });
    },
    [patchTab],
  );

  async function importSshConfig() {
    try {
      const res = await api.importSshConfig();
      setSessions(res.sessions);
      const skipped = res.skipped ? `，跳过 ${res.skipped} 个已存在` : "";
      toast(
        res.imported > 0 ? `已从 ~/.ssh/config 导入 ${res.imported} 个会话${skipped}` : `没有新会话可导入${skipped}`,
        res.imported > 0 ? "ok" : "info",
      );
    } catch (e) {
      toast(errText(e), "error");
    }
  }

  async function importSessionsJson() {
    try {
      const picked = await openDialog({
        multiple: false,
        title: "导入会话",
        filters: [{ name: "会话 JSON", extensions: ["json"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const res = await api.importSessions(picked);
      setSessions(res.sessions);
      const skipped = res.skipped ? `，跳过 ${res.skipped} 个已存在` : "";
      toast(
        res.imported > 0
          ? `已导入 ${res.imported} 个会话${skipped}`
          : `没有新会话可导入${skipped}`,
        res.imported > 0 ? "ok" : "info",
      );
    } catch (e) {
      toast(errText(e), "error");
    }
  }

  async function exportSessionsJson() {
    try {
      const target = await saveDialog({
        defaultPath: "acshell-sessions.json",
        title: "导出全部会话",
        filters: [{ name: "会话 JSON", extensions: ["json"] }],
      });
      if (!target) return;
      const count = await api.exportSessions(target);
      toast(`已导出 ${count} 个会话（不含密码）`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    }
  }

  const arrangeSessions = useCallback(
    async (ordered: Session[], changed: Session[]) => {
      try {
        for (const s of changed) {
          await api.saveSession(s);
        }
        const list = await api.reorderSessions(ordered.map((s) => s.id));
        setSessions(list);
      } catch (e) {
        toast(errText(e), "error");
      }
    },
    [toast],
  );

  async function saveSession(s: Session, secret?: SessionSecretInput) {
    let list: Session[];
    try {
      list = await api.saveSession(s);
    } catch (e) {
      toast(errText(e), "error");
      return;
    }
    setSessions(list);
    setEditing(null);
    if (!secret) {
      toast(`已保存「${s.name}」`, "ok");
      return;
    }
    try {
      if (secret.remember && secret.password) {
        await api.secretSave(s.id, secret.password, secret.username);
        toast(`已保存「${s.name}」，密码已加密保存`, "ok");
      } else {
        await api.secretDelete(s.id);
        toast(`已保存「${s.name}」`, "ok");
      }
    } catch (e) {
      toast(`已保存「${s.name}」，但密码保存失败：${errText(e)}`, "error");
    }
  }

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      pointerRef.current = { x: e.clientX, y: e.clientY };
    };
    window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("pointerdown", onPointer, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, []);

  useEffect(() => {
    const fromElement = (el: Element | null): ZoomRegion | null => {
      const host = el?.closest<HTMLElement>("[data-zoom-region]");
      if (!host) return null;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const region = host.dataset.zoomRegion;
      return region === "terminal" || region === "sidebar" || region === "files"
        ? region
        : null;
    };

    const zoomRegionAt = (): ZoomRegion | null => {
      const { x, y } = pointerRef.current;
      const atPoint = x >= 0 && y >= 0 ? document.elementFromPoint(x, y) : null;
      // 以鼠标所在区域为准；鼠标不在可缩放区域时（如顶部栏/状态栏）再回退到焦点/可见区域
      const pointerHit = fromElement(atPoint);
      if (pointerHit) return pointerHit;
      // 远程桌面画面不支持字号缩放，鼠标停在其上时不要误调其他面板
      if (atPoint?.closest(".term-area")) return null;
      const focused = fromElement(document.activeElement);
      if (focused) return focused;
      const regions = Array.from(
        document.querySelectorAll<HTMLElement>("[data-zoom-region]"),
      );
      const hasVisible = (region: ZoomRegion) =>
        regions.some((el) => {
          if (el.dataset.zoomRegion !== region) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      if (hasVisible("terminal")) return "terminal";
      if (hasVisible("sidebar")) return "sidebar";
      if (hasVisible("files")) return "files";
      // 没有任何可见的可缩放区域时不缩放，避免调整隐藏面板
      return null;
    };

    const showZoomToast = (text: string) => {
      const id = `zoom-${crypto.randomUUID()}`;
      setToasts((prev) => [
        ...prev.filter((x) => !x.id.startsWith("zoom-")),
        { id, text, tone: "info" },
      ]);
      window.setTimeout(
        () => setToasts((prev) => prev.filter((x) => x.id !== id)),
        1600,
      );
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      // 缩放组合键在任何情况下都吞掉，避免触发 WebView/浏览器的整页缩放
      const zoomChord = IS_MAC
        ? e.metaKey && !e.ctrlKey && !e.altKey
        : e.ctrlKey && !e.altKey && !e.metaKey;
      const zoomAction =
        e.key === "=" || e.key === "+" || e.code === "NumpadAdd"
          ? "in"
          : e.key === "-" || e.key === "_" || e.code === "NumpadSubtract"
            ? "out"
            : e.key === "0" || e.code === "Numpad0" || e.code === "Digit0"
              ? "reset"
              : null;

      // 弹窗打开时暂停全局快捷键，让键盘操作只作用于弹窗内部
      if (document.querySelector(".modal-mask")) {
        if (zoomChord && zoomAction) consume();
        return;
      }

      // 放大 / 缩小 / 重置文字：根据鼠标所在区域（无鼠标区域时回退到焦点/当前区域）
      if (zoomChord && zoomAction) {
        consume();
        const region = zoomRegionAt();
        if (!region) return;
        if (region === "terminal") {
          const current = getTermFontScale();
          const next =
            zoomAction === "reset"
              ? resetTermFontScale()
              : setTermFontScale(
                  current + (zoomAction === "in" ? TERM_SCALE_STEP : -TERM_SCALE_STEP),
                );
          showZoomToast(`终端字号 ${Math.round(next * 100)}%`);
        } else {
          const current = getUiFontScale(region);
          const next =
            zoomAction === "reset"
              ? resetUiFontScale(region)
              : setUiFontScale(
                  region,
                  current + (zoomAction === "in" ? UI_SCALE_STEP : -UI_SCALE_STEP),
                );
          setUiScales((prev) => ({ ...prev, [region]: next }));
          const label = region === "sidebar" ? "连接列表" : "文件管理";
          showZoomToast(`${label}字号 ${Math.round(next * 100)}%`);
        }
        return;
      }

      // Ctrl+Tab / Ctrl+Shift+Tab：在所有平台循环切换窗口
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Tab") {
        consume();
        cycleTab(e.shiftKey ? -1 : 1);
        return;
      }

      // macOS 习惯：⌘⇧] / ⌘⇧[ 切换窗口
      if (
        IS_MAC &&
        e.metaKey &&
        e.shiftKey &&
        (e.code === "BracketRight" || e.code === "BracketLeft")
      ) {
        consume();
        cycleTab(e.code === "BracketRight" ? 1 : -1);
        return;
      }

      // Windows / Linux 用 Alt+1–9，macOS 用 ⌘1–9 直达指定窗口
      const jumpModifier = IS_MAC
        ? e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
        : e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
      if (jumpModifier) {
        const digit = /^[1-9]$/.test(e.key)
          ? Number(e.key)
          : /^Digit[1-9]$/.test(e.code)
            ? Number(e.code.slice(5))
            : 0;
        if (digit > 0) {
          consume();
          selectTabByIndex(digit - 1);
          return;
        }
      }

      // 避免抢占 shell 的 Ctrl+T / Ctrl+W（粘贴、删词）
      const meta = IS_MAC ? e.metaKey : e.ctrlKey && e.shiftKey;
      if (!meta) return;
      const k = e.key.toLowerCase();
      if (k === "t") {
        consume();
        openEditor("new");
      } else if (k === "w") {
        consume();
        if (activeRef.current) closeTab(activeRef.current);
      } else if (k === "b") {
        consume();
        setSidebarOpen((open) => !open);
      } else if (k === "o" && e.shiftKey) {
        consume();
        if (tabsRef.current.length > 0) setTabSwitcherOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeTab, cycleTab, openEditor, selectTabByIndex]);

  // 全局接管右键：屏蔽 WebView 自带的「另存为 / 重新加载 / 检查」，
  // 各组件会用更实用的专属菜单并调用 preventDefault，这里只兜底输入框与普通文本。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      openContextMenu(e, genericMenu(e.target));
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  const activeTab = tabs.find((t) => t.id === activeId) || null;
  const activeSession = activeTab
    ? sessions.find((s) => s.id === activeTab.sessionId) || null
    : null;
  const groups = [...new Set(sessions.map((s) => s.group.trim()).filter(Boolean))];
  const canShowFiles = Boolean(
    activeSession && (activeSession.kind === "ssh" || activeSession.kind === "local"),
  );
  const filesActive = Boolean(activeTab?.showSftp && canShowFiles);
  const filesOnLeft = filesActive && filePanelSide === "left";

  function showFilesPanel() {
    if (!activeTab || !canShowFiles) return;
    if (filePanelSide === "left") setFileWidth(sidebarWidth);
    if (!activeTab.showSftp) patchTab(activeTab.id, { showSftp: true });
  }

  function showConnectionsList() {
    if (filePanelSide === "left") setSidebarWidth(fileWidth);
    setSidebarOpen(true);
    if (activeTab?.showSftp) patchTab(activeTab.id, { showSftp: false });
  }

  function dockMaxWidth(target: DockResizeTarget) {
    const otherDockWidth =
      target === "sidebar"
        ? filesActive && filePanelSide === "right"
          ? fileWidth
          : 0
        : sidebarOpen && (!filesActive || filePanelSide === "right")
          ? sidebarWidth
          : 0;
    const maxLimit = Math.round(window.innerWidth - otherDockWidth - 360);
    return Math.min(DOCK_MAX_W, Math.max(DOCK_MIN_W, maxLimit));
  }

  function applyDockWidth(target: DockResizeTarget, next: number) {
    if (target === "sidebar") {
      setSidebarWidth(next);
    } else {
      setFileWidth(next);
      // 文件管理在左侧时与连接列表占用同一个槽位，宽度保持同步
      if (filePanelSide === "left") setSidebarWidth(next);
    }
  }

  function nudgeDockWidth(
    ev: ReactKeyboardEvent<HTMLDivElement>,
    edge: "left" | "right",
    target: DockResizeTarget,
  ) {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    const dir = ev.key === "ArrowRight" ? 1 : -1;
    const delta = (edge === "left" ? dir : -dir) * 16;
    const current = target === "sidebar" ? sidebarWidth : fileWidth;
    const maxW = dockMaxWidth(target);
    const next = Math.min(maxW, Math.max(DOCK_MIN_W, current + delta));
    applyDockWidth(target, next);
  }

  function startDockResize(
    ev: ReactPointerEvent<HTMLDivElement>,
    edge: "left" | "right",
    target: DockResizeTarget,
  ) {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const handle = ev.currentTarget;
    const pointerId = ev.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // 某些 WebView 不支持 pointer capture 时仍依赖 window 监听
    }
    const startX = ev.clientX;
    const startW = target === "sidebar" ? sidebarWidth : fileWidth;
    const maxW = dockMaxWidth(target);
    setDockResizing(target);
    document.body.classList.add("col-resizing");
    const onMove = (e: PointerEvent) => {
      const delta = edge === "left" ? e.clientX - startX : startX - e.clientX;
      const next = Math.min(maxW, Math.max(DOCK_MIN_W, startW + delta));
      applyDockWidth(target, next);
    };
    const onUp = () => {
      setDockResizing(null);
      document.body.classList.remove("col-resizing");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {
        // 忽略已经释放的 capture
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
  }

  const filePanels = tabs.map((t) => {
    const s = sessions.find((x) => x.id === t.sessionId);
    if (!s || (s.kind !== "ssh" && s.kind !== "local") || !t.showSftp) {
      return null;
    }
    const active = t.id === activeId;
    return (
      <div
        key={t.id}
        className="left-dock-panel"
        style={{ display: active ? "flex" : "none" }}
      >
        {s.kind === "ssh" ? (
          <SftpPanel
            termId={t.id}
            active={active}
            ready={t.status === "open" || t.status === "closed"}
            initialPath={t.home}
            label={s.name}
            subtitle={s.user ? `${s.user}@${s.host}` : s.host}
            onToast={toast}
            onClose={showConnectionsList}
            fontScale={uiScales.files}
            filePanelSide={filePanelSide}
            onToggleFilePanelSide={() =>
              setFilePanelSide((side) => (side === "left" ? "right" : "left"))
            }
          />
        ) : (
          <LocalFilesPanel
            active={active}
            label={s.name}
            subtitle="本机文件系统"
            onToast={toast}
            onClose={showConnectionsList}
            fontScale={uiScales.files}
            filePanelSide={filePanelSide}
            onToggleFilePanelSide={() =>
              setFilePanelSide((side) => (side === "left" ? "right" : "left"))
            }
          />
        )}
      </div>
    );
  });

  return (
    <div className="app">
      {!filesOnLeft && (
        <div
          className={`left-dock${dockResizing === "sidebar" ? " resizing" : ""}`}
          style={sidebarOpen ? { width: sidebarWidth } : undefined}
        >
          <div className="left-dock-body">
            <div className="left-dock-menu">
              {sidebarOpen ? (
                <Sidebar
                  sessions={sessions}
                  activeSessionId={activeTab?.sessionId ?? null}
                  onOpen={openSession}
                  onNew={() => openEditor("new")}
                  onEdit={(s) => openEditor(s)}
                  onDelete={(s) => setDeleting(s)}
                  onDuplicate={duplicateSession}
                  onArrange={arrangeSessions}
                  onKnownHosts={() => setShowKnownHosts(true)}
                  onAbout={() => setShowAbout(true)}
                  onSettings={() => setShowSettings(true)}
                  onImport={importSshConfig}
                  onImportSessions={importSessionsJson}
                  onExportSessions={exportSessionsJson}
                  onToast={toast}
                  onCollapse={() => setSidebarOpen(false)}
                  onShowFiles={showFilesPanel}
                  filesAvailable={canShowFiles}
                  showFilesSwitch={filePanelSide === "left"}
                  fontScale={uiScales.sidebar}
                />
              ) : (
                <aside
                  className="sidebar-rail"
                  aria-label="已收起的侧边栏"
                  data-zoom-region="sidebar"
                  style={{ "--ui-scale": uiScales.sidebar } as CSSProperties}
                >
                  <button
                    type="button"
                    className="sidebar-rail-expand"
                    onClick={() => setSidebarOpen(true)}
                    title={`展开侧边栏（${IS_MAC ? "⌘B" : "Ctrl+Shift+B"}）`}
                    aria-label="展开侧边栏"
                  >
                    <BrandMark className="brand-mark sidebar-rail-mark" />
                    <span className="sidebar-rail-chev" aria-hidden="true">
                      <IconChevron size={13} />
                    </span>
                    <span className="sidebar-rail-label">连接列表</span>
                    {sessions.length > 0 && (
                      <span className="sidebar-rail-count">{sessions.length}</span>
                    )}
                  </button>
                </aside>
              )}
            </div>
          </div>
          {sidebarOpen && (
            <div
              className="left-dock-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整连接列表宽度"
              aria-valuemin={DOCK_MIN_W}
              aria-valuemax={DOCK_MAX_W}
              aria-valuenow={sidebarWidth}
              tabIndex={0}
              title="拖动或使用左右方向键调整宽度"
              onKeyDown={(ev) => nudgeDockWidth(ev, "left", "sidebar")}
              onPointerDown={(ev) => startDockResize(ev, "left", "sidebar")}
            />
          )}
        </div>
      )}

      <div className="main">
        <div className="tabbar-row" data-layout={tabLayout}>
          <div
            ref={tabbarRef}
            className={`tabbar ${tabLayout === "wrap" ? "wrap" : "scroll"}`}
            onScroll={syncTabScroll}
            onWheel={(e) => {
              if (tabLayout !== "scroll") return;
              const el = e.currentTarget;
              if (el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY;
            }}
          >
            {tabs.map((t, tabIndex) => {
              const name = tabNames.get(t.id) ?? {
                label: t.title,
                base: t.title,
                ordinal: null,
                total: 1,
              };
              return (
                <div
                  key={t.id}
                  ref={(el) => {
                    if (el) tabElsRef.current.set(t.id, el);
                    else tabElsRef.current.delete(t.id);
                  }}
                  className={`tab ${t.id === activeId ? "active" : ""}`}
                  onClick={() => selectTab(t.id)}
                  onAuxClick={(e) => {
                    if (e.button === 1) closeTab(t.id);
                  }}
                  onContextMenu={(e) => {
                    const s = sessions.find((x) => x.id === t.sessionId);
                    const isSsh = s?.kind === "ssh";
                    const isLocal = s?.kind === "local";
                    const isFiles = isSsh || isLocal;
                    openContextMenu(
                      e,
                      [
                        {
                          label: "关闭窗口",
                          shortcut: IS_MAC ? "⌘W" : "Ctrl+Shift+W",
                          onSelect: () => closeTab(t.id),
                        },
                        {
                          label: "关闭其他窗口",
                          disabled: tabs.length < 2,
                          onSelect: () => closeOtherTabs(t.id),
                        },
                        {
                          label: "关闭右侧窗口",
                          disabled: tabIndex === tabs.length - 1,
                          onSelect: () => closeTabsRight(t.id),
                        },
                        { separator: true },
                        {
                          label: "重新连接",
                          disabled: t.status === "open" || t.status === "connecting",
                          onSelect: () => retryTab(t.id),
                        },
                        {
                          label: t.showSftp
                            ? "收起文件面板"
                            : isSsh
                              ? "打开 SFTP 文件面板"
                              : "打开本机文件面板",
                          disabled: !isFiles,
                          onSelect: () => patchTab(t.id, { showSftp: !t.showSftp }),
                        },
                        {
                          label: "常用命令速查",
                          disabled: !isFiles,
                          onSelect: () => {
                            setActiveId(t.id);
                            setShowCommands(true);
                          },
                        },
                        { separator: true },
                        {
                          label: "复制窗口名称",
                          onSelect: () => copyToClipboard(name.label, toast),
                        },
                        {
                          label: "关闭全部窗口",
                          danger: true,
                          disabled: tabs.length === 0,
                          onSelect: closeAllTabs,
                        },
                      ],
                      {
                        title: name.label,
                        note: s && s.kind !== "local"
                          ? `${s.user ? `${s.user}@` : ""}${s.host}:${s.port}`
                          : undefined,
                      },
                    );
                  }}
                  title={t.error || name.label}
                >
                  <span className={`tab-dot ${t.status}`} />
                  <span className="tab-title">
                    <span className="tab-title-text">{name.base}</span>
                    {name.ordinal != null && (
                      <span className="tab-seq" aria-label={`同名窗口序号 ${name.ordinal}`}>
                        {name.ordinal}
                      </span>
                    )}
                  </span>
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.id);
                    }}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              );
            })}
            <button className="tab-plus" title={IS_MAC ? "新建连接 (⌘T)" : "新建连接 (Ctrl+Shift+T)"} onClick={() => openEditor("new")}>
              <IconPlus size={15} />
            </button>
          </div>
          {tabs.length > 0 && (
            <div className="tabbar-controls">
              {tabLayout === "scroll" && tabScroll.overflow && (
                <>
                  <button
                    type="button"
                    className="tabbar-scroll flip"
                    disabled={!tabScroll.left}
                    onClick={() => scrollTabs(-1)}
                    title="向左滚动窗口"
                    aria-label="向左滚动窗口"
                  >
                    <IconChevron size={13} />
                  </button>
                  <button
                    type="button"
                    className="tabbar-scroll"
                    disabled={!tabScroll.right}
                    onClick={() => scrollTabs(1)}
                    title="向右滚动窗口"
                    aria-label="向右滚动窗口"
                  >
                    <IconChevron size={13} />
                  </button>
                </>
              )}
              <TabSwitcher
                tabs={tabs}
                activeId={activeId}
                names={tabNames}
                sessions={sessions}
                open={tabSwitcherOpen}
                onOpenChange={setTabSwitcherOpen}
                onSelect={selectTab}
                onClose={closeTab}
              />
              <button
                type="button"
                className="tabbar-mode"
                onClick={() =>
                  setTabLayout((mode) => (mode === "wrap" ? "scroll" : "wrap"))
                }
                title={
                  tabLayout === "wrap"
                    ? "切换为单行横向滚动显示"
                    : "切换为多行换行显示窗口名"
                }
                aria-label={
                  tabLayout === "wrap"
                    ? "切换为单行横向滚动显示"
                    : "切换为多行换行显示窗口名"
                }
              >
                {tabLayout === "wrap" ? (
                  <IconScrollRow size={14} />
                ) : (
                  <IconWrap size={14} />
                )}
                <span>{tabLayout === "wrap" ? "单行" : "多行"}</span>
              </button>
            </div>
          )}
          {(activeSession?.kind === "ssh" || activeSession?.kind === "local") &&
            activeTab && (
              <div className="tabbar-tools">
                <button
                  className="cmd-entry"
                  onClick={() => setShowCommands(true)}
                  title="常用命令速查（输入命令时也会自动显示中文说明）"
                >
                  <IconBook size={14} />
                  <span>常用命令</span>
                </button>
                <button
                  className={`sftp-entry ${activeTab.showSftp ? "on" : ""}`}
                  onClick={() =>
                    patchTab(activeTab.id, { showSftp: !activeTab.showSftp })
                  }
                  title={
                    activeTab.showSftp
                      ? activeSession.kind === "ssh"
                        ? "收起 SFTP 文件面板"
                        : "收起本机文件面板"
                      : activeSession.kind === "ssh"
                        ? "打开 SFTP 文件面板（基于 SSH 加密通道）"
                        : "打开本机文件面板（浏览与复制本机文件）"
                  }
                >
                  <IconFolder size={14} />
                  <span>{activeSession.kind === "ssh" ? "SFTP 文件" : "本机文件"}</span>
                  {activeTab.showSftp && <span className="sftp-entry-dot" />}
                </button>
              </div>
            )}
        </div>

        <div className="workspace">
          {tabs.length === 0 ? (
            <div className="empty">
              <svg width="150" height="150" viewBox="0 0 1024 1024" aria-hidden>
                <defs>
                  <linearGradient id="emptyGrad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1024">
                    <stop offset="0%" stopColor="#5ef0c8" stopOpacity="0.9" />
                    <stop offset="100%" stopColor="#18aa8c" stopOpacity="0.55" />
                  </linearGradient>
                </defs>
                <rect
                  x="72"
                  y="72"
                  width="880"
                  height="880"
                  rx="190"
                  fill="none"
                  stroke="#1b2431"
                  strokeWidth="10"
                />
                <path
                  d="M356 340 L556 512 L356 684"
                  fill="none"
                  stroke="url(#emptyGrad)"
                  strokeWidth="52"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M624 700 H772"
                  fill="none"
                  stroke="url(#emptyGrad)"
                  strokeWidth="52"
                  strokeLinecap="round"
                />
              </svg>
              <h2>AcShell · 终端工作台</h2>
              <p>
                一个窗口完成 <b>SSH 连接</b>、<b>远程桌面</b> 与 <b>文件传输</b>
                <br />
                新建连接开始，或先打开本机终端试试
              </p>
              <div className="actions">
                <button className="btn primary" onClick={() => openEditor("new")}>
                  <IconPlus size={14} /> 新建连接
                </button>
                <button className="btn" onClick={quickLocal}>
                  <IconTerminal size={14} /> 本机终端
                </button>
              </div>
              <p style={{ marginTop: 22, fontSize: 11.5 }}>
                快捷键 <span className="kbd">{IS_MAC ? "⌘T" : "Ctrl+Shift+T"}</span> 新建 ·{" "}
                <span className="kbd">{IS_MAC ? "⌘W" : "Ctrl+Shift+W"}</span> 关闭标签
              </p>
            </div>
          ) : (
            tabs.map((t) => {
              const s = sessions.find((x) => x.id === t.sessionId);
              if (!s) return null;
              const isActive = t.id === activeId;
              return (
                <div
                  key={t.id}
                  style={{
                    display: isActive ? "flex" : "none",
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                  }}
                >
                  <div
                    className="term-area"
                    data-zoom-region={
                      s.kind === "ssh" || s.kind === "local" ? "terminal" : undefined
                    }
                  >
                    {s.kind === "vnc" ? (
                      <Suspense
                        fallback={
                          <div className="term-overlay">
                            <span className="spinner" />
                            正在加载远程桌面组件…
                          </div>
                        }
                      >
                        <VncPane
                          tab={t}
                          session={s}
                          active={isActive}
                          onStatus={handleStatus}
                          onNeedCredentials={requestVncCredentials}
                          onRetry={retryTab}
                          onCloseTab={closeTab}
                        />
                      </Suspense>
                    ) : s.kind === "rdp" ? (
                      <Suspense
                        fallback={
                          <div className="term-overlay">
                            <span className="spinner" />
                            正在加载 RDP 组件…
                          </div>
                        }
                      >
                        <RdpPane
                          tab={t}
                          session={s}
                          active={isActive}
                          onStatus={handleStatus}
                          onRetry={retryTab}
                          onCloseTab={closeTab}
                        />
                      </Suspense>
                    ) : (
                      <TerminalPane
                        tab={t}
                        session={s}
                        active={isActive}
                        showFiles={t.showSftp}
                        onInfo={handleInfo}
                        onStatus={handleStatus}
                        onFailed={handleFailed}
                        onRetry={retryTab}
                        onCloseTab={closeTab}
                        onToggleFiles={() => patchTab(t.id, { showSftp: !t.showSftp })}
                        onShowCommands={() => {
                          setActiveId(t.id);
                          setShowCommands(true);
                        }}
                        onToast={toast}
                      />
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="statusbar">
          <span className={activeTab?.status === "open" ? "status-ok" : ""}>
            {activeTab
              ? activeTab.status === "open"
                ? "● 已连接"
                : activeTab.status === "connecting"
                  ? "○ 连接中…"
                  : activeTab.status === "error"
                    ? "● 连接失败"
                    : "○ 已断开"
              : "就绪"}
          </span>
          {activeSession && (
            <>
              <span className="sep status-host-sep" />
              <span className="status-host">
                {activeSession.kind === "local"
                  ? activeSession.name
                  : sessionSubtitle(activeSession.host, activeSession.user, activeSession.port)}
              </span>
            </>
          )}
          {activeTab?.hostKey && (
            <>
              <span className="sep status-fp-sep" />
              <span className="status-fingerprint" title={activeTab.hostKey}>
                <IconShield size={11} /> {activeTab.hostKey.slice(0, 26)}…
              </span>
            </>
          )}
          <span className="status-spacer" />
          {activeSession?.kind === "ssh" && activeTab && (activeSession.forwards?.length ?? 0) > 0 && (
            <button className="status-toggle" onClick={() => setShowForwards(true)} title="端口转发">
              转发 {activeSession.forwards.length}
            </button>
          )}
          {activeTab?.status === "open" &&
            activeSession &&
            (activeSession.kind === "ssh" || activeSession.kind === "local") && (
              <>
                <span className="sep status-clock-sep" />
                <ServerClock
                  termId={activeTab.id}
                  kind={activeSession.kind}
                  status={activeTab.status}
                />
              </>
            )}
          {activeTab?.status === "open" &&
            activeSession &&
            (activeSession.kind === "ssh" || activeSession.kind === "local") && (
              <>
                <span className="sep status-res-sep" />
                <ResourceMonitor
                  termId={activeTab?.id ?? ""}
                  remote={activeSession.kind === "ssh"}
                />
              </>
            )}
          <span className="sep status-encoding-sep" />
          <span className="status-encoding">UTF-8</span>
          <span className="sep status-tab-sep" />
          <span className="status-tabcount">{tabs.length} 个窗口</span>
        </div>
      </div>

      <div
        className={`file-dock ${filePanelSide}${dockResizing === "file" ? " resizing" : ""}`}
        style={{ width: fileWidth, display: filesActive ? "flex" : "none" }}
      >
        <div className="left-dock-body">{filePanels}</div>
        <div
          className="left-dock-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整文件管理宽度"
          aria-valuemin={DOCK_MIN_W}
          aria-valuemax={DOCK_MAX_W}
          aria-valuenow={fileWidth}
          tabIndex={0}
          title="拖动或使用左右方向键调整宽度"
          onKeyDown={(ev) =>
            nudgeDockWidth(ev, filePanelSide === "left" ? "left" : "right", "file")
          }
          onPointerDown={(ev) =>
            startDockResize(ev, filePanelSide === "left" ? "left" : "right", "file")
          }
        />
      </div>

      {editing && (
        <SessionDialog
          initial={editing === "new" ? null : editing}
          groups={groups}
          sessions={sessions}
          onSave={saveSession}
          onClose={() => setEditing(null)}
        />
      )}

      {showCommands &&
        activeTab &&
        activeSession &&
        (activeSession.kind === "ssh" || activeSession.kind === "local") && (
          <CommandSheet
            termId={activeTab.id}
            flavor={flavorOfSession(
              activeSession.kind,
              activeTab.shell,
              activeSession.shell,
            )}
            onInsert={(text) => {
              const termId = activeTab.id;
              setShowCommands(false);
              toast(`已插入：${text.trim()}`, "ok");
              window.setTimeout(() => {
                window.dispatchEvent(
                  new CustomEvent("acshell:terminal-insert", {
                    detail: { termId, text },
                  }),
                );
              }, 40);
            }}
            onClose={() => setShowCommands(false)}
          />
        )}

      {ask && ask.mode === "vnc" ? (
        <VncCredDialog
          session={ask.session}
          types={ask.types}
          onSubmit={(creds, remember) => {
            const session = ask.session;
            if (remember) {
              saveRememberedSecret(session.id, creds.password ?? "", creds.username);
            } else {
              api.secretDelete(session.id).catch(() => {});
            }
            const resolve = ask.resolve;
            setAsk(null);
            resolve(creds);
          }}
          onClose={() => {
            const resolve = ask.resolve;
            setAsk(null);
            resolve(null);
          }}
        />
      ) : ask && ask.mode === "rdp" ? (
        <RdpCredDialog
          session={ask.session}
          error={askError}
          onSubmit={(creds) => {
            const session = ask.session;
            if (creds.remember) {
              saveRememberedSecret(session.id, creds.password, creds.username);
            } else {
              api.secretDelete(session.id).catch(() => {});
            }
            // 用户名可能改成了 DOMAIN\user，同步回会话配置方便下次预填
            if (creds.username && creds.username !== session.user) {
              api
                .saveSession({ ...session, user: creds.username })
                .then(setSessions)
                .catch(() => {});
            }
            setAsk(null);
            setAskError(undefined);
            spawnTab(session, {
              password: creds.password,
              username: creds.username,
            });
          }}
          onClose={() => {
            setAsk(null);
            setAskError(undefined);
          }}
        />
      ) : ask ? (
        <PromptDialog
          title={
            ask.mode === "password"
              ? `登录 ${ask.session.user || "root"}@${ask.session.host}`
              : "私钥口令"
          }
          label={ask.mode === "password" ? "密码" : "私钥口令"}
          placeholder={ask.mode === "password" ? "输入登录密码" : "输入私钥口令"}
          password
          busy={askBusy}
          error={askError}
          remember={askRemember}
          onRememberChange={ask.mode === "password" ? setAskRemember : undefined}
          hint={
            ask.mode === "password"
              ? "勾选后密码会加密保存在本机，下次连接无需再次输入；认证失败会自动清除。"
              : undefined
          }
          confirmText="连接"
          onSubmit={submitCredential}
          onClose={() => {
            setAsk(null);
            setAskError(undefined);
          }}
        />
      ) : null}

      {deleting && (
        <ConfirmDialog
          title="删除连接"
          message={
            <>
              确定删除「{deleting.name}」吗？
              <div className="hint">只删除本地配置，不影响服务器上的任何内容。</div>
            </>
          }
          onConfirm={async () => {
            try {
              const list = await api.deleteSession(deleting.id);
              setSessions(list);
              // 关掉引用该会话的标签，避免出现空标签
              tabsRef.current
                .filter((t) => t.sessionId === deleting.id)
                .forEach((t) => closeTab(t.id));
              toast(`已删除「${deleting.name}」`, "ok");
            } catch (e) {
              toast(errText(e), "error");
            }
            setDeleting(null);
          }}
          onClose={() => setDeleting(null)}
        />
      )}

      {showForwards && activeTab && activeSession && (
        <ForwardDialog
          termId={activeTab.id}
          session={activeSession}
          onToast={toast}
          onClose={() => setShowForwards(false)}
        />
      )}

      {showKnownHosts && (
        <KnownHostsDialog onClose={() => setShowKnownHosts(false)} onToast={toast} />
      )}

      {showAbout && <AboutDialog onClose={() => setShowAbout(false)} />}

      {showSettings && (
        <SettingsDialog
          uiScales={uiScales}
          onUiScaleChange={changeUiScale}
          tabLayout={tabLayout}
          onTabLayoutChange={setTabLayout}
          filePanelSide={filePanelSide}
          onFilePanelSideChange={setFilePanelSide}
          onClose={() => setShowSettings(false)}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>

      <ContextMenuHost />
    </div>
  );
}
