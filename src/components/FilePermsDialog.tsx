import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { AccountLists, FileEntry, FileMeta } from "../types";
import { errText } from "../lib/api";
import { PERM_COLS, PERM_PRESETS, PERM_ROWS, formatMode, formatOctal, parseOctal } from "../lib/perms";
import { permissionChangeRisks, protectedPathReason } from "../lib/fileRisk";
import { Modal } from "./Modal";
import { FileRiskConfirmDialog } from "./FileOpDialogs";
import { IconShield } from "./Icons";

/**
 * 权限与所有者弹窗（本机与 SFTP 共用）：
 * - Unix：rwx 勾选 + 八进制输入 + 常用预设（644 / 755 / 600 / 700 / 777）
 * - 所有者 / 所属组：可输入用户名 / 组名或数字 UID / GID，带候选列表
 * - 目录可勾选递归应用到子目录和文件
 * - Windows 本机仅支持只读属性切换
 */
export function FilePermsDialog({
  entry,
  stat,
  accounts,
  setPerms,
  setOwner: saveOwner,
  onSaved,
  onToast,
  onClose,
}: {
  entry: FileEntry;
  stat: () => Promise<FileMeta>;
  accounts?: () => Promise<AccountLists>;
  setPerms: (mode: number, recursive: boolean) => Promise<void>;
  setOwner: (
    owner: string | null,
    group: string | null,
    recursive: boolean,
  ) => Promise<void>;
  onSaved?: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
}) {
  const [meta, setMeta] = useState<FileMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState(0);
  const [octalText, setOctalText] = useState("0644");
  const [owner, setOwner] = useState("");
  const [group, setGroup] = useState("");
  const [readonly, setReadonly] = useState(false);
  const [recursive, setRecursive] = useState(false);
  const [lists, setLists] = useState<AccountLists | null>(null);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [riskConfirm, setRiskConfirm] = useState<{
    risks: string[];
    changes: string[];
    recursive: boolean;
  } | null>(null);

  const userListId = useId();
  const groupListId = useId();

  const statRef = useRef(stat);
  statRef.current = stat;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  const applyMeta = useCallback((m: FileMeta) => {
    setMeta(m);
    setMode(m.mode & 0o7777);
    setOctalText(formatOctal(m.mode & 0o7777));
    setOwner(m.owner);
    setGroup(m.group);
    setReadonly(!(m.mode & 0o200));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const m = await statRef.current();
      applyMeta(m);
      setRecursive(false);
    } catch (e) {
      setMeta(null);
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [applyMeta]);

  useEffect(() => {
    void load();
  }, [entry.path, load]);

  useEffect(() => {
    let cancelled = false;
    const fn = accountsRef.current;
    if (!fn) return;
    setLists(null);
    setAccountsLoading(true);
    fn()
      .then((a) => {
        if (!cancelled) setLists(a);
      })
      .catch(() => {
        if (!cancelled) setLists(null);
      })
      .finally(() => {
        if (!cancelled) setAccountsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entry.path]);

  const octalParsed = parseOctal(octalText);
  const octalValid = octalParsed !== null;
  const modeDirty = meta
    ? meta.unix
      ? mode !== (meta.mode & 0o7777)
      : readonly !== !(meta.mode & 0o200)
    : false;
  const ownerDirty = meta && meta.unix ? owner.trim() !== meta.owner : false;
  const groupDirty = meta && meta.unix ? group.trim() !== meta.group : false;
  const dirty = modeDirty || ownerDirty || groupDirty;

  function toggleBit(bit: number) {
    const next = mode & bit ? mode & ~bit : mode | bit;
    const masked = next & 0o7777;
    setMode(masked);
    setOctalText(formatOctal(masked));
  }

  function pickPreset(preset: number) {
    setMode(preset);
    setOctalText(formatOctal(preset));
  }

  function resolvedId(text: string, kind: "user" | "group"): number | null {
    const t = text.trim();
    if (!t) return null;
    if (/^\d+$/.test(t)) return Number(t);
    if (!lists) return null;
    const list = kind === "user" ? lists.users : lists.groups;
    return list.find((a) => a.name === t)?.id ?? null;
  }

  const ownerUid = resolvedId(owner, "user");
  const groupGid = resolvedId(group, "group");

  async function executeApply() {
    if (!meta || busy) return;
    setBusy(true);
    setError(null);
    const rec = meta.isDir && recursive;
    try {
      if (modeDirty) {
        const nextMode = meta.unix ? mode : readonly ? 0o444 : 0o666;
        await setPerms(nextMode, rec);
      }
      if (ownerDirty || groupDirty) {
        await saveOwner(
          ownerDirty ? owner.trim() : null,
          groupDirty ? group.trim() : null,
          rec,
        );
      }
      const changed: string[] = [];
      if (modeDirty) changed.push("权限");
      if (ownerDirty || groupDirty) changed.push("所有者");
      onToast(`已更新${changed.join("与")}${rec ? "（递归）" : ""}`, "ok");
      onSaved?.();
      onClose();
    } catch (e) {
      const msg = errText(e);
      setError(msg);
      onToast(`修改失败：${msg}`, "error");
      // 多项修改中可能已有部分生效，重新读取当前状态
      try {
        applyMeta(await statRef.current());
      } catch {
        /* ignore */
      }
    } finally {
      setBusy(false);
    }
  }

  function requestApply() {
    if (!meta || busy || !dirty) return;
    if (meta.unix) {
      if (!octalValid) {
        setError("八进制权限格式不正确（示例：644、755 或 0755）");
        return;
      }
      if (ownerDirty && !owner.trim()) {
        setError("所有者不能为空");
        return;
      }
      if (groupDirty && !group.trim()) {
        setError("所属组不能为空");
        return;
      }
    }
    const rec = meta.isDir && recursive;
    const nextMode = meta.unix ? mode : readonly ? 0o444 : 0o666;
    const nextOwner = ownerDirty ? owner.trim() : null;
    const nextGroup = groupDirty ? group.trim() : null;
    const risks = permissionChangeRisks({
      path: entry.path,
      isDir: meta.isDir,
      unix: meta.unix,
      modeDirty,
      ownerDirty,
      groupDirty,
      recursive: rec,
      nextMode,
      nextOwner,
      nextGroup,
    });
    if (risks.length > 0) {
      const changes: string[] = [];
      if (modeDirty) {
        changes.push(
          meta.unix
            ? `权限：${formatOctal(meta.mode & 0o7777)} → ${formatOctal(nextMode)}`
            : `只读属性：${readonly ? "设为只读" : "设为可读写"}`,
        );
      }
      if (ownerDirty) {
        changes.push(`所有者：${meta.owner || "—"} → ${nextOwner}`);
      }
      if (groupDirty) {
        changes.push(`所属组：${meta.group || "—"} → ${nextGroup}`);
      }
      if (rec) changes.push("范围：递归应用到文件夹内所有内容");
      setRiskConfirm({ risks, changes, recursive: rec });
      return;
    }
    void executeApply();
  }

  const accountsHint = accounts
    ? accountsLoading
      ? "正在读取用户 / 组候选列表…"
      : lists && (lists.users.length > 0 || lists.groups.length > 0)
        ? `候选账号：${lists.users.length} 个用户 · ${lists.groups.length} 个组（输入框可搜索，也可直接填写名称或数字 ID）`
        : "未读取到账号候选列表，可直接填写用户名 / 组名或数字 UID / GID"
    : "";

  if (riskConfirm && meta) {
    const protectedReason = protectedPathReason(entry.path);
    return (
      <FileRiskConfirmDialog
        title="确认权限 / 所有者修改"
        subtitle={entry.name}
        risks={riskConfirm.risks}
        confirmLabel={riskConfirm.recursive ? "仍然递归应用" : "仍然应用"}
        onClose={() => setRiskConfirm(null)}
        onConfirm={() => {
          setRiskConfirm(null);
          void executeApply();
        }}
      >
        <div className="file-op-target">
          <IconShield size={15} />
          <span className={`file-op-badge ${protectedReason ? "high" : ""}`}>
            {protectedReason ? "敏感路径" : "目标路径"}
          </span>
          <code title={entry.path}>{entry.path}</code>
        </div>
        <div className="perm-risk-changes">
          {riskConfirm.changes.map((item) => (
            <div key={item} className="perm-risk-change">
              {item}
            </div>
          ))}
        </div>
      </FileRiskConfirmDialog>
    );
  }

  return (
    <Modal
      wide
      title="权限与所有者"
      subtitle={entry.name}
      icon={<IconShield size={16} />}
      onClose={onClose}
      footer={
        meta ? (
          <>
            <button className="btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button
              className="btn primary"
              onClick={requestApply}
              disabled={busy || !dirty || (meta.unix && !octalValid)}
            >
              {busy ? "正在应用…" : meta.isDir && recursive ? "递归应用" : "应用"}
            </button>
          </>
        ) : (
          <button className="btn" onClick={onClose}>
            取消
          </button>
        )
      }
    >
      {loading && (
        <div className="perm-state">
          <span className="spinner" />
          <span>正在读取权限信息…</span>
        </div>
      )}

      {!loading && !meta && (
        <div className="perm-state error">
          <span>{error || "读取权限信息失败"}</span>
          <button className="btn sm" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}

      {!loading && meta && (
        <>
          {error && (
            <div className="error-box" style={{ marginBottom: 12 }}>
              {error}
            </div>
          )}

          <div className="perm-summary">
            {meta.unix ? (
              <>
                <div className="perm-summary-main">
                  <span className="mono perm-mode">
                    {formatMode(mode, meta.isDir, meta.isLink)}
                  </span>
                  <span className="mono perm-octal-badge">{formatOctal(mode)}</span>
                </div>
                <div className="perm-summary-sub">
                  所有者 {meta.owner || "—"}
                  {meta.uid != null ? `（UID ${meta.uid}）` : ""} · 所属组{" "}
                  {meta.group || "—"}
                  {meta.gid != null ? `（GID ${meta.gid}）` : ""}
                </div>
              </>
            ) : (
              <div className="perm-summary-main">
                <span className="perm-octal-badge">{readonly ? "只读" : "可读写"}</span>
                <span className="perm-summary-sub">
                  Windows 本机文件仅支持设置只读属性
                </span>
              </div>
            )}
          </div>

          {meta.unix ? (
            <>
              <div className="perm-section-title">权限</div>
              <div className="perm-grid">
                <div className="perm-grid-head">
                  <span />
                  {PERM_COLS.map((c) => (
                    <span key={c} className="perm-col-label">
                      {c}
                    </span>
                  ))}
                </div>
                {PERM_ROWS.map((row) => (
                  <div key={row.key} className="perm-grid-row">
                    <span className="perm-row-label">{row.label}</span>
                    {row.bits.map((bit, i) => (
                      <label
                        key={bit}
                        className="perm-cell"
                        title={`${row.label} ${PERM_COLS[i]}`}
                      >
                        <input
                          type="checkbox"
                          aria-label={`${row.label} ${PERM_COLS[i]}`}
                          checked={(mode & bit) !== 0}
                          disabled={busy}
                          onChange={() => toggleBit(bit)}
                        />
                      </label>
                    ))}
                  </div>
                ))}
              </div>

              <div className="perm-octal-row">
                <label className="perm-octal-label" htmlFor={`${userListId}-octal`}>
                  八进制
                </label>
                <input
                  id={`${userListId}-octal`}
                  className={`mono perm-octal-input ${octalValid ? "" : "invalid"}`}
                  value={octalText}
                  spellCheck={false}
                  inputMode="numeric"
                  maxLength={4}
                  disabled={busy}
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    setOctalText(v);
                    const parsed = parseOctal(v);
                    if (parsed !== null) setMode(parsed);
                  }}
                />
                <div className="perm-presets">
                  {PERM_PRESETS.map((p) => (
                    <button
                      key={p.mode}
                      type="button"
                      className={`perm-preset ${(mode & 0o7777) === p.mode ? "on" : ""}`}
                      title={p.hint}
                      disabled={busy}
                      onClick={() => pickPreset(p.mode)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="hint">
                常用：644 普通文件 · 755 可执行文件或目录 · 600 仅所有者读写 · 700 仅所有者访问
              </div>

              <div className="perm-section-title" style={{ marginTop: 14 }}>
                所有者与所属组
              </div>
              <div className="field-row">
                <div className="field">
                  <label>所有者（用户）</label>
                  <input
                    value={owner}
                    list={userListId}
                    spellCheck={false}
                    placeholder="用户名或 UID，例如 deploy / 1000"
                    disabled={busy}
                    onChange={(e) => setOwner(e.target.value)}
                  />
                  <div className="perm-id-hint">
                    {ownerUid !== null ? `UID ${ownerUid}` : "输入用户名或数字 UID"}
                  </div>
                </div>
                <div className="field">
                  <label>所属组</label>
                  <input
                    value={group}
                    list={groupListId}
                    spellCheck={false}
                    placeholder="组名或 GID，例如 deploy / 1000"
                    disabled={busy}
                    onChange={(e) => setGroup(e.target.value)}
                  />
                  <div className="perm-id-hint">
                    {groupGid !== null ? `GID ${groupGid}` : "输入组名或数字 GID"}
                  </div>
                </div>
              </div>
              <datalist id={userListId}>
                {lists?.users.map((a) => (
                  <option key={a.name} value={a.name} label={`${a.name} (${a.id})`} />
                ))}
              </datalist>
              <datalist id={groupListId}>
                {lists?.groups.map((a) => (
                  <option key={a.name} value={a.name} label={`${a.name} (${a.id})`} />
                ))}
              </datalist>
              {accountsHint && <div className="hint">{accountsHint}</div>}
              <div className="hint">
                修改所有者 / 所属组通常需要 root 权限；只修改其中一项时会保留另一项的当前值。
              </div>
            </>
          ) : (
            <>
              <label className="perm-recursive">
                <input
                  type="checkbox"
                  checked={readonly}
                  disabled={busy}
                  onChange={(e) => setReadonly(e.target.checked)}
                />
                <span>
                  只读
                  <span className="hint">
                    勾选后文件不可写入；取消勾选恢复可读写。Windows 不支持 Unix 权限位与所有者设置。
                  </span>
                </span>
              </label>
            </>
          )}

          {meta.isDir && (
            <label className="perm-recursive">
              <input
                type="checkbox"
                checked={recursive}
                disabled={busy}
                onChange={(e) => setRecursive(e.target.checked)}
              />
              <span>
                递归应用到文件夹内的所有内容
                <span className="hint">
                  将同时修改子目录和文件的{meta.unix ? "权限 / 所有者" : "只读属性"}
                  ，不跟随符号链接。
                </span>
              </span>
            </label>
          )}
        </>
      )}
    </Modal>
  );
}
