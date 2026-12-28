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
import { listen } from "@tauri-apps/api/event";
import { BrandMark, Sidebar } from "./components/Sidebar";
import { AutoHideColumn, AutoHideDock } from "./components/AutoHideDock";
import { TerminalPane, focusActiveTerminal } from "./components/TerminalPane";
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
import { X11StatusDialog } from "./components/X11StatusDialog";
import { JarWorkspace } from "./components/JarWorkspace";
import { ConfirmDialog, PromptDialog } from "./components/Modal";
import { readClipboard, writeClipboard } from "./lib/clipboard";
import {
  ContextMenuHost,
  copyToClipboard,
  openContextMenu,
  type MenuItem,
} from "./components/ContextMenu";
import {
  IconArchive,
  IconBook,
  IconChevron,
  IconClose,
  IconFolder,
  IconGrip,
  IconMonitor,
  IconPlus,
  IconScrollRow,
  IconShield,
  IconSplit,
  IconTerminal,
  IconWrap,
} from "./components/Icons";
import { api, errText } from "./lib/api";
import { beginPointerDrag } from "./lib/pointerDrag";
import { initBus } from "./lib/bus";
import { flavorOfSession } from "./lib/commands";
import type {
  OpenInfo,
  Session,
  Tab,
  TabStatus,
  Toast,
  VncCredentials,
  X11Status,
} from "./types";
import { emptySession } from "./types";
import { sessionSubtitle } from "./lib/format";
import {
  DEFAULT_MANAGER_LAYOUT,
  getCommandRiskSettings,
  getJarBackupSettings,
  getTermFontScale,
  getTermTimestamps,
  getUiFontScale,
  resetTermFontScale,
  setCommandRiskSettings,
  setJarBackupSettings,
  resetUiFontScale,
  setTermFontScale,
  setTermTimestamps,
  setUiFontScale,
  TERM_SCALE_STEP,
  UI_SCALE_STEP,
  type ManagerId,
  type ManagerLayout,
  type ManagerMode,
  type ManagerPlacement,
  type ManagerSide,
  type UiFontRegion,
  type ZoomRegion,
} from "./lib/prefs";
import { getThemePalette, setThemePalette } from "./lib/theme";
import {
  getCommandFavorites,
  getSnippets,
  saveCommandFavorites,
  saveSnippets,
} from "./lib/snippets";
import {
  buildConfigBackup,
  configImportSummary,
  parseConfigBackup,
  type ConfigBackupSettings,
  type ParsedConfigBackup,
} from "./lib/configBackup";
import { tabDisplayNames } from "./lib/tabs";
import { markAppReady } from "./lib/splash";
import {
  computeSplitLayout,
  insertSplitLeaf,
  moveSplitLeaf,
  pruneSplitTree,
  removeSplitLeaf,
  replaceSplitLeaf,
  setSplitRatioAtPath,
  splitBranch,
  splitLeaf,
  splitLeafIds,
  splitRatioAtPath,
  splitTreeContains,
  SPLIT_GAP,
  SPLIT_MIN_RATIO,
  SPLIT_MAX_RATIO,
  swapSplitLeaves,
  type SplitDir,
  type SplitNode,
  type SplitSide,
  type SplitZone,
} from "./lib/splitLayout";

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
const SIDEBAR_SIDE_KEY = "acshell.sidebar.side";
const SIDEBAR_MODE_KEY = "acshell.sidebar.mode";
const FILE_SIDE_KEY = "acshell.filePanel.side";
const FILE_MODE_KEY = "acshell.filePanel.mode";
const AUTO_RAIL_W = 38;
const MANAGER_DEFAULT_MIGRATED_KEY = "acshell.managerLayout.rightFilesDefault";
type DockResizeTarget = "sidebar" | "file";

/** 旧版本默认两个管理器都固定在左侧；未改过布局的老用户一次性迁移到新默认（连接左、文件右）。 */
function migrateLegacyManagerDefaultLayout() {
  try {
    if (localStorage.getItem(MANAGER_DEFAULT_MIGRATED_KEY) === "1") return;
    const sidebarSide = localStorage.getItem(SIDEBAR_SIDE_KEY);
    const sidebarMode = localStorage.getItem(SIDEBAR_MODE_KEY);
    const fileSide = localStorage.getItem(FILE_SIDE_KEY);
    const fileMode = localStorage.getItem(FILE_MODE_KEY);
    const wasOldDefault =
      (sidebarSide === null || sidebarSide === "left") &&
      (sidebarMode === null || sidebarMode === "pinned") &&
      fileSide === "left" &&
      (fileMode === null || fileMode === "pinned");
    if (wasOldDefault) {
      localStorage.setItem(FILE_SIDE_KEY, "right");
      localStorage.setItem(FILE_MODE_KEY, "pinned");
    }
    localStorage.setItem(MANAGER_DEFAULT_MIGRATED_KEY, "1");
  } catch {
    // 忽略禁用本地存储的情况
  }
}

function loadManagerSide(key: string, fallback: ManagerSide = "left"): ManagerSide {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "left" || raw === "right") return raw;
  } catch {
    // 忽略禁用本地存储的情况
  }
  return fallback;
}

function loadManagerMode(key: string, legacyOpenKey?: string): ManagerMode {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "auto" || raw === "pinned") return raw;
    if (legacyOpenKey && localStorage.getItem(legacyOpenKey) === "0") return "auto";
  } catch {
    // 忽略禁用本地存储的情况
  }
  return "pinned";
}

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

