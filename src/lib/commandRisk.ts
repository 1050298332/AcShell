import { protectedPathReason } from "./fileRisk";
import { getCommandRiskSettings, type CommandRiskSettings } from "./prefs";

/**
 * 终端高风险命令识别：仅用于在回车执行前提醒并弹出二次确认。
 * 规则基于常见命令模式，无法覆盖所有危险操作，也可能出现误判，
 * 不能替代用户自己的风险判断。
 */
export type CommandRiskLevel = "high" | "medium";

export interface CommandRiskFinding {
  level: CommandRiskLevel;
  title: string;
  detail: string;
}

export interface CommandRiskResult {
  level: CommandRiskLevel;
  command: string;
  findings: CommandRiskFinding[];
}

/** 去掉常见 shell 提示符，便于分析终端当前行里的真实命令。 */
export function stripShellPrompt(line: string): string {
  let s = line.replace(/\u00a0/g, " ").trimStart();
  const patterns: RegExp[] = [
    /^(?:\([^)]*\)\s*)?\[[^\]]+\]\s*[#$%>]\s+/, // [root@host ~]# / [user@host path]$
    // user@host:~$ / user@host ~ %（macOS zsh 默认提示符）/ user@host:path# / fish user@host ~>
    /^(?:\([^)]*\)\s*)?[^\s@]+@[^\s:]+(?::[^\s]*)?(?:\s+[^#$%>\r\n]*?)?\s*[$#%>]\s+/,
    // host ~ % / host /path # / host ~>
    /^(?:\([^)]*\)\s*)?[A-Za-z0-9._-]+\s+(?:~|\/)[^\s]*\s*[$#%>]\s+/,
    /^PS(?:\s+[A-Za-z]:\\[^>]*)?>\s*/i, // PowerShell：PS C:\path> / PS>
    /^(?:[A-Za-z]:\\|\\\\)[^>]*>\s*/, // CMD：C:\path> / \\server\share>
    // oh-my-zsh / 常见主题：➜  dir git:(main) ✗
    /^(?:➜|❯|λ)\s+.*?git:\([^)]*\)\s*(?:[✗✔]\s*)?/,
    /^(?:➜|❯|λ|✔|✗)\s+/, // Starship / 极简主题：❯ command
    /^(?:\([^)]*\)\s*)?[^\s$#%>]*[$#%>]\s+/, // 简单提示符 $ / # / % / >
  ];
  for (const re of patterns) {
    if (re.test(s)) {
      s = s.replace(re, "");
      break;
    }
  }
  return s.trim();
}

