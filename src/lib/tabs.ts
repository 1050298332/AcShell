export interface TabDisplayName {
  /** 带同名序号的完整名称，用于下拉列表、菜单和提示 */
  label: string;
  /** 窗口原标题 */
  base: string;
  /** 仅同名窗口存在时，按打开顺序从 1 开始的序号 */
  ordinal: number | null;
  /** 同名窗口总数 */
  total: number;
}

/** 为打开的窗口生成显示名称；同名窗口按顺序追加 (1)、(2)… 序号。 */
export function tabDisplayNames(
  tabs: Array<{ id: string; title: string }>,
): Map<string, TabDisplayName> {
  const counts = new Map<string, number>();
  const bases = new Map<string, string>();
  for (const tab of tabs) {
    const base = tab.title.trim() || "未命名窗口";
    bases.set(tab.id, base);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const result = new Map<string, TabDisplayName>();
  for (const tab of tabs) {
    const base = bases.get(tab.id) ?? "未命名窗口";
    const total = counts.get(base) ?? 1;
    if (total > 1) {
      const ordinal = (seen.get(base) ?? 0) + 1;
      seen.set(base, ordinal);
      result.set(tab.id, {
        label: `${base} (${ordinal})`,
        base,
        ordinal,
        total,
      });
    } else {
      result.set(tab.id, { label: base, base, ordinal: null, total });
    }
  }
  return result;
}
