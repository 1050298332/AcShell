export function formatSize(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatTime(secs: number): string {
  if (!secs) return "—";
  const d = new Date(secs * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

export function shortPath(p: string, max = 28): string {
  if (p.length <= max) return p;
  return "…" + p.slice(p.length - max + 1);
}

export function sessionSubtitle(host: string, user: string, port: number): string {
  const u = user ? `${user}@` : "";
  const p = port && port !== 22 ? `:${port}` : "";
  return `${u}${host}${p}`;
}
