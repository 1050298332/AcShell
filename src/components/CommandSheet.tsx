import { useEffect, useMemo, useRef, useState } from "react";
import {
  COMMAND_SETS,
  commandSet,
  type CommandCategory,
  type CommandInfo,
  type ShellFlavor,
} from "../lib/commands";
import { api, errText } from "../lib/api";
import type { Session, ShellCommandList } from "../types";
import {
  getCommandFavorites,
  getSnippets,
  resolveSnippet,
  sampleSnippets,
  saveCommandFavorites,
  saveSnippets,
  snippetContextFromSession,
  SNIPPET_VARIABLES,
  type CommandFavorite,
  type CommandSnippet,
} from "../lib/snippets";
import { Modal } from "./Modal";
import {
  IconBook,
  IconClose,
  IconEdit,
  IconPlus,
  IconSearch,
  IconStar,
  IconTerminal,
  IconTrash,
} from "./Icons";

const FLAVOR_ORDER: ShellFlavor[] = ["posix", "cmd", "powershell"];
const DYN_PAGE = 240;

type CommandFilter = CommandCategory | "全部" | "收藏";
type SheetMode = "commands" | "snippets";
type SnippetDraft = {
  id: string | null;
  name: string;
  command: string;
  description: string;
};

/// 常用命令速查：按 shell 风格（Linux / CMD / PowerShell）展示命令、中文说明、常用参数与示例。
/// 支持收藏内置命令，并提供可自定义的快捷片段与 {host}/{user}/{port} 等变量替换。
/// 除内置命令外，还会动态读取当前 shell 实际可用的全部命令，支持搜索与插入。
/// 点击命令只会把文本插入当前终端，不会自动回车执行。
export function CommandSheet({
  termId,
  flavor,
  session,
  onInsert,
  onToast,
  onClose,
}: {
  termId: string;
  flavor: ShellFlavor;
  session: Session;
  onInsert: (text: string) => void;
  onToast?: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<SheetMode>("commands");
  const [current, setCurrent] = useState<ShellFlavor>(flavor);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CommandFilter>("全部");

  const [favorites, setFavorites] = useState<CommandFavorite[]>(() => getCommandFavorites());
  const [snippets, setSnippets] = useState<CommandSnippet[]>(() => getSnippets());
  const [snippetQuery, setSnippetQuery] = useState("");
  const [editing, setEditing] = useState<SnippetDraft | null>(null);
  const [snippetError, setSnippetError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const commandRef = useRef<HTMLTextAreaElement>(null);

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

  const favoriteNames = useMemo(
    () =>
      new Set(
        favorites
          .filter((f) => f.flavor === current)
          .map((f) => f.name.toLowerCase()),
      ),
    [favorites, current],
  );

  const favoriteCount = useMemo(
    () => set.commands.filter((c) => favoriteNames.has(c.name.toLowerCase())).length,
    [set, favoriteNames],
  );

  const toggleFavorite = (c: CommandInfo) => {
    const key = c.name.toLowerCase();
    const exists = favorites.some(
      (f) => f.flavor === current && f.name.toLowerCase() === key,
    );
    const next = exists
      ? favorites.filter(
          (f) => !(f.flavor === current && f.name.toLowerCase() === key),
        )
      : [...favorites, { flavor: current, name: c.name }];
    setFavorites(saveCommandFavorites(next));
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return set.commands.filter((c) => {
      if (category === "收藏") {
        if (!favoriteNames.has(c.name.toLowerCase())) return false;
      } else if (category !== "全部" && c.category !== category) {
        return false;
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.aliases ?? []).some((a) => a.toLowerCase().includes(q)) ||
        c.desc.toLowerCase().includes(q) ||
        c.example.toLowerCase().includes(q) ||
        (c.tip ? c.tip.toLowerCase().includes(q) : false)
      );
    });
  }, [set, query, category, favoriteNames]);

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

  /* ---------------- 快捷片段与变量 ---------------- */

  const snippetContext = useMemo(() => snippetContextFromSession(session), [session]);

  const filteredSnippets = useMemo(() => {
    const q = snippetQuery.trim().toLowerCase();
    if (!q) return snippets;
    return snippets.filter((s) => {
      const resolved = resolveSnippet(s.command, snippetContext);
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        resolved.toLowerCase().includes(q)
      );
    });
  }, [snippets, snippetQuery, snippetContext]);

  const startNewSnippet = () => {
    setEditing({ id: null, name: "", command: "", description: "" });
    setSnippetError(null);
    setConfirmDeleteId(null);
  };

  const startEditSnippet = (snippet: CommandSnippet) => {
    setEditing({
      id: snippet.id,
      name: snippet.name,
      command: snippet.command,
      description: snippet.description,
    });
    setSnippetError(null);
    setConfirmDeleteId(null);
  };

  const cancelEditSnippet = () => {
    setEditing(null);
    setSnippetError(null);
  };

  const insertVariableToken = (token: string) => {
    if (!editing) return;
    const el = commandRef.current;
    const currentText = editing.command;
    const start = el?.selectionStart ?? currentText.length;
    const end = el?.selectionEnd ?? currentText.length;
    const next = currentText.slice(0, start) + token + currentText.slice(end);
    setEditing({ ...editing, command: next });
    window.requestAnimationFrame(() => {
      const input = commandRef.current;
      if (!input) return;
      input.focus();
      const pos = start + token.length;
      input.setSelectionRange(pos, pos);
    });
  };

  const saveEditingSnippet = () => {
    if (!editing) return;
    const name = editing.name.trim();
    const command = editing.command.replace(/[\r\n]+/g, " ").trim();
    const description = editing.description.trim();
    if (!name) {
      setSnippetError("请填写片段名称");
      return;
    }
    if (!command) {
      setSnippetError("请填写命令内容");
      return;
    }
    let next: CommandSnippet[];
    if (editing.id) {
      next = snippets.map((s) =>
        s.id === editing.id ? { ...s, name, command, description } : s,
      );
      onToast?.(`已更新快捷片段「${name}」`, "ok");
    } else {
      next = [
        { id: crypto.randomUUID(), name, command, description, createdAt: Date.now() },
        ...snippets,
      ];
      onToast?.(`已添加快捷片段「${name}」`, "ok");
    }
    setSnippets(saveSnippets(next));
    setEditing(null);
    setSnippetError(null);
  };

  const deleteSnippet = (snippet: CommandSnippet) => {
    setSnippets(saveSnippets(snippets.filter((s) => s.id !== snippet.id)));
    setConfirmDeleteId(null);
    if (editing?.id === snippet.id) setEditing(null);
    onToast?.(`已删除快捷片段「${snippet.name}」`, "ok");
  };

  const insertSnippet = (snippet: CommandSnippet) => {
    const text = resolveSnippet(snippet.command, snippetContext).trim();
    if (!text) {
      onToast?.("变量替换后命令为空，请检查片段内容", "error");
      return;
    }
    onInsert(text);
  };

  const restoreSampleSnippets = () => {
    const existingIds = new Set(snippets.map((s) => s.id));
    const extra = sampleSnippets().filter((s) => !existingIds.has(s.id));
    if (extra.length === 0) {
      onToast?.("示例片段已存在", "info");
      return;
    }
    setSnippets(saveSnippets([...snippets, ...extra]));
    setEditing(null);
    onToast?.(`已恢复 ${extra.length} 条示例片段`, "ok");
  };

  const snippetEmptyMessage =
    snippets.length === 0
      ? "还没有自定义快捷片段"
      : `没有找到匹配「${snippetQuery.trim()}」的片段`;

  const commandEmptyTitle =
    category === "收藏" && favoriteCount === 0
      ? "还没有收藏命令"
      : category === "收藏"
        ? `收藏中没有匹配「${query.trim()}」的命令`
        : `没有找到匹配「${query.trim()}」的命令`;

  return (
    <Modal
      title="常用命令与快捷片段"
      subtitle={
        mode === "snippets"
          ? `自定义快捷片段 ${snippets.length} 条 · 支持变量替换 · 点击插入当前终端，不会自动执行`
          : `${set.shells} · 内置 ${set.commands.length} 条中文命令${
              dyn ? ` · 动态读取 ${dyn.commands.length} 条` : ""
            } · 点击插入到当前终端，不会自动执行`
      }
      icon={
        <span style={{ color: "var(--info)", display: "inline-flex" }}>
          <IconBook size={16} />
        </span>
      }
      xl
      onClose={onClose}
      footer={
        <>
          <span className="cmd-sheet-foot-hint">
            {mode === "commands"
              ? "输入命令时终端会自动显示中文说明，按 Tab 可补全首项；动态列表来自当前 shell"
              : "快捷片段支持 {host} {user} {port} {name} {group} 变量；插入只发送文本，不自动回车执行"}
          </span>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      <div className="cmd-sheet">
        <div className="cmd-mode-tabs" role="tablist" aria-label="常用命令工具">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "commands"}
            className={`cmd-mode-tab ${mode === "commands" ? "on" : ""}`}
            onClick={() => setMode("commands")}
          >
            <IconBook size={14} />
            <span>命令速查</span>
            <span className="cmd-mode-count">{set.commands.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "snippets"}
            className={`cmd-mode-tab ${mode === "snippets" ? "on" : ""}`}
            onClick={() => setMode("snippets")}
          >
            <IconTerminal size={14} />
            <span>快捷片段</span>
            <span className="cmd-mode-count">{snippets.length}</span>
          </button>
          <span className="cmd-mode-note">
            当前已收藏 {favoriteCount} 条命令
          </span>
        </div>

        {mode === "commands" && (
          <>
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
              {(["全部", "收藏", ...set.categories] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`cmd-cat ${category === cat ? "on" : ""}`}
                  onClick={() => setCategory(cat)}
                >
                  {cat}
                  {cat === "收藏" && favoriteCount > 0 && (
                    <span className="cmd-cat-count">{favoriteCount}</span>
                  )}
                </button>
              ))}
            </div>

            <div className="cmd-sheet-list">
              {showEmpty && (
                <div className="cmd-sheet-empty">
                  <IconSearch size={18} />
                  <span>{commandEmptyTitle}</span>
                  <span className="cmd-sheet-empty-hint">
                    {category === "收藏"
                      ? favoriteCount === 0
                        ? "点击命令右侧的星标即可收藏，方便下次快速找到"
                        : "换个关键词或切回「全部」"
                      : "换个关键词试试，例如 dir、Get-Process、ssh"}
                  </span>
                </div>
              )}
              {grouped.map(([cat, items]) => (
                <section key={cat} className="cmd-group">
                  <div className="cmd-group-title">
                    <span>{cat}</span>
                    <span className="cmd-group-count">{items.length}</span>
                  </div>
                  {items.map((c) => {
                    const fav = favoriteNames.has(c.name.toLowerCase());
                    return (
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
                            className={`icon-btn cmd-fav-btn ${fav ? "on" : ""}`}
                            title={fav ? `取消收藏 ${c.name}` : `收藏 ${c.name}`}
                            aria-label={fav ? `取消收藏 ${c.name}` : `收藏 ${c.name}`}
                            aria-pressed={fav}
                            onClick={() => toggleFavorite(c)}
                          >
                            <IconStar size={14} fill={fav ? "currentColor" : "none"} />
                          </button>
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
                    );
                  })}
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
          </>
        )}

        {mode === "snippets" && (
          <>
            <div className="snippet-toolbar">
              <div className="cmd-sheet-search snippet-search">
                <IconSearch size={13} />
                <input
                  placeholder="搜索片段名称、说明、命令或解析结果"
                  value={snippetQuery}
                  onChange={(e) => setSnippetQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      onClose();
                    }
                  }}
                />
                {snippetQuery && (
                  <button
                    className="icon-btn"
                    title="清空搜索"
                    onClick={() => setSnippetQuery("")}
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn primary snippet-new-btn"
                onClick={startNewSnippet}
                disabled={Boolean(editing)}
                title="新建自定义快捷片段"
              >
                <IconPlus size={13} /> 新建片段
              </button>
            </div>

            <div className="snippet-context" aria-label="当前会话变量">
              <span className="snippet-context-title">当前会话变量</span>
              {SNIPPET_VARIABLES.map((v) => {
                const value = snippetContext[v.key];
                return (
                  <span className="snippet-context-item" key={v.key} title={v.hint}>
                    <code>{v.token}</code>
                    {value ? (
                      <span className="snippet-context-value">{value}</span>
                    ) : (
                      <span className="snippet-context-empty">未设置</span>
                    )}
                  </span>
                );
              })}
            </div>

            <div className="cmd-sheet-list snippet-list">
              {editing && (
                <section
                  className="snippet-editor"
                  aria-label={editing.id ? "编辑快捷片段" : "新建快捷片段"}
                >
                  <div className="snippet-editor-head">
                    <div>
                      <div className="snippet-editor-title">
                        {editing.id ? "编辑快捷片段" : "新建快捷片段"}
                      </div>
                      <div className="snippet-editor-sub">
                        插入时按当前会话替换变量，不会自动回车执行
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={cancelEditSnippet}
                      title="取消编辑"
                      aria-label="取消编辑"
                    >
                      <IconClose size={13} />
                    </button>
                  </div>

                  <div className="snippet-form-row">
                    <label className="snippet-field">
                      <span>名称</span>
                      <input
                        autoFocus
                        value={editing.name}
                        maxLength={60}
                        placeholder="例如：查看 Nginx 错误日志"
                        onChange={(e) =>
                          setEditing({ ...editing, name: e.target.value })
                        }
                      />
                    </label>
                    <label className="snippet-field">
                      <span>说明（可选）</span>
                      <input
                        value={editing.description}
                        maxLength={160}
                        placeholder="用途或适用场景"
                        onChange={(e) =>
                          setEditing({ ...editing, description: e.target.value })
                        }
                      />
                    </label>
                  </div>

                  <label className="snippet-field">
                    <span>命令模板</span>
                    <textarea
                      ref={commandRef}
                      rows={2}
                      value={editing.command}
                      spellCheck={false}
                      placeholder="例如：tail -n 100 /var/log/nginx/error.log 或 ssh {user}@{host} -p {port}"
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          command: e.target.value.replace(/[\r\n]+/g, " "),
                        })
                      }
                    />
                  </label>

                  <div className="snippet-vars">
                    <span className="snippet-vars-label">插入变量</span>
                    {SNIPPET_VARIABLES.map((v) => (
                      <button
                        type="button"
                        key={v.key}
                        className="snippet-var-chip"
                        onClick={() => insertVariableToken(v.token)}
                        title={`${v.hint}（当前：${snippetContext[v.key] || "未设置"}）`}
                      >
                        <code>{v.token}</code>
                        <span>{v.label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="snippet-preview-box">
                    <span className="snippet-preview-label">当前会话解析结果</span>
                    <code className="snippet-preview-code">
                      {resolveSnippet(editing.command, snippetContext).trim() ||
                        "（填写命令后可预览）"}
                    </code>
                  </div>

                  {snippetError && <div className="snippet-error">{snippetError}</div>}

                  <div className="snippet-editor-actions">
                    <button type="button" className="btn sm" onClick={cancelEditSnippet}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={saveEditingSnippet}
                    >
                      {editing.id ? "保存修改" : "保存片段"}
                    </button>
                  </div>
                </section>
              )}

              {!editing && filteredSnippets.length === 0 && (
                <div className="cmd-sheet-empty snippet-empty">
                  <IconTerminal size={18} />
                  <span>{snippetEmptyMessage}</span>
                  <span className="cmd-sheet-empty-hint">
                    {snippets.length === 0
                      ? "支持 {host} / {user} / {port} / {name} / {group} 变量；点击「新建片段」创建"
                      : "换个关键词，或清空搜索查看全部片段"}
                  </span>
                  {snippets.length === 0 && (
                    <div className="snippet-empty-actions">
                      <button type="button" className="btn sm primary" onClick={startNewSnippet}>
                        <IconPlus size={12} /> 新建片段
                      </button>
                      <button type="button" className="btn sm" onClick={restoreSampleSnippets}>
                        恢复示例片段
                      </button>
                    </div>
                  )}
                </div>
              )}

              {!editing &&
                filteredSnippets.map((snippet) => {
                  const resolved = resolveSnippet(snippet.command, snippetContext).trim();
                  const confirming = confirmDeleteId === snippet.id;
                  return (
                    <section key={snippet.id} className="snippet-row">
                      <div className="snippet-row-main">
                        <div className="snippet-row-head">
                          <span className="snippet-row-name">{snippet.name}</span>
                          <span className="snippet-row-badge">自定义</span>
                          {snippet.description && (
                            <span className="snippet-row-desc">{snippet.description}</span>
                          )}
                        </div>
                        <code className="snippet-row-template">{snippet.command}</code>
                        <div className="snippet-row-resolved">
                          <span className="snippet-row-label">解析后</span>
                          <code>{resolved || "（变量替换后为空）"}</code>
                        </div>
                      </div>
                      <div className="snippet-row-actions">
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => insertSnippet(snippet)}
                          disabled={!resolved}
                          title="插入解析后的命令到当前终端（不自动执行）"
                        >
                          插入
                        </button>
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              className="btn sm danger"
                              onClick={() => deleteSnippet(snippet)}
                              title="确认删除该片段"
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="icon-btn"
                              onClick={() => startEditSnippet(snippet)}
                              title={`编辑 ${snippet.name}`}
                              aria-label={`编辑 ${snippet.name}`}
                              disabled={Boolean(editing)}
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn danger"
                              onClick={() => setConfirmDeleteId(snippet.id)}
                              title={`删除 ${snippet.name}`}
                              aria-label={`删除 ${snippet.name}`}
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        )}
                      </div>
                    </section>
                  );
                })}

              {!editing && snippets.length > 0 && (
                <div className="snippet-foot-note">
                  快捷片段保存在本机，不包含密码；插入后可在终端中继续编辑再按回车。
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
