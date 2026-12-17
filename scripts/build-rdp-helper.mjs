// 构建 RDP sidecar 并放到 Tauri 期望的位置。
//
// IronRDP 和主程序里的 russh 依赖的 RustCrypto 预发布版本冲突，RDP 引擎只能
// 独立成一个 Cargo 工程。Tauri 的 externalBin 要求文件名带目标三元组后缀，
// 这个脚本负责编译、探测三元组并复制。
//
//   node scripts/build-rdp-helper.mjs           # release（打包用）
//   node scripts/build-rdp-helper.mjs --debug   # debug（本地联调）

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const helperDir = join(root, "src-tauri", "rdp-helper");
const profile = process.argv.includes("--debug") ? "debug" : "release";

const env = {
  ...process.env,
  PATH: `${join(homedir(), ".cargo", "bin")}${delimiter}${process.env.PATH ?? ""}`,
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env,
    ...options,
  });
  if (result.error) {
    console.error(`无法执行 ${command}：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result;
}

const cargoArgs = ["build"];
if (profile === "release") cargoArgs.push("--release");
run("cargo", cargoArgs, { cwd: helperDir });

const version = spawnSync("rustc", ["-vV"], { env, encoding: "utf8" });
if (version.status !== 0 || !version.stdout) {
  console.error("无法执行 rustc -vV，请确认 Rust 工具链已安装并在 PATH 中。");
  process.exit(1);
}
const triple = /^host:\s*(\S+)/m.exec(version.stdout)?.[1];
if (!triple) {
  console.error("无法从 rustc -vV 的输出里识别目标三元组。");
  process.exit(1);
}

const ext = process.platform === "win32" ? ".exe" : "";
const source = join(helperDir, "target", profile, `acshell-rdp${ext}`);
const outDir = join(root, "src-tauri", "binaries");
mkdirSync(outDir, { recursive: true });
const target = join(outDir, `acshell-rdp-${triple}${ext}`);
copyFileSync(source, target);
console.log(`RDP 引擎已就绪：${target}`);
