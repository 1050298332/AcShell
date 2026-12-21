/**
 * 快捷命令与变量片段：保存在本机的自定义命令模板，以及内置命令收藏。
 * 变量只会在插入时按当前会话替换，不会自动回车执行。
 */
import type { Session } from "../types";
import type { ShellFlavor } from "./commands";

export interface CommandSnippet {
  id: string;
  /** 片段名称，便于在列表和搜索中识别 */
  name: string;
  /** 命令模板，可包含 {host} {user} {port} {name} {group} */
  command: string;
  /** 可选说明 */
  description: string;
  createdAt: number;
}

export interface CommandFavorite {
  flavor: ShellFlavor;
  name: string;
}

export interface SnippetContext {
  host: string;
  user: string;
  port: string;
  name: string;
  group: string;
}

export type SnippetVariableKey = keyof SnippetContext;

export const SNIPPET_VARIABLES: {
  key: SnippetVariableKey;
  token: string;
  label: string;
  hint: string;
}[] = [
  { key: "host", token: "{host}", label: "主机", hint: "当前会话主机地址" },
  { key: "user", token: "{user}", label: "用户", hint: "当前会话登录用户" },
  { key: "port", token: "{port}", label: "端口", hint: "当前会话端口" },
  { key: "name", token: "{name}", label: "名称", hint: "当前会话名称" },
  { key: "group", token: "{group}", label: "分组", hint: "当前会话所属分组" },
];

const SNIPPETS_KEY = "acshell.snippets.v1";
const FAVORITES_KEY = "acshell.commandFavorites.v1";
export const SNIPPETS_EVENT = "acshell:snippets";

const SAMPLE_SNIPPETS: CommandSnippet[] = [
  {
    id: "sample-nohup-jar",
    name: "nohup 后台运行 JAR",
    command: "nohup java -jar app.jar > app.log 2>&1 &",
    description: "后台启动 Java 应用，标准输出和错误写入 app.log；按实际 jar 名称调整",
    createdAt: 0,
  },
  {
    id: "sample-jar-tail",
    name: "启动 JAR 并实时看日志",
    command: "nohup java -jar app.jar > app.log 2>&1 & tail -f app.log",
    description: "后台启动后立即跟踪日志；按 Ctrl+C 只退出 tail，不会停止 Java 进程",
    createdAt: 0,
  },
  {
    id: "sample-tail-f",
    name: "tail -f 实时查看日志",
    command: "tail -f app.log",
    description: "持续跟踪日志新增内容，按 Ctrl+C 退出；按实际日志路径修改",
    createdAt: 0,
  },
  {
    id: "sample-port-listening",
    name: "按端口查找监听进程",
    command: "ss -tulpn | grep :{port}",
    description: "查看当前会话端口对应的监听进程；没有 ss 时可改用 netstat -tulpn",
    createdAt: 0,
  },
  {
    id: "sample-listen-all",
    name: "查看全部监听端口",
    command: "ss -lntp",
    description: "列出本机所有 TCP 监听端口与对应进程",
    createdAt: 0,
  },
  {
    id: "sample-java-process",
    name: "查找 Java 进程",
    command: "ps -ef | grep java | grep -v grep",
    description: "查看运行中的 Java 进程、启动参数与 PID",
    createdAt: 0,
  },
  {
    id: "sample-du-top",
    name: "查看目录占用前 10",
    command: "du -sh * | sort -rh | head -n 10",
    description: "排查当前目录下占用磁盘空间最多的项目",
    createdAt: 0,
  },
  {
    id: "sample-connect-info",
    name: "查看本会话连接信息",
    command: 'echo "会话 {name} · {user}@{host}:{port}"',
    description: "演示 {host} / {user} / {port} / {name} 变量替换",
    createdAt: 0,
  },
  {
    id: "sample-disk-usage",
    name: "查看磁盘占用",
    command: "df -hT",
    description: "按文件系统查看容量与类型",
    createdAt: 0,
  },
];

export function sampleSnippets(): CommandSnippet[] {
  return SAMPLE_SNIPPETS.map((snippet) => ({ ...snippet }));
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 规范化命令片段列表：丢弃无效条目、补齐字段并去重。 */
export function normalizeSnippets(input: unknown): CommandSnippet[] {
  if (!Array.isArray(input)) return [];
  const out: CommandSnippet[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = asString(raw.name).trim().slice(0, 60);
    const command = asString(raw.command).replace(/[\r\n]+/g, " ").trim().slice(0, 2000);
    if (!name || !command) continue;
    const givenId = asString(raw.id).trim();
    const id = givenId || crypto.randomUUID();
    if (seen.has(id)) continue;
    seen.add(id);
    const createdAt = Number(raw.createdAt);
    out.push({
      id,
      name,
      command,
      description: asString(raw.description).trim().slice(0, 160),
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    });
    if (out.length >= 200) break;
  }
  return out;
}

export function getSnippets(): CommandSnippet[] {
  try {
    const raw = localStorage.getItem(SNIPPETS_KEY);
    if (raw === null) return sampleSnippets();
    return normalizeSnippets(JSON.parse(raw));
  } catch {
    // 忽略禁用本地存储或损坏的数据
  }
  return sampleSnippets();
}

export function saveSnippets(list: CommandSnippet[]): CommandSnippet[] {
  const next = normalizeSnippets(list);
  try {
    localStorage.setItem(SNIPPETS_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(SNIPPETS_EVENT, { detail: next }));
  return next;
}

/** 由当前会话得到变量值；本机终端没有的字段保持空字符串。 */
export function snippetContextFromSession(session: Session | null | undefined): SnippetContext {
  return {
    host: session?.host?.trim() ?? "",
    user: session?.user?.trim() ?? "",
    port: session?.port ? String(session.port) : "",
    name: session?.name?.trim() ?? "",
    group: session?.group?.trim() ?? "",
  };
}

/**
 * 解析命令模板中的变量：仅替换已知变量，保留 shell 花括号语法与位置参数；
 * `${host}` 这类环境变量形式不会被误替换。
 */
export function resolveSnippet(template: string, context: SnippetContext): string {
  return template.replace(
    /(?<![$\\])\{(host|user|port|name|group)\}/gi,
    (_match, key: string) => {
      const lower = key.toLowerCase() as SnippetVariableKey;
      return context[lower] ?? "";
    },
  );
}

const FLAVORS: ShellFlavor[] = ["posix", "cmd", "powershell"];

export function normalizeCommandFavorites(input: unknown): CommandFavorite[] {
  if (!Array.isArray(input)) return [];
  const out: CommandFavorite[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const flavor = raw.flavor;
    const name = asString(raw.name).trim();
    if (!FLAVORS.includes(flavor as ShellFlavor) || !name) continue;
    const key = `${flavor as string}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ flavor: flavor as ShellFlavor, name });
    if (out.length >= 200) break;
  }
  return out;
}

export function getCommandFavorites(): CommandFavorite[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    return normalizeCommandFavorites(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveCommandFavorites(list: CommandFavorite[]): CommandFavorite[] {
  const next = normalizeCommandFavorites(list);
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用本地存储的情况
  }
  window.dispatchEvent(new CustomEvent(SNIPPETS_EVENT, { detail: null }));
  return next;
}
