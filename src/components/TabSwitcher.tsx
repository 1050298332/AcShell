import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Session, Tab } from "../types";
import type { TabDisplayName } from "../lib/tabs";
import { sessionSubtitle } from "../lib/format";
import { IconChevron, IconClose, IconSearch, IconWindows } from "./Icons";

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

function tabMeta(tab: Tab, sessions: Session[]): string {
  const session = sessions.find((s) => s.id === tab.sessionId);
  if (!session) return "";
  if (session.kind === "local") return "本机终端";
  const label = session.kind === "ssh" ? "SSH" : session.kind === "vnc" ? "VNC" : "RDP";
  return `${label} · ${sessionSubtitle(session.host, session.user, session.port)}`;
}

interface TabSwitcherProps {
  tabs: Tab[];
  activeId: string | null;
  names: Map<string, TabDisplayName>;
  sessions: Session[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

/** 窗口下拉选择器：支持搜索、键盘上下选择、直接切换，并显示同名窗口序号。 */
export function TabSwitcher({
  tabs,
  activeId,
  names,
  sessions,
  open,
  onOpenChange,
  onSelect,
  onClose,
}: TabSwitcherProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);

  const items = useMemo(
    () =>
      tabs.map((tab, index) => {
        const name = names.get(tab.id) ?? {
          label: tab.title,
          base: tab.title,
          ordinal: null,
          total: 1,
        };
        return {
          tab,
          index,
          name,
          meta: tabMeta(tab, sessions),
        };
      }),
    [tabs, names, sessions],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      `${item.name.label} ${item.name.base} ${item.meta}`.toLowerCase().includes(q),
    );
  }, [items, query]);

  const currentHi = filtered.length ? Math.min(hi, filtered.length - 1) : 0;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const activeIndex = tabs.findIndex((t) => t.id === activeId);
    setHi(activeIndex >= 0 ? activeIndex : 0);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
    // 只在打开面板时重置搜索与高亮，避免状态更新打断输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(".tab-picker-item.hi");
    el?.scrollIntoView({ block: "nearest" });
  }, [open, currentHi, query]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onOpenChange(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onOpenChange(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onOpenChange]);

  const pick = (id: string) => {
    onSelect(id);
    onOpenChange(false);
  };

  const moveHi = (dir: 1 | -1) => {
    if (!filtered.length) return;
    setHi((currentHi + dir + filtered.length) % filtered.length);
  };

  const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveHi(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveHi(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = filtered[currentHi] ?? filtered[0];
      if (item) pick(item.tab.id);
    } else if (e.key === "Tab") {
      e.preventDefault();
      moveHi(e.shiftKey ? -1 : 1);
    }
  };

  return (
    <div ref={rootRef} className={`tab-switcher ${open ? "open" : ""}`}>
      <button
        type="button"
        className={`tab-picker-btn ${open ? "open" : ""}`}
        onClick={() => onOpenChange(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`窗口列表（${IS_MAC ? "⌘⇧O" : "Ctrl+Shift+O"}）`}
      >
        <IconWindows size={13} />
        <span className="tab-picker-label">窗口</span>
        <span className="tab-picker-count">{tabs.length}</span>
        <IconChevron size={11} className="tab-picker-chev" />
      </button>

      {open && (
        <div className="tab-picker-panel" role="dialog" aria-label="选择窗口">
          <div className="tab-picker-search">
            <IconSearch size={13} />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHi(0);
              }}
              onKeyDown={onSearchKey}
              placeholder="搜索窗口名称或地址…"
              spellCheck={false}
              aria-label="搜索窗口"
            />
            {query && (
              <button
                type="button"
                className="tab-picker-clear"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setHi(0);
                  inputRef.current?.focus();
                }}
              >
                <IconClose size={11} />
              </button>
            )}
          </div>

          <div ref={listRef} className="tab-picker-list" role="listbox" aria-label="窗口列表">
            {filtered.length === 0 ? (
              <div className="tab-picker-empty">没有匹配的窗口</div>
            ) : (
              filtered.map((item, i) => {
                const shortcut =
                  item.index < 9 ? `${IS_MAC ? "⌘" : "Alt+"}${item.index + 1}` : "";
                return (
                  <div
                    key={item.tab.id}
                    className={`tab-picker-item ${
                      item.tab.id === activeId ? "active" : ""
                    } ${i === currentHi ? "hi" : ""}`}
                    role="option"
                    aria-selected={item.tab.id === activeId}
                    onMouseEnter={() => setHi(i)}
                    onClick={() => pick(item.tab.id)}
                  >
                    <span className={`tab-dot ${item.tab.status}`} />
                    <span className="tab-picker-main">
                      <span className="tab-picker-name">{item.name.label}</span>
                      {item.meta && <span className="tab-picker-meta">{item.meta}</span>}
                    </span>
                    {shortcut && <span className="tab-picker-key">{shortcut}</span>}
                    <button
                      type="button"
                      className="tab-picker-close"
                      title="关闭此窗口"
                      aria-label={`关闭 ${item.name.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClose(item.tab.id);
                      }}
                    >
                      <IconClose size={12} />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="tab-picker-foot">
            <span>↑↓ 选择 · Enter 切换</span>
            <span>{IS_MAC ? "⌘1–9" : "Alt+1–9"} 直达 · Ctrl+Tab 循环</span>
          </div>
        </div>
      )}
    </div>
  );
}
