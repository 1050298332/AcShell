import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";

/**
 * 写入系统剪贴板。
 * 使用 Tauri 原生剪贴板插件，不经过 WebView 的 navigator.clipboard，
 * 避免 WKWebView / WebView2 弹出「是否允许访问剪贴板」的权限确认。
 */
export async function writeClipboard(text: string): Promise<void> {
  await writeText(text);
}

/** 读取系统剪贴板文本（失败时抛错，由调用方决定如何提示）。 */
export async function readClipboard(): Promise<string> {
  const text = await readText();
  return text ?? "";
}
