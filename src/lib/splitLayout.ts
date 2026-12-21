export type SplitDir = "row" | "col";
export type SplitSide = "left" | "right" | "top" | "bottom";
export type SplitZone = SplitSide | "center";

export interface SplitLeaf {
  kind: "leaf";
  id: string;
}

export interface SplitBranch {
  kind: "split";
  id: string;
  dir: SplitDir;
  /** 前一个子区域占可用空间的比例（0~1） */
  ratio: number;
  a: SplitNode;
  b: SplitNode;
}

export type SplitNode = SplitLeaf | SplitBranch;

export interface SplitRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SplitDividerInfo {
  path: number[];
  dir: SplitDir;
  ratio: number;
  /** 可拖拽热区（绝对坐标） */
  x: number;
  y: number;
  w: number;
  h: number;
  nodeRect: SplitRect;
}

export interface SplitLayoutInfo {
  rects: Map<string, SplitRect>;
  dividers: SplitDividerInfo[];
}

export const SPLIT_GAP = 1;
export const SPLIT_MIN_RATIO = 0.05;
export const SPLIT_MAX_RATIO = 0.95;
const DIVIDER_HIT = 9;

let branchSeq = 0;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, ratio));
}

export function splitLeaf(id: string): SplitLeaf {
  return { kind: "leaf", id };
}

export function splitBranch(
  dir: SplitDir,
  a: SplitNode,
  b: SplitNode,
  ratio = 0.5,
): SplitBranch {
  branchSeq += 1;
  return {
    kind: "split",
    id: `split-${branchSeq}`,
    dir,
    ratio: clampSplitRatio(ratio),
    a,
    b,
  };
}

export function splitLeafIds(node: SplitNode | null | undefined): string[] {
  if (!node) return [];
  const out: string[] = [];
  const walk = (n: SplitNode) => {
    if (n.kind === "leaf") {
      out.push(n.id);
      return;
    }
    walk(n.a);
    walk(n.b);
  };
  walk(node);
  return out;
}

export function splitTreeContains(node: SplitNode | null | undefined, id: string): boolean {
  if (!node) return false;
  if (node.kind === "leaf") return node.id === id;
  return splitTreeContains(node.a, id) || splitTreeContains(node.b, id);
}

/** 移除已关闭标签并折叠空分支；保持原引用以方便 React 判断未变化。 */
export function pruneSplitTree(node: SplitNode | null, valid: Set<string>): SplitNode | null {
  if (!node) return null;
  if (node.kind === "leaf") return valid.has(node.id) ? node : null;
  const a = pruneSplitTree(node.a, valid);
  const b = pruneSplitTree(node.b, valid);
  if (!a) return b;
  if (!b) return a;
  if (a === node.a && b === node.b) return node;
  return { ...node, a, b };
}

export function insertSplitLeaf(
  root: SplitNode,
  targetId: string,
  newId: string,
  side: SplitSide,
  ratio = 0.5,
): SplitNode | null {
  if (targetId === newId) return null;
  const dir: SplitDir = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "top";
  if (root.kind === "leaf") {
    if (root.id !== targetId) return null;
    return before
      ? splitBranch(dir, splitLeaf(newId), root, ratio)
      : splitBranch(dir, root, splitLeaf(newId), ratio);
  }
  if (splitTreeContains(root.a, targetId)) {
    const nextA = insertSplitLeaf(root.a, targetId, newId, side, ratio);
    if (!nextA) return null;
    return { ...root, a: nextA };
  }
  if (splitTreeContains(root.b, targetId)) {
    const nextB = insertSplitLeaf(root.b, targetId, newId, side, ratio);
    if (!nextB) return null;
    return { ...root, b: nextB };
  }
  return null;
}

export function replaceSplitLeaf(
  root: SplitNode,
  targetId: string,
  newId: string,
): SplitNode | null {
  if (root.kind === "leaf") {
    return root.id === targetId ? splitLeaf(newId) : null;
  }
  if (splitTreeContains(root.a, targetId)) {
    const nextA = replaceSplitLeaf(root.a, targetId, newId);
    return nextA ? { ...root, a: nextA } : null;
  }
  if (splitTreeContains(root.b, targetId)) {
    const nextB = replaceSplitLeaf(root.b, targetId, newId);
    return nextB ? { ...root, b: nextB } : null;
  }
  return null;
}

