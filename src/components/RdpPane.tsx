import { useEffect, useRef } from "react";
import type { Session, Tab, TabStatus } from "../types";
import { api, errText } from "../lib/api";

/// 与 `rdp-helper/src/protocol.rs` 保持一致的输入消息类型
const INPUT_MOVE = 1;
const INPUT_BUTTON = 2;
const INPUT_WHEEL = 3;
const INPUT_KEY = 4;
const INPUT_RESIZE = 5;
const INPUT_RELEASE_ALL = 6;
const INPUT_CTRL_ALT_DEL = 7;
const INPUT_TEXT = 8;

const KIND_IMAGE = 1;

/// KeyboardEvent.code → IBM PC 扫描码（set 1）。扩展键用 0xE0 前缀，
/// 与 IronRDP 的 `Scancode::from_u16` 约定一致。
const SCANCODES: Record<string, number> = {
  Escape: 0x01,
  Digit1: 0x02,
  Digit2: 0x03,
  Digit3: 0x04,
  Digit4: 0x05,
  Digit5: 0x06,
  Digit6: 0x07,
  Digit7: 0x08,
  Digit8: 0x09,
  Digit9: 0x0a,
  Digit0: 0x0b,
  Minus: 0x0c,
  Equal: 0x0d,
  Backspace: 0x0e,
  Tab: 0x0f,
  KeyQ: 0x10,
  KeyW: 0x11,
  KeyE: 0x12,
  KeyR: 0x13,
  KeyT: 0x14,
  KeyY: 0x15,
  KeyU: 0x16,
  KeyI: 0x17,
  KeyO: 0x18,
  KeyP: 0x19,
  BracketLeft: 0x1a,
  BracketRight: 0x1b,
  Enter: 0x1c,
  ControlLeft: 0x1d,
  KeyA: 0x1e,
  KeyS: 0x1f,
  KeyD: 0x20,
  KeyF: 0x21,
  KeyG: 0x22,
  KeyH: 0x23,
  KeyJ: 0x24,
  KeyK: 0x25,
  KeyL: 0x26,
  Semicolon: 0x27,
  Quote: 0x28,
  Backquote: 0x29,
  ShiftLeft: 0x2a,
  Backslash: 0x2b,
  KeyZ: 0x2c,
  KeyX: 0x2d,
  KeyC: 0x2e,
  KeyV: 0x2f,
  KeyB: 0x30,
  KeyN: 0x31,
  KeyM: 0x32,
  Comma: 0x33,
  Period: 0x34,
  Slash: 0x35,
  ShiftRight: 0x36,
  NumpadMultiply: 0x37,
  AltLeft: 0x38,
  Space: 0x39,
  CapsLock: 0x3a,
  F1: 0x3b,
  F2: 0x3c,
  F3: 0x3d,
  F4: 0x3e,
  F5: 0x3f,
  F6: 0x40,
  F7: 0x41,
  F8: 0x42,
  F9: 0x43,
  F10: 0x44,
  NumLock: 0x45,
  ScrollLock: 0x46,
  Numpad7: 0x47,
  Numpad8: 0x48,
  Numpad9: 0x49,
  NumpadSubtract: 0x4a,
  Numpad4: 0x4b,
  Numpad5: 0x4c,
  Numpad6: 0x4d,
  NumpadAdd: 0x4e,
  Numpad1: 0x4f,
  Numpad2: 0x50,
  Numpad3: 0x51,
  Numpad0: 0x52,
  NumpadDecimal: 0x53,
  IntlBackslash: 0x56,
  F11: 0x57,
  F12: 0x58,
  NumpadEnter: 0xe01c,
  ControlRight: 0xe01d,
  NumpadDivide: 0xe035,
  PrintScreen: 0xe037,
  AltRight: 0xe038,
  Home: 0xe047,
  ArrowUp: 0xe048,
  PageUp: 0xe049,
  ArrowLeft: 0xe04b,
  ArrowRight: 0xe04d,
  End: 0xe04f,
  ArrowDown: 0xe050,
  PageDown: 0xe051,
  Insert: 0xe052,
  Delete: 0xe053,
  MetaLeft: 0xe05b,
  MetaRight: 0xe05c,
  ContextMenu: 0xe05d,
};

type SizeMsg = { type: "size"; width: number; height: number };
type StatusMsg = { type: "status"; state: string; message?: string | null };
type ServerMsg = SizeMsg | StatusMsg;