function clampDockWidth(width: number): number {
  return Math.min(DOCK_MAX_W, Math.max(DOCK_MIN_W, Math.round(width)));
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
  migrateLegacyManagerDefaultLayout();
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
  const [showJar, setShowJar] = useState(false);
  const [jarInitialPath, setJarInitialPath] = useState<string | null>(null);
  const [showCommands, setShowCommands] = useState(false);
  const [showForwards, setShowForwards] = useState(false);
  const [showX11, setShowX11] = useState(false);
  const [x11Status, setX11Status] = useState<X11Status | null>(null);
  const [x11Busy, setX11Busy] = useState<"start" | "stop" | "install" | null>(null);
  const [x11Error, setX11Error] = useState("");
  const [pendingConfigImport, setPendingConfigImport] = useState<{
    plan: ParsedConfigBackup;
    fileName: string;
  } | null>(null);
  const [configImportBusy, setConfigImportBusy] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tabLayout, setTabLayout] = useState<TabLayout>(() => {
    try {
      return localStorage.getItem(TAB_LAYOUT_KEY) === "wrap" ? "wrap" : "scroll";
    } catch {
      return "scroll";
    }
  });
  const [tabSwitcherOpen, setTabSwitcherOpen] = useState(false);
  const [sidebarSide, setSidebarSide] = useState<ManagerSide>(() =>
    loadManagerSide(SIDEBAR_SIDE_KEY, DEFAULT_MANAGER_LAYOUT.sessions.side),
  );
  const [sidebarMode, setSidebarMode] = useState<ManagerMode>(() =>
    loadManagerMode(SIDEBAR_MODE_KEY, SIDEBAR_OPEN_KEY),
  );
  const [sidebarWidth, setSidebarWidth] = useState(() => loadDockWidth(SIDEBAR_WIDTH_KEY));
  const [fileWidth, setFileWidth] = useState(() => loadDockWidth(FILE_WIDTH_KEY));
  const [dockResizing, setDockResizing] = useState<DockResizeTarget | null>(null);
  const [filePanelSide, setFilePanelSide] = useState<ManagerSide>(() =>
    loadManagerSide(FILE_SIDE_KEY, DEFAULT_MANAGER_LAYOUT.files.side),
  );
  const [filePanelMode, setFilePanelMode] = useState<ManagerMode>(() =>
    loadManagerMode(FILE_MODE_KEY),
  );
  const [autoOpen, setAutoOpen] = useState<Record<ManagerId, boolean>>({
    sessions: false,
    files: false,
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
  /** 分屏布局树：支持左右 / 上下嵌套分屏，最多 4 个连接窗口；为空时使用单窗口模式 */
  const [splitTree, setSplitTree] = useState<SplitNode | null>(null);
  const [workspaceSize, setWorkspaceSize] = useState({ w: 0, h: 0 });
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [tabDropHint, setTabDropHint] = useState<{
    targetId: string;
    zone: SplitZone;
  } | null>(null);
  const [tabReorderHint, setTabReorderHint] = useState<{
    id: string;
    after: boolean;
  } | null>(null);
  const [draggingManager, setDraggingManager] = useState<ManagerId | null>(null);
  const [managerDropZone, setManagerDropZone] = useState<
    "left" | "right" | null
  >(null);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeId;
  const sessionsRef = useRef<Session[]>([]);
  sessionsRef.current = sessions;
  const splitRef = useRef<HTMLDivElement>(null);
  const splitTreeRef = useRef<SplitNode | null>(null);
  splitTreeRef.current = splitTree;
  const dragTabRef = useRef<string | null>(null);
  const tabbarRef = useRef<HTMLDivElement>(null);
  const tabElsRef = useRef(new Map<string, HTMLDivElement>());
  const pointerRef = useRef({ x: -1, y: -1 });
  const tabNames = useMemo(() => tabDisplayNames(tabs), [tabs]);
  const validTabIds = useMemo(() => new Set(tabs.map((t) => t.id)), [tabs]);
  const splitLiveTree = useMemo(() => {
    if (!splitTree) return null;
    const pruned = pruneSplitTree(splitTree, validTabIds);
    return pruned && splitLeafIds(pruned).length > 1 ? pruned : null;
  }, [splitTree, validTabIds]);
  const splitLiveIds = useMemo(() => splitLeafIds(splitLiveTree), [splitLiveTree]);
  const splitActive = splitLiveIds.length > 1;
  const splitLayout = useMemo(
    () =>
      splitLiveTree && workspaceSize.w > 0 && workspaceSize.h > 0
        ? computeSplitLayout(splitLiveTree, workspaceSize.w, workspaceSize.h, SPLIT_GAP)
        : null,
    [splitLiveTree, workspaceSize],
  );

  /** 读取当前有效分屏树（自动剔除已关闭窗口） */
  const currentSplitTree = useCallback((): SplitNode | null => {
    const tree = splitTreeRef.current;
    if (!tree) return null;
    const valid = new Set(tabsRef.current.map((t) => t.id));
    const pruned = pruneSplitTree(tree, valid);
    return pruned && splitLeafIds(pruned).length > 1 ? pruned : null;
  }, []);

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

  const refreshX11 = useCallback(async () => {
    const status = await api.x11Status();
    setX11Status(status);
    return status;
  }, []);

  const openX11Dialog = useCallback(() => {
    setX11Error("");
    setShowX11(true);
    refreshX11().catch(() => {});
  }, [refreshX11]);

  const closeX11Dialog = useCallback(() => {
    setShowX11(false);
    window.setTimeout(focusActiveTerminal, 0);
  }, []);

  const closeCommandsDialog = useCallback(() => {
    setShowCommands(false);
    window.setTimeout(focusActiveTerminal, 0);
  }, []);

  const closeForwardsDialog = useCallback(() => {
    setShowForwards(false);
    window.setTimeout(focusActiveTerminal, 0);
  }, []);

  const startX11 = useCallback(async () => {
    setX11Busy("start");
    setX11Error("");
    try {
      const status = await api.x11Start();
      setX11Status(status);
      toast(status.running ? "X 服务已开启" : "X 服务已可用", "ok");
    } catch (e) {
      setX11Error(errText(e));
      refreshX11().catch(() => {});
    } finally {
      setX11Busy(null);
    }
  }, [refreshX11, toast]);

  const stopX11 = useCallback(async () => {
    setX11Busy("stop");
    setX11Error("");
    try {
      const status = await api.x11Stop();
      setX11Status(status);
      toast("X 服务已关闭", "ok");
    } catch (e) {
      setX11Error(errText(e));
      refreshX11().catch(() => {});
    } finally {
      setX11Busy(null);
    }
  }, [refreshX11, toast]);

  const installX11 = useCallback(async () => {
    setX11Busy("install");
    setX11Error("");
    try {
      const status = await api.x11InstallXquartz();
      setX11Status(status);
      toast("官方 XQuartz 已安装，可开启 X 服务或重新测试", "ok");
    } catch (e) {
      setX11Error(errText(e));
      refreshX11().catch(() => {});
    } finally {
      setX11Busy(null);
    }
  }, [refreshX11, toast]);

  const autoDocksShareSideRef = useRef(false);
  const managerLayoutRef = useRef({
    sidebarSide,
    sidebarMode,
    filePanelSide,
    filePanelMode,
    filesActive: false,
  });
  const setManagerAutoOpen = useCallback((id: ManagerId, open: boolean) => {
    if (open) {
      const layout = managerLayoutRef.current;
      const other: ManagerId = id === "sessions" ? "files" : "sessions";
      const idSide = id === "sessions" ? layout.sidebarSide : layout.filePanelSide;
      const idMode = id === "sessions" ? layout.sidebarMode : layout.filePanelMode;
      const otherSide = other === "sessions" ? layout.sidebarSide : layout.filePanelSide;
      const otherMode = other === "sessions" ? layout.sidebarMode : layout.filePanelMode;
      const otherActive = other === "files" ? layout.filesActive : true;
      let collapsePinnedOther = false;
      // 同一侧已有固定显示的管理器时，先把它收为自动隐藏窄轨，避免同侧同时展开两个面板
      if (idMode === "auto" && otherActive && otherSide === idSide && otherMode === "pinned") {
        if (other === "sessions") setSidebarMode("auto");
        else setFilePanelMode("auto");
        collapsePinnedOther = true;
      }
      const willShareSide =
        idMode === "auto" &&
        otherActive &&
        otherSide === idSide &&
        (otherMode === "auto" || collapsePinnedOther);
      setAutoOpen((prev) => {
        // 同一侧的两个自动隐藏管理器共用窄轨时互斥；不同侧可同时展开
        if (!willShareSide && !autoDocksShareSideRef.current) {
          return prev[id] ? prev : { ...prev, [id]: true };
        }
        return { sessions: false, files: false, [id]: true } as Record<ManagerId, boolean>;
      });
      return;
    }
    setAutoOpen((prev) => (prev[id] ? { ...prev, [id]: false } : prev));
  }, []);

  useEffect(() => {
    initBus().catch(() => {});
    api
      .sessions()
      .then(setSessions)
      .catch((e) => toast(errText(e), "error"))
      .finally(() => markAppReady());
  }, [toast]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    refreshX11().catch(() => {});
    listen<X11Status>("x11://status", (event) => {
      if (alive) setX11Status(event.payload);
    })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [refreshX11]);

  const patchTab = useCallback((id: string, patch: Partial<Tab>) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const closeTab = useCallback((id: string) => {
    const prev = tabsRef.current;
    const idx = prev.findIndex((t) => t.id === id);
    const next = prev.filter((t) => t.id !== id);
    setTabs(next);
    const visibleRemaining = splitLeafIds(currentSplitTree()).filter(
      (x) => x !== id && next.some((t) => t.id === x),
    );
    if (activeRef.current === id) {
      const fallback = visibleRemaining.length
        ? next.find((t) => t.id === visibleRemaining[0])
        : next[Math.min(idx, next.length - 1)];
      setActiveId(fallback ? fallback.id : null);
    }
  }, [currentSplitTree]);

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

  /** 聚焦窗口；分屏时若该窗口不在分屏内则替换当前聚焦的分屏窗格 */
  const focusTabInLayout = useCallback(
    (id: string) => {
      setActiveId(id);
      setTabSwitcherOpen(false);
      const tree = currentSplitTree();
      if (!tree || splitTreeContains(tree, id)) return;
      const focus = activeRef.current;
      if (!focus || !splitTreeContains(tree, focus)) return;
      const next = replaceSplitLeaf(tree, focus, id);
      if (next) setSplitTree(next);
    },
    [currentSplitTree],
  );

  const selectTab = focusTabInLayout;

  const clearTabDrag = useCallback(() => {
    dragTabRef.current = null;
    setDragTabId(null);
    setTabDropHint(null);
    setTabReorderHint(null);
  }, []);

  const exitSplit = useCallback(() => {
    const tree = currentSplitTree();
    const leaves = splitLeafIds(tree);
    const active = activeRef.current;
    const keep = active && leaves.includes(active) ? active : leaves[0] ?? active ?? null;
    setSplitTree(null);
    if (keep) setActiveId(keep);
  }, [currentSplitTree]);

  /** 将 dragId 放到 targetId 的上 / 下 / 左 / 右侧形成分屏，或移动已有分屏窗口 */
  const enterSplit = useCallback(
    (dragId: string, targetId: string, zone: SplitSide) => {
      const all = tabsRef.current;
      if (!all.some((t) => t.id === dragId) || !all.some((t) => t.id === targetId)) return;
      if (dragId === targetId) {
        setActiveId(dragId);
        return;
      }
      const current = currentSplitTree();
      const dragInSplit = current ? splitTreeContains(current, dragId) : false;
      const leaves = splitLeafIds(current);
      if (!dragInSplit) {
        if (leaves.length >= 4) {
          toast("最多同时显示 4 个连接窗口", "info");
          return;
        }
        const base =
          current && splitTreeContains(current, targetId) ? current : splitLeaf(targetId);
        const next = insertSplitLeaf(base, targetId, dragId, zone, 0.5);
        if (!next) return;
        setSplitTree(next);
      } else {
        if (!current || !splitTreeContains(current, targetId)) return;
        const next = moveSplitLeaf(current, dragId, targetId, zone);
        if (!next) {
          setActiveId(dragId);
          return;
        }
        setSplitTree(next);
      }
      setActiveId(dragId);
    },
    [currentSplitTree, toast],
  );

  const applyTabDrop = useCallback(
    (dragId: string, targetId: string, zone: SplitZone) => {
      if (!tabsRef.current.some((t) => t.id === dragId)) return;
      if (zone === "center") {
        const tree = currentSplitTree();
        if (!tree) {
          setActiveId(dragId);
          return;
        }
        const dragInSplit = splitTreeContains(tree, dragId);
        const targetInSplit = splitTreeContains(tree, targetId);
        if (dragInSplit && targetInSplit && dragId !== targetId) {
          setSplitTree(swapSplitLeaves(tree, dragId, targetId));
        } else if (!dragInSplit && targetInSplit) {
          const next = replaceSplitLeaf(tree, targetId, dragId);
          if (next) setSplitTree(next);
        }
        setActiveId(dragId);
        return;
      }
      enterSplit(dragId, targetId, zone);
    },
    [currentSplitTree, enterSplit],
  );

  const removePane = useCallback(
    (id: string) => {
      const tree = currentSplitTree();
      if (!tree) return;
      const next = removeSplitLeaf(tree, id);
      const leaves = splitLeafIds(next);
      if (!next || leaves.length < 2) {
        setSplitTree(null);
        setActiveId(leaves[0] ?? activeRef.current ?? null);
        return;
      }
      setSplitTree(next);
      if (activeRef.current === id) setActiveId(leaves[0]);
    },
    [currentSplitTree],
  );

  const splitTabBeside = useCallback(
    (tabId: string, side: SplitSide = "right") => {
      const all = tabsRef.current;
      const active = activeRef.current;
      if (all.length < 2) {
        toast("至少打开两个连接窗口才能分屏", "info");
        return;
      }
      if (!active || tabId === active) {
        const idx = all.findIndex((t) => t.id === tabId);
        const other = idx >= 0 ? all[idx + 1] ?? all[idx - 1] ?? all[0] : all[0];
        if (!other || other.id === tabId) return;
        enterSplit(other.id, tabId, side);
        return;
      }
      enterSplit(tabId, active, side);
    },
    [enterSplit, toast],
  );

  const toggleSplit = useCallback(() => {
    if (currentSplitTree()) {
      exitSplit();
      return;
    }
    const all = tabsRef.current;
    if (all.length < 2) {
      toast("至少打开两个连接窗口才能分屏", "info");
      return;
    }
    const active = activeRef.current ?? all[0].id;
    const idx = all.findIndex((t) => t.id === active);
    const other = all[idx + 1] ?? all[idx - 1] ?? all[0];
    if (!other || other.id === active) return;
    setSplitTree(splitBranch("row", splitLeaf(active), splitLeaf(other.id), 0.5));
    setActiveId(active);
  }, [currentSplitTree, exitSplit, toast]);

  const reorderTab = useCallback(
    (dragId: string, targetId: string, after: boolean) => {
      setTabs((prev) => {
        const from = prev.findIndex((t) => t.id === dragId);
        const to = prev.findIndex((t) => t.id === targetId);
        if (from < 0 || to < 0 || from === to) return prev;
        const next = [...prev];
        const [moved] = next.splice(from, 1);
        let insertAt = to + (after ? 1 : 0);
        if (from < insertAt) insertAt -= 1;
        next.splice(insertAt, 0, moved);
        return next;
      });
    },
    [],
  );

  const findTabDropTarget = useCallback(
    (
      x: number,
      y: number,
      dragId: string,
    ):
      | { kind: "tab"; targetId: string; after: boolean }
      | { kind: "pane"; targetId: string; zone: SplitZone }
      | { kind: "none" } => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const tabEl = el?.closest?.(".tabbar .tab") as HTMLElement | null;
      if (tabEl) {
        const targetId = tabEl.dataset.tabId;
        if (!targetId || targetId === dragId) return { kind: "none" };
        const rect = tabEl.getBoundingClientRect();
        return {
          kind: "tab",
          targetId,
          after: x > rect.left + rect.width / 2,
        };
      }
      const paneEl = el?.closest?.(".workspace .tab-pane") as HTMLElement | null;
      if (paneEl) {
        const targetId = paneEl.dataset.tabId;
        if (!targetId || targetId === dragId) return { kind: "none" };
        const rect = paneEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return { kind: "none" };
        const nx = (x - rect.left) / rect.width;
        const ny = (y - rect.top) / rect.height;
        const allEdges: Array<{ zone: SplitSide; edgeRatio: number; pixels: number }> = [
          { zone: "left", edgeRatio: nx, pixels: x - rect.left },
          { zone: "right", edgeRatio: 1 - nx, pixels: rect.right - x },
          { zone: "top", edgeRatio: ny, pixels: y - rect.top },
          { zone: "bottom", edgeRatio: 1 - ny, pixels: rect.bottom - y },
        ];
        const candidates = allEdges.filter((c) => c.edgeRatio <= 0.28);
        candidates.sort((a, b) => a.pixels - b.pixels);
        const zone: SplitZone = candidates[0]?.zone ?? "center";
        return { kind: "pane", targetId, zone };
      }
      return { kind: "none" };
    },
    [],
  );

  const updateTabDragHints = useCallback(
    (dragId: string, x: number, y: number) => {
      const target = findTabDropTarget(x, y, dragId);
      if (target.kind === "tab") {
        setTabReorderHint((prev) =>
          prev && prev.id === target.targetId && prev.after === target.after
            ? prev
            : { id: target.targetId, after: target.after },
        );
        setTabDropHint(null);
      } else if (target.kind === "pane") {
        setTabDropHint((prev) =>
          prev && prev.targetId === target.targetId && prev.zone === target.zone
            ? prev
            : { targetId: target.targetId, zone: target.zone },
        );
        setTabReorderHint(null);
      } else {
        setTabDropHint(null);
        setTabReorderHint(null);
      }
    },
    [findTabDropTarget],
  );

  const finishTabDrag = useCallback(
    (dragId: string, x: number, y: number) => {
      const target = findTabDropTarget(x, y, dragId);
      if (target.kind === "tab") {
        reorderTab(dragId, target.targetId, target.after);
      } else if (target.kind === "pane") {
        applyTabDrop(dragId, target.targetId, target.zone);
      }
    },
    [applyTabDrop, findTabDropTarget, reorderTab],
  );

  const startTabPointerDrag = useCallback(
    (ev: ReactPointerEvent, id: string) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest("button, input, textarea, select, a")) return;
      beginPointerDrag(ev, {
        threshold: 5,
        onStart: () => {
          dragTabRef.current = id;
          setDragTabId(id);
          setTabDropHint(null);
          setTabReorderHint(null);
        },
        onMove: (x, y) => updateTabDragHints(id, x, y),
        onEnd: (x, y, _event, cancelled) => {
          if (!cancelled) finishTabDrag(id, x, y);
          clearTabDrag();
        },
      });
    },
    [clearTabDrag, finishTabDrag, updateTabDragHints],
  );

  const startSplitResize = useCallback(
    (path: number[], dir: SplitDir, ev: ReactPointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      const container = splitRef.current;
      const tree = currentSplitTree();
      if (!container || !tree) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const layout = computeSplitLayout(tree, rect.width, rect.height, SPLIT_GAP);
      const divider = layout.dividers.find(
        (d) => d.path.length === path.length && d.path.every((v, i) => v === path[i]),
      );
      if (!divider) return;
      const node = divider.nodeRect;
      const inner = dir === "row" ? node.w - SPLIT_GAP : node.h - SPLIT_GAP;
      if (inner <= 0) return;
      const minRatio = Math.min(0.45, Math.max(SPLIT_MIN_RATIO, 48 / inner));
      const startRatio = divider.ratio;
      const startCoord = dir === "row" ? ev.clientX : ev.clientY;
      const bodyClass = dir === "row" ? "col-resizing" : "row-resizing";
      document.body.classList.add(bodyClass);
      const onMove = (e: PointerEvent) => {
        const delta = (dir === "row" ? e.clientX : e.clientY) - startCoord;
        const next = Math.min(1 - minRatio, Math.max(minRatio, startRatio + delta / inner));
        setSplitTree((prev) => (prev ? setSplitRatioAtPath(prev, path, next) : prev));
      };
      const finish = () => {
        document.body.classList.remove(bodyClass);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [currentSplitTree],
  );

  const resetSplitRatio = useCallback((path: number[]) => {
    setSplitTree((prev) => (prev ? setSplitRatioAtPath(prev, path, 0.5) : prev));
  }, []);

  const nudgeSplitRatio = useCallback(
    (path: number[], dir: SplitDir, ev: ReactKeyboardEvent<HTMLDivElement>) => {
      const decKey = dir === "row" ? "ArrowLeft" : "ArrowUp";
      const incKey = dir === "row" ? "ArrowRight" : "ArrowDown";
      if (ev.key !== decKey && ev.key !== incKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      const step = ev.shiftKey ? 0.1 : ev.altKey ? 0.01 : 0.05;
      const delta = ev.key === incKey ? step : -step;
      setSplitTree((prev) => {
        if (!prev) return prev;
        const currentRatio = splitRatioAtPath(prev, path);
        if (currentRatio == null) return prev;
        return setSplitRatioAtPath(prev, path, currentRatio + delta);
      });
    },
    [],
  );

  const cycleTab = useCallback(
    (dir: 1 | -1) => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const idx = list.findIndex((t) => t.id === activeRef.current);
      const next =
        idx < 0 ? (dir > 0 ? 0 : list.length - 1) : (idx + dir + list.length) % list.length;
      focusTabInLayout(list[next].id);
    },
    [focusTabInLayout],
  );

  const selectTabByIndex = useCallback(
    (index: number) => {
      const tab = tabsRef.current[index];
      if (!tab) return;
      focusTabInLayout(tab.id);
    },
    [focusTabInLayout],
  );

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
      localStorage.setItem(SIDEBAR_MODE_KEY, sidebarMode);
      localStorage.setItem(SIDEBAR_OPEN_KEY, sidebarMode === "pinned" ? "1" : "0");
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [sidebarMode]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_SIDE_KEY, sidebarSide);
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [sidebarSide]);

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

  useEffect(() => {
    try {
      localStorage.setItem(FILE_MODE_KEY, filePanelMode);
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [filePanelMode]);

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

  // 分屏使用绝对坐标布局，需要跟随工作区尺寸实时重算，保证拖动分隔线时双向自适应
  useLayoutEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setWorkspaceSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // 关闭窗口后同步清理分屏引用；不足两个窗口时退回单窗口
  useEffect(() => {
    setSplitTree((prev) => {
      if (!prev) return prev;
      const pruned = pruneSplitTree(prev, new Set(tabs.map((t) => t.id)));
      if (!pruned || splitLeafIds(pruned).length < 2) return null;
      return pruned === prev ? prev : pruned;
    });
  }, [tabs]);

  useEffect(() => {
    if (splitLiveIds.length > 1 && (!activeId || !splitLiveIds.includes(activeId))) {
      setActiveId(splitLiveIds[0]);
    }
  }, [splitLiveIds, activeId]);

  useEffect(() => {
    document.body.classList.toggle("manager-dragging", draggingManager !== null);
    return () => document.body.classList.remove("manager-dragging");
  }, [draggingManager]);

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
        focusTabInLayout(dup.id);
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
      const tree = currentSplitTree();
      if (tree) {
        const leaves = splitLeafIds(tree);
        const active = activeRef.current;
        const anchor = active && splitTreeContains(tree, active) ? active : leaves[0];
        if (leaves.length >= 4) {
          const next = replaceSplitLeaf(tree, anchor, id);
          if (next) setSplitTree(next);
        } else {
          const next = insertSplitLeaf(tree, anchor, id, "right", 0.5);
          if (next) setSplitTree(next);
        }
      }
      setActiveId(id);
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        activeEl.matches("input, textarea, select, [contenteditable='true']")
      ) {
        activeEl.blur();
      }
      window.setTimeout(focusActiveTerminal, 0);
      window.setTimeout(focusActiveTerminal, 120);
    },
    [currentSplitTree, focusTabInLayout, toast],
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

  async function exportConfigBackup() {
    try {
      const target = await saveDialog({
        defaultPath: `acshell-config-${new Date().toISOString().slice(0, 10)}.json`,
        title: "导出全部配置",
        filters: [{ name: "AcShell 配置", extensions: ["json"] }],
      });
      if (!target) return;
      const payload = buildConfigBackup(sessionsRef.current, {
        theme: getThemePalette(),
        termFontScale: getTermFontScale(),
        termTimestamps: getTermTimestamps(),
        uiFontScale: {
          sidebar: getUiFontScale("sidebar"),
          files: getUiFontScale("files"),
        },
        tabLayout,
        filePanelSide,
        filePanelMode,
        sidebarOpen: sidebarMode === "pinned",
        sidebarSide,
        sidebarMode,
        sidebarWidth,
        fileWidth,
        snippets: getSnippets(),
        commandFavorites: getCommandFavorites(),
        jarBackup: getJarBackupSettings(),
        commandRisk: getCommandRiskSettings(),
      });
      await api.exportConfig(target, JSON.stringify(payload, null, 2));
      toast(
        `已导出配置：${payload.sessions.length} 个连接，含主题、界面设置与快捷片段（不含密码）`,
        "ok",
      );
    } catch (e) {
      toast(errText(e), "error");
    }
  }

  async function importConfigBackup() {
    try {
      const picked = await openDialog({
        multiple: false,
        title: "导入配置 / 会话",
        filters: [{ name: "AcShell 配置或会话 JSON", extensions: ["json"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const raw = await api.importConfig(picked);
      const plan = parseConfigBackup(raw);
      const summary = configImportSummary(plan);
      if (!summary.hasSettings && summary.sessions === 0) {
        throw new Error("配置文件中没有可导入的连接或设置");
      }
      const fileName = picked.split(/[\\/]/).pop() || picked;
      setPendingConfigImport({ plan, fileName });
    } catch (e) {
      toast(`读取配置失败：${errText(e)}`, "error");
    }
  }

  async function applyConfigImport(plan: ParsedConfigBackup) {
    try {
      let mergeRes: Awaited<ReturnType<typeof api.importSessionsList>> | null = null;
      if (plan.sessions.length > 0) {
        mergeRes = await api.importSessionsList(plan.sessions);
        setSessions(mergeRes.sessions);
      }

      const settings: ConfigBackupSettings = plan.settings;
      const applied: string[] = [];

      if (settings.theme) {
        setThemePalette(settings.theme);
        applied.push("主题");
      }

      if (settings.prefs) {
        const prefs = settings.prefs;
        if (typeof prefs.termFontScale === "number") {
          setTermFontScale(prefs.termFontScale);
        }
        if (typeof prefs.termTimestamps === "boolean") {
          setTermTimestamps(prefs.termTimestamps);
        }
        if (prefs.uiFontScale) {
          const sidebar =
            typeof prefs.uiFontScale.sidebar === "number"
              ? setUiFontScale("sidebar", prefs.uiFontScale.sidebar)
              : getUiFontScale("sidebar");
          const files =
            typeof prefs.uiFontScale.files === "number"
              ? setUiFontScale("files", prefs.uiFontScale.files)
              : getUiFontScale("files");
          setUiScales({ sidebar, files });
        }
        applied.push("界面与终端设置");
      }

      if (settings.layout) {
        const layout = settings.layout;
        if (layout.tabLayout) setTabLayout(layout.tabLayout);
        if (layout.filePanelSide) setFilePanelSide(layout.filePanelSide);
        if (layout.filePanelMode) setFilePanelMode(layout.filePanelMode);
        if (layout.sidebarSide) setSidebarSide(layout.sidebarSide);
        if (layout.sidebarMode) setSidebarMode(layout.sidebarMode);
        else if (typeof layout.sidebarOpen === "boolean") {
          setSidebarMode(layout.sidebarOpen ? "pinned" : "auto");
        }
        if (typeof layout.sidebarWidth === "number") {
          setSidebarWidth(clampDockWidth(layout.sidebarWidth));
        }
        if (typeof layout.fileWidth === "number") {
          setFileWidth(clampDockWidth(layout.fileWidth));
        }
        setAutoOpen({ sessions: false, files: false });
        applied.push("布局");
      }

      if (settings.snippets) {
        saveSnippets(settings.snippets);
        applied.push("快捷片段");
      }

      if (settings.commandFavorites) {
        saveCommandFavorites(settings.commandFavorites);
        applied.push("命令收藏");
      }

      if (settings.jarBackup) {
        setJarBackupSettings(settings.jarBackup);
        applied.push("JAR 备份设置");
      }

      if (settings.commandRisk) {
        setCommandRiskSettings(settings.commandRisk);
        applied.push("安全确认设置");
      }

      const parts: string[] = [];
      if (mergeRes) {
        const skipped = mergeRes.skipped ? `，跳过 ${mergeRes.skipped} 个已有连接` : "";
        parts.push(`新增 ${mergeRes.imported} 个连接${skipped}`);
      }
      if (applied.length > 0) parts.push(`已应用 ${applied.join("、")}`);
      const ok =
        (mergeRes?.imported ?? 0) > 0 || applied.length > 0 || plan.legacySessions;
      toast(`配置导入完成：${parts.join("；") || "没有变化"}`, ok ? "ok" : "info");
    } catch (e) {
      toast(`导入配置失败：${errText(e)}`, "error");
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
        if (sidebarMode === "pinned") {
          setSidebarMode("auto");
          setManagerAutoOpen("sessions", false);
        } else {
          setManagerAutoOpen("sessions", !autoOpen.sessions);
        }
      } else if (k === "o" && e.shiftKey) {
        consume();
        if (tabsRef.current.length > 0) setTabSwitcherOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [autoOpen.sessions, closeTab, cycleTab, openEditor, selectTabByIndex, setManagerAutoOpen, sidebarMode]);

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
  const x11Tone = x11Status
    ? x11Status.running
      ? "running"
      : x11Status.available
        ? "idle"
        : "missing"
    : "loading";
  const x11StateLabel = !x11Status
    ? "读取中"
    : x11Status.running
      ? `运行中${x11Status.display ? ` ${x11Status.display}` : ""}`
      : x11Status.available
        ? "未启动"
        : "不可用";
  const x11Tip = !x11Status
    ? "X 服务：读取中…（点击查看配置）"
    : x11Status.running
      ? `X 服务：运行中${x11Status.display ? ` ${x11Status.display}` : ""}${
          x11Status.mode ? ` · ${x11Status.mode}` : ""
        }（点击查看配置）`
      : x11Status.available
        ? `X 服务：未启动${
            x11Status.detail && x11Status.detail !== "X 服务器未启动"
              ? ` · ${x11Status.detail}`
              : ""
          }（点击查看配置或开启）`
        : `X 服务：不可用${x11Status.detail ? ` · ${x11Status.detail}` : ""}（点击查看详情）`;
  const connLabel = !activeTab
    ? "就绪"
    : activeTab.status === "open"
      ? "已连接"
      : activeTab.status === "connecting"
        ? "连接中…"
        : activeTab.status === "error"
          ? "连接失败"
          : "已断开";
  const connTone = !activeTab
    ? "idle"
    : activeTab.status === "open"
      ? "ok"
      : activeTab.status === "connecting"
        ? "connecting"
        : activeTab.status === "error"
          ? "error"
          : "closed";
  const connTarget = activeSession
    ? activeSession.kind === "local"
      ? activeSession.name
      : sessionSubtitle(activeSession.host, activeSession.user, activeSession.port)
    : "";
  const connTip = !activeTab
    ? "就绪 · 尚未打开窗口"
    : connTarget
      ? `${connLabel} · ${connTarget}`
      : connLabel;
  const groups = [...new Set(sessions.map((s) => s.group.trim()).filter(Boolean))];
  const canShowFiles = Boolean(
    activeSession && (activeSession.kind === "ssh" || activeSession.kind === "local"),
  );
  const filesActive = Boolean(activeTab?.showSftp && canShowFiles);
  /** 文件管理实际可见：自动隐藏模式下还需浮层处于展开状态 */
  const filesVisible =
    filesActive && (filePanelMode === "pinned" || autoOpen.files);
  const tabFilesVisible = (t: Tab) =>
    Boolean(
      t.showSftp &&
        (filePanelMode === "pinned" || (autoOpen.files && t.id === activeId)),
    );
  /** 两个管理器都自动隐藏且在同一侧时，合并为同一列窄轨（浮层互斥展开） */
  const autoDocksShareSide =
    sidebarMode === "auto" && filePanelMode === "auto" && filesActive && sidebarSide === filePanelSide;
  autoDocksShareSideRef.current = autoDocksShareSide;
  managerLayoutRef.current = {
    sidebarSide,
    sidebarMode,
    filePanelSide,
    filePanelMode,
    filesActive,
  };
  const managerLayout: ManagerLayout = {
    sessions: { side: sidebarSide, mode: sidebarMode },
    files: { side: filePanelSide, mode: filePanelMode },
  };

  useEffect(() => {
    if (!filesActive) setManagerAutoOpen("files", false);
  }, [filesActive, setManagerAutoOpen]);

  // 布局变化后兜底：同一侧不保留两个展开的自动隐藏浮层
  useEffect(() => {
    setAutoOpen((prev) => {
      let next = prev;
      if (autoDocksShareSide && next.sessions && next.files) {
        next = { sessions: false, files: false };
      }
      if (
        next.sessions &&
        sidebarMode === "auto" &&
        filePanelMode === "pinned" &&
        filesActive &&
        sidebarSide === filePanelSide
      ) {
        next = { ...next, sessions: false };
      }
      if (
        next.files &&
        filePanelMode === "auto" &&
        sidebarMode === "pinned" &&
        filesActive &&
        sidebarSide === filePanelSide
      ) {
        next = { ...next, files: false };
      }
      return next;
    });
  }, [autoDocksShareSide, filesActive, filePanelMode, filePanelSide, sidebarMode, sidebarSide]);

  function resetManagerLayout() {
    setSidebarSide(DEFAULT_MANAGER_LAYOUT.sessions.side);
    setSidebarMode(DEFAULT_MANAGER_LAYOUT.sessions.mode);
    setFilePanelSide(DEFAULT_MANAGER_LAYOUT.files.side);
    setFilePanelMode(DEFAULT_MANAGER_LAYOUT.files.mode);
    setAutoOpen({ sessions: false, files: false });
  }

  function updateManagerPlacement(
    id: ManagerId,
    patch: Partial<ManagerPlacement>,
  ) {
    if (patch.side) setManagerSide(id, patch.side);
    if (patch.mode) setManagerMode(id, patch.mode);
  }

  function setManagerSide(id: ManagerId, side: ManagerSide) {
    if (id === "sessions") setSidebarSide(side);
    else setFilePanelSide(side);
    setManagerAutoOpen(id, false);
  }

  function setManagerMode(id: ManagerId, mode: ManagerMode) {
    if (id === "sessions") setSidebarMode(mode);
    else setFilePanelMode(mode);
    setManagerAutoOpen(id, false);
  }

  function toggleTabFiles(id: string) {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (filePanelMode === "auto") {
      // 自动隐藏模式下按“浮层是否实际展开”切换：连接列表展开时点击文件按钮应切回文件管理
      const visible = Boolean(tab.showSftp && autoOpen.files && id === activeId);
      if (!tab.showSftp) patchTab(id, { showSftp: true });
      setManagerAutoOpen("files", !visible);
      return;
    }
    // 固定显示时点击收起改为自动隐藏窄轨，保留可展开 / 收起的边缘按钮
    if (tab.showSftp) {
      setManagerMode("files", "auto");
      return;
    }
    patchTab(id, { showSftp: true });
  }

  function collapseSessionsToAuto() {
    if (sidebarMode === "pinned") setSidebarMode("auto");
    setManagerAutoOpen("sessions", false);
  }

  function collapseFilesToAuto() {
    if (filePanelMode === "pinned") setFilePanelMode("auto");
    setManagerAutoOpen("files", false);
  }

  function closeFilesPanel() {
    collapseFilesToAuto();
  }

  function dockMaxWidth(target: DockResizeTarget) {
    let otherDockWidth = 0;
    if (target === "sidebar") {
      if (filesActive) {
        otherDockWidth += filePanelMode === "pinned" ? fileWidth : AUTO_RAIL_W;
      }
    } else {
      otherDockWidth += sidebarMode === "pinned" ? sidebarWidth : AUTO_RAIL_W;
    }
    const maxLimit = Math.round(window.innerWidth - otherDockWidth - 360);
    return Math.min(DOCK_MAX_W, Math.max(DOCK_MIN_W, maxLimit));
  }

  function applyDockWidth(target: DockResizeTarget, next: number) {
    if (target === "sidebar") setSidebarWidth(next);
    else setFileWidth(next);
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

  const managerDropZoneAt = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const zoneEl = el?.closest?.(".manager-drop-zone") as HTMLElement | null;
    const zone = zoneEl?.dataset.zone;
    return zone === "left" || zone === "right" ? zone : null;
  };

  const handleManagerDrop = (
    zone: "left" | "right",
    managerId?: ManagerId,
  ) => {
    const id = managerId ?? draggingManager;
    if (!id) return;
    const label = id === "sessions" ? "连接列表" : "文件管理";
    const other: ManagerId = id === "sessions" ? "files" : "sessions";
    const otherSide = other === "sessions" ? sidebarSide : filePanelSide;
    if (otherSide === zone) {
      // 目标侧已有另一个管理器：统一收为自动隐藏窄轨并关闭，避免同一侧同时展开两个侧边栏
      if (other === "sessions") {
        if (sidebarMode === "pinned") setSidebarMode("auto");
      } else if (filePanelMode === "pinned") {
        setFilePanelMode("auto");
      }
      setManagerAutoOpen(other, false);
    }
    setManagerSide(id, zone);
    setManagerMode(id, "pinned");
    toast(`${label}已固定到${zone === "left" ? "左" : "右"}侧`, "ok");
    setDraggingManager(null);
    setManagerDropZone(null);
  };

  const startManagerPointerDrag = (
    ev: ReactPointerEvent,
    managerId: ManagerId,
  ) => {
    if (ev.button !== 0) return;
    beginPointerDrag(ev, {
      threshold: 5,
      onStart: () => {
        setDraggingManager(managerId);
        setManagerDropZone(null);
      },
      onMove: (x, y) => {
        const zone = managerDropZoneAt(x, y);
        setManagerDropZone((prev) => (prev === zone ? prev : zone));
      },
      onEnd: (x, y, _event, cancelled) => {
        const zone = cancelled ? null : managerDropZoneAt(x, y);
        if (zone) {
          handleManagerDrop(zone, managerId);
        } else {
          setDraggingManager(null);
          setManagerDropZone(null);
        }
      },
    });
  };

  const renderPaneHead = (t: Tab, isActive: boolean, s: Session | undefined) => {
    const name = tabNames.get(t.id);
    const isFiles = s?.kind === "ssh" || s?.kind === "local";
    return (
      <div
        className={`pane-head${isActive ? " active" : ""}`}
        onClick={() => {
          selectTab(t.id);
          window.setTimeout(focusActiveTerminal, 0);
        }}
        onPointerDown={(ev) => startTabPointerDrag(ev, t.id)}
        onContextMenu={(ev) =>
          openContextMenu(
            ev,
            [
              {
                label: "重新连接",
                disabled: t.status === "open" || t.status === "connecting",
                onSelect: () => retryTab(t.id),
              },
              {
                label: tabFilesVisible(t) ? "收起文件面板" : "打开文件面板",
                disabled: !isFiles,
                onSelect: () => toggleTabFiles(t.id),
              },
              {
                label: "常用命令速查",
                disabled: !isFiles,
                onSelect: () => {
                  focusTabInLayout(t.id);
                  setShowCommands(true);
                },
              },
              { separator: true },
              { label: "移出分屏", onSelect: () => removePane(t.id) },
              { label: "退出分屏", onSelect: exitSplit },
              { separator: true },
              {
                label: "关闭窗口",
                danger: true,
                onSelect: () => closeTab(t.id),
              },
            ],
            {
              title: name?.label ?? t.title,
              note:
                s && s.kind !== "local"
                  ? `${s.user ? `${s.user}@` : ""}${s.host}:${s.port}`
                  : undefined,
            },
          )
        }
        title="拖动标题栏调整窗口位置（可拖到其他窗口四边分屏或中间交换），右键查看更多操作"
      >
        <span className="pane-grip" aria-hidden="true">
          <IconGrip size={12} />
        </span>
        <span className={`tab-dot ${t.status}`} />
        <span className="pane-title">{name?.label ?? t.title}</span>
        {s && s.kind !== "local" && (
          <span className="pane-sub">
            {s.user ? `${s.user}@` : ""}
            {s.host}
          </span>
        )}
        {s?.kind === "ssh" && s.x11 && (
          <button
            type="button"
            className={`pane-x11 ${x11Tone}`}
            title={`X11 转发已开启 · X 服务${x11StateLabel}（点击查看配置）`}
            aria-label="查看 X 服务配置"
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              openX11Dialog();
            }}
          >
            <span className="x11-status-dot" aria-hidden="true" />
            X11
          </button>
        )}
        <span className="pane-spacer" />
        <button
          type="button"
          className="pane-btn"
          title="移出分屏（保留窗口标签）"
          aria-label="移出分屏"
          onClick={(ev) => {
            ev.stopPropagation();
            removePane(t.id);
          }}
        >
          <IconClose size={12} />
        </button>
      </div>
    );
  };

  const renderTabContent = (t: Tab, isActive: boolean) => {
    const s = sessions.find((x) => x.id === t.sessionId);
    if (!s) return null;
    return (
      <div
        className="term-area"
        data-zoom-region={s.kind === "ssh" || s.kind === "local" ? "terminal" : undefined}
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
            showFiles={tabFilesVisible(t)}
            onInfo={handleInfo}
            onStatus={handleStatus}
            onFailed={handleFailed}
            onRetry={retryTab}
            onCloseTab={closeTab}
            onToggleFiles={() => toggleTabFiles(t.id)}
            onShowCommands={() => {
              selectTab(t.id);
              setShowCommands(true);
            }}
            onToast={toast}
          />
        )}
      </div>
    );
  };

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
            onClose={closeFilesPanel}
            fontScale={uiScales.files}
            managerMode={filePanelMode}
            onManagerDragStart={(ev) => startManagerPointerDrag(ev, "files")}
          />
        ) : (
          <LocalFilesPanel
            active={active}
            label={s.name}
            subtitle="本机文件系统"
            onToast={toast}
            onClose={closeFilesPanel}
            onOpenJar={(localPath) => {
              setJarInitialPath(localPath);
              setShowJar(true);
            }}
            fontScale={uiScales.files}
            managerMode={filePanelMode}
            onManagerDragStart={(ev) => startManagerPointerDrag(ev, "files")}
          />
        )}
      </div>
    );
  });

  const sessionsOrder = sidebarSide === "left" ? 0 : 4;
  const filesOrder = filePanelSide === "left" ? 1 : 3;

  const renderDockResizer = (
    target: DockResizeTarget,
    side: ManagerSide,
    width: number,
    label: string,
  ) => (
    <div
      className="left-dock-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={DOCK_MIN_W}
      aria-valuemax={DOCK_MAX_W}
      aria-valuenow={width}
      tabIndex={0}
      title="拖动或使用左右方向键调整宽度"
      onKeyDown={(ev) => nudgeDockWidth(ev, side, target)}
      onPointerDown={(ev) => startDockResize(ev, side, target)}
    />
  );

  const sidebarPanel = (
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
      onOpenJar={() => {
        setJarInitialPath(null);
        setShowJar(true);
      }}
      onImport={importSshConfig}
      onImportSessions={importSessionsJson}
      onExportSessions={exportSessionsJson}
      onImportConfig={importConfigBackup}
      onExportConfig={exportConfigBackup}
      onToast={toast}
      onCollapse={collapseSessionsToAuto}
      fontScale={uiScales.sidebar}
      managerMode={sidebarMode}
      onManagerDragStart={(ev) => startManagerPointerDrag(ev, "sessions")}
    />
  );

  const managersShareSide =
    filesActive && sidebarSide === filePanelSide;

  const sessionsPinnedPanel = (
    <div
      className={`left-dock dock-sessions ${sidebarSide}${
        dockResizing === "sidebar" ? " resizing" : ""
      }`}
      style={{ width: sidebarWidth }}
    >
      <div className="left-dock-body">
        <div className="left-dock-menu">{sidebarPanel}</div>
      </div>
      {renderDockResizer("sidebar", sidebarSide, sidebarWidth, "拖动调整连接列表宽度")}
    </div>
  );

  const filesPinnedPanel = (
    <div
      className={`file-dock dock-files ${filePanelSide}${
        dockResizing === "file" ? " resizing" : ""
      }`}
      style={{ width: fileWidth }}
    >
      <div className="left-dock-body">{filePanels}</div>
      {renderDockResizer("file", filePanelSide, fileWidth, "拖动调整文件管理宽度")}
    </div>
  );

  const sessionsPinned = sidebarMode === "pinned";
  const filesPinned = filePanelMode === "pinned";

  const sidebarDock = managersShareSide ? null : (
    <AutoHideDock
      id="sessions"
      side={sidebarSide}
      order={sessionsOrder}
      width={sidebarWidth}
      open={sessionsPinned || autoOpen.sessions}
      pinned={sessionsPinned}
      pinnedPanel={sessionsPinned ? sessionsPinnedPanel : undefined}
      label="连接列表"
      railIcon={<BrandMark className="brand-mark sidebar-rail-mark" />}
      railBadge={
        sessions.length > 0 ? (
          <span className="sidebar-rail-count">{sessions.length}</span>
        ) : null
      }
      resizer={renderDockResizer("sidebar", sidebarSide, sidebarWidth, "拖动调整连接列表宽度")}
      onOpen={() => setManagerAutoOpen("sessions", true)}
      onClose={() => setManagerAutoOpen("sessions", false)}
      onToggle={collapseSessionsToAuto}
    >
      {sidebarPanel}
    </AutoHideDock>
  );

  const filesDock =
    !filesActive || managersShareSide ? null : (
      <AutoHideDock
        id="files"
        side={filePanelSide}
        order={filesOrder}
        width={fileWidth}
        open={filesPinned || autoOpen.files}
        pinned={filesPinned}
        pinnedPanel={filesPinned ? filesPinnedPanel : undefined}
        label="文件管理"
        railIcon={
          <span className="sidebar-rail-folder" aria-hidden="true">
            <IconFolder size={16} />
          </span>
        }
        resizer={renderDockResizer("file", filePanelSide, fileWidth, "拖动调整文件管理宽度")}
        onOpen={() => setManagerAutoOpen("files", true)}
        onClose={() => setManagerAutoOpen("files", false)}
        onToggle={collapseFilesToAuto}
      >
        <div className="left-dock-body">{filePanels}</div>
      </AutoHideDock>
    );

  const sharedAutoDock = managersShareSide ? (
    <AutoHideColumn
      side={sidebarSide}
      order={Math.min(sessionsOrder, filesOrder)}
      items={[
        {
          id: "sessions",
          label: "连接列表",
          open: sessionsPinned || autoOpen.sessions,
          pinned: sessionsPinned,
          width: sidebarWidth,
          railIcon: <BrandMark className="brand-mark sidebar-rail-mark" />,
          railBadge:
            sessions.length > 0 ? (
              <span className="sidebar-rail-count">{sessions.length}</span>
            ) : null,
          resizer: renderDockResizer(
            "sidebar",
            sidebarSide,
            sidebarWidth,
            "拖动调整连接列表宽度",
          ),
          pinnedPanel: sessionsPinned ? sessionsPinnedPanel : undefined,
          onOpen: () => setManagerAutoOpen("sessions", true),
          onClose: () => setManagerAutoOpen("sessions", false),
          onToggle: sessionsPinned ? collapseSessionsToAuto : undefined,
          children: sidebarPanel,
        },
        {
          id: "files",
          label: "文件管理",
          open: filesPinned || autoOpen.files,
          pinned: filesPinned,
          width: fileWidth,
          railIcon: (
            <span className="sidebar-rail-folder" aria-hidden="true">
              <IconFolder size={16} />
            </span>
          ),
          resizer: renderDockResizer("file", filePanelSide, fileWidth, "拖动调整文件管理宽度"),
          pinnedPanel: filesPinned ? filesPinnedPanel : undefined,
          onOpen: () => setManagerAutoOpen("files", true),
          onClose: () => setManagerAutoOpen("files", false),
          onToggle: filesPinned ? collapseFilesToAuto : undefined,
          children: <div className="left-dock-body">{filePanels}</div>,
        },
      ]}
    />
  ) : null;

  return (
    <div className="app">
      {sidebarDock}
      {filesDock}
      {sharedAutoDock}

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
              const tabSession = sessions.find((x) => x.id === t.sessionId);
              const tabX11 = tabSession?.kind === "ssh" && tabSession.x11;
              return (
                <div
                  key={t.id}
                  ref={(el) => {
                    if (el) tabElsRef.current.set(t.id, el);
                    else tabElsRef.current.delete(t.id);
                  }}
                  data-tab-id={t.id}
                  className={`tab ${t.id === activeId ? "active" : ""}${
                    dragTabId === t.id ? " dragging" : ""
                  }${
                    tabReorderHint?.id === t.id
                      ? tabReorderHint.after
                        ? " drop-after"
                        : " drop-before"
                      : ""
                  }`}
                  onClick={() => {
                    const same = t.id === activeRef.current;
                    selectTab(t.id);
                    if (same) focusActiveTerminal();
                    else window.setTimeout(focusActiveTerminal, 0);
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) closeTab(t.id);
                  }}
                  onPointerDown={(e) => startTabPointerDrag(e, t.id)}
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
                        ...(splitLiveIds.includes(t.id)
                          ? [
                              {
                                label: "移出分屏",
                                onSelect: () => removePane(t.id),
                              },
                            ]
                          : [
                              {
                                label: "在左侧分屏",
                                disabled: tabs.length < 2,
                                onSelect: () => splitTabBeside(t.id, "left"),
                              },
                              {
                                label: "在右侧分屏",
                                disabled: tabs.length < 2,
                                onSelect: () => splitTabBeside(t.id, "right"),
                              },
                              {
                                label: "在上方分屏",
                                disabled: tabs.length < 2,
                                onSelect: () => splitTabBeside(t.id, "top"),
                              },
                              {
                                label: "在下方分屏",
                                disabled: tabs.length < 2,
                                onSelect: () => splitTabBeside(t.id, "bottom"),
                              },
                            ]),
                        ...(splitActive
                          ? [{ label: "退出分屏", onSelect: exitSplit }]
                          : []),
                        { separator: true },
                        {
                          label: "重新连接",
                          disabled: t.status === "open" || t.status === "connecting",
                          onSelect: () => retryTab(t.id),
                        },
                        {
                          label: tabFilesVisible(t)
                            ? "收起文件面板"
                            : isSsh
                              ? "打开 SFTP 文件面板"
                              : "打开本机文件面板",
                          disabled: !isFiles,
                          onSelect: () => toggleTabFiles(t.id),
                        },
                        {
                          label: "常用命令速查",
                          disabled: !isFiles,
                          onSelect: () => {
                            focusTabInLayout(t.id);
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
                  {tabX11 && (
                    <button
                      type="button"
                      className={`tab-x11 ${x11Tone}`}
                      title={`X11 转发已开启 · X 服务${x11StateLabel}（点击查看配置）`}
                      aria-label="查看 X 服务配置"
                      onPointerDown={(ev) => ev.stopPropagation()}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openX11Dialog();
                      }}
                    >
                      <IconMonitor size={12} aria-hidden="true" />
                    </button>
                  )}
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
              <button
                type="button"
                className={`tabbar-mode tabbar-split${splitActive ? " active" : ""}`}
                onClick={toggleSplit}
                disabled={!splitActive && tabs.length < 2}
                title={
                  splitActive
                    ? "退出分屏，恢复单窗口"
                    : tabs.length < 2
                      ? "至少打开两个连接窗口才能分屏"
                      : "分屏：同时展示最多 4 个连接窗口（也可将标签拖到终端区域的左 / 右 / 上 / 下边缘）"
                }
                aria-label={splitActive ? "退出分屏" : "分屏"}
                aria-pressed={splitActive}
              >
                <IconSplit size={14} />
                <span>{splitActive ? "退出分屏" : "分屏"}</span>
              </button>
              <TabSwitcher
                tabs={tabs}
                activeId={activeId}
                names={tabNames}
                sessions={sessions}
                open={tabSwitcherOpen}
                onOpenChange={setTabSwitcherOpen}
                onSelect={(id) => {
                  selectTab(id);
                  window.setTimeout(focusActiveTerminal, 0);
                }}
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
                  className={`sftp-entry ${filesVisible ? "on" : ""}`}
                  onClick={() => {
                    toggleTabFiles(activeTab.id);
                    window.setTimeout(focusActiveTerminal, 0);
                  }}
                  title={
                    filesVisible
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
                  {filesVisible && <span className="sftp-entry-dot" />}
                </button>
              </div>
            )}
        </div>

        <div
          ref={splitRef}
          className={`workspace${splitActive ? " split" : ""}`}
        >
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
                  className="empty-logo-frame"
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
                <button
                  className="btn"
                  onClick={() => {
                    setJarInitialPath(null);
                    setShowJar(true);
                  }}
                >
                  <IconArchive size={14} /> 打开 JAR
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
              const splitIdx = splitLiveIds.indexOf(t.id);
              const visible = splitActive ? splitIdx >= 0 : isActive;
              const splitRect = splitActive ? splitLayout?.rects.get(t.id) : undefined;
              const hint = tabDropHint?.targetId === t.id ? tabDropHint.zone : null;
              const hintText =
                hint === "center"
                  ? dragTabId && splitLiveIds.includes(dragTabId)
                    ? "交换窗口位置"
                    : "切换到此窗口"
                  : hint === "left"
                    ? "在左侧分屏"
                    : hint === "right"
                      ? "在右侧分屏"
                      : hint === "top"
                        ? "在上方分屏"
                        : "在下方分屏";
              const paneStyle: CSSProperties = splitActive
                ? {
                    display: visible ? "flex" : "none",
                    position: "absolute",
                    left: splitRect?.x ?? 0,
                    top: splitRect?.y ?? 0,
                    width: splitRect?.w ?? 0,
                    height: splitRect?.h ?? 0,
                  }
                : { display: visible ? "flex" : "none", flexGrow: 1 };
              return (
                <div
                  key={t.id}
                  data-tab-id={t.id}
                  className={`tab-pane${visible ? " visible" : ""}${
                    splitActive ? " split-pane" : ""
                  }${isActive ? " active" : ""}`}
                  style={paneStyle}
                  onMouseDown={
                    splitActive
                      ? (ev) => {
                          // 拖动标题栏时不要先切换聚焦，避免文件面板显隐改变布局导致落点偏移
                          const target = ev.target as HTMLElement | null;
                          if (target?.closest?.(".pane-head")) return;
                          if (!isActive) selectTab(t.id);
                        }
                      : undefined
                  }
                >
                  {splitActive && renderPaneHead(t, isActive, s)}
                  {renderTabContent(t, isActive)}
                  {hint && (
                    <div className={`pane-drop-hint ${hint}`}>
                      {hintText}
                    </div>
                  )}
                </div>
              );
            })
          )}
          {splitActive &&
            splitLayout?.dividers.map((d) => (
              <div
                key={d.path.join("-")}
                className={`split-resizer ${
                  d.dir === "row" ? "split-resizer-col" : "split-resizer-row"
                }`}
                style={{ left: d.x, top: d.y, width: d.w, height: d.h }}
                role="separator"
                tabIndex={0}
                aria-orientation={d.dir === "row" ? "vertical" : "horizontal"}
                aria-label={d.dir === "row" ? "调整左右分屏宽度" : "调整上下分屏高度"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(d.ratio * 100)}
                title={
                  d.dir === "row"
                    ? "拖动调整左右分屏宽度（双击恢复均分）"
                    : "拖动调整上下分屏高度（双击恢复均分）"
                }
                onPointerDown={(ev) => startSplitResize(d.path, d.dir, ev)}
                onDoubleClick={() => resetSplitRatio(d.path)}
                onKeyDown={(ev) => nudgeSplitRatio(d.path, d.dir, ev)}
              />
            ))}
        </div>

        <div
          className="statusbar"
          onPointerDown={(ev) => {
            const target = ev.target as HTMLElement | null;
            // 点击状态栏非按钮区域（状态、主机、时钟、资源等）不夺走终端键盘焦点
            if (!target?.closest?.("button")) ev.preventDefault();
          }}
        >
          <span
            className={`status-tip status-conn ${connTone}`}
            tabIndex={0}
            role="status"
            aria-label={`连接状态：${connTip}`}
            data-tip={`连接状态：${connTip}`}
          >
            <IconTerminal size={13} />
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
          {activeSession?.kind === "ssh" && activeSession.x11 && (
            <>
              <span className="sep status-x11-sep" />
              <button
                type="button"
                className={`status-toggle status-x11 status-tip ${x11Tone}`}
                onClick={openX11Dialog}
                aria-label={x11Tip}
                data-tip={x11Tip}
              >
                <IconMonitor size={12} aria-hidden="true" />
              </button>
            </>
          )}
          {activeSession?.kind === "ssh" && activeTab && (activeSession.forwards?.length ?? 0) > 0 && (
            <button className="status-toggle status-forward" onClick={() => setShowForwards(true)} title="端口转发">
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
            session={activeSession}
            onToast={toast}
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
            onClose={closeCommandsDialog}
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

      {pendingConfigImport && (() => {
        const { plan, fileName } = pendingConfigImport;
        const summary = configImportSummary(plan);
        const settingsParts = [
          summary.hasTheme ? "主题配色" : null,
          summary.hasPrefs ? "界面/终端偏好" : null,
          summary.hasLayout ? "布局与面板宽度" : null,
          summary.hasSnippets ? `快捷片段 ${plan.settings.snippets?.length ?? 0} 条` : null,
          summary.hasFavorites ? `命令收藏 ${plan.settings.commandFavorites?.length ?? 0} 条` : null,
          summary.hasJarBackup ? "JAR 备份设置" : null,
          summary.hasCommandRisk ? "安全确认设置" : null,
        ].filter(Boolean);
        const tone = plan.legacySessions || !summary.hasSettings ? "info" : "warn";
        const jarBackup = plan.settings.jarBackup;
        const commandRisk = plan.settings.commandRisk;
        const riskOff = commandRisk?.enabled === false;
        const backupOff = jarBackup?.enabled === false;
        const confirmText = configImportBusy
          ? "导入中…"
          : riskOff
            ? "确认导入并关闭安全确认"
            : backupOff
              ? "确认导入并关闭自动备份"
              : "确认导入";
        return (
          <ConfirmDialog
            title="导入配置"
            confirmText={confirmText}
            message={
              <div className="config-import-confirm">
                <div>
                  文件：<code>{fileName}</code>
                </div>
                <div>
                  {plan.legacySessions
                    ? `旧版会话 JSON：包含 ${summary.sessions} 个连接。`
                    : `包含 ${summary.sessions} 个连接${
                        settingsParts.length > 0
                          ? `，以及 ${settingsParts.join("、")}`
                          : ""
                      }。`}
                </div>
                {jarBackup && (typeof jarBackup.enabled === "boolean" || jarBackup.template) && (
                  <div className={`config-import-note ${backupOff ? "warn" : "info"}`}>
                    JAR 保存前自动备份：
                    {typeof jarBackup.enabled === "boolean"
                      ? jarBackup.enabled
                        ? "开启"
                        : "将关闭（保存 JAR 时不会自动生成备份）"
                      : "保持当前开关"}
                    {jarBackup.template ? `；备份文件名模板：${jarBackup.template}` : ""}
                  </div>
                )}
                {commandRisk && (typeof commandRisk.enabled === "boolean" || commandRisk.commands) && (
                  <div className={`config-import-note ${riskOff ? "warn" : "info"}`}>
                    高风险命令二次确认：
                    {typeof commandRisk.enabled === "boolean"
                      ? commandRisk.enabled
                        ? "开启"
                        : "将关闭（危险命令不再弹出确认）"
                      : "保持当前开关"}
                    {commandRisk.commands
                      ? `；自定义风险命令 ${
                          commandRisk.commands.length > 0
                            ? commandRisk.commands.join("、")
                            : "（空）"
                        }`
                      : ""}
                  </div>
                )}
                <div className={`config-import-note ${tone}`}>
                  {settingsParts.length === 0
                    ? "导入时连接按 id 合并，已存在的连接会跳过；不会改动当前主题与界面设置。文件不包含密码与密钥，导入后已保存的凭据不受影响。"
                    : "导入时连接按 id 合并，已存在的连接会跳过；主题、偏好、布局、快捷片段、JAR 备份设置与安全确认设置会覆盖当前本机设置。文件不包含密码与密钥，导入后已保存的凭据不受影响。"}
                </div>
              </div>
            }
            onConfirm={() => {
              if (configImportBusy) return;
              setConfigImportBusy(true);
              void applyConfigImport(plan).finally(() => {
                setConfigImportBusy(false);
                setPendingConfigImport(null);
              });
            }}
            onClose={() => {
              if (!configImportBusy) setPendingConfigImport(null);
            }}
          />
        );
      })()}

      {showForwards && activeTab && activeSession && (
        <ForwardDialog
          termId={activeTab.id}
          session={activeSession}
          onToast={toast}
          onClose={closeForwardsDialog}
        />
      )}

      {showKnownHosts && (
        <KnownHostsDialog onClose={() => setShowKnownHosts(false)} onToast={toast} />
      )}

      {showAbout && <AboutDialog onClose={() => setShowAbout(false)} />}

      {showJar && (
        <JarWorkspace
          onToast={toast}
          initialPath={jarInitialPath}
          onClose={() => {
            setShowJar(false);
            setJarInitialPath(null);
          }}
        />
      )}

      {showX11 && (
        <X11StatusDialog
          status={x11Status}
          busy={x11Busy}
          error={x11Error}
          onRefresh={() => {
            setX11Error("");
            refreshX11().catch((e) => setX11Error(errText(e)));
          }}
          onStart={() => void startX11()}
          onStop={() => void stopX11()}
          onInstall={() => void installX11()}
          onClose={closeX11Dialog}
        />
      )}

      {showSettings && (
        <SettingsDialog
          uiScales={uiScales}
          onUiScaleChange={changeUiScale}
          tabLayout={tabLayout}
          onTabLayoutChange={setTabLayout}
          managerLayout={managerLayout}
          onManagerPlacementChange={updateManagerPlacement}
          onManagerLayoutReset={resetManagerLayout}
          onClose={() => setShowSettings(false)}
        />
      )}

      {draggingManager && (
        <div className="manager-drop-overlay">
          <div className="manager-drop-title">
            拖动「{draggingManager === "sessions" ? "连接列表" : "文件管理"}」到目标位置
          </div>
          <div className="manager-drop-zones">
            {(["left", "right"] as const).map((zone) => (
              <div
                key={zone}
                data-zone={zone}
                className={`manager-drop-zone ${zone}${
                  managerDropZone === zone ? " on" : ""
                }`}
              >
                <div className="manager-drop-zone-title">
                  {zone === "left" ? "固定到左侧" : "固定到右侧"}
                </div>
                <div className="manager-drop-zone-hint">
                  {zone === "left" ? "停靠在窗口左边缘" : "停靠在窗口右边缘"}
                </div>
              </div>
            ))}
          </div>
        </div>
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
