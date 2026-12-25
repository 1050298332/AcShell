#!/usr/bin/env node
/**
 * 准备内置 Java 运行时（jlink 精简 JRE）与 Vineflower 反编译组件。
 *
 * 用法：
 *   node scripts/prepare-jre.mjs
 *   node scripts/prepare-jre.mjs --target x86_64-pc-windows-msvc
 *   node scripts/prepare-jre.mjs --platform windows-x64 --force
 *
 * Tauri 构建钩子会自动注入 TAURI_ENV_PLATFORM / TAURI_ENV_ARCH（或
 * TAURI_ENV_TARGET_TRIPLE），因此 `npm run tauri build` 无需手动传参。
 *
 * 生成结果：
 *   src-tauri/resources/jre/                精简 JRE（约 30 MB）
 *   src-tauri/resources/vineflower/vineflower.jar
 *   src-tauri/resources/vineflower/LICENSE.md
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const RESOURCES_DIR = join(ROOT, "src-tauri", "resources");
const JRE_DIR = join(RESOURCES_DIR, "jre");
const VINEFLOWER_DIR = join(RESOURCES_DIR, "vineflower");
const CACHE_DIR = join(ROOT, "src-tauri", ".cache", "jre");
const LICENSE_SRC = join(ROOT, "src-tauri", "licenses", "Vineflower-LICENSE.md");

const JRE_MODULES = ["java.base", "java.logging", "jdk.zipfs"];
const VINEFLOWER_VERSION = "1.12.0";
const VINEFLOWER_URL =
  "https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0-slim.jar";
const VINEFLOWER_SHA256 =
  "753fd20d0b33ebf20c327d076e437557da0d8b42f121e1983b9cbe2b5b3e0219";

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
  if (["macos-arm64", "darwin-arm64", "mac-arm64"].includes(raw)) return "aarch64-apple-darwin";
  if (["macos-x64", "macos-x86_64", "darwin-x64", "mac-x64"].includes(raw)) return "x86_64-apple-darwin";
  if (["windows-x64", "windows-x86_64", "win-x64"].includes(raw)) return "x86_64-pc-windows-msvc";
  if (["windows-arm64", "win-arm64"].includes(raw)) return "aarch64-pc-windows-msvc";
  if (["linux-x64", "linux-x86_64"].includes(raw)) return "x86_64-unknown-linux-gnu";
  if (["linux-arm64", "linux-aarch64"].includes(raw)) return "aarch64-unknown-linux-gnu";
  return raw;
}

function hostTriple() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
}

function resolveTarget() {
  const explicit = argValue("--target") || argValue("--platform");
  if (explicit) return normalizeTriple(explicit);
  const envTriple =
    process.env.TAURI_ENV_TARGET_TRIPLE ||
    process.env.CARGO_BUILD_TARGET ||
    "";
  if (envTriple) return normalizeTriple(envTriple);
  const platform = String(process.env.TAURI_ENV_PLATFORM || "").toLowerCase();
  const archRaw = String(process.env.TAURI_ENV_ARCH || "").toLowerCase();
  if (platform && archRaw) {
    const arch = archRaw === "arm64" ? "aarch64" : archRaw === "x64" ? "x86_64" : archRaw;
    if (platform === "darwin" || platform === "macos") return `${arch}-apple-darwin`;
    if (platform === "windows" || platform === "win") {
      return `${arch}-pc-windows-msvc`;
    }
    if (platform === "linux") return `${arch}-unknown-linux-gnu`;
  }
  return hostTriple();
}

function parseTarget(triple) {
  const arch = triple.startsWith("aarch64") ? "aarch64" : triple.startsWith("x86_64") ? "x64" : "";
  if (!arch) throw new Error(`暂不支持的目标架构：${triple}`);
  if (triple.includes("apple-darwin")) {
    return { triple, os: "mac", apiOs: "mac", arch, apiArch: arch, exeSuffix: "", javaRel: join("bin", "java") };
  }
  if (triple.includes("windows")) {
    return {
      triple,
      os: "windows",
      apiOs: "windows",
      arch,
      apiArch: arch,
      exeSuffix: ".exe",
      javaRel: join("bin", "java.exe"),
    };
  }
  if (triple.includes("linux")) {
    return { triple, os: "linux", apiOs: "linux", arch, apiArch: arch, exeSuffix: "", javaRel: join("bin", "java") };
  }
  throw new Error(`暂不支持的目标平台：${triple}`);
}

function log(message) {
  console.log(`[prepare-jre] ${message}`);
}

async function sha256File(file) {
  return await new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const rs = createReadStream(file);
    rs.on("error", reject);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function hasCurl() {
  const res = spawnSync("curl", ["--version"], { stdio: "ignore" });
  return !res.error && res.status === 0;
}

async function downloadViaCurl(url, dest) {
  run("curl", [
    "-fL",
    "--retry",
    "3",
    "--retry-delay",
    "2",
    "--connect-timeout",
    "30",
    "-o",
    dest,
    url,
  ]);
}

async function downloadFile(url, dest, expectedSha256, label) {
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) {
    const existing = await sha256File(dest);
    if (existing === expectedSha256) {
      log(`复用缓存：${label}`);
      return;
    }
    log(`缓存校验不一致，重新下载：${label}`);
    rmSync(dest, { force: true });
  }
  const tmp = `${dest}.part-${process.pid}`;
  log(`下载 ${label} …`);
  try {
    if (hasCurl()) {
      await downloadViaCurl(url, tmp);
    } else {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok || !res.body) {
        throw new Error(`下载 ${label} 失败：HTTP ${res.status} ${res.statusText}`);
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
    }
    const actual = await sha256File(tmp);
    if (actual !== expectedSha256) {
      throw new Error(`${label} SHA-256 校验失败：期望 ${expectedSha256}，实际 ${actual}`);
    }
    renameSync(tmp, dest);
    log(`已下载并校验：${label}`);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`执行 ${cmd} ${args.join(" ")} 失败（退出码 ${res.status}）${detail ? `：\n${detail}` : ""}`);
  }
  return res;
}

function extractArchive(archive, destDir) {
  mkdirSync(destDir, { recursive: true });
  if (archive.toLowerCase().endsWith(".zip")) {
    if (process.platform === "win32") {
      const ps = `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
      run("powershell", ["-NoProfile", "-Command", ps]);
    } else {
      run("unzip", ["-q", "-o", archive, "-d", destDir]);
    }
  } else {
    run("tar", ["-xzf", archive, "-C", destDir]);
  }
}

function findJdkRoot(dir) {
  if (!existsSync(dir)) return "";
  const looksLikeJdk = (p) =>
    existsSync(join(p, "jmods")) ||
    existsSync(join(p, "bin", process.platform === "win32" ? "java.exe" : "java"));
  if (looksLikeJdk(dir)) return dir;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, entry.name);
    if (looksLikeJdk(candidate)) return candidate;
  }
  return "";
}

function jdkVersionMajor(jdkRoot) {
  try {
    const release = readFileSync(join(jdkRoot, "release"), "utf8");
    const match = release.match(/JAVA_VERSION="([^"]+)"/);
    if (match) {
      const major = Number(match[1].split(".")[0]);
      if (Number.isFinite(major)) return major;
    }
  } catch {
    // 忽略，继续用 java -version 探测
  }
  try {
    const exe = join(jdkRoot, "bin", process.platform === "win32" ? "java.exe" : "java");
    const res = spawnSync(exe, ["-version"], { encoding: "utf8" });
    const text = `${res.stdout || ""}\n${res.stderr || ""}`;
    const match = text.match(/version "(\d+)/);
    if (match) return Number(match[1]);
  } catch {
    // 忽略
  }
  return 0;
}

function findHostJdk21() {
  const candidates = [];
  if (process.env.ACSHELL_JDK21_HOME) candidates.push(process.env.ACSHELL_JDK21_HOME);
  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);
  if (process.platform === "darwin") {
    const res = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) candidates.push(res.stdout.trim());
    candidates.push("/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home");
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (jdkVersionMajor(candidate) === 21 && existsSync(join(candidate, "jmods"))) {
      return candidate;
    }
  }
  return "";
}

function findHostJlink() {
  const candidates = [];
  if (process.env.ACSHELL_JDK21_HOME) candidates.push(process.env.ACSHELL_JDK21_HOME);
  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);
  if (process.platform === "darwin") {
    const res = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) candidates.push(res.stdout.trim());
    candidates.push("/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home");
  }
  for (const home of candidates) {
    if (!home) continue;
    const exe = join(home, "bin", process.platform === "win32" ? "jlink.exe" : "jlink");
    if (existsSync(exe)) {
      const res = spawnSync(exe, ["--version"], { encoding: "utf8" });
      const major = Number(String(res.stdout || "").trim().split(".")[0]);
      if (res.status === 0 && major >= 21) return exe;
    }
  }
  return process.platform === "win32" ? "jlink.exe" : "jlink";
}

async function fetchTemurinPackage(target) {
  const url =
    "https://api.adoptium.net/v3/assets/latest/21/hotspot" +
    `?architecture=${encodeURIComponent(target.apiArch)}` +
    `&image_type=jdk&os=${encodeURIComponent(target.apiOs)}&vendor=eclipse`;
  let data;
  if (hasCurl()) {
    const res = run("curl", [
      "-fsSL",
      "--retry",
      "3",
      "--connect-timeout",
      "30",
      "-H",
      "Accept: application/json",
      url,
    ]);
    data = JSON.parse(res.stdout);
  } else {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`获取 Temurin JDK 21 信息失败：HTTP ${res.status}`);
    data = await res.json();
  }
  const first = Array.isArray(data) ? data[0] : null;
  if (!first || !first.binary || !first.binary.package) {
    throw new Error("Temurin API 未返回可用的 JDK 21 安装包");
  }
  const pkg = first.binary.package;
  return {
    releaseName: String(first.release_name || "jdk-21"),
    name: String(pkg.name || ""),
    link: String(pkg.link || ""),
    checksum: String(pkg.checksum || "").toLowerCase(),
    size: Number(pkg.size || 0),
  };
}

async function ensureJdk(target, force) {
  const host = parseTarget(hostTriple());
  const local21 = findHostJdk21();
  if (!force && local21 && host.os === target.os && host.arch === target.arch) {
    log(`使用本机 JDK 21 生成 ${target.triple} 精简 JRE：${local21}`);
    return local21;
  }

  const targetCache = join(CACHE_DIR, "jdk", target.triple);
  if (!force && existsSync(targetCache)) {
    for (const entry of readdirSync(targetCache, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cached = findJdkRoot(join(targetCache, entry.name));
      if (cached && existsSync(join(cached, "jmods"))) {
        log(`复用已解压 JDK：${cached}`);
        return cached;
      }
    }
  }

  const pkg = await fetchTemurinPackage(target);
  if (!pkg.link || !pkg.checksum) {
    throw new Error("Temurin API 返回的 JDK 信息不完整");
  }
  const extractedRoot = join(targetCache, pkg.releaseName);
  if (existsSync(extractedRoot)) rmSync(extractedRoot, { recursive: true, force: true });
  const archive = join(targetCache, pkg.name || "jdk.tar.gz");
  await downloadFile(pkg.link, archive, pkg.checksum, `${pkg.releaseName} (${target.triple})`);
  log(`解压 ${pkg.name || pkg.releaseName} …`);
  extractArchive(archive, extractedRoot);
  const root = findJdkRoot(extractedRoot);
  if (!root) throw new Error(`解压后未找到 JDK 目录：${extractedRoot}`);
  return root;
}

function sameHostTarget(target) {
  const host = parseTarget(hostTriple());
  return host.os === target.os && host.arch === target.arch;
}

/** jlink 生成的许可证等文件为只读；补上用户写权限，避免后续构建复制资源时覆盖失败。 */
function ensureTreeWritable(dir) {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    try {
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        ensureTreeWritable(full);
      } else if ((stat.mode & 0o200) === 0) {
        chmodSync(full, stat.mode | 0o200);
      }
    } catch {
      // 忽略无法访问的条目
    }
  }
}

