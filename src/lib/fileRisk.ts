import type { FileEntry } from "../types";

/** 判断路径是否位于系统 / 根目录等敏感位置；返回便于展示的原因。 */
export function protectedPathReason(path: string): string | null {
  const raw = (path || "").trim();
  if (!raw) return null;
  if (raw === "~" || raw === "~/") return "用户主目录";

  const unix = raw.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (unix === "/") return "根目录";
  if (/^\/\*$/.test(raw)) return "根目录通配路径";

  const unixPrefixes: [string, string][] = [
    ["/bin", "系统命令目录 /bin"],
    ["/boot", "系统启动目录 /boot"],
    ["/dev", "设备目录 /dev"],
    ["/etc", "系统配置目录 /etc"],
    ["/lib", "系统库目录 /lib"],
    ["/lib32", "系统库目录 /lib32"],
    ["/lib64", "系统库目录 /lib64"],
    ["/proc", "内核虚拟目录 /proc"],
    ["/root", "root 用户目录 /root"],
    ["/sbin", "系统管理命令目录 /sbin"],
    ["/sys", "内核虚拟目录 /sys"],
    ["/usr", "系统程序目录 /usr"],
    ["/var", "系统数据目录 /var"],
    ["/System", "macOS 系统目录 /System"],
    ["/Library", "macOS 资源库目录 /Library"],
    ["/Applications", "macOS 应用程序目录 /Applications"],
    ["/private/etc", "系统配置目录 /private/etc"],
  ];
  for (const [prefix, label] of unixPrefixes) {
    if (unix === prefix || unix.startsWith(`${prefix}/`)) return label;
  }
  if (/^\/home\/[^/]+$/.test(unix) || /^\/Users\/[^/]+$/.test(unix)) {
    return "用户主目录";
  }
  if (unix === "/home" || unix === "/Users") return "用户主目录根路径";

  // Windows 路径：盘符根目录、系统目录与用户主目录顶层
  const win = raw.replace(/\//g, "\\");
  if (/^[A-Za-z]:\\*$/.test(win)) return "磁盘根目录";
  const lower = win.toLowerCase();
  const winPrefixes: [string, string][] = [
    ["c:\\windows", "Windows 系统目录"],
    ["c:\\program files", "Program Files 目录"],
    ["c:\\program files (x86)", "Program Files (x86) 目录"],
    ["c:\\programdata", "ProgramData 目录"],
  ];
  for (const [prefix, label] of winPrefixes) {
    if (lower === prefix || lower.startsWith(`${prefix}\\`)) return label;
  }
  if (/^[A-Za-z]:\\users(?:\\[^\\]+)?\\?$/i.test(win)) {
    return lower.replace(/\\+$/, "") === "c:\\users" ? "用户主目录根路径" : "用户主目录";
  }
  return null;
}

export interface DeleteRisk {
  reasons: string[];
  sensitive: boolean;
  symlinkOnly: boolean;
  severity: "high" | "normal";
}

/** 删除风险摘要：用于删除确认弹窗中展示原因并要求对敏感路径额外确认。 */
export function deleteRisk(entry: FileEntry): DeleteRisk {
  const reasons: string[] = [];
  const symlink = !!entry.isLink;
  const sensitiveReason = protectedPathReason(entry.path);

  if (symlink) {
    reasons.push("这是一个符号链接：只会删除链接本身，不会删除它指向的目标。");
  } else if (entry.isDir) {
    reasons.push("文件夹及其中的全部内容都会被递归删除，且无法恢复。");
  } else {
    reasons.push("删除后无法恢复。");
  }
  if (sensitiveReason) {
    reasons.push(
      `目标位于敏感位置（${sensitiveReason}），误删可能导致系统或数据不可用。`,
    );
  }

  return {
    reasons,
    sensitive: !!sensitiveReason,
    symlinkOnly: symlink,
    severity: sensitiveReason || (entry.isDir && !symlink) ? "high" : "normal",
  };
}

/** 在已有名称集合中生成不冲突的新名称（不修改扩展名）。 */
export function suggestUniqueName(name: string, existing: Iterable<string>): string {
  const taken = new Set<string>();
  for (const item of existing) taken.add(item);
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem}-copy${ext}`;
}

/**
 * 权限 / 所有者修改前的风险提示项；返回空数组表示常规操作，可直接应用。
 */
export function permissionChangeRisks(input: {
  path: string;
  isDir: boolean;
  unix: boolean;
  modeDirty: boolean;
  ownerDirty: boolean;
  groupDirty: boolean;
  recursive: boolean;
  nextMode: number;
  nextOwner?: string | null;
  nextGroup?: string | null;
}): string[] {
  const risks: string[] = [];
  const protectedReason = protectedPathReason(input.path);
  const anythingChanged = input.modeDirty || input.ownerDirty || input.groupDirty;
  if (!anythingChanged) return risks;

  if (input.recursive) {
    risks.push(
      "已勾选递归应用：文件夹内所有子目录和文件都会一起被修改（不跟随符号链接），影响范围较大。",
    );
  }

  if (input.modeDirty && input.unix) {
    const mode = input.nextMode & 0o7777;
    const octal = `0${mode.toString(8).padStart(3, "0")}`;
    if ((mode & 0o002) !== 0) {
      risks.push(
        `权限 ${octal} 包含「其他用户可写」位，任何用户都可能修改这些文件，存在安全风险。`,
      );
    }
    if ((mode & 0o6000) !== 0) {
      risks.push(
        `权限 ${octal} 包含 setuid / setgid 特殊权限位，可能带来提权风险。`,
      );
    }
    if (mode === 0) {
      risks.push("权限将被设置为 000，所有用户（包括所有者）都将无法访问。");
    } else if (input.isDir && (mode & 0o700) !== 0o700) {
      risks.push(
        "目录所有者将缺少读 / 写 / 进入权限的一部分，可能导致无法正常访问其中的文件。",
      );
    }
  }

  if ((input.ownerDirty || input.groupDirty) && input.recursive) {
    risks.push(
      `将递归修改所有者 / 所属组${
        input.nextOwner ? `（所有者：${input.nextOwner}）` : ""
      }${input.nextGroup ? `（所属组：${input.nextGroup}）` : ""}，可能影响服务运行账号的访问权限。`,
    );
  }

  if (protectedReason) {
    risks.push(
      `目标位于敏感位置（${protectedReason}），修改权限或所有者可能影响系统服务或安全配置。`,
    );
  }

  return risks;
}
