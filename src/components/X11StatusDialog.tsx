import { Modal } from "./Modal";
import {
  IconAlertTriangle,
  IconDownload,
  IconMonitor,
  IconPower,
  IconRefresh,
} from "./Icons";
import type { X11Status } from "../types";

const PLATFORM_LABELS: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

const SOURCE_LABELS: Record<string, string> = {
  bundled: "随安装包内置",
  installed: "本机已安装",
  system: "系统桌面显示",
  missing: "未检测到",
};

function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? (platform || "未知平台");
}

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source ?? "—";
}

function stateText(status: X11Status | null): string {
  if (!status) return "读取中…";
  if (status.running) return "运行中";
  if (status.available) return "未启动";
  return "不可用";
}

function stateTone(status: X11Status | null): string {
  if (!status) return "loading";
  if (status.running) return "on";
  if (status.available) return "idle";
  return "missing";
}

/** X 服务配置与状态弹窗：展示当前平台方案、连接信息，并支持手动开启 / 关闭。 */
export function X11StatusDialog({
  status,
  busy,
  error,
  onRefresh,
  onStart,
  onStop,
  onInstall,
  onClose,
}: {
  status: X11Status | null;
  busy: "start" | "stop" | "install" | null;
  error: string;
  onRefresh: () => void;
  onStart: () => void;
  onStop: () => void;
  onInstall: () => void;
  onClose: () => void;
}) {
  const tone = stateTone(status);
  const running = Boolean(status?.running);
  const failed = !status || (!status.available && !status.running);
  const platform = status?.platform ?? "";

  return (
    <Modal
      title="X 服务"
      subtitle="查看本机 X 服务器配置与状态，并手动开启或关闭"
      icon={<IconMonitor size={18} />}
      className="x11-modal"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="btn ghost"
            onClick={onRefresh}
            disabled={busy !== null}
            title="重新读取 X 服务状态"
          >
            <IconRefresh size={13} /> 刷新
          </button>
          <span className="x11-foot-spacer" />
          {status?.canStop && (
            <button
              type="button"
              className="btn danger"
              onClick={onStop}
              disabled={busy !== null}
            >
              <IconPower size={13} /> {busy === "stop" ? "正在关闭…" : "关闭 X 服务"}
            </button>
          )}
          {status?.canStart && (
            <button
              type="button"
              className="btn primary"
              onClick={onStart}
              disabled={busy !== null}
            >
              <IconPower size={13} /> {busy === "start" ? "正在开启…" : "开启 X 服务"}
            </button>
          )}
          {status?.canInstall && (
            <button
              type="button"
              className="btn primary"
              onClick={onInstall}
              disabled={busy !== null}
            >
              <IconDownload size={13} />{" "}
              {busy === "install" ? "正在安装 XQuartz…" : "安装内置 XQuartz"}
            </button>
          )}
          {!status?.canStart && !status?.canStop && !status?.canInstall && (
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
          )}
        </>
      }
    >
      <div className={`x11-hero ${tone}`}>
        <span className="x11-hero-dot" aria-hidden="true" />
        <div className="x11-hero-text">
          <b>{stateText(status)}</b>
          <span>
            {!status
              ? "正在读取 X 服务状态…"
              : running
                ? `${status.display} · ${status.endpoint || "本机显示"}`
                : status.available
                  ? "尚未开启，可手动启动 X 服务"
                  : status.canInstall
                    ? "缺少 XQuartz，可安装随包内置组件"
                    : "当前平台未检测到可用的 X 服务器"}
          </span>
        </div>
        <span className="x11-hero-tag">{platformLabel(platform)}</span>
      </div>

      {error && (
        <div className="x11-message error">
          <IconAlertTriangle size={15} />
          <div>
            <b>操作失败</b>
            <div>{error}</div>
          </div>
        </div>
      )}

      {failed && status && (
        <div className="x11-message warn">
          <IconAlertTriangle size={15} />
          <div>
            <b>{status.detail || "当前平台没有可用的 X 服务器"}</b>
            {status.hint && <div>{status.hint}</div>}
          </div>
        </div>
      )}

      <div className="x11-section-title">当前配置</div>
      <dl className="x11-grid">
        <div className="x11-row">
          <dt>平台</dt>
          <dd>{platformLabel(platform)}</dd>
        </div>
        <div className="x11-row">
          <dt>服务组件</dt>
          <dd>{status?.serverKind || "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>来源</dt>
          <dd>{sourceLabel(status?.source ?? "")}</dd>
        </div>
        <div className="x11-row">
          <dt>运行模式</dt>
          <dd>{status?.mode || "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>显示号</dt>
          <dd className="mono">{status?.display || "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>连接端点</dt>
          <dd className="mono">{status?.endpoint || "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>认证文件</dt>
          <dd className="mono break">{status?.authFile || "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>进程 PID</dt>
          <dd className="mono">{status?.pid ?? "—"}</dd>
        </div>
        <div className="x11-row">
          <dt>生命周期</dt>
          <dd>
            {status?.running
              ? status.autoStop
                ? "随 X11 会话自动启停"
                : status.managed
                  ? "手动开启，手动关闭"
                  : status.platform === "linux"
                    ? "由桌面会话提供"
                    : "复用本机已有 X 服务（不由 AcShell 启停）"
              : "—"}
          </dd>
        </div>
      </dl>

      {status && status.options.length > 0 && (
        <>
          <div className="x11-section-title">启动参数</div>
          <div className="x11-options">
            {status.options.map((item) => (
              <span key={item} className="x11-option">
                {item}
              </span>
            ))}
          </div>
        </>
      )}

      {status?.detail && (
        <div className="x11-message info">
          <IconMonitor size={15} />
          <div>
            <b>{status.detail}</b>
            {status.hint && status.hint !== status.detail && <div>{status.hint}</div>}
          </div>
        </div>
      )}
    </Modal>
  );
}
