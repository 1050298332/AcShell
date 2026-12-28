#!/usr/bin/env node
/**
 * 准备内置 X Server 组件：
 * - Windows 随包附带 yserver、xkb、lavapipe 与 Vulkan Loader；
 * - macOS 随包附带官方签名/公证的 XQuartz 安装包，由 AcShell 一键安装；
 * - Linux 使用系统 X11 / XWayland，无需随包组件。
 *
 * 用法：
 *   node scripts/prepare-xserver.mjs
 *   node scripts/prepare-xserver.mjs --platform windows-x64
 *   node scripts/prepare-xserver.mjs --target aarch64-apple-darwin
 *   node scripts/prepare-xserver.mjs --target x86_64-pc-windows-msvc --force
 *
 * Tauri 构建钩子会自动注入 TAURI_ENV_TARGET_TRIPLE / TAURI_ENV_PLATFORM，
 * 因此 `npm run tauri build` 无需手动传参。脚本会清理其他平台的旧资源，避免
 * Windows 与 macOS 资源互相打进安装包。
 *
 * 生成结果：
 *   src-tauri/resources/xserver/windows/   yserver.exe、xauth.exe、xkb/、
 *                                          lavapipe/、vulkan-1.dll、许可证
 *   src-tauri/resources/xserver/macos/     XQuartz-2.8.7.pkg、LICENSE.txt
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const RESOURCES_DIR = join(ROOT, "src-tauri", "resources");
const XSERVER_DIR = join(RESOURCES_DIR, "xserver");
const TARGET_DIR = join(XSERVER_DIR, "windows");
const MACOS_DIR = join(XSERVER_DIR, "macos");
const CACHE_DIR = join(ROOT, "src-tauri", ".cache", "xserver");
const LICENSE_SRC_DIR = join(ROOT, "src-tauri", "licenses");

const YSERVER_VERSION = "1.10.0";
const MESA_VERSION = "26.3.2";
const VULKAN_LOADER_VERSION = "1.4.370.0";
const XQUARTZ_VERSION = "2.8.7";
const XQUARTZ_PACKAGE = {
  file: `XQuartz-${XQUARTZ_VERSION}.pkg`,
  url: `https://github.com/XQuartz/XQuartz/releases/download/XQuartz-${XQUARTZ_VERSION}/XQuartz-${XQUARTZ_VERSION}.pkg`,
  sha256: "025cde5c3541950b7f12ba9cf04861892d500b3b3072a622302bc20764e2fce6",
};
const PACKAGES = {
  x64: {
    arch: "x86_64",
    file: `yserver-${YSERVER_VERSION}-windows-x86_64.zip`,
    url: `https://github.com/joske/yserver/releases/download/v${YSERVER_VERSION}/yserver-${YSERVER_VERSION}-windows-x86_64.zip`,
    sha256: "6e0536cb02abe2da35babe6bfb6398c44e64dd581038f8fbf24454670347b4cf",
  },
  aarch64: {
    arch: "aarch64",
    file: `yserver-${YSERVER_VERSION}-windows-aarch64.zip`,
    url: `https://github.com/joske/yserver/releases/download/v${YSERVER_VERSION}/yserver-${YSERVER_VERSION}-windows-aarch64.zip`,
    sha256: "313bd97ff733dfc4869e41c3c91b56066e8caac6ea620eec665115fd87e06fab",
  },
};

const MESA_PACKAGE = {
  file: `mesa3d-${MESA_VERSION}-release-msvc.7z`,
  url: `https://github.com/pal1000/mesa-dist-win/releases/download/${MESA_VERSION}/mesa3d-${MESA_VERSION}-release-msvc.7z`,
  sha256: "c84f03ab5732298821e9d72c9d459f5301a1f1a98ce9a195f0e5fabfc8056d08",
};

const VULKAN_LOADER_PACKAGE = {
  file: `mingw-w64-x86_64-vulkan-loader-1~${VULKAN_LOADER_VERSION}-1-any.pkg.tar.zst`,
  url: `https://mirrors.tuna.tsinghua.edu.cn/msys2/mingw/mingw64/mingw-w64-x86_64-vulkan-loader-1~${VULKAN_LOADER_VERSION}-1-any.pkg.tar.zst`,
  sha256: "af736b3a5b1fa4d97fc6543ef3e294635c13fbb359939b969c467f8dff942e05",
};

function argValue(name) {
  const args = process.argv.slice(2);
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  const prefixed = args.find((a) => a.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : "";
}

function hasFlag(name) {
  return process.argv.slice(2).includes(name);
}

function normalizeTriple(input) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return "";
  if (["windows-x64", "windows-x86_64", "win-x64", "windows"].includes(raw)) {
    return "x86_64-pc-windows-msvc";
  }
  if (["windows-arm64", "win-arm64"].includes(raw)) {
    return "aarch64-pc-windows-msvc";
  }
  if (raw.includes("windows") || raw.startsWith("win")) return raw;
  return raw;
}

function hostTriple() {
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
}

function resolveTarget() {
  const explicit = argValue("--target") || argValue("--platform");
  if (explicit) return normalizeTriple(explicit);
  const envTriple = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.CARGO_BUILD_TARGET || "";
  if (envTriple) return normalizeTriple(envTriple);
  const platform = String(process.env.TAURI_ENV_PLATFORM || "").toLowerCase();
  const archRaw = String(process.env.TAURI_ENV_ARCH || "").toLowerCase();
  if (platform && archRaw) {
    const arch = archRaw === "arm64" ? "aarch64" : archRaw === "x64" ? "x86_64" : archRaw;
    if (platform === "windows" || platform === "win") return `${arch}-pc-windows-msvc`;
  }
  return hostTriple();
}

function log(message) {
  console.log(`[prepare-xserver] ${message}`);
}

function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(readFileSync(file));
  return hash.digest("hex");
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 退出码 ${res.status}`);
}

async function download(url, dest) {
  log(`下载 ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status} ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  renameSync(tmp, dest);
}

/** 不依赖系统 unzip：解析 ZIP 中央目录并解压到 dest，自动去掉压缩包顶层目录。 */
function extractZip(zipPath, dest) {
  const buf = readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("无效的 ZIP 文件：未找到中央目录");
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let p = cdOffset;
  const topDirs = new Set();
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("无效的 ZIP 中央目录条目");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    const parts = name.split("/").filter(Boolean);
    if (parts.length > 0) topDirs.add(parts[0]);
    entries.push({ name, parts, method, compSize, localOffset });
  }
  const stripTop = topDirs.size === 1;
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const entry of entries) {
    const parts = stripTop ? entry.parts.slice(1) : entry.parts;
    if (parts.length === 0) continue;
    if (parts.some((part) => part === ".." || part === ".")) {
      throw new Error(`ZIP 内存在非法路径：${entry.name}`);
    }
    const outPath = resolve(dest, ...parts);
    const base = normalize(dest + sep);
    if (!outPath.startsWith(base) && outPath !== normalize(dest)) {
      throw new Error(`ZIP 内存在越界路径：${entry.name}`);
    }
    if (entry.name.endsWith("/")) {
      mkdirSync(outPath, { recursive: true });
      continue;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    const lh = entry.localOffset;
    if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error("无效的 ZIP 本地文件头");
    const lhNameLen = buf.readUInt16LE(lh + 26);
    const lhExtraLen = buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + entry.compSize);
    let data;
    if (entry.method === 0) data = compressed;
    else if (entry.method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}：${entry.name}`);
    writeFileSync(outPath, data);
    if (entry.name.endsWith(".exe") || entry.name.endsWith(".dll")) {
      try {
        chmodSync(outPath, 0o755);
      } catch {
        // Windows 上忽略权限位
      }
    }
  }
}


/** 用系统可用的解压工具按需提取文件；macOS / Windows 的 tar（bsdtar）可直接读取 7z。 */
function extractArchiveEntries(archive, dest, entries, archiveLabel) {
  mkdirSync(dest, { recursive: true });
  const attempts = [];
  for (const cmd of ["7zz", "7z"]) {
    attempts.push({ cmd, args: ["x", "-y", `-o${dest}`, archive, ...entries] });
  }
  for (const cmd of ["bsdtar", "tar"]) {
    attempts.push({ cmd, args: ["-xf", archive, "-C", dest, ...entries] });
  }
  for (const { cmd, args } of attempts) {
    const res = spawnSync(cmd, args, { stdio: "ignore" });
    if (!res.error && res.status === 0) return;
  }
  throw new Error(
    `无法解压 ${archiveLabel}：需要 7-Zip（7zz / 7z）或支持 7z 的 tar（macOS bsdtar、Windows tar.exe）`,
  );
}

/** 解压 MSYS2 的 tar.zst 包，只取出指定条目的文件内容。 */
function extractTarZstdPackage(archive, dest, entries) {
  const zstd = zlib.zstdDecompressSync;
  if (typeof zstd !== "function") {
    throw new Error("解压 Vulkan Loader 需要 Node.js 22.15+（zlib.zstdDecompressSync）");
  }
  const tarPath = `${archive}.tar`;
  try {
    writeFileSync(tarPath, zstd(readFileSync(archive)));
    extractArchiveEntries(tarPath, dest, entries, "Vulkan Loader 包");
  } finally {
    rmSync(tarPath, { force: true });
  }
}

async function ensureArchive(pkg, label) {
  const archivePath = join(CACHE_DIR, pkg.file);
  let valid = existsSync(archivePath) && sha256File(archivePath) === pkg.sha256;
  if (!valid) {
    await download(pkg.url, archivePath);
    const actual = sha256File(archivePath);
    if (actual !== pkg.sha256) {
      rmSync(archivePath, { force: true });
      throw new Error(`${label} 校验失败：期望 ${pkg.sha256}，实际 ${actual}`);
    }
  } else {
    log(`复用缓存 ${pkg.file}`);
  }
  return archivePath;
}

function copyIfExists(src, dest) {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(src));
  return true;
}

async function prepareMacosXquartz() {
  mkdirSync(CACHE_DIR, { recursive: true });
  const pkgPath = await ensureArchive(XQUARTZ_PACKAGE, `XQuartz ${XQUARTZ_VERSION}`);
  rmSync(TARGET_DIR, { recursive: true, force: true });
  mkdirSync(MACOS_DIR, { recursive: true });
  const dest = join(MACOS_DIR, XQUARTZ_PACKAGE.file);
  if (!existsSync(dest) || sha256File(dest) !== XQUARTZ_PACKAGE.sha256) {
    log(`复制内置 XQuartz ${XQUARTZ_VERSION} 安装包到 ${MACOS_DIR}`);
    copyFileSync(pkgPath, dest);
  } else {
    log(`内置 XQuartz ${XQUARTZ_VERSION} 安装包已就绪，跳过复制。`);
  }
  const licenseSrc = join(LICENSE_SRC_DIR, "xquartz.txt");
  if (!existsSync(licenseSrc)) {
    throw new Error("缺少许可证文件：src-tauri/licenses/xquartz.txt");
  }
  copyFileSync(licenseSrc, join(MACOS_DIR, "LICENSE.txt"));
  if (sha256File(dest) !== XQUARTZ_PACKAGE.sha256) {
    throw new Error(`内置 XQuartz 安装包校验失败：${dest}`);
  }
  log(`内置 XQuartz ${XQUARTZ_VERSION}（官方签名/公证安装包）准备完成。`);
}

async function main() {
  const triple = resolveTarget();
  mkdirSync(XSERVER_DIR, { recursive: true });

  if (triple.includes("windows")) {
    rmSync(MACOS_DIR, { recursive: true, force: true });
  } else if (triple.includes("darwin") || triple.startsWith("macos")) {
    await prepareMacosXquartz();
    return;
  } else {
    rmSync(TARGET_DIR, { recursive: true, force: true });
    rmSync(MACOS_DIR, { recursive: true, force: true });
    log(`目标平台 ${triple} 使用系统 X11 / XWayland，无需随包附带 X Server 组件。`);
    return;
  }

  const arch = triple.startsWith("aarch64") ? "aarch64" : "x64";
  const useLavapipe = arch === "x64";
  const pkg = PACKAGES[arch];
  if (!pkg) throw new Error(`暂不支持的 Windows 架构：${triple}`);

  const marker = join(TARGET_DIR, ".yserver-target");
  const expectedMarker = `${triple} yserver ${YSERVER_VERSION} lavapipe ${
    useLavapipe ? MESA_VERSION : "none"
  } loader ${useLavapipe ? VULKAN_LOADER_VERSION : "none"}`;
  const requiredFiles = [
    "yserver.exe",
    "xauth.exe",
    join("xkb"),
    "LICENSE.txt",
    join("licenses", "mesa.txt"),
    join("licenses", "llvm.txt"),
    join("licenses", "vulkan-loader.txt"),
    ...(useLavapipe
      ? [
          "vulkan-1.dll",
          join("lavapipe", "lvp_icd.x86_64.json"),
          join("lavapipe", "vulkan_lvp.dll"),
        ]
      : []),
  ];
  if (
    !hasFlag("--force") &&
    requiredFiles.every((rel) => existsSync(join(TARGET_DIR, rel))) &&
    existsSync(marker) &&
    readFileSync(marker, "utf8").trim() === expectedMarker
  ) {
    log(`内置 yserver ${YSERVER_VERSION}（${arch}）已就绪，跳过下载。`);
    return;
  }

  mkdirSync(CACHE_DIR, { recursive: true });
  const zipPath = await ensureArchive(pkg, `yserver ${YSERVER_VERSION}`);

  log(`解压内置 yserver ${YSERVER_VERSION}（${arch}）到 ${TARGET_DIR}`);
  extractZip(zipPath, TARGET_DIR);

  if (useLavapipe) {
    const mesaArchive = await ensureArchive(MESA_PACKAGE, `Mesa ${MESA_VERSION}`);
    log(`准备 Mesa lavapipe ${MESA_VERSION}（软件 Vulkan 回退）`);
    const mesaTmp = join(CACHE_DIR, `mesa-extract-${process.pid}`);
    rmSync(mesaTmp, { recursive: true, force: true });
    try {
      extractArchiveEntries(
        mesaArchive,
        mesaTmp,
        ["x64/lvp_icd.x86_64.json", "x64/vulkan_lvp.dll"],
        `Mesa ${MESA_VERSION}`,
      );
      const lavDir = join(TARGET_DIR, "lavapipe");
      mkdirSync(lavDir, { recursive: true });
      for (const name of ["lvp_icd.x86_64.json", "vulkan_lvp.dll"]) {
        const src = join(mesaTmp, "x64", name);
        if (!existsSync(src)) throw new Error(`Mesa 压缩包缺少 x64/${name}`);
        writeFileSync(join(lavDir, name), readFileSync(src));
      }
    } finally {
      rmSync(mesaTmp, { recursive: true, force: true });
    }

    const loaderArchive = await ensureArchive(
      VULKAN_LOADER_PACKAGE,
      `Vulkan Loader ${VULKAN_LOADER_VERSION}`,
    );
    log(`准备 Vulkan Loader ${VULKAN_LOADER_VERSION}`);
    const loaderTmp = join(CACHE_DIR, `vulkan-loader-extract-${process.pid}`);
    rmSync(loaderTmp, { recursive: true, force: true });
    try {
      extractTarZstdPackage(loaderArchive, loaderTmp, ["mingw64/bin/vulkan-1.dll"]);
      const dll = join(loaderTmp, "mingw64", "bin", "vulkan-1.dll");
      if (!existsSync(dll)) throw new Error("Vulkan Loader 包缺少 mingw64/bin/vulkan-1.dll");
      writeFileSync(join(TARGET_DIR, "vulkan-1.dll"), readFileSync(dll));
    } finally {
      rmSync(loaderTmp, { recursive: true, force: true });
    }
  } else {
    log(`Windows ${arch} 无匹配的 lavapipe 构建，仅内置 yserver。`);
  }

  const licensesDir = join(TARGET_DIR, "licenses");
  mkdirSync(licensesDir, { recursive: true });
  for (const [src, dest] of [
    ["mesa.txt", "mesa.txt"],
    ["llvm.txt", "llvm.txt"],
    ["vulkan-loader.txt", "vulkan-loader.txt"],
  ]) {
    if (!copyIfExists(join(LICENSE_SRC_DIR, src), join(licensesDir, dest))) {
      throw new Error(`缺少许可证文件：src-tauri/licenses/${src}`);
    }
  }

  const readmePath = join(TARGET_DIR, "README.txt");
  const readmeExtra = [
    "",
    "",
    "AcShell 内置软件回退",
    "-------------------",
    "",
    "AcShell 已随包附带 Mesa lavapipe（lavapipe/lvp_icd.x86_64.json）与 Vulkan Loader（vulkan-1.dll）。",
    "当本机 Vulkan 驱动不兼容时，AcShell 会自动使用 lavapipe 重试启动，无需手动设置 VK_DRIVER_FILES。",
    "",
  ].join("\n");
  if (existsSync(readmePath)) {
    const current = readFileSync(readmePath, "utf8");
    if (!current.includes("AcShell 内置软件回退")) appendFileSync(readmePath, readmeExtra);
  }

  for (const rel of requiredFiles) {
    if (!existsSync(join(TARGET_DIR, rel))) {
      throw new Error(`内置 X Server 准备后缺少 ${rel}`);
    }
  }
  writeFileSync(marker, `${expectedMarker}\n`);
  log("内置 X Server 组件准备完成。");
}

main().catch((err) => {
  console.error(`[prepare-xserver] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
