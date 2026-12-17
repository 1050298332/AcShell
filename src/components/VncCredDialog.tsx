import { useState } from "react";
import type { Session, VncCredentials } from "../types";
import { Modal } from "./Modal";
import { IconLock } from "./Icons";

/// VNC 的凭据提示框。不同服务器要求不同字段（标准 VNC 只要密码，
/// ARD / VeNCrypt 还要用户名），字段由 noVNC 的 credentialsrequired 事件给出。
export function VncCredDialog({
  session,
  types,
  onSubmit,
  onClose,
}: {
  session: Session;
  types: string[];
  onSubmit: (creds: VncCredentials, remember: boolean) => void;
  onClose: () => void;
}) {
  const wantUser = types.includes("username");
  const wantTarget = types.includes("target");
  const [username, setUsername] = useState(session.user || "");
  const [password, setPassword] = useState("");
  const [target, setTarget] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | undefined>();

  const valid = !wantUser || username.trim().length > 0;

  function submit() {
    if (!valid) {
      setError("请填写用户名");
      return;
    }
    const creds: VncCredentials = {};
    if (wantUser) creds.username = username.trim();
    creds.password = password;
    if (wantTarget) creds.target = target.trim();
    onSubmit(creds, remember);
  }

  return (
    <Modal
      title={`登录 VNC · ${session.name || session.host}`}
      subtitle="服务器要求输入登录凭据"
      icon={
        <span style={{ color: "#c792ea", display: "inline-flex" }}>
          <IconLock size={16} />
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={!valid} onClick={submit}>
            连接
          </button>
        </>
      }
    >
      {error && (
        <div className="error-box" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}

      {wantUser && (
        <div className="field">
          <label>用户名</label>
          <input
            autoFocus
            value={username}
            spellCheck={false}
            placeholder="VNC / 系统账号"
            onChange={(e) => {
              setUsername(e.target.value);
              setError(undefined);
            }}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </div>
      )}

      <div className="field">
        <label>密码</label>
        <input
          autoFocus={!wantUser}
          type="password"
          value={password}
          placeholder="输入 VNC 密码"
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
      </div>

      {wantTarget && (
        <div className="field">
          <label>目标（XVP）</label>
          <input
            value={target}
            spellCheck={false}
            placeholder="留空表示默认"
            onChange={(e) => setTarget(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </div>
      )}

      <label className="remember-row" style={{ marginBottom: 10 }}>
        <input
          type="checkbox"
          checked={remember}
          onChange={(e) => setRemember(e.target.checked)}
        />
        <span>
          记住密码
          <em>AES-256-GCM 加密保存在本机，下次连接无需再次输入</em>
        </span>
      </label>

      <div className="hint">
        部分服务器（如 macOS 屏幕共享）要求填写系统用户名和密码。认证失败时会清除已保存的密码。
      </div>
    </Modal>
  );
}
