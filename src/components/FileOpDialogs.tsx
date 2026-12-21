import { useEffect, useState, type ReactNode } from "react";
import type { FileEntry } from "../types";
import { deleteRisk } from "../lib/fileRisk";
import { Modal } from "./Modal";
import { IconAlertTriangle, IconFile, IconFolder, IconLink } from "./Icons";

function riskIcon() {
  return (
    <span className="risk-head-icon">
      <IconAlertTriangle size={17} />
    </span>
  );
}

/** 删除确认：展示路径类型、递归 / 符号链接 / 敏感路径等风险，并要求对敏感路径额外勾选。 */
export function DeleteConfirmDialog({
  entry,
  scopeLabel,
  onConfirm,
  onClose,
}: {
  entry: FileEntry;
  scopeLabel?: string;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const risk = deleteRisk(entry);
  const [ack, setAck] = useState(!risk.sensitive);
  const [busy, setBusy] = useState(false);
  const typeLabel = entry.isLink ? "符号链接" : entry.isDir ? "文件夹" : "文件";

  async function handleConfirm() {
    if (busy || (risk.sensitive && !ack)) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="删除确认"
      subtitle={scopeLabel ? `${scopeLabel} · 删除后无法撤销` : "删除后无法撤销"}
      icon={riskIcon()}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={busy || (risk.sensitive && !ack)}
            onClick={() => void handleConfirm()}
          >
            {busy ? "正在删除…" : "确认删除"}
          </button>
        </>
      }
    >
      <div className="file-op-dialog">
        <div className="file-op-target">
          {entry.isLink ? (
            <IconLink size={15} />
          ) : entry.isDir ? (
            <IconFolder size={15} />
          ) : (
            <IconFile size={15} />
          )}
          <span className={`file-op-badge ${risk.severity}`}>{typeLabel}</span>
          <code title={entry.path}>{entry.path}</code>
        </div>
        <div className={`file-op-warning ${risk.severity}`}>
          <div className="file-op-warning-title">
            <IconAlertTriangle size={14} />
            <span>请确认要删除的内容</span>
          </div>
          <ul className="file-op-reasons">
            {risk.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
        {risk.sensitive && (
          <label className="risk-ack">
            <input
              type="checkbox"
              checked={ack}
              disabled={busy}
              onChange={(e) => setAck(e.target.checked)}
            />
            <span>
              我已知晓该路径位于敏感位置，误删可能影响系统或重要数据，仍然确认删除。
            </span>
          </label>
        )}
      </div>
    </Modal>
  );
}

/** 解压到非空目录前的选择：推荐解压到独立文件夹，或仍然解压到当前目录。 */
export function ExtractChoiceDialog({
  entry,
  targetDir,
  existingCount,
  onExtractNew,
  onExtractHere,
  onClose,
}: {
  entry: FileEntry;
  targetDir: string;
  existingCount: number;
  onExtractNew: () => void;
  onExtractHere: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      wide
      title="解压位置确认"
      subtitle="当前目录非空，请选择解压方式"
      icon={riskIcon()}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" onClick={onExtractNew}>
            解压到新建文件夹（推荐）
          </button>
          <button type="button" className="btn danger" onClick={onExtractHere}>
            仍然解压到当前目录
          </button>
        </>
      }
    >
      <div className="file-op-dialog">
        <div className="file-op-target">
          <IconFile size={15} />
          <span className="file-op-badge">压缩包</span>
          <code title={entry.path}>{entry.name}</code>
        </div>
        <div className="file-op-warning high">
          <div className="file-op-warning-title">
            <IconAlertTriangle size={14} />
            <span>当前目录已有 {existingCount} 项内容</span>
          </div>
          <div className="file-op-text">
            直接解压到当前目录可能覆盖同名文件，解压出的内容也会与现有文件混在一起，后续难以清理。
            解压到新建文件夹会使用不与现有名称冲突的独立目录。
          </div>
          <div className="file-op-path-note">
            当前目录：<code>{targetDir}</code>
          </div>
        </div>
      </div>
    </Modal>
  );
}

