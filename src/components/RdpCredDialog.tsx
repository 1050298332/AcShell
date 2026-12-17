import { useState } from "react";
import type { Session } from "../types";
import { Modal } from "./Modal";
import { IconLock } from "./Icons";

/// RDP 登录框。Windows 账号支持 `域\用户名` 写法；勾选「记住密码」后
/// 凭据会经后端 AES-256-GCM 加密保存到本机凭据库。
export function RdpCredDialog({
  session,
  error,
  onSubmit,
  onClose,
}: {
  session: Session;
  error?: string;
  onSubmit: (creds: { username: string; password: string; remember: boolean }) => void;
  onClose: () => void;
}) {
  const [username, setUsername] = useState(session.user || "");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [errorLocal, setErrorLocal] = useState<string | undefined>();

  const valid = username.trim().length > 0;

  function submit() {
    if (!valid) {
      setErrorLocal("请填写用户名");
      return;
    }
    onSubmit({ username: username.trim(), password, remember });
  }

  return (
    <Modal
      title={`登录 RDP · ${session.name || session.host}`}
      subtitle="Windows 远程桌面需要账号与密码"
      icon={
        <span style={{ color: "#ffb454", display: "inline-flex" }}>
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
      {(error || errorLocal) && (
        <div className="error-box" style={{ marginBottom: 12 }}>
          {errorLocal || error}
        </div>
      )}

      <div className="field">
        <label>用户名</label>
        <input
          autoFocus
          value={username}
          spellCheck={false}
          placeholder="Administrator 或 CORP\\alice"
          onChange={(e) => {
            setUsername(e.target.value);
            setErrorLocal(undefined);
          }}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <div className="hint">域账号可以写成 DOMAIN\用户名；本地账号直接填用户名。</div>
      </div>

      <div className="field">
        <label>密码</label>
        <input
          type="password"
          value={password}
          placeholder="输入 Windows 登录密码"
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
      </div>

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
        远程桌面需要目标主机已开启 RDP（默认端口 3389）。认证失败时会清除已保存的密码。
      </div>
    </Modal>
  );
}
