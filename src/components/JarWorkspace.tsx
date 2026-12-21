import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, errText } from "../lib/api";
import { formatSize, formatTime } from "../lib/format";
import { getJarBackupSettings } from "../lib/prefs";
import type { JarDecompileResult, JarEntryInfo, JarInfo, JarText } from "../types";
import { ConfirmDialog, Modal } from "./Modal";
import { copyToClipboard } from "./ContextMenu";
import {
  IconArchive,
  IconChevron,
  IconCopy,
  IconDownload,
  IconFile,
  IconFolder,
  IconRefresh,
  IconSearch,
} from "./Icons";

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const SAVE_SHORTCUT = IS_MAC ? "⌘S" : "Ctrl+S";

interface JarTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  entry?: JarEntryInfo;
  children: JarTreeNode[];
  count: number;
}

function buildTree(entries: JarEntryInfo[]): JarTreeNode[] {
  const root: JarTreeNode = { name: "", path: "", isDir: true, children: [], count: 0 };
  const dirs = new Map<string, JarTreeNode>([["", root]]);
  for (const entry of entries) {
    const parts = entry.path.split("/").filter(Boolean);
    let current = root;
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      let dir = dirs.get(prefix);
      if (!dir) {
        dir = { name: parts[i], path: prefix, isDir: true, children: [], count: 0 };
        dirs.set(prefix, dir);
        current.children.push(dir);
      }
      current = dir;
    }
    current.children.push({
      name: entry.name,
      path: entry.path,
      isDir: false,
      entry,
      children: [],
      count: 1,
    });
  }
  const finalize = (node: JarTreeNode) => {
    node.children.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, "en");
    });
    node.count = 0;
    for (const child of node.children) {
      if (child.isDir) finalize(child);
      node.count += child.count;
    }
  };
  finalize(root);
  return root.children;
}

/** 默认折叠包含嵌套 JAR 的目录以及较深层级目录，避免大型 JAR 一打开铺满列表。 */
function defaultCollapsedDirs(entries: JarEntryInfo[]): Set<string> {
  const dirs = new Map<string, { depth: number; hasNested: boolean }>();
  for (const entry of entries) {
    const parts = entry.path.split("/").filter(Boolean);
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const info = dirs.get(prefix) ?? { depth: i, hasNested: false };
      if (entry.kind === "nestedJar" && i === parts.length - 2) info.hasNested = true;
      dirs.set(prefix, info);
    }
  }
  const out = new Set<string>();
  for (const [path, info] of dirs) {
    if (info.hasNested || info.depth >= 2) out.add(path);
  }
  return out;
}

function kindLabel(kind: JarEntryInfo["kind"]): string {
  switch (kind) {
    case "class":
      return "C";
    case "yaml":
      return "Y";
    case "text":
      return "T";
    case "nestedJar":
      return "J";
    default:
      return "B";
  }
}

