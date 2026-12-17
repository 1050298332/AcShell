import { useMemo, useState } from "react";
import {
  COMMAND_SETS,
  commandSet,
  type CommandCategory,
  type CommandInfo,
  type ShellFlavor,
} from "../lib/commands";
import { Modal } from "./Modal";
import { IconBook, IconSearch } from "./Icons";

const FLAVOR_ORDER: ShellFlavor[] = ["posix", "cmd", "powershell"];

/// 常用命令速查表：按 shell 风格（Linux / CMD / PowerShell）展示命令、中文说明、常用参数与示例。
/// 默认显示当前会话对应的命令表，也可以手动切换查看其他平台。
/// 点击命令只会把文本插入当前终端，不会自动回车执行。
export function CommandSheet({
  flavor,
  onInsert,
  onClose,
}: {
  flavor: ShellFlavor;
  onInsert: (text: string) => void;
  onClose: () => void;
}) {
  const [current, setCurrent] = useState<ShellFlavor>(flavor);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CommandCategory | "全部">("全部");

  const set = commandSet(current);
  const defaultFlavor = flavor;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return set.commands.filter((c) => {
      if (category !== "全部" && c.category !== category) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.aliases ?? []).some((a) => a.toLowerCase().includes(q)) ||
        c.desc.toLowerCase().includes(q) ||
        c.example.toLowerCase().includes(q) ||
        (c.tip ? c.tip.toLowerCase().includes(q) : false)
      );
    });
  }, [set, query, category]);

  const grouped = useMemo(() => {
    const map = new Map<CommandCategory, CommandInfo[]>();
    for (const c of filtered) {
      const list = map.get(c.category);
      if (list) list.push(c);
      else map.set(c.category, [c]);
    }
    return set.categories
      .map((cat) => [cat, map.get(cat) ?? []] as const)
      .filter(([, items]) => items.length > 0);
  }, [filtered, set]);

  return (
    <Modal
      title="常用命令速查"
      subtitle={`${set.shells} 常用命令与中文说明 · 点击插入到当前终端，不会自动执行`}
      icon={
        <span style={{ color: "#5aa9ff", display: "inline-flex" }}>
          <IconBook size={16} />
        </span>
      }
      xl
      onClose={onClose}
      footer={
        <>
          <span className="cmd-sheet-foot-hint">
            输入命令时终端会自动显示中文说明，按 Tab 可补全首项
          </span>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      <div className="cmd-sheet">
        <div className="cmd-sheet-flavors">
          {FLAVOR_ORDER.map((f) => (
            <button
              key={f}
              type="button"
              className={`cmd-flavor ${current === f ? "on" : ""}`}
              onClick={() => {
                setCurrent(f);
                setCategory("全部");
              }}
            >
              {COMMAND_SETS[f].label}
              {f === defaultFlavor && <span className="cmd-flavor-tag">当前会话</span>}
              <span className="cmd-flavor-count">
                {COMMAND_SETS[f].commands.length}
              </span>
            </button>
          ))}
        </div>

        <div className="cmd-sheet-search">
          <IconSearch size={13} />
          <input
            autoFocus
            placeholder="搜索命令、别名、作用或示例，例如：端口 / 哈希 / 日志"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
            }}
          />
          {query && (
            <button className="icon-btn" title="清空搜索" onClick={() => setQuery("")}>
              ×
            </button>
          )}
        </div>

        <div className="cmd-sheet-cats">
          {(["全部", ...set.categories] as const).map((cat) => (
            <button
              key={cat}
              type="button"
              className={`cmd-cat ${category === cat ? "on" : ""}`}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="cmd-sheet-list">
          {grouped.length === 0 && (
            <div className="cmd-sheet-empty">
              <IconSearch size={18} />
              <span>没有找到匹配「{query}」的命令</span>
              <span className="cmd-sheet-empty-hint">
                换个关键词试试，例如 dir、Get-Process、ssh
              </span>
            </div>
          )}
          {grouped.map(([cat, items]) => (
            <section key={cat} className="cmd-group">
              <div className="cmd-group-title">
                <span>{cat}</span>
                <span className="cmd-group-count">{items.length}</span>
              </div>
              {items.map((c) => (
                <div key={c.name} className="cmd-row">
                  <div className="cmd-row-main">
                    <div className="cmd-row-top">
                      <code className="cmd-name">{c.name}</code>
                      {c.aliases && c.aliases.length > 0 && (
                        <span className="cmd-alias">{c.aliases.join(" / ")}</span>
                      )}
                      <span className="cmd-desc">{c.desc}</span>
                    </div>
                    {c.tip && <div className="cmd-tip">{c.tip}</div>}
                    <div className="cmd-example">
                      <span>示例</span>
                      <code>{c.example}</code>
                    </div>
                  </div>
                  <div className="cmd-row-actions">
                    <button
                      type="button"
                      className="btn sm primary"
                      title={`插入 ${c.name} 到当前终端`}
                      onClick={() => onInsert(`${c.name} `)}
                    >
                      插入命令
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      title={`插入示例：${c.example}`}
                      onClick={() => onInsert(c.example)}
                    >
                      插入示例
                    </button>
                  </div>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </Modal>
  );
}
