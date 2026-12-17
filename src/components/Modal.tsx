import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconClose } from "./Icons";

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
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""} ${xl ? "xl" : ""} ${editor ? "editor" : ""}`}>
        <div className="modal-head">
          {icon && <span className="modal-head-icon">{icon}</span>}
          <div className="modal-head-text">
            <h3>{title}</h3>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="icon-btn" onClick={onClose}>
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
