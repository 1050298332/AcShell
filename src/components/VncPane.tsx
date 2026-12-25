import { useEffect, useRef } from "react";
import RFB from "@novnc/novnc";
import type { Session, Tab, TabStatus, VncCredentials } from "../types";
import { api, errText } from "../lib/api";
import { getThemePalette, THEME_EVENT } from "../lib/theme";

type ConnEvent = CustomEvent<{ clean?: boolean }>;
type SecurityEvent = CustomEvent<{ status?: number; reason?: string }>;
type CredentialsEvent = CustomEvent<{ types?: string[] }>;

export function VncPane({
  tab,
  session,
  active,
  onStatus,
  onNeedCredentials,
  onRetry,
  onCloseTab,
}: {
  tab: Tab;
  session: Session;
  active: boolean;
  onStatus: (termId: string, status: TabStatus, error?: string) => void;
  onNeedCredentials: (
    termId: string,
    types: string[],
  ) => Promise<VncCredentials | null>;
  onRetry: (termId: string) => void;
  onCloseTab: (termId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const cbRef = useRef({ onStatus, onNeedCredentials });
  cbRef.current = { onStatus, onNeedCredentials };

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;

    const termId = tab.id;
    let disposed = false;
    let ended = false;
    let settledError = false;
    let asking = false;
    let rfb: RFB | null = null;

    (async () => {
      try {
        const info = await api.vncStart(termId, session.id);
        if (disposed) {
          api.vncStop(termId).catch(() => {});
          return;
        }

        rfb = new RFB(view, `ws://127.0.0.1:${info.wsPort}/ws/${info.token}`, {
          credentials: tab.credentials,
          shared: true,
        });
        // 这些是 noVNC 的实例属性，不是构造参数
        rfb.scaleViewport = true;
        rfb.clipViewport = false;
        rfb.resizeSession = false;
        rfb.showDotCursor = true;
        rfb.background = getThemePalette().bg;
        rfbRef.current = rfb;

        rfb.addEventListener("connect", () => {
          if (disposed) return;
          cbRef.current.onStatus(termId, "open");
          rfb?.focus();
        });

        rfb.addEventListener("disconnect", (event) => {
          ended = true;
          if (disposed || settledError) return;
          const clean = (event as ConnEvent).detail?.clean;
          cbRef.current.onStatus(
            termId,
            "closed",
            clean
              ? "VNC 会话已结束"
              : "VNC 连接已断开（可能是网络中断或服务器关闭）",
          );
        });

        rfb.addEventListener("securityfailure", (event) => {
          ended = true;
          if (disposed) return;
          settledError = true;
          const detail = (event as SecurityEvent).detail;
          const reason = detail?.reason?.trim();
          cbRef.current.onStatus(
            termId,
            "error",
            reason
              ? `VNC 认证失败：${reason}`
              : `VNC 认证失败（安全类型 ${detail?.status ?? "未知"}），请检查用户名或密码。`,
          );
        });

        rfb.addEventListener("credentialsrequired", async (event) => {
          if (disposed || asking) return;
          asking = true;
          const types =
            (event as CredentialsEvent).detail?.types ?? ["password"];
          try {
            const creds = await cbRef.current.onNeedCredentials(termId, types);
            if (disposed) return;
            if (!creds) {
              // 用户取消了输入：停在错误态，点「重试」可再次输入
              settledError = true;
              cbRef.current.onStatus(
                termId,
                "error",
                "该 VNC 服务器需要登录凭据，请点击「重试」重新输入。",
              );
              try {
                rfb?.disconnect();
              } catch {
                /* ignore */
              }
              return;
            }
            rfb?.sendCredentials(creds);
          } finally {
            asking = false;
          }
        });
      } catch (e) {
        if (!disposed && !settledError) {
          cbRef.current.onStatus(termId, "error", errText(e));
        }
      }
    })();

    const onThemeChange = () => {
      if (rfbRef.current) rfbRef.current.background = getThemePalette().bg;
    };
    window.addEventListener(THEME_EVENT, onThemeChange);

    return () => {
      disposed = true;
      window.removeEventListener(THEME_EVENT, onThemeChange);
      if (!ended) {
        try {
          rfb?.disconnect();
        } catch {
          /* ignore */
        }
      }
      rfbRef.current = null;
      api.vncStop(termId).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.attempt]);

  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => rfbRef.current?.focus(), 30);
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
  }

  return (
    <div className="vnc-wrap" ref={wrapRef}>
      <div className="vnc-toolbar">
        <span className="vnc-tip">
          {session.host}:{session.port || 5900}
          <span className="vnc-hint">点击画面后即可操作</span>
        </span>
        <span className="vnc-spacer" />
        <button
          className="btn sm"
          title="向远程桌面发送 Ctrl+Alt+Del"
          onClick={() => rfbRef.current?.sendCtrlAltDel()}
        >
          Ctrl+Alt+Del
        </button>
        <button className="btn sm" title="全屏显示远程桌面" onClick={toggleFullscreen}>
          全屏
        </button>
      </div>

      <div className="vnc-view" ref={viewRef}>
        {tab.status === "connecting" && (
          <div className="term-overlay">
            <span className="spinner" />
            正在连接 VNC {session.name || session.host}…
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
              <div className="term-error-title">VNC 连接失败</div>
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
