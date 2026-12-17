import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { FileEntry, FileMeta } from "../types";
import { errText } from "../lib/api";
import { formatSize, formatTime } from "../lib/format";
import { formatMode, formatOctal } from "../lib/perms";
import { Modal } from "./Modal";
import { copyToClipboard } from "./ContextMenu";
import { IconCopy, IconInfo } from "./Icons";

function PropRow({
  label,
  children,
  copy,
  onToast,
}: {
  label: string;
  children: ReactNode;
  copy?: string;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  return (
    <div className="prop-row">
      <span className="prop-label">{label}</span>
      <div className="prop-value">{children}</div>
      {copy !== undefined && (
        <button
          className="icon-btn prop-copy"
          title="复制"
          onClick={() => copyToClipboard(copy, onToast)}
        >
          <IconCopy size={12} />
        </button>
      )}
    </div>
  );
}

/**
 * 文件属性弹窗：展示名称 / 位置 / 类型 / 大小 / 修改时间，
 * 文件会自动流式计算 SHA-256 并支持一键复制。
 */
export function FilePropsDialog({
  entry,
  loadSha256,
  loadMeta,
  onEditPerms,
  onToast,
  onClose,
}: {
  entry: FileEntry;
  loadSha256: () => Promise<string>;
  loadMeta?: () => Promise<FileMeta>;
  onEditPerms?: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
}) {
  const [hash, setHash] = useState<string | null>(null);
  const [hashing, setHashing] = useState(false);
  const [hashError, setHashError] = useState<string | null>(null);
  const shaRef = useRef(loadSha256);
  shaRef.current = loadSha256;
  const [meta, setMeta] = useState<FileMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const metaRef = useRef(loadMeta);
  metaRef.current = loadMeta;

  useEffect(() => {
    let cancelled = false;
    const fn = metaRef.current;
    if (!fn) return;
    setMeta(null);
    setMetaError(null);
    fn()
      .then((m) => {
        if (!cancelled) setMeta(m);
      })
      .catch((e) => {
        if (!cancelled) setMetaError(errText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [entry.path]);

  const compute = useCallback(async () => {
    setHashing(true);
    setHashError(null);
    setHash(null);
    try {
      setHash(await shaRef.current());
    } catch (e) {
      setHashError(errText(e));
    } finally {
      setHashing(false);
    }
  }, []);

  useEffect(() => {
    if (!entry.isDir) void compute();
  }, [entry.path, entry.isDir, compute]);

  const typeLabel = entry.isDir
    ? entry.isLink
      ? "符号链接（文件夹）"
      : "文件夹"
    : entry.isLink
      ? "符号链接（文件）"
      : "文件";

  return (
    <Modal
      wide
      title="属性"
      subtitle={entry.name}
      icon={<IconInfo size={16} />}
      onClose={onClose}
      footer={
        <>
          {onEditPerms && (
            <button className="btn" onClick={onEditPerms}>
              修改权限…
            </button>
          )}
          <button
            className="btn"
            onClick={() => copyToClipboard(entry.path, onToast)}
          >
            复制路径
          </button>
          <button className="btn primary" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      <div className="prop-list">
        <PropRow label="名称" copy={entry.name} onToast={onToast}>
          <span title={entry.name}>{entry.name}</span>
        </PropRow>
        <PropRow label="完整路径" copy={entry.path} onToast={onToast}>
          <span className="mono prop-path" title={entry.path}>
            {entry.path}
          </span>
        </PropRow>
        <PropRow label="类型" onToast={onToast}>
          <span>{typeLabel}</span>
        </PropRow>
        {!entry.isDir && (
          <PropRow label="大小" onToast={onToast}>
            <span>
              {formatSize(entry.size)}
              <span className="prop-dim"> · {entry.size.toLocaleString()} 字节</span>
            </span>
          </PropRow>
        )}
        <PropRow label="修改时间" onToast={onToast}>
          <span>{formatTime(entry.modified)}</span>
        </PropRow>
        <PropRow label="权限" onToast={onToast}>
          {metaError ? (
            <span className="prop-dim">读取失败：{metaError}</span>
          ) : !meta ? (
            <span className="prop-dim">读取中…</span>
          ) : meta.unix ? (
            <span>
              <span className="mono">
                {formatMode(meta.mode & 0o7777, meta.isDir, meta.isLink)}
              </span>
              <span className="prop-dim"> · {formatOctal(meta.mode)}</span>
            </span>
          ) : (
            <span>{meta.mode & 0o200 ? "可读写" : "只读"}</span>
          )}
        </PropRow>
        {meta?.unix && (
          <PropRow label="所有者" onToast={onToast}>
            <span>
              {meta.owner || "—"}
              {meta.uid != null && (
                <span className="prop-dim">（UID {meta.uid}）</span>
              )}
              <span className="prop-dim"> : </span>
              {meta.group || "—"}
              {meta.gid != null && (
                <span className="prop-dim">（GID {meta.gid}）</span>
              )}
            </span>
          </PropRow>
        )}
        {!entry.isDir && (
          <PropRow
            label="SHA-256"
            copy={hash || undefined}
            onToast={onToast}
          >
            {hashing ? (
              <span className="prop-dim prop-hash-wait">
                <span className="spinner" /> 正在计算校验值…
              </span>
            ) : hashError ? (
              <span className="prop-hash-error">
                {hashError}
                <button className="link-btn" onClick={() => void compute()}>
                  重试
                </button>
              </span>
            ) : (
              <span className="mono prop-hash">{hash}</span>
            )}
          </PropRow>
        )}
      </div>
      {!entry.isDir && (
        <div className="hint" style={{ marginTop: 10 }}>
          SHA-256 由本机流式计算，不会上传或修改文件内容。
        </div>
      )}
    </Modal>
  );
}
