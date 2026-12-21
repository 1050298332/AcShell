import { Fragment, useEffect, useRef, type ReactNode } from "react";
import type { ManagerId, ManagerSide } from "../lib/prefs";
import { IconChevron } from "./Icons";

export type AutoHideItem = {
  id: ManagerId;
  label: string;
  open: boolean;
  pinned?: boolean;
  width: number;
  railIcon: ReactNode;
  railBadge?: ReactNode;
  resizer?: ReactNode;
  children: ReactNode;
  pinnedPanel?: ReactNode;
  onOpen: () => void;
  onClose: () => void;
  onToggle?: () => void;
};

function useAutoHideEscape(
  isOpen: boolean,
  closeRef: React.RefObject<() => void>,
) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (document.querySelector(".modal-mask, .ctx-menu")) return;
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closeRef, isOpen]);
}

/**
 * 管理器停靠组件：侧边始终保留窄轨开关按钮。
 * - 固定显示时：窄轨 + 占位面板并排，点击窄轨收起为自动隐藏；
 * - 自动隐藏时：窄轨常驻，点击展开 / 收起浮层，不响应悬停；
 *   浮层打开后点击终端或切换焦点不会自动收起，可继续操作，按 Esc 或再次点击边缘按钮收起。
 */
export function AutoHideDock({
  id,
  side,
  width,
  order,
  open,
  pinned = false,
  label,
  railIcon,
  railBadge,
  resizer,
  pinnedPanel,
  onOpen,
  onClose,
  onToggle,
  children,
}: {
  id: ManagerId;
  side: ManagerSide;
  width: number;
  order?: number;
  open: boolean;
  pinned?: boolean;
  label: string;
  railIcon: ReactNode;
  railBadge?: ReactNode;
  resizer?: ReactNode;
  pinnedPanel?: ReactNode;
  onOpen: () => void;
  onClose: () => void;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useAutoHideEscape(!pinned && open, closeRef);
  const isOpen = pinned || open;

  return (
    <div
      className={`auto-dock ${side}${isOpen ? " open" : ""}${pinned ? " with-pinned" : ""}`}
      data-manager={id}
      style={order != null ? { order } : undefined}
    >
      <aside className="sidebar-rail manager-rail" aria-label={`${label}${pinned ? "（固定）" : "（自动隐藏）"}`}>
        <button
          type="button"
          className="sidebar-rail-expand"
          onClick={pinned ? onToggle : open ? onClose : onOpen}
          title={
            pinned
              ? `收起${label}（点击后保留边缘标签）`
              : `${open ? "收起" : "展开"}${label}（点击）`
          }
          aria-label={pinned ? `收起${label}` : `${open ? "收起" : "展开"}${label}`}
          aria-expanded={isOpen}
        >
          {railIcon}
          <span className="sidebar-rail-chev" aria-hidden="true">
            <IconChevron size={13} />
          </span>
          <span className="sidebar-rail-label">{label}</span>
          {railBadge}
        </button>
      </aside>
      {pinned ? (
        pinnedPanel
      ) : (
        <div
          className={`auto-flyout ${side}${open ? " open" : ""}`}
          data-manager={id}
          style={{ width }}
          aria-hidden={!open}
        >
          {children}
          {resizer}
        </div>
      )}
    </div>
  );
}

/**
 * 同一侧的管理器共用一列窄轨：连接列表与文件管理图标上下排列。
 * 固定显示的面板在窄轨旁占位并排；自动隐藏的浮层互斥展开。
 */
export function AutoHideColumn({
  side,
  order,
  items,
}: {
  side: ManagerSide;
  order?: number;
  items: AutoHideItem[];
}) {
  const openAutoItem = items.find((item) => !item.pinned && item.open) || null;
  const openAutoRef = useRef<AutoHideItem | null>(openAutoItem);
  openAutoRef.current = openAutoItem;
  const closeRef = useRef(() => openAutoRef.current?.onClose());
  useAutoHideEscape(Boolean(openAutoItem), closeRef);
  const hasPinned = items.some((item) => item.pinned);

  return (
    <div
      className={`auto-dock shared ${side}${hasPinned ? " with-pinned" : ""}${
        openAutoItem || hasPinned ? " open" : ""
      }`}
      data-manager={openAutoItem?.id ?? "shared"}
      style={order != null ? { order } : undefined}
    >
      <aside className="sidebar-rail manager-rail auto-rail-stack" aria-label="管理器">
        {items.map((item) => (
          <div
            key={item.id}
            className={`auto-rail-item${item.pinned || item.open ? " open" : ""}`}
            data-manager={item.id}
          >
            <button
              type="button"
              className="sidebar-rail-expand"
              onClick={
                item.onToggle ?? (item.open ? item.onClose : item.onOpen)
              }
              title={
                item.pinned
                  ? `收起${item.label}（点击后保留边缘标签）`
                  : `${item.open ? "收起" : "展开"}${item.label}（点击；同列仅展开一个）`
              }
              aria-label={
                item.pinned
                  ? `收起${item.label}`
                  : `${item.open ? "收起" : "展开"}${item.label}`
              }
              aria-expanded={item.pinned || item.open}
            >
              {item.railIcon}
              <span className="sidebar-rail-chev" aria-hidden="true">
                <IconChevron size={13} />
              </span>
              <span className="sidebar-rail-label">{item.label}</span>
              {item.railBadge}
            </button>
          </div>
        ))}
      </aside>
      {items.map((item) =>
        item.pinned && item.pinnedPanel ? (
          <Fragment key={`pinned-${item.id}`}>{item.pinnedPanel}</Fragment>
        ) : null,
      )}
      {items.map((item) =>
        item.pinned ? null : (
          <div
            key={`flyout-${item.id}`}
            className={`auto-flyout ${side}${item.open ? " open" : ""}`}
            data-manager={item.id}
            style={{ width: item.width }}
            aria-hidden={!item.open}
          >
            {item.children}
            {item.resizer}
          </div>
        ),
      )}
    </div>
  );
}
