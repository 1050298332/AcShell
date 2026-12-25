import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { AuthKind, Forward, Session, SessionKind } from "../types";
import { emptySession } from "../types";
import { Modal } from "./Modal";
import { SESSION_COLORS } from "../lib/colors";
import { api } from "../lib/api";
import {
  IconChevron,
  IconEye,
  IconEyeOff,
  IconKey,
  IconLock,
  IconMonitor,
  IconScreen,
  IconTerminal,
} from "./Icons";

export interface SessionSecretInput {
  password: string;
  remember: boolean;
  username?: string;
}

const KIND_META: {
  kind: SessionKind;
  label: string;
  desc: string;
  color: string;
  icon: ReactNode;
}[] = [
  {
    kind: "ssh",
    label: "SSH 终端",
    desc: "Shell · SFTP · 转发",
    color: "#5aa9ff",
    icon: <IconTerminal size={18} />,
  },
  {
    kind: "rdp",
    label: "RDP 桌面",
    desc: "Windows 远程桌面",
    color: "#ffb454",
    icon: <IconMonitor size={18} />,
  },
  {
    kind: "vnc",
    label: "VNC 桌面",
    desc: "图形远程桌面",
    color: "#c792ea",
    icon: <IconScreen size={18} />,
  },
  {
    kind: "local",
    label: "本机终端",
    desc: "本地 Shell · 本机文件",
    color: "#7fe08c",
    icon: <IconTerminal size={18} />,
  },
];

function kindMeta(kind: SessionKind) {
  return KIND_META.find((k) => k.kind === kind) ?? KIND_META[0];
}

function needsPassword(form: Session) {
  if (form.kind === "rdp" || form.kind === "vnc") return true;
  return form.kind === "ssh" && form.auth === "password";
}

