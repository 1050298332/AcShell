import React from "react";
import ReactDOM from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applyThemePalette, getThemePalette } from "./lib/theme";
import { initSplash } from "./lib/splash";

// 启动加载层：内联在 index.html 中，首帧即显示，覆盖白屏阶段。
initSplash();

// 首屏渲染前应用本机保存的文字配色，避免默认色闪烁。
applyThemePalette(getThemePalette());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
