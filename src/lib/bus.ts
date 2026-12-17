import { listen } from "@tauri-apps/api/event";
import type { TransferEvent } from "../types";

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

interface TermHandlers {
  data: (bytes: Uint8Array) => void;
  exit: (code: number | null, message?: string | null) => void;
}

interface DataPayload {
  termId: string;
  data: string;
}
interface ExitPayload {
  termId: string;
  code: number | null;
  message?: string | null;
}

const handlers = new Map<string, TermHandlers>();
const transferHandlers = new Map<string, (e: TransferEvent) => void>();
let started = false;

export async function initBus() {
  if (started) return;
  started = true;

  await listen<DataPayload>("term://data", (e) => {
    const h = handlers.get(e.payload.termId);
    if (!h) return;
    h.data(b64ToBytes(e.payload.data));
  });
  await listen<ExitPayload>("term://exit", (e) => {
    handlers.get(e.payload.termId)?.exit(e.payload.code, e.payload.message);
  });
  await listen<ExitPayload>("term://closed", (e) => {
    handlers.get(e.payload.termId)?.exit(e.payload.code, e.payload.message);
  });
  await listen<TransferEvent>("sftp://transfer", (e) => {
    transferHandlers.get(e.payload.termId)?.(e.payload);
  });
}

export function attachTerm(termId: string, h: TermHandlers): () => void {
  handlers.set(termId, h);
  return () => {
    if (handlers.get(termId) === h) handlers.delete(termId);
  };
}

export function attachTransfer(
  termId: string,
  h: (e: TransferEvent) => void,
): () => void {
  transferHandlers.set(termId, h);
  return () => {
    if (transferHandlers.get(termId) === h) transferHandlers.delete(termId);
  };
}