export function SessionDialog({
  initial,
  groups,
  sessions,
  onSave,
  onClose,
}: {
  initial?: Session | null;
  groups: string[];
  sessions: Session[];
  onSave: (s: Session, secret?: SessionSecretInput) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<Session>(initial ?? emptySession());
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(
    () =>
      !!initial &&
      initial.kind === "ssh" &&
      (!!initial.jumpId ||
        initial.forwards.length > 0 ||
        initial.x11 ||
        !!initial.remoteDir.trim()),
  );
  const set = (patch: Partial<Session>) => setForm((f) => ({ ...f, ...patch }));
  const isNew = !initial?.id;
  const meta = kindMeta(form.kind);

  // 编辑会话时读回已保存的凭据（仅用于回显与覆盖保存）
  useEffect(() => {
    if (!initial?.id) return;
    let alive = true;
    api
      .secretGet(initial.id)
      .then((sec) => {
        if (!alive || !sec) return;
        setHasSaved(true);
        setPassword(sec.password || "");
        setRemember(true);
        if ((initial.kind === "rdp" || initial.kind === "vnc") && sec.username) {
          setForm((f) => ({ ...f, user: sec.username || f.user }));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [initial?.id, initial?.kind]);

  const valid =
    form.name.trim().length > 0 && (form.kind === "local" || form.host.trim().length > 0);

  const jumpOptions = sessions.filter((s) => s.kind === "ssh" && s.id && s.id !== form.id);

  function pickKind(k: SessionKind) {
    const from = form.kind;
    const port =
      k === "ssh"
        ? from === "ssh"
          ? form.port || 22
          : 22
        : k === "vnc"
          ? from === "vnc"
            ? form.port || 5900
            : 5900
          : k === "rdp"
            ? from === "rdp"
              ? form.port || 3389
              : 3389
            : form.port;
    // SSH 默认的 root 对 VNC / RDP 没意义；切回 SSH 时补上默认用户
    const user =
      k === "vnc" || k === "rdp"
        ? form.user.trim() === "root"
          ? ""
          : form.user
        : k === "ssh"
          ? form.user || "root"
          : form.user;
    set({
      kind: k,
      name: form.name || (k === "local" ? "本机终端" : ""),
      port,
      user,
    });
    setShowPassword(false);
  }

  const setForward = (id: string, patch: Partial<Forward>) =>
    setForm((f) => ({
      ...f,
      forwards: f.forwards.map((x) => (x.id === id ? { ...x, ...patch } : x)),
    }));

  const addForward = () =>
    setForm((f) => ({
      ...f,
      forwards: [
        ...f.forwards,
        {
          id: crypto.randomUUID(),
          kind: "local",
          bindAddr: "127.0.0.1",
          bindPort: 0,
          destHost: "",
          destPort: 0,
          autoStart: true,
        },
      ],
    }));

  const removeForward = (id: string) =>
    setForm((f) => ({ ...f, forwards: f.forwards.filter((x) => x.id !== id) }));

  async function browseKey() {
    const picked = await openDialog({
      title: "选择私钥文件",
      multiple: false,
      directory: false,
      defaultPath: "~/.ssh",
    });
    if (typeof picked === "string") set({ keyPath: picked });
  }

  function submit() {
    if (!valid) return;
    const saved: Session = {
      ...form,
      id: form.id || crypto.randomUUID(),
      name: form.name.trim(),
      host: form.host.trim(),
      user: form.user.trim(),
      port:
        Number(form.port) ||
        (form.kind === "vnc" ? 5900 : form.kind === "rdp" ? 3389 : form.kind === "ssh" ? 22 : 0),
      group: form.group.trim(),
    };
    let secret: SessionSecretInput | undefined;
    if (needsPassword(form)) {
      secret = {
        password,
        remember,
        username: form.kind === "rdp" || form.kind === "vnc" ? saved.user : undefined,
      };
    } else if (hasSaved) {
      // 改成私钥 / agent 认证后清掉遗留的已保存密码
      secret = { password: "", remember: false };
    }
    onSave(saved, secret);
  }

  const sectionCls = "sd-section";

  return (
    <Modal
      title={isNew ? "新建连接" : "编辑连接"}
      subtitle={
        isNew ? "选择连接类型，填写主机与登录方式" : `修改「${initial?.name || "未命名"}」的连接配置`
      }
      icon={
        <span className="sd-title-icon" style={{ color: meta.color }}>
          {meta.icon}
        </span>
      }
      xl
      onClose={onClose}
      footer={
        <>
          <span className="sd-foot-hint">
            <IconLock size={11} /> 勾选记住密码后会使用 AES-256-GCM 加密保存在本机
          </span>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={!valid} onClick={submit}>
            {isNew ? "创建连接" : "保存修改"}
          </button>
        </>
      }
    >
      <div className="sd-kinds" role="tablist" aria-label="连接类型">
        {KIND_META.map((k) => (
          <button
            key={k.kind}
            type="button"
            role="tab"
            aria-selected={form.kind === k.kind}
            className={`sd-kind ${form.kind === k.kind ? "on" : ""}`}
            style={{ "--sd-accent": k.color } as CSSProperties}
            onClick={() => pickKind(k.kind)}
          >
            <span className="sd-kind-icon">{k.icon}</span>
            <span className="sd-kind-text">
              <span className="sd-kind-label">{k.label}</span>
              <span className="sd-kind-desc">{k.desc}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="sd-grid">
        <section className={`${sectionCls} sd-span-2`}>
          <div className="sd-card">
            <div className="sd-field">
              <label>连接名称</label>
              <input
                autoFocus
                value={form.name}
                placeholder={
                  form.kind === "local"
                    ? "例如：本机 zsh"
                    : form.kind === "vnc"
                      ? "例如：会议室大屏"
                      : form.kind === "rdp"
                        ? "例如：财务 Windows 主机"
                        : "例如：生产环境 Web-01"
                }
                onChange={(e) => set({ name: e.target.value })}
                onKeyDown={(e) => e.key === "Enter" && submit()}
              />
            </div>

            {form.kind === "local" ? (
              <div className="sd-field">
                <label>Shell 路径（留空自动探测）</label>
                <input
                  value={form.shell}
                  placeholder="默认使用 $SHELL，例如 /bin/zsh、/bin/bash"
                  spellCheck={false}
                  onChange={(e) => set({ shell: e.target.value })}
                />
                <div className="sd-hint">留空时自动读取当前用户的默认 Shell。</div>
              </div>
            ) : (
              <div className="sd-row">
                <div className="sd-field sd-grow">
                  <label>主机地址</label>
                  <input
                    value={form.host}
                    placeholder={
                      form.kind === "rdp"
                        ? "192.168.1.50 或 pc.example.com"
                        : form.kind === "vnc"
                          ? "192.168.1.20 或 vnc.example.com"
                          : "192.168.1.10 或 server.example.com"
                    }
                    spellCheck={false}
                    onChange={(e) => set({ host: e.target.value })}
                    onKeyDown={(e) => e.key === "Enter" && submit()}
                  />
                </div>
                <div className="sd-field sd-port">
                  <label>端口</label>
                  <input
                    type="number"
                    value={form.port}
                    placeholder={form.kind === "rdp" ? "3389" : form.kind === "vnc" ? "5900" : "22"}
                    onChange={(e) => set({ port: Number(e.target.value) })}
                  />
                </div>
              </div>
            )}

            {form.kind !== "local" && (
              <div className="sd-row">
                <div className="sd-field sd-grow">
                  <label>{form.kind === "vnc" ? "用户名（可选）" : "用户名"}</label>
                  <input
                    value={form.user}
                    placeholder={
                      form.kind === "rdp"
                        ? "Administrator 或 CORP\\alice"
                        : form.kind === "vnc"
                          ? "macOS 屏幕共享 / ARD 认证时需要"
                          : "root"
                    }
                    spellCheck={false}
                    onChange={(e) => set({ user: e.target.value })}
                  />
                </div>
                {form.kind === "ssh" ? (
                  <div className="sd-field sd-auth">
                    <label>认证方式</label>
                    <div className="sd-seg">
                      {(
                        [
                          ["password", "密码"],
                          ["key", "私钥"],
                          ["agent", "Agent"],
                        ] as [AuthKind, string][]
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          className={form.auth === k ? "on" : ""}
                          title={k === "agent" ? "使用本机 ssh-agent 中已加载的密钥" : undefined}
                          onClick={() => set({ auth: k })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="sd-field sd-auth sd-feature">
                    <label>协议</label>
                    <div className="sd-pill">
                      {form.kind === "rdp" ? "Windows 远程桌面" : "RFB / noVNC"}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {needsPassword(form) && (
          <section className={`${sectionCls} sd-span-2`}>
            <div className="sd-card">
              <div className="sd-card-head">
                <span className="sd-card-title">
                  <IconLock size={13} /> 登录凭据
                </span>
                {hasSaved && (
                  <span className="sd-saved-badge">
                    <span className="sd-saved-dot" /> 已加密保存
                  </span>
                )}
              </div>

              <div className="sd-field">
                <label>密码</label>
                <div className="sd-password">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={password}
                    placeholder={
                      hasSaved ? "已保存，留空保持不变" : "输入登录密码（也可留空，连接时再输入）"
                    }
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (!e.target.value) setHasSaved(false);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && submit()}
                  />
                  <button
                    type="button"
                    className="sd-eye"
                    title={showPassword ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                  </button>
                </div>
              </div>

              <label className="remember-row sd-remember">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                <span>
                  记住密码
                  <em>AES-256-GCM 加密存入本机凭据库，下次打开直接连接</em>
                </span>
              </label>

              <div className="sd-hint">
                {form.kind === "rdp"
                  ? "Windows 域账号可写成 DOMAIN\\用户名；目标主机需已开启远程桌面（默认端口 3389）。"
                  : form.kind === "vnc"
                    ? "标准 VNC 只需密码；macOS 屏幕共享 / ARD 需要同时填写系统用户名。"
                    : "密码认证失败时会自动清除已保存的密码，并重新提示输入。"}
              </div>
            </div>
          </section>
        )}

        {form.kind === "ssh" && form.auth === "key" && (
          <section className={`${sectionCls} sd-span-2`}>
            <div className="sd-card">
              <div className="sd-card-head">
                <span className="sd-card-title">
                  <IconKey size={13} /> 私钥认证
                </span>
              </div>
              <div className="sd-field">
                <label>私钥路径</label>
                <div className="sd-input-group">
                  <input
                    value={form.keyPath}
                    placeholder="~/.ssh/id_ed25519"
                    spellCheck={false}
                    onChange={(e) => set({ keyPath: e.target.value })}
                  />
                  <button className="btn" type="button" onClick={browseKey}>
                    浏览…
                  </button>
                </div>
                <div className="sd-hint">
                  支持 OpenSSH / PEM 格式。如果私钥有口令，连接时会提示输入，不会保存。
                </div>
              </div>
            </div>
          </section>
        )}

        {form.kind === "ssh" && form.auth === "agent" && (
          <div className="sd-info-box sd-span-2">
            <IconKey size={15} />
            <div>
              <b>使用 ssh-agent 认证</b>
              <div>自动尝试本机 ssh-agent 中已加载的密钥，私钥不会离开本机。</div>
            </div>
          </div>
        )}

        {form.kind === "ssh" && (
          <section className={`${sectionCls} sd-span-2`}>
            <button
              type="button"
              className={`sd-collapse-head ${advancedOpen ? "open" : ""}`}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <span className="sd-collapse-chev">
                <IconChevron size={13} />
              </span>
              <span className="sd-card-title">高级选项</span>
              <span className="sd-collapse-tags">
                {form.jumpId && <span className="sd-tag">跳板机</span>}
                {form.forwards.length > 0 && (
                  <span className="sd-tag">{form.forwards.length} 条转发</span>
                )}
                {form.x11 && <span className="sd-tag">X11</span>}
                {form.remoteDir.trim() && <span className="sd-tag">起始目录</span>}
              </span>
              <span className="sd-collapse-action">{advancedOpen ? "收起" : "展开"}</span>
            </button>

            {advancedOpen && (
              <div className="sd-card sd-advanced-body">
                <div className="sd-field">
                  <label>跳板机（可选）</label>
                  <select
                    className="select"
                    value={form.jumpId}
                    onChange={(e) => set({ jumpId: e.target.value })}
                  >
                    <option value="">直连，不经过跳板机</option>
                    {jumpOptions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name || s.host}（{s.user}@{s.host}）
                      </option>
                    ))}
                  </select>
                  <div className="sd-hint">
                    先用跳板机会话建立连接，再从跳板机连到目标（等同于 ssh -J）。跳板机需使用私钥或
                    ssh-agent 认证。
                  </div>
                </div>

                <div className="sd-field">
                  <label>端口转发</label>
                  {form.forwards.length === 0 && (
                    <div className="sd-empty">
                      暂未配置。可以把远端数据库 / 内网服务映射到本机。
                    </div>
                  )}
                  <div className="fwd-editor">
                    {form.forwards.map((f) => (
                      <div className="fwd-row" key={f.id}>
                        <select
                          className="select narrow"
                          value={f.kind}
                          onChange={(e) =>
                            setForward(f.id, { kind: e.target.value as Forward["kind"] })
                          }
                        >
                          <option value="local">本地 -L</option>
                          <option value="remote">远程 -R</option>
                          <option value="dynamic">SOCKS5 -D</option>
                        </select>
                        <input
                          className="tiny"
                          value={f.bindAddr}
                          placeholder="127.0.0.1"
                          spellCheck={false}
                          onChange={(e) => setForward(f.id, { bindAddr: e.target.value })}
                        />
                        <input
                          className="tiny port"
                          type="number"
                          value={f.bindPort || ""}
                          placeholder={f.kind === "remote" ? "9000" : "0"}
                          onChange={(e) => setForward(f.id, { bindPort: Number(e.target.value) })}
                        />
                        {f.kind !== "dynamic" && (
                          <>
                            <span className="fwd-arrow">→</span>
                            <input
                              className="tiny"
                              value={f.destHost}
                              placeholder="10.0.0.5"
                              spellCheck={false}
                              onChange={(e) => setForward(f.id, { destHost: e.target.value })}
                            />
                            <input
                              className="tiny port"
                              type="number"
                              value={f.destPort || ""}
                              placeholder="3306"
                              onChange={(e) => setForward(f.id, { destPort: Number(e.target.value) })}
                            />
                          </>
                        )}
                        <label className="fwd-auto-label" title="终端连接后自动启动">
                          <input
                            type="checkbox"
                            checked={f.autoStart}
                            onChange={(e) => setForward(f.id, { autoStart: e.target.checked })}
                          />
                          自动
                        </label>
                        <button
                          type="button"
                          className="icon-btn danger"
                          title="删除这条转发"
                          onClick={() => removeForward(f.id)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="sd-inline-actions">
                    <button className="btn sm" type="button" onClick={addForward}>
                      + 添加转发
                    </button>
                    <span className="sd-hint">本地转发填 0 表示系统分配端口；SOCKS5 只需监听端口，且仅允许绑定本机回环地址（127.0.0.1 / ::1）。</span>
                  </div>
                </div>

                <div className="sd-row">
                  <div className="sd-field sd-grow">
                    <label>登录后目录（可选）</label>
                    <input
                      value={form.remoteDir}
                      placeholder="/var/www"
                      spellCheck={false}
                      onChange={(e) => set({ remoteDir: e.target.value })}
                    />
                    <div className="sd-hint">SFTP 面板打开时优先进入该目录。</div>
                  </div>
                  <div className="sd-field sd-x11">
                    <label>X11 转发</label>
                    <label className="sd-switch-row">
                      <input
                        type="checkbox"
                        checked={form.x11}
                        onChange={(e) => set({ x11: e.target.checked })}
                      />
                      <span>开启 X11 转发</span>
                    </label>
                    <div className="sd-hint">
                      {/Win/.test(navigator.platform)
                        ? "Windows 连接时自动启动内置 X 服务（多窗口模式）；也可使用本机已安装的 VcXsrv / Xming。"
                        : /Mac|iPhone|iPad/.test(navigator.platform)
                          ? "macOS 连接时自动启动本机 XQuartz（/opt/X11/bin/Xquartz）；未安装时请先安装 XQuartz。"
                          : "Linux 直接使用桌面会话的 X11 / XWayland 显示（DISPLAY / XAUTHORITY），无需单独启动。"}
                      可在「设置 → X 服务」中独立测试启动，连接后也可在终端标签的 X 标识中查看配置、状态并手动开启或关闭。
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        <section className={`${sectionCls} sd-span-2`}>
          <div className="sd-card">
            <div className="sd-row">
              <div className="sd-field sd-grow">
                <label>分组</label>
                <input
                  list="acshell-groups"
                  value={form.group}
                  placeholder="不填则归入「未分组」"
                  onChange={(e) => set({ group: e.target.value })}
                />
                <datalist id="acshell-groups">
                  {groups.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
              </div>
              <div className="sd-field sd-color-field">
                <label>标识色</label>
                <div className="sd-color-row">
                  <button
                    type="button"
                    className={`sd-color default ${!form.color ? "on" : ""}`}
                    onClick={() => set({ color: "" })}
                    title="默认"
                  >
                    <span>默认</span>
                  </button>
                  {SESSION_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`sd-color ${form.color === c ? "on" : ""}`}
                      style={{ background: c }}
                      onClick={() => set({ color: c })}
                      title={c}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </Modal>
  );
}