function commandBase(token: string | undefined): string {
  if (!token) return "";
  let base = token.replace(/^['"]|['"]$/g, "");
  base = base.replace(/\\/g, "/").split("/").pop() || base;
  base = base.toLowerCase();
  if (base.endsWith(".exe")) base = base.slice(0, -4);
  if (base.endsWith(".com")) base = base.slice(0, -4);
  if (base.endsWith(".cmd")) base = base.slice(0, -4);
  if (base.endsWith(".bat")) base = base.slice(0, -4);
  return base;
}

function tokenize(segment: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    const value = m[1] ?? m[2] ?? m[3] ?? "";
    out.push(value);
  }
  return out;
}

function splitSegments(line: string): string[] {
  return line
    .replace(/\r/g, "\n")
    .split(/\n|;|&&|\|\||\||\s+&\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface WrapperSpec {
  valueOpts?: string[];
  positional?: number;
}

const WRAPPERS: Record<string, WrapperSpec> = {
  sudo: { valueOpts: ["-u", "-g", "-h", "-p", "-c", "-d", "-r", "-t", "-u", "-c"] },
  doas: { valueOpts: ["-u", "-c"] },
  env: { valueOpts: ["-u", "-c", "-s"] },
  command: {},
  builtin: {},
  exec: {},
  nohup: {},
  time: {},
  nice: { valueOpts: ["-n"] },
  ionice: { valueOpts: ["-c", "-n", "-p", "-p", "-u"] },
  timeout: { valueOpts: ["-k", "-s", "--signal", "--kill-after"], positional: 1 },
  watch: { valueOpts: ["-n", "--interval", "-q", "--equexit"] },
  strace: { valueOpts: ["-o", "-e", "-p", "-s", "-u", "-e", "-p"] },
  busybox: {},
};

function stripWrappers(tokens: string[]): string[] {
  let i = 0;
  for (let guard = 0; guard < 8 && i < tokens.length; guard++) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue;
    }
    const base = commandBase(t);
    if (base === "cmd" || base === "powershell" || base === "pwsh") {
      const marker = tokens.findIndex((token, idx) => {
        if (idx <= i) return false;
        const l = token.toLowerCase();
        return base === "cmd" ? l === "/c" || l === "/k" : l === "-c" || l === "-command";
      });
      if (marker >= 0) {
        i = marker + 1;
        continue;
      }
    }
    const spec = WRAPPERS[base];
    if (spec) {
      i++;
      let positional = spec.positional ?? 0;
      const valueOpts = new Set((spec.valueOpts ?? []).map((o) => o.toLowerCase()));
      while (i < tokens.length) {
        const a = tokens[i];
        if (a.startsWith("-")) {
          const key = a.toLowerCase();
          i++;
          if (valueOpts.has(key)) i++;
          continue;
        }
        if (positional > 0) {
          // timeout 的时长参数
          if (/^\d+(?:\.\d+)?[smhd]?$/i.test(a)) {
            positional--;
            i++;
            continue;
          }
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function isProtectedTarget(token: string): boolean {
  const raw = token.replace(/^['"]|['"]$/g, "");
  if (!raw) return false;
  if (
    raw === "/" ||
    raw === "/*" ||
    raw === "~" ||
    raw === "~/" ||
    raw === "~/*" ||
    raw === "$HOME" ||
    raw === "${HOME}" ||
    raw === "*"
  ) {
    return true;
  }
  return !!protectedPathReason(raw.replace(/\/\*$/, ""));
}

function addUnique(
  findings: CommandRiskFinding[],
  seen: Set<string>,
  level: CommandRiskLevel,
  title: string,
  detail: string,
) {
  const detailText = detail.trim().slice(0, 260);
  const key = `${title}|${detailText}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({ level, title, detail: detailText });
}

function analyzeTokens(
  rawSegment: string,
  findings: CommandRiskFinding[],
  seen: Set<string>,
  settings: CommandRiskSettings,
) {
  let tokens = stripWrappers(tokenize(rawSegment));
  // cmd /c "rd /s /q C:\dir"、PowerShell -Command "Remove-Item ..." 这类被引号包住的子命令
  if (tokens.length === 1 && /\s/.test(tokens[0])) {
    tokens = stripWrappers(tokenize(tokens[0]));
  }
  if (!tokens.length) return;
  const cmd = commandBase(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((a) => a.toLowerCase());

  // sh -c / bash -c / pwsh -Command 后面携带的子命令单独分析
  const shellCmdIdx = tokens.findIndex((token, idx) => {
    if (idx === 0) return false;
    const l = token.toLowerCase();
    return l === "-c" || l === "-command" || l === "/c" || l === "/k";
  });
  if (
    shellCmdIdx > 0 &&
    ["sh", "bash", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd"].includes(
      commandBase(tokens[0]),
    ) &&
    tokens[shellCmdIdx + 1]
  ) {
    const inner = analyzeRiskInternal(tokens[shellCmdIdx + 1], 1, settings);
    if (inner) {
      for (const f of inner.findings) {
        addUnique(findings, seen, f.level, f.title, f.detail);
      }
    }
  }

  // 重定向写入设备 / 系统配置（不依赖命令名）
  const redirectMatch = rawSegment.match(
    /(?:^|[^<0-9])>{1,2}\s*['"]?(\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|disk|loop|md|mapper\/)[^\s'"]*)/i,
  );
  if (redirectMatch) {
    addUnique(
      findings,
      seen,
      "high",
      "重定向写入磁盘设备",
      `命令可能直接覆盖磁盘或分区数据：${redirectMatch[1]}`,
    );
  } else if (/(?:^|[^<0-9])>{1,2}\s*['"]?\/(?:etc|boot)\//i.test(rawSegment)) {
    addUnique(
      findings,
      seen,
      "high",
      "覆盖系统配置文件",
      "将输出重定向到 /etc 或 /boot 下的文件，可能破坏系统配置",
    );
  }

  // 纯输出命令不做命令名匹配，避免 echo "rm -rf /" 误报
  if (["echo", "printf", "write", "logger"].includes(cmd)) return;

  if (cmd === "rm") {
    const flags = args.filter((a) => a.startsWith("-"));
    const targets = args.filter((a) => !a.startsWith("-"));
    const recursive = flags.some(
      (f) => f === "--recursive" || (!f.startsWith("--") && /r/i.test(f)),
    );
    const force = flags.some(
      (f) => f === "--force" || (!f.startsWith("--") && /f/i.test(f)),
    );
    if (recursive) {
      addUnique(
        findings,
        seen,
        "high",
        force ? "递归强制删除（rm -rf）" : "递归删除（rm -r）",
        rawSegment,
      );
    }
    if (targets.some(isProtectedTarget)) {
      addUnique(
        findings,
        seen,
        "high",
        "删除根目录或敏感路径",
        rawSegment,
      );
    } else if (!recursive && targets.some((t) => /[*?]/.test(t))) {
      addUnique(
        findings,
        seen,
        "high",
        "使用通配符删除文件",
        rawSegment,
      );
    }
  }

  if (cmd === "rmdir" || cmd === "rd") {
    if (lowerArgs.includes("/s")) {
      addUnique(
        findings,
        seen,
        "high",
        "递归删除目录（rd /s 或 rmdir /s）",
        rawSegment,
      );
    }
    if (args.some((a) => !/^\/[sqfk]$/i.test(a) && isProtectedTarget(a))) {
      addUnique(findings, seen, "high", "删除根目录或敏感路径", rawSegment);
    }
  }

  if (cmd === "del" || cmd === "erase") {
    const switches = lowerArgs.filter((a) => a.startsWith("/"));
    const hasRecursive = switches.includes("/s");
    const hasForce = switches.includes("/f");
    const hasQuiet = switches.includes("/q");
    const targets = args.filter((a) => !a.startsWith("/"));
    const wildcard = targets.some((t) => /[*?]/.test(t));
    const psRecurse = lowerArgs.includes("-recurse") || lowerArgs.includes("-r");
    if (hasRecursive || psRecurse) {
      addUnique(findings, seen, "high", "递归删除文件（del /s）", rawSegment);
    } else if (wildcard && (hasForce || hasQuiet)) {
      addUnique(findings, seen, "high", "强制批量删除文件（del /q /f）", rawSegment);
    } else if (targets.some(isProtectedTarget)) {
      addUnique(findings, seen, "high", "删除根目录或敏感路径", rawSegment);
    }
  }

  if (cmd === "dd") {
    if (args.some((a) => /^of=\/dev\/(?!null\b|zero\b)/i.test(a))) {
      addUnique(
        findings,
        seen,
        "high",
        "dd 直接写入设备或分区",
        rawSegment,
      );
    }
  }

  if (
    /^(?:mkfs(?:\.[a-z0-9]+)?|mke2fs|wipefs|fdisk|sfdisk|parted|gdisk|sgdisk|blkdiscard|diskpart)$/.test(
      cmd,
    )
  ) {
    const listOnly =
      ["fdisk", "sfdisk", "parted", "gdisk", "sgdisk"].includes(cmd) &&
      (args.includes("-l") || args.includes("--list") || args.includes("-n"));
    if (!listOnly) {
      addUnique(
        findings,
        seen,
        "high",
        "磁盘分区 / 格式化 / 擦除命令",
        rawSegment,
      );
    }
  }

  if (cmd === "format") {
    addUnique(findings, seen, "high", "格式化磁盘或分区（format）", rawSegment);
  }
  if (cmd === "cipher" && lowerArgs.includes("/w")) {
    addUnique(findings, seen, "high", "擦除磁盘可用空间（cipher /w）", rawSegment);
  }
  if (cmd === "reg" && lowerArgs[0] === "delete") {
    addUnique(findings, seen, "medium", "删除注册表项（reg delete）", rawSegment);
  }

  if (
    ["shutdown", "reboot", "poweroff", "halt", "restart-computer", "stop-computer"].includes(cmd)
  ) {
    if (!(cmd === "shutdown" && lowerArgs.includes("-c"))) {
      addUnique(
        findings,
        seen,
        "high",
        "关机 / 重启 / 停止系统",
        rawSegment,
      );
    }
  }
  if (cmd === "init" || cmd === "telinit") {
    if (args.some((a) => a === "0" || a === "6")) {
      addUnique(findings, seen, "high", "切换运行级别（关机 / 重启）", rawSegment);
    }
  }
  if (cmd === "systemctl") {
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (sub && ["reboot", "poweroff", "halt", "kexec", "soft-reboot"].includes(sub)) {
      addUnique(findings, seen, "high", "通过 systemctl 关机 / 重启系统", rawSegment);
    }
    if (sub === "isolate" && args.some((a) => /poweroff|reboot/i.test(a))) {
      addUnique(findings, seen, "high", "通过 systemctl 隔离到关机 / 重启目标", rawSegment);
    }
  }

  if (cmd === "chmod" || cmd === "chown" || cmd === "chgrp") {
    const recursive = args.some(
      (a) => a === "--recursive" || (/^-[^-]/.test(a) && /R/.test(a)),
    );
    const nonFlags = args.filter((a) => !a.startsWith("-"));
    const isChmod = cmd === "chmod";
    const modeToken = isChmod ? nonFlags[0] ?? "" : "";
    const targets = isChmod ? nonFlags.slice(1) : nonFlags.slice(1);
    const protectedTarget = targets.some(isProtectedTarget);

    if (isChmod) {
      let worldWritable = false;
      let specialBits = false;
      if (/^[0-7]{3,4}$/.test(modeToken)) {
        const value = parseInt(modeToken, 8);
        worldWritable = (value & 0o002) !== 0;
        specialBits = (value & 0o6000) !== 0;
      } else if (/^([augo]*)([+=])([rwxXstugo]*)$/.test(modeToken)) {
        const [, who, , perms] = modeToken.match(/^([augo]*)([+=])([rwxXstugo]*)$/) ?? [];
        const affectsAll = !who || /[oa]/.test(who);
        worldWritable = affectsAll && /w/.test(perms);
        specialBits = /s/.test(perms) && (!who || /[augo]/.test(who));
      }
      if (worldWritable) {
        addUnique(
          findings,
          seen,
          "high",
          recursive ? "递归设置全局可写权限" : "设置全局可写权限",
          `${rawSegment}`,
        );
      }
      if (specialBits) {
        addUnique(findings, seen, "high", "设置 setuid / setgid 特殊权限", rawSegment);
      }
    }

    if (recursive) {
      addUnique(
        findings,
        seen,
        "medium",
        cmd === "chmod" ? "递归修改目录权限（chmod -R）" : "递归修改所有者 / 所属组",
        rawSegment,
      );
    }
    if (protectedTarget) {
      addUnique(
        findings,
        seen,
        "high",
        "修改系统 / 敏感路径权限或所有者",
        rawSegment,
      );
    }
  }

  if (cmd === "kill") {
    const force = args.some((a, i) => {
      const l = a.toLowerCase();
      return (
        l === "-9" ||
        l === "-kill" ||
        l === "-sigkill" ||
        (l === "-s" && /^(?:kill|9|sigkill)$/i.test(args[i + 1] ?? ""))
      );
    });
    if (force) {
      const critical = args.some((a) => a === "1" || a === "-1" || a === "0" || a === "$$");
      addUnique(
        findings,
        seen,
        critical ? "high" : "medium",
        critical ? "强制终止关键进程或所有进程（kill -9）" : "强制终止进程（kill -9）",
        rawSegment,
      );
    }
  }
  if (cmd === "pkill" || cmd === "killall" || cmd === "killall5") {
    addUnique(
      findings,
      seen,
      cmd === "killall5" ? "high" : "medium",
      "按名称批量终止进程",
      rawSegment,
    );
  }
  if (cmd === "stop-process" || cmd === "taskkill") {
    if (lowerArgs.includes("-force") || lowerArgs.includes("/f")) {
      addUnique(findings, seen, "medium", "强制结束进程", rawSegment);
    }
  }
  if (cmd === "remove-item" || cmd === "ri") {
    if (lowerArgs.includes("-recurse") || lowerArgs.includes("-r")) {
      addUnique(findings, seen, "high", "递归删除（Remove-Item -Recurse）", rawSegment);
    } else if (lowerArgs.includes("-force")) {
      addUnique(findings, seen, "medium", "强制删除（Remove-Item -Force）", rawSegment);
    }
  }
  if (["format-volume", "clear-disk", "initialize-disk", "remove-partition"].includes(cmd)) {
    addUnique(findings, seen, "high", "磁盘 / 分区修改命令（PowerShell）", rawSegment);
  }
  if (cmd === "set-executionpolicy" && args.some((a) => /^(?:unrestricted|bypass)$/i.test(a))) {
    addUnique(findings, seen, "medium", "放宽 PowerShell 执行策略", rawSegment);
  }

  if (cmd === "find") {
    const deleteMode = args.includes("-delete") || args.some((a) => /^-(?:exec|execdir)$/i.test(a) && args.some((b) => commandBase(b) === "rm"));
    if (args.includes("-delete")) {
      addUnique(findings, seen, "high", "find 批量删除文件（-delete）", rawSegment);
    } else if (deleteMode) {
      addUnique(findings, seen, "high", "find 批量执行删除（-exec rm）", rawSegment);
    }
  }
  if (cmd === "xargs" && tokens.some((t) => commandBase(t) === "rm")) {
    addUnique(findings, seen, "high", "xargs 批量删除文件", rawSegment);
  }

  const sql = rawSegment.trim();
  if (/^(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\b|FLUSHALL\b|FLUSHDB\b)/i.test(sql)) {
    addUnique(findings, seen, "high", "数据库破坏性语句", sql);
  } else if (/^DELETE\s+FROM\b/i.test(sql) && !/\bWHERE\b/i.test(sql)) {
    addUnique(findings, seen, "high", "没有 WHERE 条件的删除语句", sql);
  }
  if (["mysql", "mariadb", "psql", "sqlite3", "sqlcmd"].includes(cmd)) {
    if (/\b(?:drop\s+(?:database|schema|table)|truncate\s+table|flushall|flushdb)\b/i.test(rawSegment)) {
      addUnique(findings, seen, "high", "数据库破坏性语句", rawSegment);
    }
  }
  if (cmd === "redis-cli" && args.some((a) => /^(?:flushall|flushdb)$/i.test(a))) {
    addUnique(findings, seen, "high", "清空 Redis 数据（FLUSHALL / FLUSHDB）", rawSegment);
  }

  if (cmd === "git") {
    const subIdx = args.findIndex((a) => !a.startsWith("-"));
    const sub = subIdx >= 0 ? args[subIdx].toLowerCase() : "";
    if (sub === "reset" && lowerArgs.includes("--hard")) {
      addUnique(findings, seen, "high", "丢弃工作区与暂存区修改（git reset --hard）", rawSegment);
    }
    if (sub === "clean" && (lowerArgs.includes("-f") || lowerArgs.includes("--force") || lowerArgs.some((a) => /^-[a-z]*f[a-z]*$/.test(a)))) {
      addUnique(findings, seen, "high", "清理未跟踪文件（git clean -f）", rawSegment);
    }
    if (sub === "push" && (lowerArgs.includes("--force") || lowerArgs.includes("-f") || lowerArgs.some((a) => /^--force-with-lease/i.test(a)))) {
      addUnique(findings, seen, "medium", "强制推送可能覆盖远端历史", rawSegment);
    }
  }

  if (cmd === "shred") {
    addUnique(findings, seen, "high", "安全擦除文件（shred）", rawSegment);
  }
}

function analyzeSubstitutions(
  text: string,
  findings: CommandRiskFinding[],
  seen: Set<string>,
  depth: number,
  settings: CommandRiskSettings,
) {
  if (depth <= 0) return;
  const subs: string[] = [];
  const dollarRe = /\$\(([^()\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = dollarRe.exec(text)) !== null) subs.push(m[1]);
  const tickRe = /`([^`\n]+)`/g;
  while ((m = tickRe.exec(text)) !== null) subs.push(m[1]);
  for (const sub of subs) {
    const inner = analyzeRiskInternal(sub, depth - 1, settings);
    if (!inner) continue;
    for (const f of inner.findings) {
      addUnique(findings, seen, f.level, f.title, `${f.detail}（命令替换内）`);
    }
  }
}

function analyzeRiskInternal(
  input: string,
  depth: number,
  settings: CommandRiskSettings,
): CommandRiskResult | null {
  const text = input.replace(/\u0000/g, "").trim();
  if (!text) return null;

  const findings: CommandRiskFinding[] = [];
  const seen = new Set<string>();
  const segments = splitSegments(text);

  // 经典 fork 炸弹
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(text)) {
    addUnique(findings, seen, "high", "Fork 炸弹", text.slice(0, 160));
  }

  for (const segment of segments) {
    if (segment.startsWith("#")) continue;
    const before = findings.length;
    analyzeTokens(segment, findings, seen, settings);
    // 内置模式未命中时，再按用户配置的命令名列表兜底提醒（如普通 rm、sh、bash）
    if (findings.length === before) {
      const tokens = stripWrappers(tokenize(segment));
      const base = commandBase(tokens[0]);
      if (base && settings.commands.includes(base)) {
        addUnique(
          findings,
          seen,
          "high",
          "需要二次确认的命令",
          segment,
        );
      }
    }
  }

  // 下载后直接交给解释器执行
  for (let i = 0; i < segments.length - 1; i++) {
    const firstTokens = stripWrappers(tokenize(segments[i]));
    const secondTokens = stripWrappers(tokenize(segments[i + 1]));
    const first = commandBase(firstTokens[0]);
    const second = commandBase(secondTokens[0]);
    const downloader = ["curl", "wget", "fetch", "iwr", "invoke-webrequest"];
    const shell = [
      "sh",
      "bash",
      "zsh",
      "dash",
      "ksh",
      "fish",
      "python",
      "python3",
      "perl",
      "ruby",
      "node",
      "iex",
      "invoke-expression",
    ];
    if (downloader.includes(first) && shell.includes(second)) {
      addUnique(
        findings,
        seen,
        "high",
        "下载内容直接交给解释器执行",
        `${segments[i]} | ${segments[i + 1]}`,
      );
    }
  }
  if (
    /\b(?:sh|bash|zsh|dash|ksh|source|\.)\s+(?:-\S+\s+)?<\(\s*(?:curl|wget)\b/i.test(text) ||
    /\b(?:sh|bash|zsh|dash|ksh)\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/i.test(text)
  ) {
    addUnique(findings, seen, "high", "下载内容直接交给 Shell 执行", text.slice(0, 200));
  }
  if (/\b(?:iex|invoke-expression)\b[^\n]*(?:downloadstring|net\.webclient|invoke-webrequest|\biwr\b|\bcurl\b|\bwget\b)/i.test(text)) {
    addUnique(findings, seen, "high", "下载内容并直接执行（Invoke-Expression）", text.slice(0, 200));
  }

  if (depth > 0) analyzeSubstitutions(text, findings, seen, depth, settings);

  if (!findings.length) return null;
  const level: CommandRiskLevel = findings.some((f) => f.level === "high") ? "high" : "medium";
  findings.sort((a, b) => (a.level === b.level ? 0 : a.level === "high" ? -1 : 1));
  return {
    level,
    command: text.slice(0, 1200),
    findings: findings.slice(0, 8),
  };
}

export function analyzeCommandRisk(
  input: string,
  settings: CommandRiskSettings = getCommandRiskSettings(),
): CommandRiskResult | null {
  if (!settings.enabled) return null;
  return analyzeRiskInternal(input, 2, settings);
}
