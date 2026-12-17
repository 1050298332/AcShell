import { useCallback, useEffect, useState } from "react";
import type { ForwardInfo, Session } from "../types";
import { api, errText } from "../lib/api";
import { Modal } from "./Modal";

const KIND_LABEL: Record<string, { name: string; flag: string }> = {
  local: { name: "本地转发", flag: "-L" },
  remote: { name: "远程转发", flag: "-R" },
  dynamic: { name: "SOCKS5", flag: "-D" },
};

function where(address: string, port: number) {
  const addr = address.trim() || "127.0.0.1";
  return `${addr}:${port}`;
}

export function ForwardDialog({
  termId,
  session,
  onToast,
  onClose,
}: {
  termId: string;
  session: Session;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
  onClose: () => void;
}) {
  const [running, setRunning] = useState<Record<string, ForwardInfo>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await api.forwardList(termId);
      const map: Record<string, ForwardInfo> = {};
      for (const item of list) map[item.forward.id] = item;
      setRunning(map);
    } catch (e) {
      setError(errText(e));
    }
  }, [termId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function start(id: string) {
    const spec = session.forwards.find((f) => f.id === id);
    if (!spec) return;
    setBusy(id);
    setError(null);
    try {
      await api.forwardStart(termId, spec);
      await refresh();
      onToast(`已启动转发 ${where(spec.bindAddr, spec.bindPort)}`, "ok");
    } catch (e) {
      const msg = errText(e);
      setError(msg);
      onToast(msg, "error");
    } finally {
      setBusy(null);
    }
  }

  async function stop(id: string) {
    setBusy(id);
    setError(null);
    try {
      await api.forwardStop(termId, id);
      await refresh();
      onToast("已停止转发", "info");
    } catch (e) {
      const msg = errText(e);
      setError(msg);
      onToast(msg, "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      title="端口转发"
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      {session.forwards.length === 0 ? (
        <div className="hint" style={{ lineHeight: 1.8 }}>
          这个会话还没有转发规则。
          <br />
          在「编辑连接 → 端口转发」里添加，例如把远端的 3306 映射到本机 13306。
        </div>
      ) : (
        <div className="fwd-list">
          {session.forwards.map((f) => {
            const info = running[f.id];
            const meta = KIND_LABEL[f.kind] ?? KIND_LABEL.local;
            return (
              <div className="fwd-item" key={f.id}>
                <div className="fwd-main">
                  <div className="fwd-title">
                    <span className="fwd-flag">{meta.flag}</span>
                    {meta.name}
                  </div>
                  <div className="fwd-route">
                    {f.kind === "dynamic"
                      ? `本机 ${where(f.bindAddr, f.bindPort)} · SOCKS5 代理`
                      : `${where(f.bindAddr, f.bindPort)} → ${where(f.destHost, f.destPort)}`}
                    {f.autoStart && <span className="fwd-auto">自动</span>}
                  </div>
                </div>
                <div className="fwd-side">
                  {info ? (
                    <span className="fwd-state on">
                      运行中{info.boundPort !== f.bindPort ? ` · :${info.boundPort}` : ""}
                    </span>
                  ) : (
                    <span className="fwd-state">未启动</span>
                  )}
                  {info ? (
                    <button
                      className="btn sm"
                      disabled={busy === f.id}
                      onClick={() => stop(f.id)}
                    >
                      停止
                    </button>
                  ) : (
                    <button
                      className="btn sm primary"
                      disabled={busy === f.id}
                      onClick={() => start(f.id)}
                    >
                      启动
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {error && <div className="form-error" style={{ marginTop: 12 }}>{error}</div>}
    </Modal>
  );
}