function buildJre(target, targetJdkRoot, force) {
  mkdirSync(RESOURCES_DIR, { recursive: true });
  const marker = join(JRE_DIR, ".acshell-target");
  const javaPath = join(JRE_DIR, target.javaRel);
  if (!force && existsSync(javaPath) && existsSync(marker)) {
    try {
      if (readFileSync(marker, "utf8").trim() === target.triple) {
        ensureTreeWritable(JRE_DIR);
        log(`已存在 ${target.triple} 精简 JRE，跳过生成`);
        return;
      }
    } catch {
      // 忽略，重新生成
    }
  }

  const jlink = sameHostTarget(target)
    ? join(targetJdkRoot, "bin", process.platform === "win32" ? "jlink.exe" : "jlink")
    : findHostJlink();
  const modulePath = join(targetJdkRoot, "jmods");
  if (!existsSync(modulePath)) {
    throw new Error(`未找到 jmods 目录：${modulePath}`);
  }

  const tmpOut = join(CACHE_DIR, `jre-out-${target.triple}-${process.pid}`);
  if (existsSync(tmpOut)) rmSync(tmpOut, { recursive: true, force: true });
  mkdirSync(dirname(tmpOut), { recursive: true });

  log(`jlink 生成 ${target.triple} 精简 JRE（${JRE_MODULES.join(", ")}）…`);
  run(jlink, [
    "--add-modules",
    JRE_MODULES.join(","),
    "--module-path",
    modulePath,
    "--strip-debug",
    "--no-man-pages",
    "--no-header-files",
    "--compress=zip-9",
    "--output",
    tmpOut,
  ]);

  const builtJava = join(tmpOut, target.javaRel);
  if (!existsSync(builtJava)) {
    throw new Error(`jlink 输出缺少 ${target.javaRel}：${tmpOut}`);
  }
  if (target.os !== "windows") {
    try {
      chmodSync(builtJava, 0o755);
    } catch {
      // 忽略权限设置失败，后续打包会保留可执行位
    }
  }
  writeFileSync(join(tmpOut, ".acshell-target"), `${target.triple}\n`, "utf8");
  ensureTreeWritable(tmpOut);

  if (existsSync(JRE_DIR)) rmSync(JRE_DIR, { recursive: true, force: true });
  mkdirSync(dirname(JRE_DIR), { recursive: true });
  renameSync(tmpOut, JRE_DIR);
  // 保留占位文件，避免脚本重建目录后在 git 中显示占位文件被删除
  writeFileSync(join(JRE_DIR, ".gitkeep"), "");
  log(`精简 JRE 已写入：${JRE_DIR}`);
}