function kindText(kind: JarEntryInfo["kind"]): string {
  switch (kind) {
    case "class":
      return "Java 类";
    case "yaml":
      return "YAML 配置";
    case "text":
      return "只读文本";
    case "nestedJar":
      return "嵌套归档";
    default:
      return "二进制";
  }
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

interface TextState {
  loading: boolean;
  error: string | null;
  content: string;
  original: string;
  bom: boolean;
  lineEnding: "lf" | "crlf";
  editable: boolean;
  kind: JarEntryInfo["kind"];
}

const EMPTY_TEXT: TextState = {
  loading: false,
  error: null,
  content: "",
  original: "",
  bom: false,
  lineEnding: "lf",
  editable: false,
  kind: "text",
};

interface DecompileState {
  loading: boolean;
  error: string | null;
  source: string;
  className: string;
  cached: boolean;
  decompiler: string;
}

const EMPTY_DECOMPILE: DecompileState = {
  loading: false,
  error: null,
  source: "",
  className: "",
  cached: false,
  decompiler: "",
};

interface PendingConfirm {
  title: string;
  message: string;
  confirmText: string;
  action: () => void;
}

/**
 * JAR 工作区：浏览 JAR / Spring Boot 结构，按需反编译 class 查看源码，
 * 编辑保存 yml / yaml 配置（保存前按设置生成备份），其他文本只读预览。
 */
export function JarWorkspace({
  onToast,
  onClose,
  initialPath,
}: {
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
  initialPath?: string | null;
}) {
  const [jar, setJar] = useState<JarInfo | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loadingJar, setLoadingJar] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<JarEntryInfo | null>(null);
  const [textState, setTextState] = useState<TextState>(EMPTY_TEXT);
  const [decompileState, setDecompileState] = useState<DecompileState>(EMPTY_DECOMPILE);
  const [saving, setSaving] = useState(false);
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const requestRef = useRef(0);
  const selectedRef = useRef<JarEntryInfo | null>(null);
  selectedRef.current = selected;
  const textRef = useRef(textState);
  textRef.current = textState;
  const jarRef = useRef<JarInfo | null>(null);
  jarRef.current = jar;
  const jarEpochRef = useRef(0);
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const pendingConfirmRef = useRef<PendingConfirm | null>(null);
  pendingConfirmRef.current = pendingConfirm;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const dirty =
    !!selected &&
    selected.kind === "yaml" &&
    textState.editable &&
    !textState.loading &&
    !textState.error &&
    textState.content !== textState.original;

  const selectEntry = useCallback(
    (entry: JarEntryInfo) => {
      const info = jarRef.current;
      if (!info) return;
      if (selectedRef.current?.path === entry.path) return;
      const reqId = ++requestRef.current;
      setSelected(entry);
      setLastBackup(null);
      setTextState(EMPTY_TEXT);
      setDecompileState(EMPTY_DECOMPILE);

      if (entry.kind === "yaml" || entry.kind === "text") {
        setTextState({ ...EMPTY_TEXT, loading: true, kind: entry.kind });
        api
          .jarReadEntry(info.path, entry.path)
          .then((res: JarText) => {
            if (requestRef.current !== reqId) return;
            const normalized = normalizeNewlines(res.content);
            setTextState({
              loading: false,
              error: null,
              content: normalized,
              original: normalized,
              bom: res.bom,
              lineEnding: res.lineEnding,
              editable: res.editable,
              kind: res.kind,
            });
          })
          .catch((e) => {
            if (requestRef.current !== reqId) return;
            setTextState({
              ...EMPTY_TEXT,
              loading: false,
              error: errText(e),
              kind: entry.kind,
            });
          });
      } else if (entry.kind === "class") {
        setDecompileState({ ...EMPTY_DECOMPILE, loading: true });
        api
          .jarDecompileClass(info.path, entry.path)
          .then((res: JarDecompileResult) => {
            if (requestRef.current !== reqId) return;
            setDecompileState({
              loading: false,
              error: null,
              source: res.source,
              className: res.className,
              cached: res.cached,
              decompiler: res.decompiler,
            });
          })
          .catch((e) => {
            if (requestRef.current !== reqId) return;
            setDecompileState({
              ...EMPTY_DECOMPILE,
              loading: false,
              error: errText(e),
            });
          });
      }
    },
    [],
  );

  const guardDirty = useCallback((action: () => void) => {
    if (pendingConfirmRef.current) return;
    const current = selectedRef.current;
    const t = textRef.current;
    const isDirty =
      !!current &&
      current.kind === "yaml" &&
      t.editable &&
      !t.loading &&
      !t.error &&
      t.content !== t.original;
    if (isDirty && current) {
      setPendingConfirm({
        title: "放弃未保存的修改？",
        message: `配置「${current.path}」有未保存的修改，继续操作将丢失这些修改。`,
        confirmText: "放弃修改",
        action,
      });
      return;
    }
    action();
  }, []);

  const loadJar = useCallback(
    async (rawPath: string) => {
      const target = rawPath.trim();
      if (!target) return;
      setLoadingJar(true);
      setOpenError(null);
      try {
        const info = await api.jarOpen(target);
        ++requestRef.current;
        ++jarEpochRef.current;
        setJar(info);
        setPathInput(info.path);
        setSelected(null);
        setTextState(EMPTY_TEXT);
        setDecompileState(EMPTY_DECOMPILE);
        setQuery("");
        setCollapsed(defaultCollapsedDirs(info.entries));
        setLastBackup(null);
      } catch (e) {
        const msg = errText(e);
        setOpenError(msg);
        if (jarRef.current) onToastRef.current(`打开失败：${msg}`, "error");
      } finally {
        setLoadingJar(false);
      }
    },
    [],
  );

  const pickJar = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        title: "打开 JAR 文件",
        filters: [{ name: "Java 归档", extensions: ["jar"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      guardDirty(() => {
        void loadJar(picked);
      });
    } catch (e) {
      onToastRef.current(`选择文件失败：${errText(e)}`, "error");
    }
  }, [guardDirty, loadJar]);

  const saveCurrent = useCallback(async () => {
    const info = jarRef.current;
    const entry = selectedRef.current;
    const t = textRef.current;
    if (!info || !entry || entry.kind !== "yaml" || !t.editable) return;
    if (savingRef.current || t.loading || t.error) return;
    if (t.content === t.original) return;
    if (pendingConfirmRef.current) return;
    const content = t.content;
    const reqId = requestRef.current;
    const epoch = jarEpochRef.current;
    setSaving(true);
    try {
      const settings = getJarBackupSettings();
      const res = await api.jarSaveEntry(info.path, entry.path, content, {
        backupEnabled: settings.enabled,
        backupTemplate: settings.template,
      });
      const stillSameEntry =
        requestRef.current === reqId && selectedRef.current?.path === entry.path;
      if (stillSameEntry) {
        setTextState((prev) => ({ ...prev, original: content }));
        setLastBackup(res.backupPath ?? null);
      }
      if (jarEpochRef.current === epoch) {
        try {
          const nextInfo = await api.jarOpen(info.path);
          if (jarEpochRef.current === epoch) setJar(nextInfo);
        } catch {
          // 刷新元数据失败不影响已保存结果
        }
      }
      onToastRef.current(
        res.backupPath
          ? `已保存 ${entry.name}，备份：${res.backupPath}`
          : `已保存 ${entry.name}`,
        "ok",
      );
    } catch (e) {
      onToastRef.current(`保存失败：${errText(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }, []);

  const saveRef = useRef(saveCurrent);
  saveRef.current = saveCurrent;

  // 从 SFTP / 本机文件面板右键“反编译”进入时自动打开指定 JAR
  const initialLoadedRef = useRef(false);
  useEffect(() => {
    if (initialLoadedRef.current) return;
    initialLoadedRef.current = true;
    if (initialPath && initialPath.trim()) {
      void loadJar(initialPath);
    }
  }, [initialPath, loadJar]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleClose = useCallback(() => {
    if (pendingConfirmRef.current) {
      setPendingConfirm(null);
      return;
    }
    guardDirty(() => onClose());
  }, [guardDirty, onClose]);

  const refreshCurrent = useCallback(() => {
    const entry = selectedRef.current;
    const info = jarRef.current;
    if (!entry || !info) return;
    const reqId = ++requestRef.current;
    if (entry.kind === "class") {
      setDecompileState({ ...EMPTY_DECOMPILE, loading: true });
      api
        .jarDecompileClass(info.path, entry.path)
        .then((res) => {
          if (requestRef.current !== reqId) return;
          setDecompileState({
            loading: false,
            error: null,
            source: res.source,
            className: res.className,
            cached: res.cached,
            decompiler: res.decompiler,
          });
        })
        .catch((e) => {
          if (requestRef.current !== reqId) return;
          setDecompileState({ ...EMPTY_DECOMPILE, loading: false, error: errText(e) });
        });
    } else if (entry.kind === "yaml" || entry.kind === "text") {
      setTextState({ ...EMPTY_TEXT, loading: true, kind: entry.kind });
      api
        .jarReadEntry(info.path, entry.path)
        .then((res) => {
          if (requestRef.current !== reqId) return;
          const normalized = normalizeNewlines(res.content);
          setTextState({
            loading: false,
            error: null,
            content: normalized,
            original: normalized,
            bom: res.bom,
            lineEnding: res.lineEnding,
            editable: res.editable,
            kind: res.kind,
          });
        })
        .catch((e) => {
          if (requestRef.current !== reqId) return;
          setTextState({
            ...EMPTY_TEXT,
            loading: false,
            error: errText(e),
            kind: entry.kind,
          });
        });
    }
  }, []);

  const exportCurrent = useCallback(async () => {
    const info = jarRef.current;
    const entry = selectedRef.current;
    if (!info || !entry) return;
    const source =
      entry.kind === "class"
        ? decompileState.source
        : entry.kind === "yaml" || entry.kind === "text"
          ? textRef.current.content
          : "";
    if (!source) return;
    const isClass = entry.kind === "class";
    const defaultName = isClass
      ? `${entry.name.replace(/\.class$/i, "")}.java`
      : entry.name;
    const ext = isClass ? "java" : entry.name.includes(".")
      ? entry.name.split(".").pop() || "txt"
      : "txt";
    try {
      const target = await saveDialog({
        defaultPath: defaultName,
        title: "导出源码",
        filters: [
          {
            name: isClass ? "Java 源码" : "文本文件",
            extensions: [ext],
          },
        ],
      });
      if (!target || Array.isArray(target)) return;
      await api.jarExportText(target, source);
      onToastRef.current(`已导出：${target}`, "ok");
    } catch (e) {
      onToastRef.current(`导出失败：${errText(e)}`, "error");
    }
  }, [decompileState.source]);

  const searching = query.trim().length > 0;

  const visibleEntries = useMemo(() => {
    if (!jar) return [];
    const q = query.trim().toLowerCase();
    if (!q) return jar.entries;
    return jar.entries.filter(
      (e) =>
        e.path.toLowerCase().includes(q) || e.name.toLowerCase().includes(q),
    );
  }, [jar, query]);

  const tree = useMemo(() => buildTree(visibleEntries), [visibleEntries]);

  const toggleDir = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderTreeNodes = (nodes: JarTreeNode[], depth: number): ReactNode =>
    nodes.map((node) => {
      if (node.isDir) {
        const isCollapsed = !searching && collapsed.has(node.path);
        return (
          <div key={`dir:${node.path}`} className="jar-tree-group">
            <button
              type="button"
              className="jar-tree-row dir"
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => toggleDir(node.path)}
              title={node.path}
            >
              <span className={`jar-tree-chev${isCollapsed ? "" : " open"}`}>
                <IconChevron size={10} />
              </span>
              <IconFolder size={12} />
              <span className="jar-tree-name">{node.name}</span>
              <span className="jar-tree-count">{node.count}</span>
            </button>
            {!isCollapsed && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }
      const entry = node.entry!;
      return (
        <button
          key={`file:${entry.path}`}
          type="button"
          className={`jar-tree-row file kind-${entry.kind}${
            selected?.path === entry.path ? " active" : ""
          }`}
          style={{ paddingLeft: 8 + depth * 12 + 16 }}
          onClick={() => guardDirty(() => selectEntry(entry))}
          title={entry.path}
        >
          <span className={`jar-kind-tag ${entry.kind}`}>{kindLabel(entry.kind)}</span>
          <span className="jar-tree-name">{node.name}</span>
          {entry.editable && <span className="jar-tree-edit" title="可编辑并保存" />}
          {entry.kind === "nestedJar" && <span className="jar-tree-lock">只读</span>}
        </button>
      );
    });

  const warnings = jar?.warnings ?? [];
  const activeText =
    selected && (selected.kind === "yaml" || selected.kind === "text");
  const activeClass = selected?.kind === "class";

  const copyCurrent = () => {
    if (!selected) return;
    const source = activeClass
      ? decompileState.source
      : activeText
        ? textState.content
        : "";
    if (!source) return;
    copyToClipboard(source, onToast);
  };

  const canCopy = activeClass
    ? !decompileState.loading && !decompileState.error && !!decompileState.source
    : activeText
      ? !textState.loading && !textState.error
      : false;

  const canExport = activeClass
    ? !decompileState.loading && !decompileState.error && !!decompileState.source
    : activeText
      ? !textState.loading && !textState.error
      : false;

  const statusText = (() => {
    if (!jar) return loadingJar ? "正在读取 JAR…" : "尚未打开 JAR";
    if (!selected) return "请选择左侧条目";
    if (activeClass) {
      if (decompileState.loading) return "正在反编译…";
      if (decompileState.error) return "反编译失败";
      return decompileState.cached ? "已从缓存加载源码" : "反编译完成";
    }
    if (activeText) {
      if (textState.loading) return "正在读取…";
      if (textState.error) return "读取失败";
      if (selected.kind === "yaml") {
        if (saving) return "保存中…";
        return dirty ? "有未保存的修改" : "已保存";
      }
      return "只读预览";
    }
    return selected.note ?? "无法预览";
  })();

  const statusClass = dirty ? "dirty" : decompileState.error || textState.error || openError ? "error" : "";

  return (
    <>
      <Modal
        xl
        title="JAR 工作区"
        subtitle={
          jar
            ? `${jar.path} · ${formatSize(jar.size)} · 修改于 ${formatTime(jar.modified)}`
            : "打开 JAR 浏览类源码、编辑 YAML 配置，内置 Java 运行时无需本机安装 Java"
        }
        icon={<IconArchive size={16} />}
        className="jar-modal"
        onClose={handleClose}
        footer={
          <>
            <span className={`editor-status ${statusClass}`}>
              {dirty && <span className="editor-dot" />}
              {statusText}
            </span>
            {activeText && selected?.kind === "yaml" && (
              <button
                type="button"
                className="btn primary"
                disabled={!dirty || saving || textState.loading || !!textState.error}
                onClick={() => void saveCurrent()}
                title={`保存（${SAVE_SHORTCUT}）`}
              >
                {saving ? "保存中…" : "保存"}
              </button>
            )}
            <button type="button" className="btn" onClick={handleClose}>
              关闭
            </button>
          </>
        }
      >
        <div className="jar-workspace">
          {!jar ? (
            <div className="jar-landing">
              <div className="jar-landing-icon">
                <IconArchive size={34} />
              </div>
              <h3>打开 JAR 文件</h3>
              <p>
                支持标准 JAR 与 Spring Boot <code>BOOT-INF/classes</code> 结构。
                <br />
                点击 <code>.class</code> 按需反编译查看源码，<code>.yml</code> /{" "}
                <code>.yaml</code> 配置可直接编辑并保存。
              </p>
              <div className="jar-open-row">
                <input
                  type="text"
                  className="jar-path-input"
                  value={pathInput}
                  placeholder="输入 JAR 路径，例如 ~/app.jar"
                  spellCheck={false}
                  onChange={(e) => setPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && pathInput.trim() && !loadingJar) {
                      void loadJar(pathInput);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn primary"
                  disabled={loadingJar || !pathInput.trim()}
                  onClick={() => void loadJar(pathInput)}
                >
                  {loadingJar ? "读取中…" : "打开"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={loadingJar}
                  onClick={() => void pickJar()}
                >
                  选择文件…
                </button>
              </div>
              {openError && <div className="error-box jar-open-error">{openError}</div>}
              <div className="jar-feature-grid">
                <div className="jar-feature-card">
                  <div className="jar-feature-title">按需反编译</div>
                  <div className="jar-feature-desc">
                    点击单个类时调用内置 Vineflower 反编译并缓存，支持复制与导出当前源码；暂不支持整包全量导出。
                  </div>
                </div>
                <div className="jar-feature-card">
                  <div className="jar-feature-title">YAML 配置编辑</div>
                  <div className="jar-feature-desc">
                    仅 <code>yml</code> / <code>yaml</code> 可编辑保存；<code>properties</code>、
                    <code>xml</code>、<code>json</code> 等文本仅只读预览。
                  </div>
                </div>
                <div className="jar-feature-card">
                  <div className="jar-feature-title">保存前自动备份</div>
                  <div className="jar-feature-desc">
                    覆盖保存前默认在原 JAR 同目录生成带日期的备份，可在「设置 → JAR 备份」中关闭或自定义命名模板。
                  </div>
                </div>
                <div className="jar-feature-card">
                  <div className="jar-feature-title">范围说明</div>
                  <div className="jar-feature-desc">
                    Spring Boot 嵌套 <code>BOOT-INF/lib/*.jar</code> 暂不支持浏览或反编译；修改已签名 JAR
                    会使签名失效。
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="jar-topbar">
                <div className="jar-file-meta">
                  <IconArchive size={15} />
                  <strong className="jar-file-name">{jar.name}</strong>
                  <span className="jar-badge">{jar.entries.length} 个条目</span>
                  {jar.springBoot && <span className="jar-badge accent">Spring Boot</span>}
                  {jar.signed && <span className="jar-badge warn">已签名</span>}
                  {jar.nestedJars > 0 && (
                    <span className="jar-badge">嵌套 JAR {jar.nestedJars}</span>
                  )}
                </div>
                <div className="jar-topbar-actions">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={loadingJar}
                    onClick={() => void pickJar()}
                    title="打开其他 JAR 文件"
                  >
                    <IconFile size={12} /> 打开其他 JAR…
                  </button>
                </div>
              </div>

              {warnings.length > 0 && (
                <div className="jar-warnings">
                  {warnings.map((w) => (
                    <div key={w} className="jar-warning-item">
                      {w}
                    </div>
                  ))}
                </div>
              )}

              {openError && <div className="error-box jar-inline-error">{openError}</div>}

              <div className="jar-body">
                <aside className="jar-tree-pane">
                  <div className="jar-search">
                    <IconSearch size={12} />
                    <input
                      type="text"
                      placeholder="搜索路径 / 文件名"
                      value={query}
                      spellCheck={false}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    {query && (
                      <button
                        type="button"
                        className="jar-search-clear"
                        onClick={() => setQuery("")}
                        title="清空搜索"
                      >
                        ×
                      </button>
                    )}
                  </div>
                  <div className="jar-tree" role="tree" aria-label="JAR 条目列表">
                    {tree.length === 0 ? (
                      <div className="jar-tree-empty">
                        {searching ? "没有匹配的条目" : "JAR 中没有可显示的条目"}
                      </div>
                    ) : (
                      renderTreeNodes(tree, 0)
                    )}
                  </div>
                </aside>

                <section className="jar-detail-pane">
                  {!selected ? (
                    <div className="jar-placeholder">
                      <IconFile size={30} />
                      <div className="jar-placeholder-title">从左侧选择一个条目</div>
                      <div className="jar-placeholder-desc">
                        点击 <code>.class</code> 按需反编译并查看 Java 源码；选择{" "}
                        <code>.yml</code> / <code>.yaml</code> 编辑保存配置；其他文本文件支持只读预览。
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="jar-detail-head">
                        <div className="jar-detail-title">
                          <span className={`jar-kind-tag ${selected.kind}`}>
                            {kindLabel(selected.kind)}
                          </span>
                          <span className="jar-detail-path" title={selected.path}>
                            {selected.path}
                          </span>
                        </div>
                        <div className="jar-detail-actions">
                          <span className="jar-detail-kind">{kindText(selected.kind)}</span>
                          {activeText && !textState.loading && !textState.error && (
                            <span className="jar-detail-kind">
                              {textState.lineEnding === "crlf" ? "CRLF" : "LF"}
                              {textState.bom ? " · BOM" : ""}
                            </span>
                          )}
                          {activeClass &&
                            !decompileState.loading &&
                            !decompileState.error &&
                            decompileState.className && (
                              <span className="jar-detail-kind">
                                {decompileState.decompiler}
                                {decompileState.cached ? " · 缓存" : ""}
                              </span>
                            )}
                          <button
                            type="button"
                            className="btn sm"
                            disabled={!canCopy}
                            onClick={copyCurrent}
                            title="复制当前内容"
                          >
                            <IconCopy size={12} /> 复制
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            disabled={!canExport}
                            onClick={() => void exportCurrent()}
                            title="导出当前源码或文本"
                          >
                            <IconDownload size={12} /> 导出
                          </button>
                          {(activeClass || activeText) && (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={
                                activeClass ? decompileState.loading : textState.loading
                              }
                              onClick={refreshCurrent}
                              title="重新读取 / 反编译"
                            >
                              <IconRefresh size={12} />
                            </button>
                          )}
                        </div>
                      </div>

                      {activeText && (
                        <div className="jar-detail-body">
                          {textState.loading && (
                            <div className="jar-placeholder">
                              <span className="spinner" />
                              <span>正在读取条目内容…</span>
                            </div>
                          )}
                          {!textState.loading && textState.error && (
                            <div className="jar-placeholder">
                              <div className="error-box">{textState.error}</div>
                              <button className="btn sm" onClick={refreshCurrent}>
                                重试
                              </button>
                            </div>
                          )}
                          {!textState.loading && !textState.error && (
                            <textarea
                              className="jar-code"
                              value={textState.content}
                              wrap="off"
                              spellCheck={false}
                              readOnly={!textState.editable}
                              onChange={(e) => {
                                if (!textState.editable) return;
                                const value = e.target.value;
                                setTextState((prev) => ({ ...prev, content: value }));
                              }}
                              onKeyDown={(e) => {
                                if (!textState.editable) return;
                                if (e.key === "Tab" && !e.shiftKey) {
                                  e.preventDefault();
                                  const ta = e.currentTarget;
                                  const start = ta.selectionStart;
                                  const end = ta.selectionEnd;
                                  const next =
                                    textState.content.slice(0, start) +
                                    "  " +
                                    textState.content.slice(end);
                                  setTextState((prev) => ({ ...prev, content: next }));
                                  requestAnimationFrame(() => {
                                    ta.selectionStart = ta.selectionEnd = start + 2;
                                  });
                                }
                              }}
                            />
                          )}
                          {selected.kind === "yaml" && (
                            <div className="jar-edit-hint">
                              {selected.editable
                                ? `可编辑 YAML 配置 · ${SAVE_SHORTCUT} 保存，覆盖前会按设置生成备份`
                                : "该 YAML 条目为只读"}
                            </div>
                          )}
                          {selected.kind === "text" && (
                            <div className="jar-edit-hint">只读预览 · 当前版本仅支持保存 yml / yaml</div>
                          )}
                        </div>
                      )}

                      {activeClass && (
                        <div className="jar-detail-body">
                          {decompileState.loading && (
                            <div className="jar-placeholder">
                              <span className="spinner" />
                              <span>正在按需反编译，首次打开可能需要几秒…</span>
                            </div>
                          )}
                          {!decompileState.loading && decompileState.error && (
                            <div className="jar-placeholder">
                              <div className="error-box">{decompileState.error}</div>
                              <button className="btn sm" onClick={refreshCurrent}>
                                重试
                              </button>
                            </div>
                          )}
                          {!decompileState.loading && !decompileState.error && (
                            <textarea
                              className="jar-code"
                              value={decompileState.source}
                              wrap="off"
                              spellCheck={false}
                              readOnly
                            />
                          )}
                          <div className="jar-edit-hint">
                            {decompileState.className
                              ? `${decompileState.className} · 按需反编译，可复制或导出当前源码`
                              : "按需反编译单个类并缓存"}
                          </div>
                        </div>
                      )}

                      {selected.kind === "nestedJar" && (
                        <div className="jar-placeholder">
                          <IconArchive size={30} />
                          <div className="jar-placeholder-title">暂不支持浏览嵌套 JAR</div>
                          <div className="jar-placeholder-desc">
                            当前版本仅支持浏览外层 JAR 中的类与配置，暂不支持直接展开或反编译{" "}
                            <code>BOOT-INF/lib/*.jar</code> 等嵌套依赖。可将其单独导出后再打开。
                          </div>
                        </div>
                      )}

                      {selected.kind === "binary" && (
                        <div className="jar-placeholder">
                          <IconFile size={30} />
                          <div className="jar-placeholder-title">二进制文件，无法预览</div>
                          <div className="jar-placeholder-desc">
                            该条目大小为 {formatSize(selected.size)}，不是可预览的文本或 Java 类文件。
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  {lastBackup && (
                    <div className="jar-backup-note">
                      已生成备份：<code>{lastBackup}</code>
                    </div>
                  )}
                </section>
              </div>
            </>
          )}
        </div>
      </Modal>

      {pendingConfirm && (
        <ConfirmDialog
          title={pendingConfirm.title}
          message={pendingConfirm.message}
          confirmText={pendingConfirm.confirmText}
          onConfirm={() => {
            const action = pendingConfirm.action;
            setPendingConfirm(null);
            action();
          }}
          onClose={() => setPendingConfirm(null)}
        />
      )}
    </>
  );
}
