import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { FileEntry } from "../types";
import { api, errText } from "../lib/api";
import { writeClipboard } from "../lib/clipboard";
import { formatSize } from "../lib/format";
import { attachTransfer } from "../lib/bus";
import { archiveStem, isArchiveName } from "../lib/archive";
import { getFileClip, setFileClip, useFileClip, type FileClip } from "../lib/fileClip";
import {
  cancelTransfer,
  clearFinishedTransfers,
  enqueueDownload,
  enqueueUpload,
  FILE_STREAMS,
  formatEta,
  MAX_CONCURRENT,
  removeTransfer,
  retryTransfer,
  useTransfers,
} from "../lib/transfers";
import { PromptDialog } from "./Modal";
import { copyToClipboard, openContextMenu, type MenuItem } from "./ContextMenu";
import { TextEditorDialog } from "./TextEditorDialog";
import { FilePropsDialog } from "./FilePropsDialog";
import { FilePermsDialog } from "./FilePermsDialog";
import {
  DeleteConfirmDialog,
  ExtractChoiceDialog,
  PasteConflictDialog,
  UploadConflictDialog,
} from "./FileOpDialogs";
import {
  IconArchive,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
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

function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  if (i <= 0) return "/";
  return trimmed.slice(0, i);
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

function joinRemote(dir: string, name: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  return trimmed ? `${trimmed}/${name}` : `/${name}`;
}

function formatTransferTime(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (d.toDateString() === now.toDateString()) return time;
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

export function SftpPanel({
  termId,
  active,
  ready,
  initialPath,
  label,
  subtitle,
  onToast,
  onClose,
  managerMode = "pinned",
  onManagerDragStart,
  fontScale = 1,
}: {
  termId: string;
  active: boolean;
  ready: boolean;
  initialPath?: string | null;
  label?: string;
  subtitle?: string;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
  managerMode?: "pinned" | "auto";
  onManagerDragStart?: (ev: ReactPointerEvent) => void;
  fontScale?: number;
}) {
  const [path, setPath] = useState(".");
  const [input, setInput] = useState(".");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const transferBodyRef = useRef<HTMLDivElement>(null);
  const transfers = useTransfers(termId);
  const newestTransferId = transfers.length ? transfers[transfers.length - 1].id : "";
  const activeCount = transfers.filter(
    (t) => t.status === "queued" || t.status === "running",
  ).length;

  useEffect(() => {
    if (!queueOpen) return;
    const el = transferBodyRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [queueOpen, transfers.length, newestTransferId]);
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
  } | null>(null);
  const [uploadConflict, setUploadConflict] = useState<{
    dir: string;
    paths: string[];
    conflicts: string[];
  } | null>(null);
  const [extractAsk, setExtractAsk] = useState<{
    entry: FileEntry;
    targetDir: string;
    existingCount: number;
  } | null>(null);

  const clip = useFileClip();

  const pathRef = useRef(path);
  pathRef.current = path;
  const activeRef = useRef(active);
  activeRef.current = active;
  const loadedRef = useRef(false);

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setError(null);
      try {
        const list = await api.sftpList(termId, p);
        setEntries(list);
        setPath(p);
        setInput(p);
        setSelected(null);
      } catch (e) {
        setError(errText(e));
      } finally {
        setLoading(false);
      }
    },
    [termId],
  );

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    if (initialPath) {
      load(initialPath);
      return;
    }
    if (loadedRef.current) return;
    loadedRef.current = true;
    api
      .sftpHome(termId)
      .then((home) => {
        if (!cancelled) load(home || ".");
      })
      .catch(() => {
        if (!cancelled) load(".");
      });
    return () => {
      cancelled = true;
    };
  }, [ready, termId, initialPath, load]);

  useEffect(() => {
    return attachTransfer(termId, (e) => {
      if (e.state === "done") {
        if (e.kind === "upload") {
          onToast(`已上传 ${e.name}`, "ok");
          load(pathRef.current);
        } else if (activeRef.current) {
          // 从本机面板跨面板下载时由本机面板负责提示，避免重复
          onToast(`已下载 ${e.name}`, "ok");
        }
      } else if (e.state === "error" && e.message) {
        onToast(e.message, "error");
      }
    });
  }, [termId, load, onToast]);

  // 拖拽上传：Tauri 提供真实文件路径
  useEffect(() => {
    if (!ready) return;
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
          void queueUploads(paths, dir);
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
  }, [ready, termId, load, onToast]);

  async function queueUploads(paths: string[], dir: string, announce = false) {
    if (!paths.length) return;
    const names = paths.map((p) => baseName(p));
    let existing: FileEntry[] = [];
    try {
      existing = await api.sftpList(termId, dir);
    } catch {
      existing = dir === pathRef.current ? entries : [];
    }
    const existingNames = new Set(existing.map((e) => e.name));
    const conflicts = Array.from(new Set(names.filter((n) => existingNames.has(n))));
    if (conflicts.length === 0) {
      for (const p of paths) enqueueUpload(termId, p, dir);
      if (announce) {
        onToast(
          paths.length === 1
            ? `已加入上传队列：${baseName(paths[0])}`
            : `已加入上传队列：${paths.length} 项`,
          "info",
        );
      }
      return;
    }
    setUploadConflict({ dir, paths, conflicts });
  }

  async function upload() {
    try {
      const picked = await openDialog({
        multiple: true,
        title: "选择要上传的文件",
      });
      if (!picked) return;
      const files = Array.isArray(picked) ? picked : [picked];
      await queueUploads(files, path);
    } catch (e) {
      onToast(`上传失败：${errText(e)}`, "error");
    }
  }

  async function uploadFolder() {
    try {
      const picked = await openDialog({
        multiple: true,
        directory: true,
        title: "选择要上传的文件夹",
      });
      if (!picked) return;
      const dirs = Array.isArray(picked) ? picked : [picked];
      await queueUploads(dirs, path);
    } catch (e) {
      onToast(`上传失败：${errText(e)}`, "error");
    }
  }

  async function download(entry: FileEntry) {
    try {
      if (entry.isDir) {
        const target = await openDialog({
          directory: true,
          multiple: false,
          title: `选择「${entry.name}」的保存位置`,
        });
        if (!target || Array.isArray(target)) return;
        enqueueDownload(termId, entry.path, target);
        return;
      }
      const target = await saveDialog({ defaultPath: entry.name, title: "保存到" });
      if (!target) return;
      enqueueDownload(termId, entry.path, target);
    } catch (e) {
      onToast(`下载失败：${errText(e)}`, "error");
    }
  }

  function copyEntry(entry: FileEntry, mode: "copy" | "cut") {
    setFileClip({
      source: "sftp",
      termId,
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

  function normalizeRemoteDir(dir: string): string {
    const t = dir.replace(/\/+$/, "");
    return t || "/";
  }

  async function performPaste(c: FileClip, targetDir: string, overwrite: boolean) {
    const moving = c.mode === "cut";
    setBusy(moving ? "正在移动…" : "正在复制…");
    try {
      if (overwrite) {
        const targetPath = joinRemote(targetDir, c.name);
        await api.sftpRemove(termId, targetPath);
      }
      const out = moving
        ? await api.sftpMove(termId, [c.path], targetDir)
        : await api.sftpCopy(termId, [c.path], targetDir);
      if (moving) setFileClip(null);
      if (out.length === 0) {
        onToast(moving ? "文件已在目标目录中" : "未复制任何文件", "info");
      } else {
        onToast(
          `${moving ? "已移动" : "已复制"} ${baseName(out[0])}${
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

  async function pasteTo(targetDir: string) {
    const c = getFileClip();
    if (!c) return;
    if (c.source === "sftp") {
      if (c.termId !== termId) {
        onToast("暂不支持在不同 SSH 会话之间粘贴文件", "error");
        return;
      }
      const sameParent =
        normalizeRemoteDir(parentOf(c.path)) === normalizeRemoteDir(targetDir);
      if (sameParent) {
        if (c.mode === "cut") {
          onToast("文件已在目标目录中", "info");
          return;
        }
        await performPaste(c, targetDir, false);
        return;
      }
      try {
        const existing = await api.sftpList(termId, targetDir);
        const conflict = existing.find((e) => e.name === c.name);
        if (conflict) {
          setPasteConflict({ clip: c, targetDir, conflict });
          return;
        }
      } catch (e) {
        onToast(`无法检查目标目录：${errText(e)}`, "error");
        return;
      }
      await performPaste(c, targetDir, false);
      return;
    }
    // 来自本机面板：走上传队列（重名时先弹选择）
    if (c.mode === "cut") {
      onToast("跨面板粘贴仅支持复制，请先在本机面板使用「复制」", "error");
      return;
    }
    try {
      await queueUploads([c.path], targetDir, true);
    } catch (e) {
      onToast(`上传失败：${errText(e)}`, "error");
    }
  }

  async function duplicateEntry(entry: FileEntry) {
    setBusy("正在创建副本…");
    try {
      const out = await api.sftpCopy(termId, [entry.path], parentOf(entry.path));
      onToast(
        out[0] ? `已创建副本：${baseName(out[0])}` : "已创建副本",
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
    setBusy("正在远端压缩…");
    try {
      const archive = await api.sftpCompress(termId, entry.path);
      onToast(`已生成 ${baseName(archive)}`, "ok");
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
    setBusy(here ? "正在解压到当前目录…" : "正在远端解压…");
    try {
      const dir = await api.sftpExtract(
        termId,
        entry.path,
        here ? pathRef.current : null,
      );
      onToast(here ? "已解压到当前目录" : `已解压到 ${baseName(dir)}`, "ok");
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
      const hash = await api.sftpSha256(termId, entry.path);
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

  const crossCut = clip?.source === "local" && clip.mode === "cut";
  const otherSession = clip?.source === "sftp" && clip.termId !== termId;
  const canPaste = !!clip && !crossCut && !otherSession;
  const pasteLabel = !clip
    ? "粘贴"
    : crossCut
      ? "粘贴（跨面板请使用复制）"
      : otherSession
        ? "粘贴（不支持跨 SSH 会话）"
        : clip.source === "local"
          ? `粘贴并上传 ${clip.name}`
          : `粘贴 ${clip.name}（${clip.mode === "cut" ? "移动" : "复制"}）`;

  return (
    <div
      className={`sftp ${dragging ? "dragging" : ""}`}
      data-zoom-region="files"
      style={{ "--ui-scale": fontScale } as CSSProperties}
    >
      {dragging && <div className="drop-veil">松开鼠标，上传到当前目录</div>}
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
            <span className="sftp-title">SFTP 文件</span>
            <span className="sftp-sub" title={label || subtitle}>
              {label ? `${label}${subtitle ? ` · ${subtitle}` : ""}` : subtitle || "SSH 加密通道"}
            </span>
          </div>
          {busy && <span className="transfer-chip">{busy}</span>}
          <button
            className={`icon-btn queue-btn ${queueOpen ? "active" : ""}`}
            title="传输队列"
            onClick={() => setQueueOpen((v) => !v)}
          >
            <IconDownload size={13} />
            {activeCount > 0 && <span className="queue-dot">{activeCount}</span>}
          </button>
          <button
            className="icon-btn"
            title="刷新当前目录"
            disabled={!ready}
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
            disabled={!ready}
            onClick={() => load(parentOf(path))}
          >
            <IconUp size={14} />
          </button>
          <input
            value={input}
            spellCheck={false}
            placeholder="/path/to/dir"
            disabled={!ready}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") load(input.trim() || "/");
              if (e.key === "Escape") setInput(path);
            }}
          />
        </div>

        <div className="sftp-toolbar">
          <button
            className="btn sm primary"
            title="选择本机文件上传到当前目录"
            disabled={!ready}
            onClick={upload}
          >
            <IconUpload size={12} /> 上传文件
          </button>
          <button
            className="btn sm"
            title="上传整个文件夹（递归，含子目录）"
            disabled={!ready}
            onClick={uploadFolder}
          >
            <IconUpload size={12} /> 文件夹
          </button>
          <button
            className="btn sm"
            title="在当前目录新建文件夹"
            disabled={!ready}
            onClick={() => setAsk({ kind: "mkdir" })}
          >
            <IconFolderPlus size={12} /> 新建文件夹
          </button>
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
              disabled: !ready,
              onSelect: () => load(path),
            },
            {
              label: "新建文件夹…",
              icon: <IconFolderPlus size={13} />,
              disabled: !ready,
              onSelect: () => setAsk({ kind: "mkdir" }),
            },
            {
              label: "新建文本文件…",
              icon: <IconFilePlus size={13} />,
              disabled: !ready,
              onSelect: () => setAsk({ kind: "file" }),
            },
            { separator: true },
            {
              label: pasteLabel,
              icon: <IconPaste size={13} />,
              disabled: !ready || !canPaste,
              onSelect: () => pasteTo(path),
            },
            {
              label: "上传文件…",
              icon: <IconUpload size={13} />,
              disabled: !ready,
              onSelect: upload,
            },
            {
              label: "上传文件夹…",
              icon: <IconFolderPlus size={13} />,
              disabled: !ready,
              onSelect: uploadFolder,
            },
            { separator: true },
            {
              label: "复制当前路径",
              onSelect: () => copyToClipboard(path, onToast),
            },
          ];
          openContextMenu(ev, items, { title: "SFTP 文件", note: path });
        }}
      >
        {!ready && (
          <div className="sftp-empty">
            <span className="spinner" />
            <span>等待 SSH 连接建立…</span>
          </div>
        )}
        {ready && error && (
          <div className="sftp-empty error">
            <div className="sftp-empty-icon">
              <IconFile size={24} />
            </div>
            <span>{error}</span>
            <button className="btn sm" onClick={() => load(path)}>
              <IconRefresh size={12} /> 重试
            </button>
          </div>
        )}
        {ready && !error && loading && (
          <div className="sftp-empty">
            <span className="spinner" />
            <span>加载中…</span>
          </div>
        )}
        {ready && !error && !loading && entries.length === 0 && (
          <div className="sftp-empty">
            <div className="sftp-empty-icon">
              <IconFolder size={26} />
            </div>
            <span>此目录为空</span>
            <span className="sftp-empty-hint">
              右键空白处可以新建文件夹 / 文本文件，或把文件拖进面板
            </span>
          </div>
        )}
        {ready &&
          !error &&
          !loading &&
          entries.map((e) => {
            const archive = !e.isDir && isArchiveName(e.name);
            const isCut =
              clip?.source === "sftp" &&
              clip.termId === termId &&
              clip.mode === "cut" &&
              clip.path === e.path;
            return (
              <div
                key={e.path}
                className={`sftp-row ${selected === e.path ? "selected" : ""} ${
                  e.isDir ? "is-dir" : ""
                } ${isCut ? "cut-pending" : ""}`}
                onClick={() => setSelected(e.path)}
                onDoubleClick={() => (e.isDir ? load(e.path) : download(e))}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setSelected(e.path);
                  const name = baseName(e.path);
                  const items: MenuItem[] = e.isDir
                    ? [
                        {
                          label: "打开目录",
                          icon: <IconFolder size={13} />,
                          onSelect: () => load(e.path),
                        },
                        {
                          label: "下载文件夹…",
                          icon: <IconDownload size={13} />,
                          onSelect: () => download(e),
                        },
                        {
                          label: "粘贴到此文件夹",
                          icon: <IconPaste size={13} />,
                          disabled: !canPaste,
                          onSelect: () => pasteTo(e.path),
                        },
                        { separator: true },
                      ]
                    : [
                        {
                          label: "下载…",
                          icon: <IconDownload size={13} />,
                          onSelect: () => download(e),
                        },
                        {
                          label: "编辑文本",
                          icon: <IconEdit size={13} />,
                          onSelect: () => setEditor(e),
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
                  <button
                    className="icon-btn"
                    title={e.isDir ? "下载文件夹" : "下载"}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      download(e);
                    }}
                  >
                    <IconDownload size={13} />
                  </button>
                  {!e.isDir && (
                    <button
                      className="icon-btn"
                      title="编辑文本"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setEditor(e);
                      }}
                    >
                      <IconEdit size={13} />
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

      {queueOpen && (
        <div className="transfer-list">
          <div className="transfer-list-head">
            <span>
              传输队列 · {transfers.length}{" "}
              <span
                className="transfer-cap"
                title={`同时传输 ${MAX_CONCURRENT} 个任务，每个文件 ${FILE_STREAMS} 路分块并发；取消或中断后再次传输会自动从断点续传`}
              >
                并发 {MAX_CONCURRENT} · 断点续传
              </span>
            </span>
            <button
              className="link-btn"
              onClick={() => clearFinishedTransfers(termId)}
              disabled={!transfers.some((t) => t.status !== "running" && t.status !== "queued")}
            >
              清除已完成
            </button>
          </div>
          <div className="transfer-list-body" ref={transferBodyRef}>
            {transfers.length === 0 && (
              <div className="transfer-empty">暂无传输任务</div>
            )}
            {transfers.map((t) => {
            const pct =
              t.total > 0
                ? Math.min(100, Math.round((t.bytes / t.total) * 100))
                : t.status === "done"
                  ? 100
                  : 0;
            const elapsed = t.startedAt
              ? ((t.finishedAt ?? Date.now()) - t.startedAt) / 1000
              : 0;
            const speed =
              t.status === "running" && elapsed > 0.2 ? t.bytes / elapsed : 0;
            return (
              <div key={t.id} className={`transfer-item ${t.status}`}>
                <div className="transfer-line">
                  <span
                    className={`transfer-dir ${t.kind}`}
                    title={t.kind === "upload" ? "上传（本机 → 服务器）" : "下载（服务器 → 本机）"}
                  >
                    {t.kind === "upload" ? "↑ 上传" : "↓ 下载"}
                  </span>
                  <span className="transfer-name" title={`${t.source} → ${t.target}`}>
                    {t.name}
                  </span>
                  <span className="transfer-state">
                    {t.status === "queued" && "排队中"}
                    {t.status === "running" &&
                      (t.cancelRequested
                        ? "取消中…"
                        : speed > 0
                          ? `${formatSize(speed)}/s`
                          : "传输中…")}
                    {t.status === "done" && "完成"}
                    {t.status === "error" && "失败"}
                    {t.status === "cancelled" && "已取消"}
                  </span>
                  {(t.status === "running" || t.status === "queued") && (
                    <button className="transfer-btn" onClick={() => cancelTransfer(t.id)}>
                      取消
                    </button>
                  )}
                  {(t.status === "error" || t.status === "cancelled") && (
                    <button
                      className="transfer-btn"
                      onClick={() => retryTransfer(t.id)}
                      title="优先从上次中断的位置继续；若断点不存在则重新开始"
                    >
                      继续
                    </button>
                  )}
                  {t.status !== "running" && t.status !== "queued" && (
                    <button className="transfer-btn" onClick={() => removeTransfer(t.id)}>
                      移除
                    </button>
                  )}
                </div>
                <div className={`transfer-bar ${t.status}`}>
                  <span style={{ width: `${pct}%` }} />
                </div>
                <div className="transfer-meta">
                  <span>
                    {t.total > 0
                      ? `${formatSize(t.bytes)} / ${formatSize(t.total)}`
                      : formatSize(t.bytes)}
                  </span>
                  <span className="transfer-time">
                    {t.kind === "upload" ? "上传" : "下载"}
                    {t.status === "queued" && t.createdAt
                      ? ` · 加入 ${formatTransferTime(t.createdAt)}`
                      : ""}
                    {t.startedAt ? ` · 开始 ${formatTransferTime(t.startedAt)}` : ""}
                    {t.finishedAt
                      ? ` · ${t.status === "done" ? "完成" : "结束"} ${formatTransferTime(t.finishedAt)}`
                      : ""}
                  </span>
                  {t.status === "error" && t.message && (
                    <span className="transfer-err" title={t.message}>
                      {t.message}
                    </span>
                  )}
                  {t.status === "running" && t.total > 0 && speed > 0 && t.bytes < t.total && (
                    <span>剩余 {formatEta((t.total - t.bytes) / speed)}</span>
                  )}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      )}

      <div className="sftp-foot">
        <span className="sftp-foot-path" title={path}>
          {path}
        </span>
        <span className="sftp-foot-meta">{entries.length} 项 · SSH 加密</span>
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
                await api.sftpMkdir(termId, joinRemote(path, name));
                setAsk(null);
                load(path);
              } else if (ask.kind === "file") {
                const full = joinRemote(path, name);
                await api.sftpCreateFile(termId, full);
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
                const dir = parentOf(ask.entry.path);
                await api.sftpRename(termId, ask.entry.path, joinRemote(dir, name));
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
          scopeLabel="远端文件"
          onConfirm={async () => {
            try {
              await api.sftpRemove(termId, confirm.path);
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

      {uploadConflict && (
        <UploadConflictDialog
          dir={uploadConflict.dir}
          conflicts={uploadConflict.conflicts}
          total={uploadConflict.paths.length}
          onSkip={() => {
            const task = uploadConflict;
            setUploadConflict(null);
            const conflictSet = new Set(task.conflicts);
            const rest = task.paths.filter((p) => !conflictSet.has(baseName(p)));
            for (const p of rest) enqueueUpload(termId, p, task.dir);
            onToast(
              rest.length > 0
                ? `已跳过 ${task.conflicts.length} 项重名项目，加入上传队列 ${rest.length} 项`
                : `已跳过 ${task.conflicts.length} 项重名项目`,
              "info",
            );
          }}
          onOverwrite={() => {
            const task = uploadConflict;
            setUploadConflict(null);
            for (const p of task.paths) enqueueUpload(termId, p, task.dir);
            onToast(
              `已加入上传队列：${task.paths.length} 项（覆盖重名项目）`,
              "info",
            );
          }}
          onClose={() => setUploadConflict(null)}
        />
      )}

      {pasteConflict && (
        <PasteConflictDialog
          name={pasteConflict.clip.name}
          sourceLabel={pasteConflict.clip.mode === "cut" ? "移动" : "复制"}
          targetDir={pasteConflict.targetDir}
          conflictIsDir={pasteConflict.conflict.isDir}
          moving={pasteConflict.clip.mode === "cut"}
          onKeepBoth={() => {
            const task = pasteConflict;
            setPasteConflict(null);
            void performPaste(task.clip, task.targetDir, false);
          }}
          onSkip={() => {
            const name = pasteConflict.clip.name;
            setPasteConflict(null);
            onToast(`已跳过同名项目：${name}`, "info");
          }}
          onOverwrite={() => {
            const task = pasteConflict;
            setPasteConflict(null);
            void performPaste(task.clip, task.targetDir, true);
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
          load={() => api.sftpReadText(termId, editor.path)}
          save={(content) => api.sftpWriteText(termId, editor.path, content)}
          onSaved={() => load(pathRef.current)}
          onToast={onToast}
          onClose={() => setEditor(null)}
        />
      )}

      {propsEntry && (
        <FilePropsDialog
          entry={propsEntry}
          loadSha256={() => api.sftpSha256(termId, propsEntry.path)}
          loadMeta={() => api.sftpStat(termId, propsEntry.path)}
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
          stat={() => api.sftpStat(termId, permsEntry.path)}
          accounts={() => api.sftpAccounts(termId)}
          setPerms={(mode, recursive) =>
            api.sftpSetPerms(termId, permsEntry.path, mode, recursive)
          }
          setOwner={(owner, group, recursive) =>
            api.sftpSetOwner(termId, permsEntry.path, owner, group, recursive)
          }
          onToast={onToast}
          onClose={() => setPermsEntry(null)}
        />
      )}
    </div>
  );
}

export { baseName, parentOf };