/** 同面板粘贴 / 跨面板下载时的同名冲突选择。 */
export function PasteConflictDialog({
  name,
  sourceLabel,
  targetDir,
  conflictIsDir,
  moving,
  actionLabel,
  onKeepBoth,
  onSkip,
  onOverwrite,
  onClose,
}: {
  name: string;
  sourceLabel: string;
  targetDir: string;
  conflictIsDir?: boolean;
  moving?: boolean;
  actionLabel?: string;
  onKeepBoth: () => void;
  onSkip: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}) {
  const action = actionLabel ?? (moving ? "移动" : "粘贴");
  return (
    <Modal
      wide
      title="同名项目处理"
      subtitle="目标目录中已存在同名项目"
      icon={riskIcon()}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn" onClick={onSkip}>
            跳过
          </button>
          <button type="button" className="btn primary" onClick={onKeepBoth}>
            保留两者（自动编号）
          </button>
          <button type="button" className="btn danger" onClick={onOverwrite}>
            覆盖目标
          </button>
        </>
      }
    >
      <div className="file-op-dialog">
        <div className="file-op-target">
          {conflictIsDir ? <IconFolder size={15} /> : <IconFile size={15} />}
          <span className="file-op-badge">{conflictIsDir ? "同名文件夹" : "同名文件"}</span>
          <code>{name}</code>
        </div>
        <div className="file-op-text">
          {sourceLabel} 的目标目录 <code>{targetDir}</code> 中已存在同名项目。
          选择「保留两者」会自动生成编号名称，不覆盖现有内容；选择「跳过」不做任何修改。
        </div>
        <div className="file-op-warning high">
          <div className="file-op-warning-title">
            <IconAlertTriangle size={14} />
            <span>覆盖目标的风险</span>
          </div>
          <div className="file-op-text">
            选择「覆盖目标」会先永久删除目标目录中已有的同名项目，再继续{action}；
            若该项目是文件夹，其中的全部内容也会被删除且无法恢复。
          </div>
        </div>
      </div>
    </Modal>
  );
}

/** 上传前发现远端同名项目时的选择：跳过重名项或覆盖上传。 */
export function UploadConflictDialog({
  dir,
  conflicts,
  total,
  onSkip,
  onOverwrite,
  onClose,
}: {
  dir: string;
  conflicts: string[];
  total: number;
  onSkip: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}) {
  const rest = Math.max(0, total - conflicts.length);
  const shown = conflicts.slice(0, 14);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div
      className="file-op-inline-mask"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="file-op-inline"
        role="dialog"
        aria-modal="true"
        aria-label="上传重名确认"
      >
        <div className="file-op-inline-head">
          <span className="risk-head-icon">
            <IconAlertTriangle size={16} />
          </span>
          <div className="file-op-inline-head-text">
            <strong>上传重名确认</strong>
            <span>远端目录已有 {conflicts.length} 项同名项目</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title="关闭（Esc）"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>
        <div className="file-op-inline-body">
          <div className="file-op-dialog">
            <div className="file-op-target">
              <IconFolder size={15} />
              <span className="file-op-badge high">目标目录</span>
              <code title={dir}>{dir}</code>
            </div>
            <div className="file-op-warning high">
              <div className="file-op-warning-title">
                <IconAlertTriangle size={14} />
                <span>以下项目在远端已存在</span>
              </div>
              <div className="file-op-chip-list">
                {shown.map((name) => (
                  <code key={name}>{name}</code>
                ))}
                {conflicts.length > shown.length && (
                  <span className="file-op-more">等共 {conflicts.length} 项</span>
                )}
              </div>
              <div className="file-op-text">
                覆盖上传会替换远端同名文件；若远端同名项目是文件夹，会与已有目录合并或覆盖其中的同名文件，
                无法自动恢复原内容。若想保留远端已有文件，请选择跳过或取消。
              </div>
            </div>
            <div className="file-op-path-note">
              本次共选择 {total} 项{rest > 0 ? `，其中 ${rest} 项不重名` : "，全部重名"}。
            </div>
          </div>
        </div>
        <div className="file-op-inline-foot">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn"
            disabled={rest === 0}
            title={rest === 0 ? "本次待上传项全部重名，没有可单独上传的项目" : `跳过重名项，只上传其余 ${rest} 项`}
            onClick={onSkip}
          >
            {rest === 0 ? "跳过重名（无其他项）" : `跳过重名（仅上传 ${rest} 项）`}
          </button>
          <button type="button" className="btn danger" onClick={onOverwrite}>
            覆盖上传（{total} 项）
          </button>
        </div>
      </div>
    </div>
  );
}

/** 通用风险确认：用于权限修改等需要在提交前额外确认的文件操作。 */
export function FileRiskConfirmDialog({
  title,
  subtitle,
  risks,
  confirmLabel,
  children,
  onConfirm,
  onClose,
}: {
  title: string;
  subtitle?: string;
  risks: string[];
  confirmLabel?: string;
  children?: ReactNode;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      wide
      title={title}
      subtitle={subtitle}
      icon={riskIcon()}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            返回修改
          </button>
          <button type="button" className="btn danger" onClick={onConfirm}>
            {confirmLabel ?? "仍然应用"}
          </button>
        </>
      }
    >
      <div className="file-op-dialog">
        {children}
        <div className="file-op-warning high">
          <div className="file-op-warning-title">
            <IconAlertTriangle size={14} />
            <span>该操作存在以下风险</span>
          </div>
          <ul className="file-op-reasons">
            {risks.map((risk) => (
              <li key={risk}>{risk}</li>
            ))}
          </ul>
          <div className="file-op-text">
            请再次核对路径与修改内容；权限错误可能导致服务无法运行或带来安全风险。
          </div>
        </div>
      </div>
    </Modal>
  );
}
