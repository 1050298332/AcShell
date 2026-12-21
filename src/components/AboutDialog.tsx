import { useState, type MouseEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import pkg from "../../package.json";
import { api, errText } from "../lib/api";
import { Modal } from "./Modal";
import { IconGithub, IconGitee, IconInfo } from "./Icons";

const DOWNLOAD_LINKS = [
  {
    name: "Gitee 下载",
    url: "https://gitee.com/zhao_yunmeng/ac-shell/releases",
    icon: <IconGitee size={17} />,
  },
  {
    name: "GitHub 下载",
    url: "https://github.com/1050298332/AcShell/releases",
    icon: <IconGithub size={17} />,
  },
];

function platformLabel(): string {
  const ua = navigator.userAgent || "";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macOS 桌面端";
  if (/Windows/i.test(ua)) return "Windows 桌面端";
  if (/Linux/i.test(ua)) return "Linux 桌面端";
  return "桌面端";
}

/** 关于 AcShell：项目简介、版本号、支持能力与技术栈信息。 */
export function AboutDialog({ onClose }: { onClose: () => void }) {
  const version = pkg.version || "0.2.0";
  const platform = platformLabel();
  const [linkError, setLinkError] = useState("");

  const openDownload = (e: MouseEvent<HTMLAnchorElement>, url: string) => {
    // 浏览器预览直接走原生链接；桌面端交给系统默认浏览器打开。
    if (!isTauri()) return;
    e.preventDefault();
    setLinkError("");
    api.openUrl(url).catch((err) => setLinkError(errText(err)));
  };

  return (
    <Modal
      title="关于 AcShell"
      subtitle="艾壳终端 · 项目与版本信息"
      icon={<IconInfo size={16} />}
      wide
      onClose={onClose}
      footer={
        <button className="btn primary" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="about-hero">
        <svg className="about-logo" viewBox="0 0 1024 1024" aria-hidden>
          <defs>
            <linearGradient
              id="aboutBrandGrad"
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1="0"
              x2="0"
              y2="1024"
            >
              <stop offset="0%" stopColor="#5ef0c8" />
              <stop offset="100%" stopColor="#18aa8c" />
            </linearGradient>
          </defs>
          <rect width="1024" height="1024" rx="210" fill="#0c1118" />
          <rect
            x="34"
            y="34"
            width="956"
            height="956"
            rx="184"
            fill="none"
            stroke="#3cdcb2"
            strokeOpacity="0.35"
            strokeWidth="8"
          />
          <path
            d="M356 340 L556 512 L356 684"
            fill="none"
            stroke="url(#aboutBrandGrad)"
            strokeWidth="52"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M624 700 H772"
            fill="none"
            stroke="url(#aboutBrandGrad)"
            strokeWidth="52"
            strokeLinecap="round"
          />
        </svg>
        <div className="about-hero-text">
          <div className="about-name">
            AcShell <span>艾壳终端</span>
          </div>
          <div className="about-tagline">国产 SSH / SFTP 终端工作台</div>
          <div className="about-tags">
            <span className="about-tag ver">v{version}</span>
            <span className="about-tag">by Aclles</span>
            <span className="about-tag">Tauri 2 · Rust</span>
            <span className="about-tag">跨平台</span>
          </div>
        </div>
      </div>

      <p className="about-desc">
        AcShell（艾壳终端）是面向运维与开发场景的国产化终端工作台，用 Tauri + Rust 实现。
        一个窗口完成「连接 · 运维 · 传文件」，支持 Windows、macOS、Linux 与信创 ARM64 环境。
      </p>

      <div className="about-grid">
        <div className="about-card">
          <div className="about-card-label">版本号</div>
          <div className="about-card-value mono">v{version}</div>
        </div>
        <div className="about-card">
          <div className="about-card-label">运行平台</div>
          <div className="about-card-value">{platform}</div>
        </div>
        <div className="about-card about-card-wide">
          <div className="about-download-row">
            <div className="about-card-label">下载地址</div>
            <div className="about-links">
              {DOWNLOAD_LINKS.map((link) => (
                <a
                  key={link.name}
                  className="about-link"
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={link.name}
                  aria-label={link.name}
                  onClick={(e) => openDownload(e, link.url)}
                >
                  {link.icon}
                </a>
              ))}
            </div>
          </div>
          {linkError && <div className="about-link-error">{linkError}</div>}
        </div>
        <div className="about-card about-card-wide">
          <div className="about-card-label">界面与文档</div>
          <div className="about-card-value">简体中文 · 全中文命令说明与错误提示</div>
        </div>
        <div className="about-card about-card-wide">
          <div className="about-card-label">支持能力</div>
          <div className="about-card-value">
            SSH 终端 · SFTP 文件传输（并发分块 / 断点续传） · VNC · RDP · 本机终端 · 端口转发 ·
            常用命令速查与中文提示
          </div>
        </div>
        <div className="about-card about-card-wide">
          <div className="about-card-label">技术栈</div>
          <div className="about-card-value mono">
            前端 React 19 · TypeScript · xterm.js 6 · Vite
            <br />
            后端 Rust · Tauri 2 · russh · russh-sftp · Tokio
          </div>
        </div>
      </div>

      <div className="about-note">
        <strong>凭据安全：</strong>
        仅当勾选「记住密码」时才将密码使用 AES-256-GCM 加密保存到本机凭据库；会话导出文件不包含密码与密钥内容。
      </div>
    </Modal>
  );
}
