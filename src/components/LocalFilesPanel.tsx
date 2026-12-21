import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { FileEntry } from "../types";
import { api, errText } from "../lib/api";
import { writeClipboard } from "../lib/clipboard";
import { formatSize } from "../lib/format";
import { archiveStem, isArchiveName } from "../lib/archive";
import { getFileClip, setFileClip, useFileClip, type FileClip } from "../lib/fileClip";
import { enqueueDownload, useTransfers } from "../lib/transfers";
import { PromptDialog } from "./Modal";
import { copyToClipboard, openContextMenu, type MenuItem } from "./ContextMenu";
import { TextEditorDialog } from "./TextEditorDialog";
import { FilePropsDialog } from "./FilePropsDialog";
import { FilePermsDialog } from "./FilePermsDialog";
import {
  DeleteConfirmDialog,
  ExtractChoiceDialog,
  PasteConflictDialog,
} from "./FileOpDialogs";
import {
  IconArchive,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconExternal,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconGrip,
  IconHash,
  IconInfo,
  IconLink,
  IconPaste,
  IconRefresh,
  IconScissors,
  IconShield,
  IconTrash,
  IconUp,
  IconUpload,
} from "./Icons";

/** 兼容 Windows 与 POSIX 路径的父目录计算。 */
function parentOfLocal(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) return trimmed;
  if (idx === 0) return "/";
  const prefix = trimmed.slice(0, idx);
  // Windows 盘符根目录：C:\foo -> C:\
  if (/^[A-Za-z]:$/.test(prefix)) return `${prefix}\\`;
  return prefix || "/";
}

