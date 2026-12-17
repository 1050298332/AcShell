import { useCallback, useEffect, useRef, useState } from "react";
import { errText } from "../lib/api";
import { Modal } from "./Modal";
import { IconEdit } from "./Icons";

/**
 * 内置文本编辑器弹窗（本地文件与 SFTP 文本文件共用）。
 * 支持 ⌘/Ctrl+S 保存、Tab 缩进、未保存修改提示与读取失败重试。
 */
export function TextEditorDialog({
  name,
  path,
  load,
  save,
  onSaved,
  onToast,
  onClose,
}: {
  name: string;
  path: string;
  load: () => Promise<string>;
  save: (content: string) => Promise<void>;
  onSaved?: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  textRef.current = text;

  const loadRef = useRef(load);
  loadRef.current = load;
  const saveRef = useRef(save);
  saveRef.current = save;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const dirty = !loading && !error && text !== original;

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const content = await loadRef.current();
      setText(content);
      setOriginal(content);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    reload();
  }, [path, reload]);

  const handleSave = useCallback(async () => {
    if (saving || loading || error) return;
    if (textRef.current === original && !dirty) return;
    setSaving(true);
    try {
      await saveRef.current(textRef.current);
      setOriginal(textRef.current);
      onToastRef.current(`已保存 ${name}`, "ok");
      onSavedRef.current?.();
    } catch (e) {
      onToastRef.current(`保存失败：${errText(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }, [saving, loading, error, dirty, original, name]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSave]);

  const status = loading
    ? "正在读取…"
    : error
      ? "读取失败"
      : saving
        ? "保存中…"
        : dirty
          ? "有未保存的修改"
          : "已保存";

  return (
    <Modal
      editor
      title="编辑文本"
      subtitle={path}
      icon={<IconEdit size={16} />}
      onClose={onClose}
      footer={
        <>
          <span className={`editor-status ${dirty ? "dirty" : ""} ${error ? "error" : ""}`}>
            {dirty && <span className="editor-dot" />}
            {status}
          </span>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn primary"
            disabled={loading || saving || !!error || !dirty}
            onClick={() => void handleSave()}
            title="保存（⌘/Ctrl + S）"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      {loading && (
        <div className="editor-placeholder">
          <span className="spinner" />
          <span>正在读取文件内容…</span>
        </div>
      )}
      {!loading && error && (
        <div className="editor-placeholder">
          <div className="error-box" style={{ maxWidth: 460, width: "100%" }}>
            {error}
          </div>
          <div className="editor-placeholder-actions">
            <button className="btn sm" onClick={() => void reload()}>
              重试
            </button>
          </div>
          <div className="hint">内置编辑器仅支持 2 MB 以内的 UTF-8 文本文件。</div>
        </div>
      )}
      {!loading && !error && (
        <textarea
          ref={taRef}
          className="editor-textarea"
          value={text}
          wrap="off"
          spellCheck={false}
          autoFocus
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Tab" && !e.shiftKey) {
              e.preventDefault();
              const ta = e.currentTarget;
              const start = ta.selectionStart;
              const end = ta.selectionEnd;
              const next = text.slice(0, start) + "  " + text.slice(end);
              setText(next);
              requestAnimationFrame(() => {
                ta.selectionStart = ta.selectionEnd = start + 2;
              });
            }
          }}
        />
      )}
    </Modal>
  );
}
