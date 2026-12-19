import { useEffect, useMemo, useState, type CSSProperties, type DragEvent } from "react";
import type { Session } from "../types";
import { sessionSubtitle } from "../lib/format";
import { copyToClipboard, openContextMenu } from "./ContextMenu";
import {
  IconChevron,
  IconCopy,
  IconDownload,
  IconEdit,
  IconFolder,
  IconInfo,
  IconPlus,
  IconSearch,
  IconServer,
  IconSettings,
  IconShield,
  IconTerminal,
  IconTrash,
  IconUpload,
} from "./Icons";

const COLLAPSED_GROUPS_KEY = "acshell.sidebar.collapsedGroups";

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_GROUPS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === "string"));
  } catch {
    return new Set();
  }
}

function groupKeyOf(s: Session): string {
  return s.kind === "local" ? "本机" : s.group.trim() || "未分组";
}

function canDropInto(dragged: Session, targetGroup: string): boolean {
  if (targetGroup === "本机") return dragged.kind === "local";
  return dragged.kind !== "local";
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const COLLAPSE_SHORTCUT = IS_MAC ? "⌘B" : "Ctrl+Shift+B";

export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 1024 1024" aria-hidden>
      <defs>
        <linearGradient id="brandGrad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1024">
          <stop offset="0%" stopColor="#5ef0c8" />
          <stop offset="100%" stopColor="#18aa8c" />
        </linearGradient>
      </defs>
      <rect width="1024" height="1024" rx="210" fill="#0c1118" />
      <rect
        x="34"
        y="34"
        width="956"
        height="956"
        rx="184"
        fill="none"
        stroke="#3cdcb2"
        strokeOpacity="0.35"
        strokeWidth="8"
      />
      <path
        d="M356 340 L556 512 L356 684"
        fill="none"
        stroke="url(#brandGrad)"
        strokeWidth="52"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M624 700 H772"
        fill="none"
        stroke="url(#brandGrad)"
        strokeWidth="52"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Sidebar({
  sessions,
  activeSessionId,
  onOpen,
  onNew,
  onEdit,
  onDelete,
  onDuplicate,
  onArrange,
  onImport,
  onImportSessions,
  onExportSessions,
  onKnownHosts,
  onAbout,
  onSettings,
  onToast,
  onCollapse,
  onShowFiles,
  filesAvailable,
  showFilesSwitch = true,
  fontScale = 1,
}: {
  sessions: Session[];
  activeSessionId: string | null;
  onOpen: (s: Session) => void;
  onNew: () => void;
  onEdit: (s: Session) => void;
  onDelete: (s: Session) => void;
  onDuplicate: (s: Session) => void;
  onArrange: (ordered: Session[], changed: Session[]) => void;
  onImport: () => void;
  onImportSessions: () => void;
  onExportSessions: () => void;
  onKnownHosts: () => void;
  onAbout: () => void;
  onSettings: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onCollapse: () => void;
  onShowFiles?: () => void;
  filesAvailable?: boolean;
  showFilesSwitch?: boolean;
  fontScale?: number;
}) {
  const [query, setQuery] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [groupTarget, setGroupTarget] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsedGroups);
  const searching = query.trim().length > 0;

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...collapsedGroups]));
    } catch {
      // 忽略禁用本地存储的情况
    }
  }, [collapsedGroups]);

  function toggleGroup(group: string) {
    if (searching) return;
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }

  function expandGroup(group: string) {
    setCollapsedGroups((prev) => {
      if (!prev.has(group)) return prev;
      const next = new Set(prev);
      next.delete(group);
      return next;
    });
  }

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = sessions.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.user.toLowerCase().includes(q) ||
        s.group.toLowerCase().includes(q),
    );
    const map = new Map<string, Session[]>();
    for (const s of filtered) {
      const key = groupKeyOf(s);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(s);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const d = (a.order || 0) - (b.order || 0);
        if (d !== 0) return d;
        return a.name.localeCompare(b.name, "zh-CN");
      });
    }
    const groupOrder = (list: Session[]): number => {
      const vals = list.map((s) => s.order || 0).filter((v) => v > 0);
      return vals.length ? Math.min(...vals) : Number.POSITIVE_INFINITY;
    };
    return [...map.entries()].sort(([a, la], [b, lb]) => {
      if (a === "本机") return -1;
      if (b === "本机") return 1;
      const ao = groupOrder(la);
      const bo = groupOrder(lb);
      if (ao !== bo) return ao - bo;
      return a.localeCompare(b, "zh-CN");
    });
  }, [sessions, query]);

  const allCollapsed =
    groups.length > 0 && groups.every(([group]) => collapsedGroups.has(group));

  function toggleAllGroups() {
    if (searching || groups.length === 0) return;
    if (allCollapsed) {
      setCollapsedGroups(new Set());
    } else {
      setCollapsedGroups(new Set(groups.map(([group]) => group)));
    }
  }

  function clearDrag() {
    setDragId(null);
    setDropTarget(null);
    setGroupTarget(null);
  }

  /** 把 dragged 放到 targetGroup 内（beforeTarget 之前/之后；为空则放到该组末尾）。 */
  function applyDrop(
    dragged: Session,
    targetGroup: string,
    beforeTarget?: Session,
    pos: "before" | "after" = "before",
  ) {
    if (!canDropInto(dragged, targetGroup)) return;
    const flat = groups.flatMap(([g, list]) => list.map((s) => ({ s, g })));
    if (!flat.some(({ s }) => s.id === dragged.id)) return;
    const rest = flat.filter(({ s }) => s.id !== dragged.id);
    const nextGroup =
      dragged.kind === "local" ? dragged.group : targetGroup === "未分组" ? "" : targetGroup;
    const moved: Session =
      nextGroup === dragged.group ? dragged : { ...dragged, group: nextGroup };
    const changed: Session[] = nextGroup === dragged.group ? [] : [moved];
    let ordered: Session[];
    if (beforeTarget) {
      const idx = rest.findIndex(({ s }) => s.id === beforeTarget.id);
      if (idx < 0) return;
      const at = pos === "before" ? idx : idx + 1;
      ordered = [
        ...rest.slice(0, at).map((x) => x.s),
        moved,
        ...rest.slice(at).map((x) => x.s),
      ];
    } else {
      let at = rest.length;
      for (let i = rest.length - 1; i >= 0; i--) {
        if (rest[i].g === targetGroup) {
          at = i + 1;
          break;
        }
      }
      ordered = [
        ...rest.slice(0, at).map((x) => x.s),
        moved,
        ...rest.slice(at).map((x) => x.s),
      ];
    }
    const unchanged = ordered.every((s, i) => {
      const prev = flat[i]?.s;
      return prev && prev.id === s.id;
    });
    if (unchanged && changed.length === 0) return;
    onArrange(ordered, changed);
  }

  function startDrag(ev: DragEvent, s: Session) {
    if (searching) {
      ev.preventDefault();
      return;
    }
    setDragId(s.id);
    ev.dataTransfer.effectAllowed = "move";
    ev.dataTransfer.setData("text/plain", s.id);
  }

  function overSession(ev: DragEvent, s: Session) {
    if (!dragId || dragId === s.id) return;
    const dragged = sessions.find((x) => x.id === dragId);
    if (!dragged || !canDropInto(dragged, groupKeyOf(s))) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "move";
    const r = ev.currentTarget.getBoundingClientRect();
    const pos: "before" | "after" = ev.clientY < r.top + r.height / 2 ? "before" : "after";
    if (dropTarget?.id !== s.id || dropTarget.pos !== pos) setDropTarget({ id: s.id, pos });
    if (groupTarget) setGroupTarget(null);
  }

  function dropOnSession(ev: DragEvent, s: Session) {
    ev.preventDefault();
    ev.stopPropagation();
    const dragged = dragId ? sessions.find((x) => x.id === dragId) : null;
    if (!dragged || dragged.id === s.id) {
      clearDrag();
      return;
    }
    const pos =
      dropTarget?.id === s.id
        ? dropTarget.pos
        : (() => {
            const r = ev.currentTarget.getBoundingClientRect();
            return ev.clientY < r.top + r.height / 2 ? "before" : "after";
          })();
    applyDrop(dragged, groupKeyOf(s), s, pos as "before" | "after");
    clearDrag();
  }

  function overGroup(ev: DragEvent, group: string) {
    if (!dragId) return;
    const dragged = sessions.find((x) => x.id === dragId);
    if (!dragged || !canDropInto(dragged, group)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "move";
    if (groupTarget !== group) setGroupTarget(group);
    if (dropTarget) setDropTarget(null);
  }

  function dropOnGroup(ev: DragEvent, group: string) {
    ev.preventDefault();
    const dragged = dragId ? sessions.find((x) => x.id === dragId) : null;
    if (dragged) {
      applyDrop(dragged, group, undefined);
      expandGroup(group);
    }
    clearDrag();
  }

  return (
    <aside
      className="sidebar"
      data-zoom-region="sidebar"
      style={{ "--ui-scale": fontScale } as CSSProperties}
    >
      <div className="brand">
        <BrandMark />
        <div className="brand-text">
          <div className="brand-title">AcShell</div>
          <div className="brand-sub">艾壳终端</div>
        </div>
        <button
          type="button"
          className="brand-collapse"
          onClick={onCollapse}
          title={`收起侧边栏（${COLLAPSE_SHORTCUT}）`}
          aria-label="收起侧边栏"
        >
          <IconChevron size={14} />
        </button>
        {onShowFiles && showFilesSwitch && (
          <button
            type="button"
            className="brand-action brand-switch"
            onClick={onShowFiles}
            disabled={!filesAvailable}
            title={filesAvailable ? "切换到文件管理" : "当前标签不支持文件管理"}
            aria-label="切换到文件管理"
          >
            <IconFolder size={14} />
          </button>
        )}
      </div>

      <div className="side-actions">
        <button className="btn primary block" onClick={onNew}>
          <IconPlus size={14} /> 新建连接
        </button>
        <button
          className="btn side-more"
          title="导入 / 导出会话"
          onClick={(ev) => {
            const r = ev.currentTarget.getBoundingClientRect();
            openContextMenu(
              { clientX: r.left, clientY: r.bottom + 4 },
              [
                {
                  label: "导入会话（JSON）…",
                  icon: <IconUpload size={13} />,
                  onSelect: onImportSessions,
                },
                {
                  label: "导出全部会话…",
                  icon: <IconDownload size={13} />,
                  disabled: sessions.length === 0,
                  onSelect: onExportSessions,
                },
                { separator: true },
                {
                  label: "导入 ~/.ssh/config",
                  icon: <IconFolder size={13} />,
                  onSelect: onImport,
                },
              ],
              { title: "会话导入 / 导出", note: "密码与密钥不会写入导出文件" },
            );
          }}
        >
          ⋯
        </button>
      </div>

      <div className="search">
        <IconSearch size={13} />
        <input
          placeholder="搜索名称 / 主机 / 分组"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="groups-bar">
        <span className="groups-bar-title">服务器分组</span>
        <button
          type="button"
          className="groups-bar-toggle"
          onClick={toggleAllGroups}
          disabled={searching || groups.length === 0}
          title={
            searching
              ? "搜索时自动展开匹配分组"
              : allCollapsed
                ? "展开全部分组"
                : "收起全部分组"
          }
        >
          {searching ? "搜索自动展开" : allCollapsed ? "展开全部" : "收起全部"}
        </button>
      </div>

      <div className="session-list">
        {groups.length === 0 && (
          <div style={{ padding: "26px 12px", color: "var(--muted)", fontSize: 12, textAlign: "center", lineHeight: 1.9 }}>
            还没有连接
            <br />
            点击上方「新建连接」开始
          </div>
        )}
        {groups.map(([group, list], groupIndex) => {
          const collapsed = !searching && collapsedGroups.has(group);
          const hasActive = list.some((s) => s.id === activeSessionId);
          const listId = `sidebar-group-${groupIndex}`;
          return (
            <div key={group} className={`group-drawer ${collapsed ? "collapsed" : ""}`}>
              <button
                type="button"
                className={`group-label ${groupTarget === group ? "drop-target" : ""} ${
                  hasActive ? "has-active" : ""
                }`}
                aria-expanded={!collapsed}
                aria-controls={collapsed ? undefined : listId}
                onClick={() => toggleGroup(group)}
                title={
                  searching
                    ? "搜索时自动展开匹配分组"
                    : collapsed
                      ? `展开「${group}」`
                      : `收起「${group}」`
                }
                onDragOver={(e) => overGroup(e, group)}
                onDragLeave={() => {
                  if (groupTarget === group) setGroupTarget(null);
                }}
                onDrop={(e) => dropOnGroup(e, group)}
              >
                <span className={`group-chev ${collapsed ? "" : "open"}`} aria-hidden="true">
                  <IconChevron size={11} />
                </span>
                {group === "本机" ? <IconTerminal size={11} /> : <IconServer size={11} />}
                <span className="group-name">{group}</span>
                {hasActive && collapsed && (
                  <span className="group-active-dot" title="当前窗口位于此分组" />
                )}
                <span className="count">{list.length}</span>
              </button>
              {!collapsed && (
                <div className="group-sessions" id={listId}>
                  {list.map((s) => (
                    <div
                      key={s.id}
                      className={`session-item ${s.id === activeSessionId ? "active" : ""} ${
                        dragId === s.id ? "dragging" : ""
                      } ${dropTarget?.id === s.id ? `drop-${dropTarget.pos}` : ""}`}
                      draggable={!searching}
                      onDragStart={(e) => startDrag(e, s)}
                      onDragEnd={clearDrag}
                      onDragOver={(e) => overSession(e, s)}
                      onDrop={(e) => dropOnSession(e, s)}
                      onClick={() => onOpen(s)}
                      onContextMenu={(ev) => {
                        const isLocal = s.kind === "local";
                        const address = isLocal
                          ? ""
                          : `${s.user ? `${s.user}@` : ""}${s.host}:${s.port}`;
                        openContextMenu(
                          ev,
                          [
                            {
                              label: isLocal ? "打开本机终端" : "打开连接",
                              icon: isLocal ? <IconTerminal size={13} /> : <IconServer size={13} />,
                              onSelect: () => onOpen(s),
                            },
                            {
                              label: "编辑连接…",
                              icon: <IconEdit size={13} />,
                              onSelect: () => onEdit(s),
                            },
                            {
                              label: "复制为新连接",
                              icon: <IconPlus size={13} />,
                              onSelect: () => onDuplicate(s),
                            },
                            { separator: true },
                            {
                              label: "复制地址",
                              icon: <IconCopy size={13} />,
                              disabled: !address,
                              onSelect: () => copyToClipboard(address, onToast),
                            },
                            {
                              label: "复制名称",
                              onSelect: () => copyToClipboard(s.name || "未命名", onToast),
                            },
                            { separator: true },
                            {
                              label: "删除连接",
                              icon: <IconTrash size={13} />,
                              danger: true,
                              onSelect: () => onDelete(s),
                            },
                          ],
                          { title: s.name || "未命名", note: address || "本机 Shell" },
                        );
                      }}
                      title={s.kind === "local" ? "本机终端" : sessionSubtitle(s.host, s.user, s.port)}
                    >
                      <span
                        className="session-dot"
                        style={{
                          background:
                            s.color ||
                            (s.kind === "local"
                              ? "#7fe08c"
                              : s.kind === "vnc"
                                ? "#c792ea"
                                : s.kind === "rdp"
                                  ? "#ffb454"
                                  : "#5aa9ff"),
                        }}
                      />
                      <div className="session-meta">
                        <div className="session-name">{s.name || "未命名"}</div>
                        <div className="session-host">
                          {s.kind === "local"
                            ? "本机 Shell"
                            : s.kind === "vnc"
                              ? `VNC · ${sessionSubtitle(s.host, "", s.port)}`
                              : s.kind === "rdp"
                                ? `RDP · ${sessionSubtitle(s.host, "", s.port)}`
                                : sessionSubtitle(s.host, s.user, s.port)}
                        </div>
                      </div>
                      <div className="session-actions" onClick={(e) => e.stopPropagation()}>
                        <button className="icon-btn" title="编辑" onClick={() => onEdit(s)}>
                          <IconEdit size={13} />
                        </button>
                        <button className="icon-btn danger" title="删除" onClick={() => onDelete(s)}>
                          <IconTrash size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="side-footer">
        <button className="btn" onClick={onSettings} title="设置 · 终端与界面外观">
          <IconSettings size={13} /> 设置
        </button>
        <button className="btn" onClick={onKnownHosts} title="管理已信任的主机指纹">
          <IconShield size={13} /> 已知主机
        </button>
        <button className="btn" onClick={onAbout} title="关于 AcShell · 项目介绍与版本信息">
          <IconInfo size={13} /> 关于
        </button>
      </div>
    </aside>
  );
}
