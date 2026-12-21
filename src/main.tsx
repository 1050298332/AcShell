import React from "react";
import ReactDOM from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applyThemePalette, getThemePalette } from "./lib/theme";

// 首屏渲染前应用本机保存的文字配色，避免默认色闪烁。
applyThemePalette(getThemePalette());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
