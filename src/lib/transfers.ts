import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { TransferEvent } from "../types";
import { api, errText } from "./api";

export interface TransferItem {
  id: string;
  termId: string;
  kind: "upload" | "download";
  name: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  bytes: number;
  total: number;
  message?: string | null;
  /** 上传：本地源路径；下载：远端源路径 */
  source: string;
  /** 上传：远端目标目录；下载：本地目标文件/目录 */
  target: string;
  remotePath?: string;
  /** 加入传输队列的时间 */
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  cancelRequested?: boolean;
}

export const MAX_CONCURRENT = 3;
/** 单文件内部并发分块流数量（与后端 sftp.rs 保持一致，仅用于界面提示） */
export const FILE_STREAMS = 4;
let items: TransferItem[] = [];
let running = 0;
const listeners = new Set<() => void>();
let bridge: Promise<void> | null = null;
let progressTimer = 0;

function notify() {
  if (progressTimer) {
    window.clearTimeout(progressTimer);
    progressTimer = 0;
  }
  for (const l of listeners) l();
}

/** 进度事件按约 10fps 合并通知，避免多任务同时上传时高频重渲染文件面板 */
function notifyProgress() {
  if (progressTimer) return;
  progressTimer = window.setTimeout(() => {
    progressTimer = 0;
    for (const l of listeners) l();
  }, 100);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useTransfers(termId?: string): TransferItem[] {
  const [snap, setSnap] = useState<TransferItem[]>(() => items.slice());
  useEffect(() => {
    setSnap(items.slice());
    return subscribe(() => setSnap(items.slice()));
  }, []);
  return termId ? snap.filter((t) => t.termId === termId) : snap;
}

/** 只订阅已完成的下载任务，上传进度变化不会触发本机文件面板重渲染 */
export function useDoneDownloads(): TransferItem[] {
  const pick = () =>
    items.filter((t) => t.kind === "download" && t.status === "done");
  const [snap, setSnap] = useState<TransferItem[]>(pick);
  useEffect(() => {
    const update = () => {
      const next = pick();
      setSnap((prev) =>
        prev.length === next.length &&
        prev.every((p, i) => p.id === next[i].id && p.status === next[i].status)
          ? prev
          : next,
      );
    };
    update();
    return subscribe(update);
  }, []);
  return snap;
}

function ensureBridge(): Promise<void> {
  if (!bridge) {
    bridge = listen<TransferEvent>("sftp://transfer", (e) => {
      const p = e.payload;
      const item = items.find((i) => i.id === p.id);
      if (!item) return;
      item.bytes = p.bytes ?? item.bytes;
      if (p.total) item.total = p.total;
      if (p.state === "start" || p.state === "progress") {
        if (item.status === "queued") item.status = "running";
      } else if (p.state === "done") {
        item.status = "done";
        item.bytes = Math.max(item.bytes, item.total);
        item.total = Math.max(item.bytes, item.total);
        item.finishedAt = Date.now();
      } else if (p.state === "cancelled") {
        item.status = "cancelled";
        item.finishedAt = Date.now();
      } else if (p.state === "error") {
        item.status = "error";
        item.message = p.message || "传输失败";
        item.finishedAt = Date.now();
      }
      if (p.state === "progress") notifyProgress();
      else notify();
    }).then(() => undefined);
  }
  return bridge;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.ceil(seconds % 60)} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

async function run(item: TransferItem) {
  if (item.cancelRequested) {
    item.status = "cancelled";
    item.finishedAt = Date.now();
    running--;
    notify();
    pump();
    return;
  }
  item.status = "running";
  item.startedAt = item.startedAt ?? Date.now();
  notify();
  const status = () => item.status as TransferItem["status"];
  try {
    if (item.kind === "upload") {
      const remote = await api.sftpUpload(item.termId, item.id, item.source, item.target);
      item.remotePath = remote;
    } else {
      await api.sftpDownload(item.termId, item.id, item.source, item.target);
    }
    if (status() !== "cancelled") {
      item.status = "done";
      item.bytes = Math.max(item.bytes, item.total);
      item.total = Math.max(item.bytes, item.total);
      item.finishedAt = Date.now();
    }
  } catch (e) {
    if (status() !== "done" && status() !== "cancelled") {
      if (item.cancelRequested) {
        item.status = "cancelled";
      } else {
        item.status = "error";
        item.message = errText(e);
      }
      item.finishedAt = Date.now();
    }
  } finally {
    running--;
    notify();
    pump();
  }
}

function pump() {
  while (running < MAX_CONCURRENT) {
    // 先占位为 running 再异步发起，避免同一批入队的任务被重复选中
    const next = items.find((i) => i.status === "queued");
    if (!next) return;
    next.status = "running";
    next.startedAt = next.startedAt ?? Date.now();
    running++;
    // 等事件桥接就绪再发起调用，避免错过进度事件
    ensureBridge()
      .then(() => run(next))
      .catch((e) => {
        running--;
        next.status = "error";
        next.message = errText(e);
        next.finishedAt = Date.now();
        notify();
        pump();
      });
  }
}

function addItem(
  kind: "upload" | "download",
  termId: string,
  name: string,
  source: string,
  target: string,
): TransferItem {
  ensureBridge().catch(() => {});
  const item: TransferItem = {
    id: `xfer_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`,
    termId,
    kind,
    name,
    status: "queued",
    bytes: 0,
    total: 0,
    source,
    target,
    createdAt: Date.now(),
  };
  items = [...items, item];
  notify();
  pump();
  return item;
}

export function enqueueUpload(termId: string, local: string, remoteDir: string) {
  const name = local.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || local;
  return addItem("upload", termId, name, local, remoteDir);
}

export function enqueueDownload(termId: string, remote: string, local: string) {
  const name = remote.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || remote;
  return addItem("download", termId, name, remote, local);
}

export function cancelTransfer(id: string) {
  const item = items.find((i) => i.id === id);
  if (!item) return;
  if (item.status === "queued") {
    item.status = "cancelled";
    item.finishedAt = Date.now();
    notify();
    return;
  }
  if (item.status === "running") {
    item.cancelRequested = true;
    api.sftpCancel(id).catch(() => {});
    notify();
  }
}

export function retryTransfer(id: string) {
  const old = items.find((i) => i.id === id);
  if (!old) return;
  items = items.filter((i) => i.id !== id);
  const next = addItem(old.kind, old.termId, old.name, old.source, old.target);
  // 续传期间先保留上次进度，待后端回报真实断点后再校正，避免进度条先归零闪回
  if (old.total > 0) {
    next.total = old.total;
    next.bytes = Math.min(old.bytes, old.total);
    notify();
  }
}

export function removeTransfer(id: string) {
  const item = items.find((i) => i.id === id);
  if (!item || item.status === "running" || item.status === "queued") return;
  items = items.filter((i) => i.id !== id);
  notify();
}

export function clearFinishedTransfers(termId?: string) {
  items = items.filter((i) => {
    if (termId && i.termId !== termId) return true;
    return i.status === "queued" || i.status === "running";
  });
  notify();
}
