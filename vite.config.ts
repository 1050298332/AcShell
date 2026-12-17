import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 期望前端固定端口，且失败时不要自动换端口
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: {
      // Rust 侧改动由 cargo 自己 watch，避免重复触发
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // noVNC 使用顶层 await（WebCodecs 探测），需要 es2022
    target: "es2022",
    sourcemap: false,
  },
});
