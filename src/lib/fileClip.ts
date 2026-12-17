import { useEffect, useState } from "react";

/** 文件面板内部剪贴板：支持本机面板内复制 / 剪切 / 粘贴，也支持跨面板复制（本地 ↔ SFTP 走传输队列）。 */
export interface FileClip {
  source: "local" | "sftp";
  /** SFTP 来源所属的终端标签 */
  termId?: string;
  path: string;
  name: string;
  isDir: boolean;
  mode: "copy" | "cut";
}

let clip: FileClip | null = null;
const listeners = new Set<() => void>();

export function getFileClip(): FileClip | null {
  return clip;
}

export function setFileClip(next: FileClip | null) {
  clip = next;
  for (const l of listeners) l();
}

export function subscribeFileClip(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** React hook：订阅文件剪贴板状态。 */
export function useFileClip(): FileClip | null {
  const [snap, setSnap] = useState<FileClip | null>(() => clip);
  useEffect(() => {
    setSnap(clip);
    return subscribeFileClip(() => setSnap(clip));
  }, []);
  return snap;
}

/** 两个路径是否位于同一父目录（用于判断剪切粘贴回原目录）。 */
export function sameParent(a: string, b: string): boolean {
  const pa = a.replace(/[\\/]+$/, "");
  const pb = b.replace(/[\\/]+$/, "");
  return pa === pb;
}
