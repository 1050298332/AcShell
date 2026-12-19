import { useEffect, useMemo, useRef, useState } from "react";
import {
  COMMAND_SETS,
  commandSet,
  type CommandCategory,
  type CommandInfo,
  type ShellFlavor,
} from "../lib/commands";
import { api, errText } from "../lib/api";
import type { ShellCommandList } from "../types";
import { Modal } from "./Modal";
import { IconBook, IconSearch } from "./Icons";

const FLAVOR_ORDER: ShellFlavor[] = ["posix", "cmd", "powershell"];
const DYN_PAGE = 240;

/// 常用命令速查表：按 shell 风格（Linux / CMD / PowerShell）展示命令、中文说明、常用参数与示例。
/// 默认显示当前会话对应的命令表，也可以手动切换查看其他平台。
/// 除内置命令外，还会动态读取当前 shell 实际可用的全部命令，支持搜索与插入。
/// 点击命令只会把文本插入当前终端，不会自动回车执行。
export function CommandSheet({
  termId,
  flavor,
  onInsert,
  onClose,
}: {
  termId: string;
  flavor: ShellFlavor;
  onInsert: (text: string) => void;
  onClose: () => void;
}) {
  const [current, setCurrent] = useState<ShellFlavor>(flavor);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CommandCategory | "全部">("全部");

  const [dyn, setDyn] = useState<ShellCommandList | null>(null);
  const [dynLoading, setDynLoading] = useState(true);
  const [dynError, setDynError] = useState<string | null>(null);
  const [dynLimit, setDynLimit] = useState(DYN_PAGE);
  const [refreshTick, setRefreshTick] = useState(0);
  const dynCache = useRef<Record<string, ShellCommandList>>({});
  const cacheKey = `${termId}:${current}`;

  const set = commandSet(current);
  const defaultFlavor = flavor;

  useEffect(() => {
    let cancelled = false;
    setDynLimit(DYN_PAGE);

    const cached = dynCache.current[cacheKey];
    if (cached) {
      setDyn(cached);
      setDynError(cached.error ?? null);
      setDynLoading(false);
      return;
    }

    setDyn(null);
    setDynError(null);
    setDynLoading(true);
    api
      .shellCommands(termId, current)
      .then((res) => {
        if (cancelled) return;
        dynCache.current[cacheKey] = res;
        setDyn(res);
        setDynError(res.error ?? null);
      })
      .catch((e) => {
        if (cancelled) return;
        setDyn(null);
        setDynError(errText(e));
      })
      .finally(() => {
        if (!cancelled) setDynLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, termId, current, refreshTick]);

  const refreshDynamic = () => {
    delete dynCache.current[cacheKey];
    setRefreshTick((n) => n + 1);
  };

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

  const staticNames = useMemo(() => {
    const names = new Set<string>();
    for (const c of set.commands) {
      names.add(c.name.toLowerCase());
      for (const a of c.aliases ?? []) names.add(a.toLowerCase());
    }
    return names;
  }, [set]);

  const dynMatches = useMemo(() => {
    if (!dyn) return [];
    const q = query.trim().toLowerCase();
    const list: string[] = [];
    for (const name of dyn.commands) {
      if (staticNames.has(name.toLowerCase())) continue;
      if (q && !name.toLowerCase().includes(q)) continue;
      list.push(name);
    }
    return list;
  }, [dyn, query, staticNames]);

  const showDynamic = category === "全部";
  const dynamicSectionVisible = showDynamic && (dynLoading || dyn != null || dynError != null);
  const showEmpty =
    grouped.length === 0 &&
    !dynLoading &&
    (!showDynamic || (dynMatches.length === 0 && !dynError));

  return (
    <Modal
      title="常用命令速查"
      subtitle={`${set.shells} · 内置 ${set.commands.length} 条中文命令${
        dyn ? ` · 动态读取 ${dyn.commands.length} 条` : ""
      } · 点击插入到当前终端，不会自动执行`}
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
            输入命令时终端会自动显示中文说明，按 Tab 可补全首项；动态列表来自当前 shell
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
            placeholder="搜索内置命令、别名、作用或示例；动态命令也会一起筛选"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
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
          {showEmpty && (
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
          {dynamicSectionVisible && (
            <section className="cmd-group cmd-dyn-group">
              <div className="cmd-group-title">
                <span>当前 Shell 可用命令</span>
                {dyn && <span className="cmd-group-count">{dynMatches.length}</span>}
                {dyn && (
                  <span className="cmd-dyn-source">
                    {dyn.source === "remote" ? "远端动态读取" : "本机动态读取"}
                  </span>
                )}
                <button
                  type="button"
                  className="cmd-dyn-refresh"
                  onClick={refreshDynamic}
                  disabled={dynLoading}
                  title="重新读取当前 shell 的命令列表"
                >
                  {dynLoading ? "读取中…" : "刷新"}
                </button>
              </div>
              {dynLoading && (
                <div className="cmd-dyn-status">正在读取当前 shell 的实际可用命令…</div>
              )}
              {!dynLoading && dynError && (
                <div className="cmd-dyn-status err">
                  <span>{dynError}</span>
                  <button type="button" className="btn sm" onClick={refreshDynamic}>
                    重试
                  </button>
                </div>
              )}
              {!dynLoading && dyn && dynMatches.length === 0 && (
                <div className="cmd-dyn-status">
                  {query.trim()
                    ? `动态命令中没有匹配「${query.trim()}」的项`
                    : "当前 shell 没有额外的可执行命令"}
                </div>
              )}
              {!dynLoading && dyn && dynMatches.length > 0 && (
                <>
                  {dyn.truncated && (
                    <div className="cmd-dyn-note">
                      命令数量过多，仅读取前 {dyn.commands.length} 条，可输入关键词搜索
                    </div>
                  )}
                  <div className="cmd-dyn-grid">
                    {dynMatches.slice(0, dynLimit).map((name) => (
                      <button
                        key={name}
                        type="button"
                        className="cmd-dyn-chip"
                        title={`插入 ${name} 到当前终端`}
                        onClick={() => onInsert(`${name} `)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                  {dynMatches.length > dynLimit && (
                    <div className="cmd-dyn-more">
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setDynLimit((n) => n + DYN_PAGE)}
                      >
                        显示更多（还剩 {dynMatches.length - dynLimit} 条）
                      </button>
                    </div>
                  )}
                  <div className="cmd-dyn-note">
                    以上名称来自当前 shell 动态读取，点击即可插入到当前终端。
                  </div>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </Modal>
  );
}