export function removeSplitLeaf(root: SplitNode | null, id: string): SplitNode | null {
  if (!root) return null;
  if (root.kind === "leaf") return root.id === id ? null : root;
  const a = removeSplitLeaf(root.a, id);
  const b = removeSplitLeaf(root.b, id);
  if (!a) return b;
  if (!b) return a;
  if (a === root.a && b === root.b) return root;
  return { ...root, a, b };
}

/** 交换两个叶子节点的位置（拖动分屏窗口到另一个窗口中间）。 */
export function swapSplitLeaves(root: SplitNode, idA: string, idB: string): SplitNode {
  if (idA === idB) return root;
  let changed = false;
  const walk = (node: SplitNode): SplitNode => {
    if (node.kind === "leaf") {
      if (node.id === idA) {
        changed = true;
        return splitLeaf(idB);
      }
      if (node.id === idB) {
        changed = true;
        return splitLeaf(idA);
      }
      return node;
    }
    const a = walk(node.a);
    const b = walk(node.b);
    if (a === node.a && b === node.b) return node;
    return { ...node, a, b };
  };
  const next = walk(root);
  return changed ? next : root;
}

/** 把已在分屏中的窗口移动到目标窗口的某一侧。 */
export function moveSplitLeaf(
  root: SplitNode,
  dragId: string,
  targetId: string,
  side: SplitSide,
): SplitNode | null {
  if (dragId === targetId) return null;
  const removed = removeSplitLeaf(root, dragId);
  if (!removed) return null;
  return insertSplitLeaf(removed, targetId, dragId, side, 0.5);
}

function splitChildAt(node: SplitNode, path: number[]): SplitNode | null {
  let current: SplitNode = node;
  for (const step of path) {
    if (current.kind === "leaf") return null;
    current = step === 0 ? current.a : current.b;
  }
  return current;
}

export function splitRatioAtPath(root: SplitNode | null, path: number[]): number | null {
  if (!root) return null;
  const node = splitChildAt(root, path);
  return node && node.kind === "split" ? node.ratio : null;
}

export function setSplitRatioAtPath(
  root: SplitNode,
  path: number[],
  ratio: number,
): SplitNode {
  const nextRatio = clampSplitRatio(ratio);
  const walk = (node: SplitNode, depth: number): SplitNode => {
    if (node.kind === "leaf") return node;
    if (depth === path.length) {
      return Math.abs(node.ratio - nextRatio) < 1e-4 ? node : { ...node, ratio: nextRatio };
    }
    const step = path[depth];
    const child = step === 0 ? node.a : node.b;
    const nextChild = walk(child, depth + 1);
    if (nextChild === child) return node;
    return step === 0 ? { ...node, a: nextChild } : { ...node, b: nextChild };
  };
  return walk(root, 0);
}

export function computeSplitLayout(
  root: SplitNode,
  width: number,
  height: number,
  gap = SPLIT_GAP,
): SplitLayoutInfo {
  const rects = new Map<string, SplitRect>();
  const dividers: SplitDividerInfo[] = [];
  const safeW = Math.max(0, width);
  const safeH = Math.max(0, height);

  const walk = (
    node: SplitNode,
    x: number,
    y: number,
    w: number,
    h: number,
    path: number[],
  ) => {
    if (node.kind === "leaf") {
      rects.set(node.id, { x, y, w, h });
      return;
    }
    const horizontal = node.dir === "row";
    const usable = Math.max(0, (horizontal ? w : h) - gap);
    const ratio = clampSplitRatio(node.ratio);
    const first = usable * ratio;
    const second = Math.max(0, usable - first);
    const aW = horizontal ? first : w;
    const aH = horizontal ? h : first;
    const bW = horizontal ? second : w;
    const bH = horizontal ? h : second;
    const bx = horizontal ? x + first + gap : x;
    const by = horizontal ? y : y + first + gap;

    if (horizontal) {
      const center = x + first + gap / 2;
      dividers.push({
        path: [...path],
        dir: node.dir,
        ratio,
        x: center - DIVIDER_HIT / 2,
        y,
        w: DIVIDER_HIT,
        h,
        nodeRect: { x, y, w, h },
      });
    } else {
      const center = y + first + gap / 2;
      dividers.push({
        path: [...path],
        dir: node.dir,
        ratio,
        x,
        y: center - DIVIDER_HIT / 2,
        w,
        h: DIVIDER_HIT,
        nodeRect: { x, y, w, h },
      });
    }

    walk(node.a, x, y, aW, aH, [...path, 0]);
    walk(node.b, bx, by, bW, bH, [...path, 1]);
  };

  walk(root, 0, 0, safeW, safeH, []);
  return { rects, dividers };
}
