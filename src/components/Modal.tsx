import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconClose } from "./Icons";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

export function Modal({
  title,
  subtitle,
  icon,
  children,
  footer,
  onClose,
  wide,
  xl,
  editor,
  className,
}: {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  xl?: boolean;
  editor?: boolean;
  className?: string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // 在首次渲染时、子组件的 autoFocus / useEffect 之前记录触发元素，
  // 否则关闭时会把焦点还给弹窗内部的输入框。
  const previousFocusRef = useRef<HTMLElement | null | undefined>(undefined);
  if (previousFocusRef.current === undefined) {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusIntoDialog = () => {
      const body = dialog.querySelector(".modal-body");
      const auto = dialog.querySelector<HTMLElement>("[data-autofocus]");
      const input = body?.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])',
      );
      const button = body?.querySelector<HTMLElement>("button:not([disabled])");
      const target = auto ?? input ?? button ?? dialog;
      if (target === dialog) dialog.focus();
      else target.focus();
    };
    // 子组件若已把焦点放进输入框（如密码弹窗），不要抢走
    if (!dialog.contains(document.activeElement)) focusIntoDialog();

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      // 嵌套弹窗时只由最上层弹窗处理 Esc / Tab 焦点循环
      const masks = document.querySelectorAll(".modal-mask");
      if (masks.length > 0 && masks[masks.length - 1] !== dialog.closest(".modal-mask")) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.tabIndex !== -1 && el.getClientRects().length > 0,
      );
      if (items.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !dialog.contains(active) || active === dialog) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active) || active === dialog) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const previous = previousFocusRef.current;
      if (previous && previous !== document.body && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        className={`modal ${wide ? "wide" : ""} ${xl ? "xl" : ""} ${editor ? "editor" : ""} ${
          className ?? ""
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className="modal-head">
          {icon && <span className="modal-head-icon">{icon}</span>}
          <div className="modal-head-text">
            <h3>{title}</h3>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭弹窗"
            title="关闭（Esc）"
          >
            <IconClose size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function PromptDialog({
  title,
  label,
  placeholder,
  hint,
  password,
  confirmText = "确定",
  busy,
  error,
  initial = "",
  remember,
  onRememberChange,
  rememberLabel = "记住密码（加密保存在本机）",
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  placeholder?: string;
  hint?: ReactNode;
  password?: boolean;
  confirmText?: string;
  busy?: boolean;
  error?: string;
  initial?: string;
  remember?: boolean;
  onRememberChange?: (value: boolean) => void;
  rememberLabel?: string;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={busy || (password ? false : !value.trim())}
            onClick={() => onSubmit(value)}
          >
            {busy ? "处理中…" : confirmText}
          </button>
        </>
      }
    >
      {error && <div className="error-box" style={{ marginBottom: 12 }}>{error}</div>}
      <div className="field" style={{ marginBottom: 4 }}>
        <label>{label}</label>
        <input
          ref={ref}
          type={password ? "password" : "text"}
          value={value}
          placeholder={placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) onSubmit(value);
          }}
        />
      </div>
      {onRememberChange && (
        <label className="remember-row">
          <input
            type="checkbox"
            checked={!!remember}
            onChange={(e) => onRememberChange(e.target.checked)}
          />
          <span>{rememberLabel}</span>
        </label>
      )}
      {hint && <div className="hint">{hint}</div>}
    </Modal>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmText = "删除",
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  message: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className={danger ? "btn danger" : "btn primary"} onClick={onConfirm}>
            {confirmText}
          </button>
        </>
      }
    >
      <div style={{ fontSize: 13, lineHeight: 1.8, color: "var(--text-dim)" }}>{message}</div>
    </Modal>
  );
}
