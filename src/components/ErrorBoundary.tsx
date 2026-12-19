import { Component, type ErrorInfo, type ReactNode } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import { writeClipboard } from "../lib/clipboard";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: unknown;
  componentStack: string;
  notice: string;
}

function describeError(error: unknown): { name: string; message: string; stack: string } {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || String(error),
      stack: error.stack ?? "",
    };
  }
  return {
    name: typeof error === "object" && error !== null ? "Error" : typeof error,
    message: String(error),
    stack: "",
  };
}

/** 顶层错误边界：渲染异常时给出可恢复页面，避免整窗白屏。 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null, componentStack: "", notice: "" };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { hasError: true, error, notice: "" };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? "" });
    console.error("[acshell] 界面渲染异常", error, info.componentStack);
  }

  private diagnostics(): string {
    const { error, componentStack } = this.state;
    const info = describeError(error);
    return [
      "AcShell 诊断信息",
      `时间：${new Date().toISOString()}`,
      `页面：${window.location.href}`,
      `环境：${navigator.userAgent}`,
      "",
      `错误：${info.name}: ${info.message}`,
      "",
      "堆栈：",
      info.stack || "（无）",
      "",
      "组件栈：",
      componentStack || "（无）",
    ].join("\n");
  }

  private reload = () => {
    window.location.reload();
  };

  private copy = async () => {
    const text = this.diagnostics();
    try {
      await writeClipboard(text);
      this.setState({ notice: "诊断信息已复制到剪贴板" });
    } catch {
      try {
        await navigator.clipboard.writeText(text);
        this.setState({ notice: "诊断信息已复制到剪贴板" });
      } catch {
        this.setState({ notice: "复制失败，请手动选择上方文本复制" });
      }
    }
  };

  private exportFile = async () => {
    try {
      const stamp = new Date()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d+Z$/, "")
        .replace("T", "-");
      const path = await save({
        defaultPath: `acshell-diagnostic-${stamp}.txt`,
        filters: [{ name: "文本文件", extensions: ["txt"] }],
      });
      if (!path) return;
      await api.localWriteText(path, this.diagnostics());
      this.setState({ notice: `诊断信息已导出到 ${path}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.setState({ notice: `导出失败：${msg}` });
    }
  };

  render() {
    const { hasError, error, componentStack, notice } = this.state;
    if (!hasError) return this.props.children;
    const info = describeError(error);
    return (
      <div className="crash-screen" role="alert">
        <div className="crash-card">
          <div className="crash-badge">AcShell</div>
          <h1>界面遇到了一个问题</h1>
          <p className="crash-desc">
            当前页面渲染失败，已打开的连接可能仍在后台运行。可以先重新加载恢复界面；
            若问题反复出现，请导出诊断信息反馈。
          </p>
          <div className="crash-detail">
            <div className="crash-error">
              {info.name}: {info.message}
            </div>
            {(info.stack || componentStack) && (
              <pre className="crash-stack">
                {[info.stack, componentStack && `组件栈：\n${componentStack}`]
                  .filter(Boolean)
                  .join("\n\n")}
              </pre>
            )}
          </div>
          <div className="crash-actions">
            <button type="button" className="btn primary" onClick={this.reload}>
              重新加载
            </button>
            <button type="button" className="btn" onClick={this.copy}>
              复制诊断信息
            </button>
            <button type="button" className="btn" onClick={this.exportFile}>
              导出诊断信息
            </button>
          </div>
          {notice && <div className="crash-notice">{notice}</div>}
        </div>
      </div>
    );
  }
}