function joinLocal(dir: string, name: string): string {
  if (dir.endsWith("/") || dir.endsWith("\\")) return `${dir}${name}`;
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir}${sep}${name}`;
}

function baseNameLocal(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

function normalizeLocal(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed || "/";
}

/** 本机终端的文件面板：浏览本机目录，导入 / 拖拽复制文件到当前目录，另存为、新建、重命名、删除，
 * 以及右键快捷操作（打开、编辑文本、复制/剪切/粘贴、创建副本、压缩/解压、SHA-256、属性等）。 */
export function LocalFilesPanel({
  active,
  label,
  subtitle,
  onToast,
  onClose,
  onOpenJar,
  managerMode = "pinned",
  onManagerDragStart,
  fontScale = 1,
}: {
  active: boolean;
  label?: string;
  subtitle?: string;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
  onOpenJar?: (localPath: string) => void;
  managerMode?: "pinned" | "auto";
  onManagerDragStart?: (ev: ReactPointerEvent) => void;
  fontScale?: number;
}) {
  const [path, setPath] = useState("");
  const [input, setInput] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<{
    kind: "mkdir" | "rename" | "file";
    entry?: FileEntry;
  } | null>(null);
  const [confirm, setConfirm] = useState<FileEntry | null>(null);
  const [editor, setEditor] = useState<FileEntry | null>(null);
  const [propsEntry, setPropsEntry] = useState<FileEntry | null>(null);
  const [permsEntry, setPermsEntry] = useState<FileEntry | null>(null);
  const [pasteConflict, setPasteConflict] = useState<{
    clip: FileClip;
    targetDir: string;
    conflict: FileEntry;
    cross?: boolean;
  } | null>(null);
  const [extractAsk, setExtractAsk] = useState<{
    entry: FileEntry;
    targetDir: string;
    existingCount: number;
  } | null>(null);

  const clip = useFileClip();
  const transfers = useTransfers();

  const pathRef = useRef(path);
  pathRef.current = path;
  const activeRef = useRef(active);
  activeRef.current = active;
  const homeRef = useRef<string>("");
  const pendingDownloads = useRef<Set<string>>(new Set());
  const seenDownloads = useRef<Set<string> | null>(null);

  const load = useCallback(async (p: string) => {
    setLoading(true);
    setError(null);
    try {
      let target = p.trim();
      if (homeRef.current) {
        if (!target || target === "~") target = homeRef.current;
        else if (target.startsWith("~/") || target.startsWith("~\\")) {
          target = joinLocal(homeRef.current, target.slice(2));
        }
      }
      const list = await api.localList(target || ".");
      setEntries(list);
      setPath(target);
      setInput(target);
      setSelected(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .localHome()
      .then((home) => {
        if (cancelled) return;
        homeRef.current = home;
        load(home);
      })
      .catch(() => {
        if (!cancelled) load(".");
      });
    return () => {
      cancelled = true;
    };
  }, [load]);

  // 跨面板粘贴（SFTP → 本机）走下载队列，传输完成后刷新当前目录
  useEffect(() => {
    if (!seenDownloads.current) {
      seenDownloads.current = new Set(
        transfers
          .filter((t) => t.kind === "download" && t.status === "done")
          .map((t) => t.id),
      );
      return;
    }
    let refresh = false;
    for (const t of transfers) {
      if (t.kind !== "download" || t.status !== "done") continue;
      if (seenDownloads.current.has(t.id)) continue;
      seenDownloads.current.add(t.id);
      const cur = normalizeLocal(pathRef.current || "");
      const parent = normalizeLocal(parentOfLocal(t.target));
      if (cur && (normalizeLocal(t.target) === cur || parent === cur)) {
        refresh = true;
      }
      if (pendingDownloads.current.has(t.id)) {
        pendingDownloads.current.delete(t.id);
        onToast(`已下载 ${t.name}`, "ok");
        refresh = true;
      }
    }
    if (refresh && pathRef.current) load(pathRef.current);
  }, [transfers, load, onToast]);

  // 拖拽复制：把外部文件拖进面板即复制到当前目录
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!activeRef.current) return;
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") {
          setDragging(true);
        } else if (p.type === "leave") {
          setDragging(false);
        } else if (p.type === "drop") {
          setDragging(false);
          const paths: string[] = p.paths || [];
          if (!paths.length) return;
          const dir = pathRef.current;
          if (!dir) return;
          (async () => {
            setBusy(`正在复制 ${paths.length} 项…`);
            try {
              const out = await api.localImport(paths, dir);
              onToast(`已复制 ${out.length} 项到当前目录`, "ok");
            } catch (e) {
              onToast(`复制失败：${errText(e)}`, "error");
            } finally {
              setBusy(null);
              load(dir);
            }
          })();
        }
      })
      .then((un) => {
        if (disposed) un();
        else unlisten = un;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load, onToast]);

  async function importFiles() {
    try {
      const picked = await openDialog({
        multiple: true,
        title: "选择要复制到当前目录的文件",
      });
      if (!picked) return;
      const files = Array.isArray(picked) ? picked : [picked];
      const dir = path;
      setBusy(`正在复制 ${files.length} 项…`);
      try {
        const out = await api.localImport(files, dir);
        onToast(`已复制 ${out.length} 项到当前目录`, "ok");
      } finally {
        setBusy(null);
      }
      load(dir);
    } catch (e) {
      onToast(`复制失败：${errText(e)}`, "error");
    }
  }

  async function exportFile(entry: FileEntry) {
    try {
      const target = await saveDialog({ defaultPath: entry.name, title: "另存为" });
      if (!target) return;
      await api.localExport(entry.path, target);
      onToast(`已另存为：${baseNameLocal(String(target))}`, "ok");
    } catch (e) {
      onToast(`另存为失败：${errText(e)}`, "error");
    }
  }

  function openEntry(entry: FileEntry) {
    if (entry.isDir) {
      load(entry.path);
      return;
    }
    api
      .localOpen(entry.path)
      .then(() => onToast(`已用默认程序打开 ${entry.name}`, "ok"))
      .catch((e) => onToast(`打开失败：${errText(e)}`, "error"));
  }

  function revealEntry(entry: FileEntry) {
    api
      .localReveal(entry.path)
      .catch((e) => onToast(`无法显示所在位置：${errText(e)}`, "error"));
  }

  function copyEntry(entry: FileEntry, mode: "copy" | "cut") {
    setFileClip({
      source: "local",
      path: entry.path,
      name: entry.name,
      isDir: entry.isDir,
      mode,
    });
    onToast(
      mode === "copy"
        ? `已复制 ${entry.name}，右键目标文件夹或空白处粘贴`
        : `已剪切 ${entry.name}，右键目标文件夹或空白处粘贴`,
      "ok",
    );
  }

  async function uniqueLocalChild(dir: string, name: string): Promise<string> {
    let list: FileEntry[] = [];
    try {
      list = await api.localList(dir);
    } catch {
      list = [];
    }
    const names = new Set(list.map((e) => e.name));
    if (!names.has(name)) return joinLocal(dir, name);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 1; i < 1000; i++) {
      const cand = `${stem} (${i})${ext}`;
      if (!names.has(cand)) return joinLocal(dir, cand);
    }
    return joinLocal(dir, `${stem}-copy${ext}`);
  }

  async function performLocalPaste(c: FileClip, targetDir: string, overwrite: boolean) {
    const moving = c.mode === "cut";
    setBusy(moving ? "正在移动…" : "正在复制…");
    try {
      if (overwrite) {
        await api.localRemove(joinLocal(targetDir, c.name));
      }
      const out = moving
        ? await api.localMove([c.path], targetDir)
        : await api.localCopy([c.path], targetDir);
      if (moving) setFileClip(null);
      if (out.length === 0) {
        onToast(moving ? "文件已在目标目录中" : "未复制任何文件", "info");
      } else {
        onToast(
          `${moving ? "已移动" : "已复制"} ${baseNameLocal(out[0])}${
            overwrite ? "（已覆盖同名项目）" : ""
          }`,
          "ok",
        );
      }
      await load(pathRef.current);
    } catch (e) {
      onToast(`${moving ? "移动" : "复制"}失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  async function startCrossDownload(c: FileClip, targetDir: string, overwrite: boolean) {
    const termId = c.termId;
    if (!termId) {
      onToast("找不到来源 SSH 会话，无法下载", "error");
      return;
    }
    try {
      if (!overwrite) {
        const existing = await api.localList(targetDir).catch(() => [] as FileEntry[]);
        const conflict = existing.find((e) => e.name === c.name);
        if (conflict) {
          setPasteConflict({ clip: c, targetDir, conflict, cross: true });
          return;
        }
      }
      let target: string;
      if (c.isDir) {
        if (overwrite) await api.localRemove(joinLocal(targetDir, c.name));
        target = targetDir;
      } else if (overwrite) {
        target = joinLocal(targetDir, c.name);
        await api.localRemove(target);
      } else {
        target = await uniqueLocalChild(targetDir, c.name);
      }
      const item = enqueueDownload(termId, c.path, target);
      pendingDownloads.current.add(item.id);
      onToast(
        `已加入下载队列：${c.name}${overwrite ? "（覆盖同名文件）" : ""}（可在对应 SSH 标签查看进度）`,
        "info",
      );
    } catch (e) {
      onToast(`下载失败：${errText(e)}`, "error");
    }
  }

  async function pasteTo(targetDir: string) {
    const c = getFileClip();
    if (!c) return;
    if (c.source === "local") {
      const sameParent =
        normalizeLocal(parentOfLocal(c.path)) === normalizeLocal(targetDir);
      if (sameParent) {
        if (c.mode === "cut") {
          onToast("文件已在目标目录中", "info");
          return;
        }
        await performLocalPaste(c, targetDir, false);
        return;
      }
      try {
        const existing = await api.localList(targetDir);
        const conflict = existing.find((e) => e.name === c.name);
        if (conflict) {
          setPasteConflict({ clip: c, targetDir, conflict });
          return;
        }
      } catch (e) {
        onToast(`无法检查目标目录：${errText(e)}`, "error");
        return;
      }
      await performLocalPaste(c, targetDir, false);
      return;
    }
    // 来自 SFTP 面板：本机无法直接读取远端，走下载队列
    if (c.mode === "cut") {
      onToast("跨面板粘贴仅支持复制，请先在 SFTP 面板使用「复制」", "error");
      return;
    }
    await startCrossDownload(c, targetDir, false);
  }

  async function duplicateEntry(entry: FileEntry) {
    setBusy("正在创建副本…");
    try {
      const out = await api.localCopy([entry.path], parentOfLocal(entry.path));
      onToast(
        out[0] ? `已创建副本：${baseNameLocal(out[0])}` : "已创建副本",
        "ok",
      );
      await load(pathRef.current);
    } catch (e) {
      onToast(`创建副本失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  async function compressEntry(entry: FileEntry) {
    setBusy("正在压缩为 ZIP…");
    try {
      const zip = await api.localCompress([entry.path], null);
      onToast(`已压缩为 ${baseNameLocal(zip)}`, "ok");
      await load(pathRef.current);
    } catch (e) {
      onToast(`压缩失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  function requestExtract(entry: FileEntry, here: boolean) {
    if (here && entries.length > 0) {
      setExtractAsk({
        entry,
        targetDir: pathRef.current,
        existingCount: entries.length,
      });
      return;
    }
    void extractEntry(entry, here);
  }

  async function extractEntry(entry: FileEntry, here: boolean) {
    setBusy(here ? "正在解压到当前目录…" : "正在解压…");
    try {
      const dir = await api.localExtract(entry.path, here ? pathRef.current : null);
      onToast(
        here ? "已解压到当前目录" : `已解压到 ${baseNameLocal(dir)}`,
        "ok",
      );
      await load(pathRef.current);
    } catch (e) {
      onToast(`解压失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  async function copySha256(entry: FileEntry) {
    setBusy("正在计算 SHA-256…");
    try {
      const hash = await api.localSha256(entry.path);
      try {
        await writeClipboard(hash);
        onToast(`SHA-256 已复制：${hash.slice(0, 16)}…`, "ok");
      } catch {
        onToast(`SHA-256：${hash}`, "info");
      }
    } catch (e) {
      onToast(`计算 SHA-256 失败：${errText(e)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  const crossCut = clip?.source === "sftp" && clip.mode === "cut";
  const pasteLabel = clip
    ? crossCut
      ? "粘贴（跨面板请使用复制）"
      : clip.source === "sftp"
        ? `粘贴并下载 ${clip.name}`
        : `粘贴 ${clip.name}（${clip.mode === "cut" ? "移动" : "复制"}）`
    : "粘贴";

  return (
    <div
      className={`sftp local-files ${dragging ? "dragging" : ""}`}
      data-zoom-region="files"
      style={{ "--ui-scale": fontScale } as CSSProperties}
    >
      {dragging && <div className="drop-veil">松开鼠标，复制到当前目录</div>}
      <div className="sftp-head">
        <div className="sftp-titlebar">
          <span
            className="manager-grip"
            title="拖动调整文件管理位置"
            aria-label="拖动调整文件管理位置"
            onPointerDown={(ev) => onManagerDragStart?.(ev)}
          >
            <IconGrip size={13} />
          </span>
          <span className="sftp-title-icon">
            <IconFolder size={15} />
          </span>
          <div className="sftp-title-text">
            <span className="sftp-title">本机文件</span>
            <span className="sftp-sub" title={label || subtitle}>
              {label ? `${label}${subtitle ? ` · ${subtitle}` : ""}` : subtitle || "本机文件系统"}
            </span>
          </div>
          {busy && <span className="transfer-chip">{busy}</span>}
          <button
            className="icon-btn"
            title="刷新当前目录"
            onClick={() => load(path)}
          >
            <IconRefresh size={13} />
          </button>
          <button
            className="icon-btn dock-switch-btn"
            title={
              managerMode === "auto"
                ? "收起文件管理浮层（保留边缘标签）"
                : "收起并设为自动隐藏（保留边缘标签）"
            }
            onClick={onClose}
          >
            <IconClose size={13} />
          </button>
        </div>

        <div className="sftp-path">
          <button
            className="icon-btn"
            title="上级目录"
            disabled={!path}
            onClick={() => load(parentOfLocal(path) || "/")}
          >
            <IconUp size={14} />
          </button>
          <input
            value={input}
            spellCheck={false}
            placeholder="/path/to/dir"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") load(input.trim() || "~");
              if (e.key === "Escape") setInput(path);
            }}
          />
        </div>

        <div className="sftp-toolbar">
          <button
            className="btn sm primary"
            title="选择本机文件并复制到当前目录（也可以直接拖拽进来）"
            onClick={importFiles}
          >
            <IconUpload size={12} /> 导入文件
          </button>
          <button
            className="btn sm"
            title="在当前目录新建文件夹"
            onClick={() => setAsk({ kind: "mkdir" })}
          >
            <IconFolderPlus size={12} /> 新建文件夹
          </button>
          <span className="sftp-toolbar-hint">右键文件有更多操作</span>
        </div>
      </div>

      <div className="sftp-cols">
        <span>名称</span>
        <span>大小</span>
      </div>

      <div
        className="sftp-body"
        onContextMenu={(ev) => {
          if (ev.defaultPrevented) return;
          const items: MenuItem[] = [
            {
              label: "刷新目录",
              icon: <IconRefresh size={13} />,
              onSelect: () => load(path),
            },
            {
              label: "新建文件夹…",
              icon: <IconFolderPlus size={13} />,
              disabled: !path,
              onSelect: () => setAsk({ kind: "mkdir" }),
            },
            {
              label: "新建文本文件…",
              icon: <IconFilePlus size={13} />,
              disabled: !path,
              onSelect: () => setAsk({ kind: "file" }),
            },
            { separator: true },
            {
              label: pasteLabel,
              icon: <IconPaste size={13} />,
              disabled: !path || !clip || crossCut,
              onSelect: () => pasteTo(path),
            },
            {
              label: "导入文件…",
              icon: <IconUpload size={13} />,
              disabled: !path,
              onSelect: importFiles,
            },
            { separator: true },
            {
              label: "复制当前路径",
              onSelect: () => copyToClipboard(path, onToast),
            },
          ];
          openContextMenu(ev, items, { title: "本机文件", note: path });
        }}
      >
        {loading && !error && (
          <div className="sftp-empty">
            <span className="spinner" />
            <span>正在读取目录…</span>
          </div>
        )}
        {!loading && error && (
          <div className="sftp-empty error">
            <div className="sftp-empty-icon">
              <IconFile size={24} />
            </div>
            <span>{error}</span>
            <button className="btn sm" onClick={() => load(path || "~")}>
              <IconRefresh size={12} /> 重试
            </button>
          </div>
        )}
        {!loading && !error && entries.length === 0 && (
          <div className="sftp-empty">
            <div className="sftp-empty-icon">
              <IconFolder size={26} />
            </div>
            <span>此目录为空</span>
            <span className="sftp-empty-hint">
              右键空白处可以新建文件夹 / 文本文件，或把文件拖到这里
            </span>
          </div>
        )}
        {!loading &&
          !error &&
          entries.map((e) => {
            const archive = !e.isDir && isArchiveName(e.name);
            const isCut =
              clip?.source === "local" && clip.mode === "cut" && clip.path === e.path;
            return (
              <div
                key={e.path}
                className={`sftp-row ${selected === e.path ? "selected" : ""} ${
                  e.isDir ? "is-dir" : ""
                } ${isCut ? "cut-pending" : ""}`}
                onClick={() => setSelected(e.path)}
                onDoubleClick={() => openEntry(e)}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setSelected(e.path);
                  const name = baseNameLocal(e.path);
                  const items: MenuItem[] = e.isDir
                    ? [
                        {
                          label: "打开目录",
                          icon: <IconFolder size={13} />,
                          onSelect: () => load(e.path),
                        },
                        {
                          label: "粘贴到此文件夹",
                          icon: <IconPaste size={13} />,
                          disabled: !clip || crossCut,
                          onSelect: () => pasteTo(e.path),
                        },
                        {
                          label: "在文件夹中显示",
                          icon: <IconFolder size={13} />,
                          onSelect: () => revealEntry(e),
                        },
                        { separator: true },
                      ]
                    : [
                        {
                          label: "打开",
                          icon: <IconExternal size={13} />,
                          onSelect: () => openEntry(e),
                        },
                        {
                          label: "编辑文本",
                          icon: <IconEdit size={13} />,
                          onSelect: () => setEditor(e),
                        },
                        ...(onOpenJar && /\.jar$/i.test(e.name)
                          ? [
                              {
                                label: "反编译 / 打开 JAR",
                                icon: <IconArchive size={13} />,
                                onSelect: () => onOpenJar(e.path),
                              },
                            ]
                          : []),
                        {
                          label: "另存为…",
                          icon: <IconDownload size={13} />,
                          onSelect: () => exportFile(e),
                        },
                        {
                          label: "在文件夹中显示",
                          icon: <IconFolder size={13} />,
                          onSelect: () => revealEntry(e),
                        },
                        { separator: true },
                      ];
                  items.push(
                    {
                      label: "复制",
                      icon: <IconCopy size={13} />,
                      onSelect: () => copyEntry(e, "copy"),
                    },
                    {
                      label: "剪切",
                      icon: <IconScissors size={13} />,
                      onSelect: () => copyEntry(e, "cut"),
                    },
                  );
                  if (archive) {
                    items.push(
                      {
                        label: "解压到当前目录",
                        icon: <IconArchive size={13} />,
                        onSelect: () => requestExtract(e, true),
                      },
                      {
                        label: `解压到「${archiveStem(e.name)}」文件夹`,
                        icon: <IconArchive size={13} />,
                        onSelect: () => requestExtract(e, false),
                      },
                    );
                  }
                  if (!e.isDir) {
                    items.push({
                      label: "压缩为 ZIP",
                      icon: <IconArchive size={13} />,
                      onSelect: () => compressEntry(e),
                    });
                  }
                  items.push(
                    { separator: true },
                    {
                      label: "创建副本",
                      icon: <IconCopy size={13} />,
                      onSelect: () => duplicateEntry(e),
                    },
                    {
                      label: "重命名…",
                      icon: <IconEdit size={13} />,
                      onSelect: () => setAsk({ kind: "rename", entry: e }),
                    },
                    { separator: true },
                    {
                      label: "复制完整路径",
                      onSelect: () => copyToClipboard(e.path, onToast),
                    },
                    {
                      label: "复制名称",
                      onSelect: () => copyToClipboard(name, onToast),
                    },
                  );
                  if (!e.isDir) {
                    items.push({
                      label: "复制 SHA-256",
                      icon: <IconHash size={13} />,
                      onSelect: () => copySha256(e),
                    });
                  }
                  items.push(
                    {
                      label: "权限与所有者…",
                      icon: <IconShield size={13} />,
                      onSelect: () => setPermsEntry(e),
                    },
                    {
                      label: "属性…",
                      icon: <IconInfo size={13} />,
                      onSelect: () => setPropsEntry(e),
                    },
                    { separator: true },
                    {
                      label: "删除",
                      icon: <IconTrash size={13} />,
                      danger: true,
                      onSelect: () => setConfirm(e),
                    },
                  );
                  openContextMenu(ev, items, { title: e.name, note: e.path });
                }}
                title={e.path}
              >
                {e.isDir ? (
                  <IconFolder size={14} />
                ) : e.isLink ? (
                  <IconLink size={14} />
                ) : (
                  <IconFile size={14} />
                )}
                <div className="sftp-name">
                  <span className={e.isDir ? "name-dir" : ""}>{e.name}</span>
                </div>
                {e.isDir ? (
                  <span className="sftp-size">目录</span>
                ) : (
                  <span className="sftp-size">{formatSize(e.size)}</span>
                )}
                <div className="sftp-row-actions">
                  {!e.isDir && (
                    <button
                      className="icon-btn"
                      title="用默认程序打开"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openEntry(e);
                      }}
                    >
                      <IconExternal size={13} />
                    </button>
                  )}
                  <button
                    className="icon-btn"
                    title="重命名"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setAsk({ kind: "rename", entry: e });
                    }}
                  >
                    <IconEdit size={13} />
                  </button>
                  <button
                    className="icon-btn danger"
                    title="删除"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setConfirm(e);
                    }}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            );
          })}
      </div>

      <div className="sftp-foot">
        <span className="sftp-foot-path" title={path}>
          {path}
        </span>
        <span className="sftp-foot-meta">{entries.length} 项 · 本机文件</span>
      </div>

      {ask && (
        <PromptDialog
          title={
            ask.kind === "mkdir"
              ? "新建文件夹"
              : ask.kind === "file"
                ? "新建文本文件"
                : "重命名"
          }
          label={
            ask.kind === "mkdir"
              ? "文件夹名称"
              : ask.kind === "file"
                ? "文件名"
                : "新名称"
          }
          initial={
            ask.kind === "rename"
              ? ask.entry?.name
              : ask.kind === "file"
                ? "新建文本.txt"
                : ""
          }
          confirmText={
            ask.kind === "mkdir"
              ? "创建"
              : ask.kind === "file"
                ? "创建并编辑"
                : "重命名"
          }
          onSubmit={async (value) => {
            const name = value.trim();
            if (!name) return;
            if (ask.kind !== "rename" && entries.some((e) => e.name === name)) {
              onToast(`当前目录已存在同名项目「${name}」，请更换名称`, "error");
              return;
            }
            if (
              ask.kind === "rename" &&
              ask.entry &&
              name !== ask.entry.name &&
              entries.some((e) => e.name === name && e.path !== ask.entry?.path)
            ) {
              onToast(`当前目录已存在同名项目「${name}」，请更换名称`, "error");
              return;
            }
            try {
              if (ask.kind === "mkdir") {
                await api.localMkdir(joinLocal(path, name));
                setAsk(null);
                load(path);
              } else if (ask.kind === "file") {
                const full = joinLocal(path, name);
                await api.localCreateFile(full);
                setAsk(null);
                await load(path);
                setEditor({
                  name,
                  path: full,
                  isDir: false,
                  isLink: false,
                  size: 0,
                  modified: 0,
                });
              } else if (ask.entry) {
                if (name === ask.entry.name) {
                  setAsk(null);
                  return;
                }
                const dir = parentOfLocal(ask.entry.path);
                await api.localRename(ask.entry.path, joinLocal(dir, name));
                setAsk(null);
                load(path);
              }
            } catch (e) {
              onToast(errText(e), "error");
            }
          }}
          onClose={() => setAsk(null)}
        />
      )}

      {confirm && (
        <DeleteConfirmDialog
          entry={confirm}
          scopeLabel="本机文件"
          onConfirm={async () => {
            try {
              await api.localRemove(confirm.path);
              setConfirm(null);
              load(path);
            } catch (e) {
              onToast(errText(e), "error");
              setConfirm(null);
            }
          }}
          onClose={() => setConfirm(null)}
        />
      )}

      {pasteConflict && (
        <PasteConflictDialog
          name={pasteConflict.clip.name}
          sourceLabel={pasteConflict.cross ? "从 SFTP 下载" : pasteConflict.clip.mode === "cut" ? "移动" : "复制"}
          actionLabel={pasteConflict.cross ? "下载" : undefined}
          targetDir={pasteConflict.targetDir}
          conflictIsDir={pasteConflict.conflict.isDir}
          moving={!pasteConflict.cross && pasteConflict.clip.mode === "cut"}
          onKeepBoth={() => {
            const task = pasteConflict;
            setPasteConflict(null);
            if (task.cross) void startCrossDownload(task.clip, task.targetDir, false);
            else void performLocalPaste(task.clip, task.targetDir, false);
          }}
          onSkip={() => {
            const name = pasteConflict.clip.name;
            setPasteConflict(null);
            onToast(`已跳过同名项目：${name}`, "info");
          }}
          onOverwrite={() => {
            const task = pasteConflict;
            setPasteConflict(null);
            if (task.cross) void startCrossDownload(task.clip, task.targetDir, true);
            else void performLocalPaste(task.clip, task.targetDir, true);
          }}
          onClose={() => setPasteConflict(null)}
        />
      )}

      {extractAsk && (
        <ExtractChoiceDialog
          entry={extractAsk.entry}
          targetDir={extractAsk.targetDir}
          existingCount={extractAsk.existingCount}
          onExtractNew={() => {
            const task = extractAsk;
            setExtractAsk(null);
            void extractEntry(task.entry, false);
          }}
          onExtractHere={() => {
            const task = extractAsk;
            setExtractAsk(null);
            void extractEntry(task.entry, true);
          }}
          onClose={() => setExtractAsk(null)}
        />
      )}

      {editor && (
        <TextEditorDialog
          name={editor.name}
          path={editor.path}
          load={() => api.localReadText(editor.path)}
          save={(content) => api.localWriteText(editor.path, content)}
          onSaved={() => load(pathRef.current)}
          onToast={onToast}
          onClose={() => setEditor(null)}
        />
      )}

      {propsEntry && (
        <FilePropsDialog
          entry={propsEntry}
          loadSha256={() => api.localSha256(propsEntry.path)}
          loadMeta={() => api.localStat(propsEntry.path)}
          onEditPerms={() => {
            const target = propsEntry;
            setPropsEntry(null);
            setPermsEntry(target);
          }}
          onToast={onToast}
          onClose={() => setPropsEntry(null)}
        />
      )}

      {permsEntry && (
        <FilePermsDialog
          entry={permsEntry}
          stat={() => api.localStat(permsEntry.path)}
          accounts={() => api.localAccounts()}
          setPerms={(mode, recursive) =>
            api.localSetPerms(permsEntry.path, mode, recursive)
          }
          setOwner={(owner, group, recursive) =>
            api.localSetOwner(permsEntry.path, owner, group, recursive)
          }
          onToast={onToast}
          onClose={() => setPermsEntry(null)}
        />
      )}
    </div>
  );
}