async function prepareVineflower() {
  mkdirSync(VINEFLOWER_DIR, { recursive: true });
  writeFileSync(join(VINEFLOWER_DIR, ".gitkeep"), "");
  const jarPath = join(VINEFLOWER_DIR, "vineflower.jar");
  if (existsSync(jarPath)) {
    const actual = await sha256File(jarPath);
    if (actual === VINEFLOWER_SHA256) {
      log("复用已校验的 Vineflower 1.12.0");
    } else {
      rmSync(jarPath, { force: true });
    }
  }
  if (!existsSync(jarPath)) {
    const cached = join(CACHE_DIR, "vineflower", `vineflower-${VINEFLOWER_VERSION}-slim.jar`);
    const override = process.env.ACSHELL_VINEFLOWER_JAR || "";
    if (
      override &&
      existsSync(override) &&
      (await sha256File(override)) === VINEFLOWER_SHA256 &&
      !existsSync(cached)
    ) {
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, readFileSync(override));
      log(`复用本地 Vineflower：${override}`);
    }
    await downloadFile(VINEFLOWER_URL, cached, VINEFLOWER_SHA256, `Vineflower ${VINEFLOWER_VERSION}`);
    // 使用临时文件 + rename，避免并发或中断留下半成品
    const tmp = `${jarPath}.part-${process.pid}`;
    writeFileSync(tmp, readFileSync(cached));
    renameSync(tmp, jarPath);
    log(`Vineflower 已写入：${jarPath}`);
  }
  const licenseDest = join(VINEFLOWER_DIR, "LICENSE.md");
  if (existsSync(LICENSE_SRC)) {
    writeFileSync(licenseDest, readFileSync(LICENSE_SRC));
  } else {
    throw new Error(`缺少 Vineflower 许可证文件：${LICENSE_SRC}`);
  }
  const notice = [
    `Vineflower ${VINEFLOWER_VERSION} (Apache-2.0)`,
    `https://github.com/Vineflower/vineflower`,
    `内置 JRE: Eclipse Temurin JDK 21 (GPLv2 with Classpath Exception)，许可证见 jre/legal/`,
    "",
  ].join("\n");
  writeFileSync(join(VINEFLOWER_DIR, "NOTICE.txt"), notice, "utf8");
}

async function main() {
  const target = parseTarget(resolveTarget());
  const force = hasFlag("--force");
  log(`目标平台：${target.triple}`);
  mkdirSync(CACHE_DIR, { recursive: true });
  const jdkRoot = await ensureJdk(target, force);
  buildJre(target, jdkRoot, force);
  await prepareVineflower();
  log("资源准备完成。");
}

main().catch((error) => {
  console.error(`[prepare-jre] 失败：${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
