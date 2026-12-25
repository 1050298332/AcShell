import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { writeClipboard } from "../lib/clipboard";

/** 一个右键菜单项；separator 为 true 时渲染成分隔线。 */
export interface MenuItem {
  label?: string;
  icon?: ReactNode;
  /** 右侧快捷键 / 提示文字 */
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  title?: string;
  note?: string;
  items: MenuItem[];
  seq: number;
}

let menuState: MenuState | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function contextMenuOpen(): boolean {
  return menuState !== null;
}

export function closeContextMenu() {
  if (!menuState) return;
  menuState = null;
  emit();
}

/**
 * 在鼠标位置打开自定义右键菜单。
 * 组件里记得先 `event.preventDefault()`（这里也会调用一次），
 * 这样才不会弹出 WebView 自带的「另存为 / 重新加载 / 检查」菜单。
 */
export function openContextMenu(
  ev: { clientX: number; clientY: number; preventDefault?: () => void },
  items: MenuItem[],
  options: { title?: string; note?: string } = {},
) {
  ev.preventDefault?.();
  const visible = items.filter((it) => it.separator || it.label);
  if (!visible.length) return;
  menuState = {
    x: ev.clientX,
    y: ev.clientY,
    title: options.title,
    note: options.note,
    items: visible,
    seq: ++seq,
  };
  emit();
}

function useMenuState(): MenuState | null {
  const [value, setValue] = useState(menuState);
  useEffect(() => {
    const update = () => setValue(menuState);
    listeners.add(update);
    return () => {
      listeners.delete(update);
    };
  }, []);
  return value;
}

/** 挂在 App 根部的菜单渲染器（Portal 到 body，避免被容器裁剪）。 */
export function ContextMenuHost() {
  const menu = useMenuState();
  const rootRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: -9999, top: -9999 });

  // 先渲染再按真实尺寸做边缘翻转，避免菜单跑出窗口
  useLayoutEffect(() => {
    if (!menu) return;
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = menu.x;
    let top = menu.y;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - pad - rect.width);
    }
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - pad - rect.height);
    }
    setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
  }, [menu]);

  // 点击外部、Esc、滚动、窗口失焦都关闭
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      closeContextMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 只关闭右键菜单，不要继续冒泡去关闭所在的弹窗
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu();
      }
    };
    const onScroll = () => closeContextMenu();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onScroll);
    window.addEventListener("blur", onScroll);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("blur", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menu]);

  // 打开后聚焦第一项，方便纯键盘操作；关闭时若焦点落空（如点击菜单项）则还给原控件。
  useEffect(() => {
    if (!menu) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = rootRef.current?.querySelector<HTMLButtonElement>(".ctx-item:not(:disabled)");
    first?.focus();
    return () => {
      window.setTimeout(() => {
        const active = document.activeElement;
        const focusLost =
          !active ||
          active === document.body ||
          (active instanceof HTMLElement && active.closest(".ctx-menu"));
        if (!focusLost || !previous || !previous.isConnected) return;
        // 若已打开新菜单或弹窗，不要把焦点抢回它们后面
        if (document.querySelector(".ctx-menu, .modal-mask")) return;
        if (previous instanceof HTMLElement && previous.closest(".modal-mask")) return;
        previous.focus();
      }, 0);
    };
  }, [menu]);

  if (!menu) return null;

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (!root) return;
    const items = [...root.querySelectorAll<HTMLButtonElement>(".ctx-item:not(:disabled)")];
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      closeContextMenu();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      const next = items[(idx + dir + items.length) % items.length];
      next?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      closeContextMenu();
    }
  };

  return createPortal(
    <div
      ref={rootRef}
      className="ctx-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => {
        // 在菜单上再次右键不弹系统菜单，也不重复打开
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={onMenuKey}
    >
      {menu.title && (
        <div className="ctx-head" title={menu.title}>
          {menu.title}
        </div>
      )}
      {menu.note && (
        <div className="ctx-note" title={menu.note}>
          {menu.note}
        </div>
      )}
      {menu.items.map((item, i) =>
        item.separator ? (
          <div key={`sep-${i}`} className="ctx-sep" />
        ) : (
          <button
            key={`${item.label}-${i}`}
            type="button"
            role="menuitem"
            className={`ctx-item ${item.danger ? "danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              closeContextMenu();
              item.onSelect?.();
            }}
          >
            <span className="ctx-icon">{item.icon}</span>
            <span className="ctx-label">{item.label}</span>
            {item.shortcut && <span className="ctx-shortcut">{item.shortcut}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/** 写入剪贴板并给出轻提示；WebView 拒绝时提示手动复制。 */
export function copyToClipboard(text: string, notify?: (msg: string, tone?: "ok" | "error") => void) {
  writeClipboard(text)
    .then(() => notify?.("已复制到剪贴板", "ok"))
    .catch(() => notify?.("复制失败，请手动选择文本复制", "error"));
}
