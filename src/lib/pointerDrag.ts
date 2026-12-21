/**
 * 基于 Pointer Events 的拖拽辅助。
 *
 * Tauri 在 macOS / Windows 上开启原生拖放（用于从 Finder / 资源管理器拖入文件）后，
 * 会接管 WebView 的拖放通道，HTML5 DragEvent 在打包后的应用里不会触发。
 * 因此应用内的标签排序、分屏拖拽、管理器停靠与连接排序统一改用指针事件实现。
 */

export interface PointerDragStart {
  button: number;
  clientX: number;
  clientY: number;
  pointerType?: string;
}

export interface PointerDragOptions {
  /** 超过多少像素才视为开始拖拽，避免影响普通点击 */
  threshold?: number;
  onStart: (x: number, y: number, event: PointerEvent) => void;
  onMove: (x: number, y: number, event: PointerEvent) => void;
  onEnd: (
    x: number,
    y: number,
    event: PointerEvent | null,
    cancelled: boolean,
  ) => void;
}

export function beginPointerDrag(
  startEvent: PointerDragStart,
  options: PointerDragOptions,
): void {
  if (startEvent.button !== 0 && startEvent.pointerType !== "touch") return;

  const threshold = options.threshold ?? 5;
  const startX = startEvent.clientX;
  const startY = startEvent.clientY;
  let lastX = startX;
  let lastY = startY;
  let started = false;
  let finished = false;

  const cleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("blur", onCancel);
    window.removeEventListener("keydown", onKey, true);
    document.body.classList.remove("pointer-dragging");
  };

  /** 拖拽结束后浏览器仍会补发一次 click，拦截它避免误触打开 / 切换 */
  const suppressNextClick = () => {
    let removed = false;
    const block = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      removed = true;
      window.removeEventListener("click", block, true);
    };
    window.addEventListener("click", block, true);
    window.setTimeout(() => {
      if (!removed) window.removeEventListener("click", block, true);
    }, 0);
  };

  const finish = (event: PointerEvent | null, cancelled: boolean) => {
    if (finished) return;
    finished = true;
    cleanup();
    try {
      options.onEnd(lastX, lastY, event, cancelled);
    } finally {
      if (started) suppressNextClick();
    }
  };

  function onMove(ev: PointerEvent) {
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (!started) {
      if (Math.hypot(lastX - startX, lastY - startY) < threshold) return;
      started = true;
      document.body.classList.add("pointer-dragging");
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // 忽略选择 API 不可用
      }
      options.onStart(lastX, lastY, ev);
    }
    ev.preventDefault();
    options.onMove(lastX, lastY, ev);
  }

  function onUp(ev: PointerEvent) {
    if (!started) {
      cleanup();
      finished = true;
      return;
    }
    lastX = ev.clientX;
    lastY = ev.clientY;
    finish(ev, false);
  }

  function onCancel(ev: Event) {
    if (!started) {
      cleanup();
      finished = true;
      return;
    }
    finish(ev instanceof PointerEvent ? ev : null, true);
  }

  function onKey(ev: KeyboardEvent) {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    if (!started) {
      cleanup();
      finished = true;
      return;
    }
    finish(null, true);
  }

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("blur", onCancel);
  window.addEventListener("keydown", onKey, true);
}
