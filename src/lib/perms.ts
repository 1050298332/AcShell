/** Unix 权限位行定义：所有者 / 所属组 / 其他 × 读 / 写 / 执行。 */
export const PERM_ROWS = [
  { key: "owner", label: "所有者", bits: [0o400, 0o200, 0o100] },
  { key: "group", label: "所属组", bits: [0o040, 0o020, 0o010] },
  { key: "other", label: "其他", bits: [0o004, 0o002, 0o001] },
] as const;

export const PERM_COLS = ["读", "写", "执行"] as const;

/** 常用权限预设。 */
export const PERM_PRESETS = [
  { mode: 0o644, label: "644", hint: "普通文件：所有人可读，仅所有者可写" },
  { mode: 0o755, label: "755", hint: "可执行文件 / 目录：所有人可读可执行，仅所有者可写" },
  { mode: 0o600, label: "600", hint: "私密文件：仅所有者可读写" },
  { mode: 0o700, label: "700", hint: "私有目录 / 脚本：仅所有者可读写执行" },
  { mode: 0o777, label: "777", hint: "所有人可读写执行（请谨慎使用）" },
] as const;

/** 把权限位格式化成 `-rw-r--r--` / `drwxr-xr-x` 形式（包含 setuid / setgid / sticky）。 */
export function formatMode(mode: number, isDir: boolean, isLink = false): string {
  const bits = mode & 0o7777;
  const rwx = (b: number, specialFlag: number, specialChar: string) => {
    const r = b & 4 ? "r" : "-";
    const w = b & 2 ? "w" : "-";
    let x: string;
    if (bits & specialFlag) {
      x = b & 1 ? specialChar : specialChar.toUpperCase();
    } else {
      x = b & 1 ? "x" : "-";
    }
    return r + w + x;
  };
  const prefix = isLink ? "l" : isDir ? "d" : "-";
  return (
    prefix +
    rwx((bits >> 6) & 7, 0o4000, "s") +
    rwx((bits >> 3) & 7, 0o2000, "s") +
    rwx(bits & 7, 0o1000, "t")
  );
}

/** 四位八进制权限文本（例如 0644、0755、4755）。 */
export function formatOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

/** 解析八进制权限文本，非法时返回 null。 */
export function parseOctal(text: string): number | null {
  const t = text.trim();
  if (!/^[0-7]{1,4}$/.test(t)) return null;
  const value = parseInt(t, 8);
  return value <= 0o7777 ? value : null;
}