export function RdpPane({
  tab,
  session,
  active,
  onStatus,
  onRetry,
  onCloseTab,
}: {
  tab: Tab;
  session: Session;
  active: boolean;
  onStatus: (termId: string, status: TabStatus, error?: string) => void;
  onRetry: (termId: string) => void;
  onCloseTab: (termId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    const view = viewRef.current;
    const canvas = canvasRef.current;
    if (!view || !canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      onStatusRef.current(tab.id, "error", "当前环境不支持 Canvas 2D");
      return;
    }

    const termId = tab.id;
    let disposed = false;
    let settledError = false;
    let opened = false;
    let ws: WebSocket | null = null;
    let moveX = 0;
    let moveY = 0;
    let moveScheduled = false;
    let lastResize = { w: 0, h: 0 };

    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const initialW = Math.max(800, Math.min(4096, Math.round((view.clientWidth || 1280) * dpr)));
    const initialH = Math.max(600, Math.min(4096, Math.round((view.clientHeight || 800) * dpr)));

    function send(data: ArrayBuffer | Uint8Array) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(data instanceof Uint8Array ? data.buffer : data);
      }
    }

    function sendInput(bytes: Uint8Array) {
      send(bytes);
    }

    function sendMove() {
      moveScheduled = false;
      const bytes = new Uint8Array(5);
      bytes[0] = INPUT_MOVE;
      new DataView(bytes.buffer).setUint16(1, moveX, true);
      new DataView(bytes.buffer).setUint16(3, moveY, true);
      sendInput(bytes);
    }

    function pointer(ev: MouseEvent) {
      const rect = canvas!.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
      const x = Math.round(((ev.clientX - rect.left) / rect.width) * canvas!.width);
      const y = Math.round(((ev.clientY - rect.top) / rect.height) * canvas!.height);
      return {
        x: Math.max(0, Math.min(canvas!.width - 1, x)),
        y: Math.max(0, Math.min(canvas!.height - 1, y)),
      };
    }

    function sendButton(ev: MouseEvent, pressed: boolean) {
      const { x, y } = pointer(ev);
      const bytes = new Uint8Array(8);
      bytes[0] = INPUT_BUTTON;
      bytes[1] = ev.button;
      bytes[2] = pressed ? 1 : 0;
      const dv = new DataView(bytes.buffer);
      dv.setUint16(3, x, true);
      dv.setUint16(5, y, true);
      sendInput(bytes);
    }

    function sendText(text: string) {
      if (!text) return;
      const body = new TextEncoder().encode(text);
      const bytes = new Uint8Array(body.length + 1);
      bytes[0] = INPUT_TEXT;
      bytes.set(body, 1);
      sendInput(bytes);
    }

    // ---- 鼠标 ----
    const onMouseMove = (ev: MouseEvent) => {
      const { x, y } = pointer(ev);
      moveX = x;
      moveY = y;
      if (!moveScheduled) {
        moveScheduled = true;
        requestAnimationFrame(() => {
          if (!disposed) sendMove();
        });
      }
    };
    const onMouseDown = (ev: MouseEvent) => {
      ev.preventDefault();
      inputRef.current?.focus();
      sendButton(ev, true);
    };
    const onMouseUp = (ev: MouseEvent) => sendButton(ev, false);
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const { x, y } = pointer(ev);
      const scale = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? 400 : 1;
      const deltaY = ev.deltaY * scale;
      const deltaX = ev.deltaX * scale;
      let units = 0;
      let horizontal = false;
      if (Math.abs(deltaY) >= Math.abs(deltaX)) {
        units = Math.round(-deltaY / 120);
        horizontal = false;
      } else {
        units = Math.round(deltaX / 120);
        horizontal = true;
      }
      if (units === 0) units = deltaY < 0 || deltaX > 0 ? 1 : -1;
      units = Math.max(-20, Math.min(20, units));
      const bytes = new Uint8Array(8);
      bytes[0] = INPUT_WHEEL;
      const dv = new DataView(bytes.buffer);
      dv.setInt16(1, units, true);
      bytes[3] = horizontal ? 1 : 0;
      dv.setUint16(4, x, true);
      dv.setUint16(6, y, true);
      sendInput(bytes);
    };
    const onContextMenu = (ev: Event) => ev.preventDefault();

    // ---- 键盘 ----
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.key === "Process") return;
      // 本地剪贴板：放行 paste 事件，把文本作为 Unicode 输入发过去
      if ((ev.ctrlKey || ev.metaKey) && ev.code === "KeyV") return;
      const code = SCANCODES[ev.code];
      if (code === undefined) return;
      ev.preventDefault();
      const bytes = new Uint8Array(4);
      bytes[0] = INPUT_KEY;
      new DataView(bytes.buffer).setUint16(1, code, true);
      bytes[3] = 1;
      sendInput(bytes);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      const code = SCANCODES[ev.code];
      if (code === undefined) return;
      ev.preventDefault();
      const bytes = new Uint8Array(4);
      bytes[0] = INPUT_KEY;
      new DataView(bytes.buffer).setUint16(1, code, true);
      bytes[3] = 0;
      sendInput(bytes);
    };
    let composing = false;
    const onCompositionStart = () => {
      composing = true;
    };
    const onCompositionEnd = (ev: CompositionEvent) => {
      composing = false;
      sendText(ev.data);
      if (inputRef.current) inputRef.current.value = "";
    };
    const onInput = (ev: Event) => {
      if (composing) return;
      const el = ev.currentTarget as HTMLTextAreaElement;
      const value = el.value;
      el.value = "";
      if (value) sendText(value);
    };
    const onPaste = (ev: ClipboardEvent) => {
      ev.preventDefault();
      const text = ev.clipboardData?.getData("text") ?? "";
      sendText(text);
    };
    const onBlur = () => {
      sendInput(new Uint8Array([INPUT_RELEASE_ALL]));
    };

    canvas.addEventListener("mousemove", onMouseMove);
    canvas.addEventListener("mousedown", onMouseDown);
    // 在画面外松开鼠标也要把按键状态发出去，避免远端一直按着
    window.addEventListener("mouseup", onMouseUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", onContextMenu);
    view.addEventListener("contextmenu", onContextMenu);
    const input = inputRef.current;
    input?.addEventListener("keydown", onKeyDown);
    input?.addEventListener("keyup", onKeyUp);
    input?.addEventListener("compositionstart", onCompositionStart);
    input?.addEventListener("compositionend", onCompositionEnd);
    input?.addEventListener("input", onInput);
    input?.addEventListener("paste", onPaste);
    input?.addEventListener("blur", onBlur);

    // 容器尺寸变化时通知远端调整桌面分辨率
    let resizeTimer = 0;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed || !opened) return;
        const w = Math.max(800, Math.min(4096, Math.round((view.clientWidth || 1280) * dpr)));
        const h = Math.max(600, Math.min(4096, Math.round((view.clientHeight || 800) * dpr)));
        if (Math.abs(w - lastResize.w) < 32 && Math.abs(h - lastResize.h) < 32) return;
        lastResize = { w, h };
        const bytes = new Uint8Array(5);
        bytes[0] = INPUT_RESIZE;
        const dv = new DataView(bytes.buffer);
        dv.setUint16(1, w, true);
        dv.setUint16(3, h, true);
        sendInput(bytes);
      }, 500);
    });
    observer.observe(view);

    function handleText(text: string) {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(text) as ServerMsg;
      } catch {
        return;
      }
      if (msg.type === "size") {
        if (canvas!.width !== msg.width || canvas!.height !== msg.height) {
          canvas!.width = msg.width;
          canvas!.height = msg.height;
          ctx!.imageSmoothingEnabled = false;
        }
        return;
      }
      if (msg.type === "status") {
        if (msg.state === "open") {
          opened = true;
          onStatusRef.current(termId, "open");
          inputRef.current?.focus();
        } else if (msg.state === "error") {
          settledError = true;
          onStatusRef.current(termId, "error", msg.message || "RDP 连接失败");
        } else if (msg.state === "closed") {
          settledError = true;
          onStatusRef.current(termId, "closed", msg.message || "RDP 会话已结束");
        }
      }
    }

    function handleBinary(buffer: ArrayBuffer) {
      const dv = new DataView(buffer);
      if (dv.byteLength < 9 || dv.getUint8(0) !== KIND_IMAGE) return;
      const x = dv.getUint16(1, true);
      const y = dv.getUint16(3, true);
      const w = dv.getUint16(5, true);
      const h = dv.getUint16(7, true);
      const need = 9 + w * h * 4;
      if (w === 0 || h === 0 || buffer.byteLength < need) return;
      // ImageData 需要独占一段 RGBA 数据，避免受消息缓冲区生命周期影响
      const pixels = new Uint8ClampedArray(w * h * 4);
      pixels.set(new Uint8Array(buffer, 9, w * h * 4));
      ctx!.putImageData(new ImageData(pixels, w, h), x, y);
    }

    (async () => {
      try {
        const info = await api.rdpStart(termId, session.id, {
          user: tab.loginUser,
          password: tab.password,
          width: initialW,
          height: initialH,
        });
        if (disposed) {
          api.rdpStop(termId).catch(() => {});
          return;
        }
        lastResize = { w: initialW, h: initialH };
        ws = new WebSocket(`ws://127.0.0.1:${info.wsPort}/ws/${info.token}`);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;

        ws.onmessage = (ev) => {
          if (disposed) return;
          if (typeof ev.data === "string") handleText(ev.data);
          else if (ev.data instanceof ArrayBuffer) handleBinary(ev.data);
        };
        ws.onerror = () => {
          if (disposed || settledError) return;
          settledError = true;
          onStatusRef.current(termId, "error", "无法连接本机 RDP 引擎，请查看日志");
        };
        ws.onclose = () => {
          if (disposed || settledError) return;
          settledError = true;
          onStatusRef.current(
            termId,
            opened ? "closed" : "error",
            opened
              ? "RDP 连接已断开（可能是网络中断或远端注销）"
              : "RDP 引擎未建立连接就退出了，请检查主机、端口和凭据",
          );
        };
      } catch (e) {
        if (!disposed && !settledError) {
          settledError = true;
          onStatusRef.current(termId, "error", errText(e));
        }
      }
    })();

    return () => {
      disposed = true;
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      canvas.removeEventListener("mousemove", onMouseMove);
      canvas.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", onMouseUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      view.removeEventListener("contextmenu", onContextMenu);
      input?.removeEventListener("keydown", onKeyDown);
      input?.removeEventListener("keyup", onKeyUp);
      input?.removeEventListener("compositionstart", onCompositionStart);
      input?.removeEventListener("compositionend", onCompositionEnd);
      input?.removeEventListener("input", onInput);
      input?.removeEventListener("paste", onPaste);
      input?.removeEventListener("blur", onBlur);
      const sock = wsRef.current;
      wsRef.current = null;
      if (sock) {
        sock.onmessage = null;
        sock.onerror = null;
        sock.onclose = null;
        try {
          sock.close();
        } catch {
          /* ignore */
        }
      }
      api.rdpStop(termId).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.attempt]);

  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(id);
  }, [active]);

  function toggleFullscreen() {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      wrap.requestFullscreen().catch(() => {});
    }
    window.setTimeout(() => inputRef.current?.focus(), 60);
  }

  function ctrlAltDel() {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(new Uint8Array([INPUT_CTRL_ALT_DEL]));
    }
    inputRef.current?.focus();
  }

  return (
    <div className="vnc-wrap rdp-wrap" ref={wrapRef}>
      <div className="vnc-toolbar">
        <span className="vnc-tip">
          {session.host}:{session.port || 3389}
          <span className="vnc-hint">点击画面后即可操作</span>
        </span>
        <span className="vnc-spacer" />
        <button className="btn sm" title="发送 Ctrl+Alt+Del" onClick={ctrlAltDel}>
          Ctrl+Alt+Del
        </button>
        <button className="btn sm" title="全屏显示远程桌面" onClick={toggleFullscreen}>
          全屏
        </button>
      </div>

      <div className="vnc-view rdp-view" ref={viewRef}>
        <canvas ref={canvasRef} className="rdp-canvas" width={1280} height={800} />
        <textarea
          ref={inputRef}
          className="rdp-input"
          aria-label="远程键盘输入"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {tab.status === "connecting" && (
          <div className="term-overlay">
            <span className="spinner" />
            正在连接 RDP {session.name || session.host}…
          </div>
        )}
        {tab.status === "closed" && (
          <button
            className="term-reconnect"
            onClick={() => onRetry(tab.id)}
            title="重新连接远程桌面"
          >
            ↻ 重新连接
          </button>
        )}
        {tab.status === "error" && (
          <div className="term-overlay error">
            <div className="term-error">
              <div className="term-error-title">RDP 连接失败</div>
              <pre className="term-error-msg">{tab.error}</pre>
              <div className="term-error-actions">
                <button className="btn primary" onClick={() => onRetry(tab.id)}>
                  重试
                </button>
                <button className="btn" onClick={() => onCloseTab(tab.id)}>
                  关闭标签
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
