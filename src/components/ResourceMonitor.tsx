import { useEffect, useState } from "react";
import type { ClientStats } from "../types";
import { api } from "../lib/api";

const MAX_POINTS = 18;
// 本机 1 秒、远端 2 秒：足够接近实时，同时避免高频刷新 CPU 和 SFTP/SSH 命令开销
const LOCAL_POLL_MS = 1000;
const REMOTE_POLL_MS = 2000;

function formatRate(bytesPerSec: number): string {
  const v = Math.max(0, bytesPerSec);
  if (v < 1024) return `${Math.round(v)} B/s`;
  if (v < 1024 * 1024) {
    const kb = v / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB/s`;
  }
  const mb = v / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(2)} MB/s`;
}

function formatMem(mb: number): string {
  if (mb >= 1024 * 1024) return `${(mb / (1024 * 1024)).toFixed(2)} TB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatDiskShort(mb: number): string {
  if (mb >= 1024 * 1024) return `${(mb / (1024 * 1024)).toFixed(1)} TB`;
  if (mb >= 1024) return `${Math.round(mb / 1024)} GB`;
  return `${Math.round(mb)} MB`;
}

function diskLabel(mount: string): string {
  if (/^[A-Za-z]:[\\/]?$/.test(mount)) return mount.slice(0, 2).toUpperCase();
  if (mount === "/") return "系统盘";
  const trimmed = mount.replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop();
  return base || mount;
}

function Spark({ values, color }: { values: number[]; color: string }) {
  if (values.length < 2) return <span className="res-spark" />;
  const w = 34;
  const h = 12;
  const max = Math.max(1, ...values);
  const min = Math.min(...values);
  const span = Math.max(1, max - min);
  const points = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      // 用上下各留 1px 的相对刻度，微小波动也能看出来
      const y = h - 1 - ((v - min) / span) * (h - 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg className="res-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <polyline
        points={points}
        fill="none"
        stroke={color}
        style={{ stroke: color }}
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/// 底部状态栏的资源使用情况：SSH 会话采集远端服务器，本机终端采集本机。
/// RDP / VNC 会话没有远端资源采集通道，不渲染此组件。
export function ResourceMonitor({
  termId,
  remote,
}: {
  termId: string;
  remote: boolean;
}) {
  const pollMs = remote ? REMOTE_POLL_MS : LOCAL_POLL_MS;
  const [stats, setStats] = useState<ClientStats | null>(null);
  const [hist, setHist] = useState<{ cpu: number[]; mem: number[]; net: number[] }>({
    cpu: [],
    mem: [],
    net: [],
  });

  useEffect(() => {
    let alive = true;
    let timer = 0;
    let round = 0;
    setStats(null);
    setHist({ cpu: [], mem: [], net: [] });
    const schedule = (ms: number) => {
      if (!alive) return;
      timer = window.setTimeout(tick, ms);
    };
    const tick = () => {
      const request = remote ? api.serverStats(termId) : api.clientStats();
      request
        .then((s) => {
          if (!alive) return;
          setStats(s);
          const cpuSample = Math.max(0, Math.min(100, s.systemCpu));
          const memSample = Math.max(0, s.systemMemUsedMb);
          setHist((h) => ({
            cpu: [...h.cpu, cpuSample].slice(-MAX_POINTS),
            mem: [...h.mem, memSample].slice(-MAX_POINTS),
            net: [...h.net, Math.max(0, s.netRxBps + s.netTxBps)].slice(-MAX_POINTS),
          }));
          round++;
          // CPU / 网络基于两次采样差值：首次拿到基准后很快补采一次，避免长时间显示 0 / 平均值
          schedule(round === 1 ? (remote ? 700 : 350) : pollMs);
        })
        .catch(() => schedule(pollMs));
    };
    tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [termId, remote, pollMs]);

  if (!stats) return null;
  const isRemote = stats.remote;
  const systemCpu = Math.max(0, Math.min(100, stats.systemCpu));
  const cpuText = systemCpu >= 10 ? `${Math.round(systemCpu)}%` : `${systemCpu.toFixed(1)}%`;
  const memPct =
    stats.systemMemTotalMb > 0
      ? `${Math.round((stats.processMemMb / stats.systemMemTotalMb) * 100)}%`
      : "";
  const systemMemPct =
    stats.systemMemTotalMb > 0
      ? Math.round((stats.systemMemUsedMb / stats.systemMemTotalMb) * 100)
      : 0;
  const memChipText =
    stats.systemMemTotalMb > 0
      ? `${systemMemPct}%`
      : formatMem(stats.systemMemUsedMb);
  const disks = (stats.disks ?? [])
    .map((d) => {
      const total = Math.max(0, d.totalMb || 0);
      const used = Math.min(Math.max(0, d.usedMb || 0), total);
      const pct = total > 0 ? Math.round((used / total) * 100) : 0;
      const level = pct >= 90 ? "danger" : pct >= 80 ? "warn" : "";
      return {
        mount: d.mount || "/",
        label: diskLabel(d.mount || "/"),
        used,
        total,
        free: Math.max(0, total - used),
        pct,
        level,
      };
    })
    .filter((d) => d.total > 0);
  const visibleDisks = disks.slice(0, 3);
  const hiddenDiskCount = Math.max(0, disks.length - visibleDisks.length);

  return (
    <span className="res-monitor">
      <span className="res-chip">
        <span className="res-label">CPU</span>
        <Spark values={hist.cpu} color="var(--accent)" />
        <span className="res-value">{cpuText}</span>
      </span>
      <span className="res-chip">
        <span className="res-label">内存</span>
        <Spark values={hist.mem} color="var(--info)" />
        <span className="res-value">{memChipText}</span>
      </span>
      <span className="res-chip net">
        <span className="res-label">网络</span>
        <span className="res-value rx">↓ {formatRate(stats.netRxBps)}</span>
        <span className="res-value tx">↑ {formatRate(stats.netTxBps)}</span>
      </span>
      {disks.length > 0 && (
        <span className={`res-chip disk${disks.length > 1 ? " multi" : ""}`}>
          <span className="res-label">磁盘</span>
          {visibleDisks.map((d, index) => (
            <span
              key={d.mount}
              className={`res-disk-item${index > 0 ? " extra" : ""}`}
              aria-label={`${d.label} 已用 ${d.pct}%`}
            >
              {disks.length > 1 && <span className="res-disk-name">{d.label}</span>}
              <span className={`res-bar${d.level ? ` ${d.level}` : ""}`} aria-hidden="true">
                <span style={{ width: `${d.pct}%` }} />
              </span>
              <span className="res-value">{d.pct}%</span>
            </span>
          ))}
          {disks.length === 1 && (
            <span className="res-disk-size">
              {formatDiskShort(disks[0].used)} / {formatDiskShort(disks[0].total)}
            </span>
          )}
          {hiddenDiskCount > 0 && (
            <span className="res-disk-more">+{hiddenDiskCount}</span>
          )}
        </span>
      )}
      <span className="res-tip" role="tooltip">
        {isRemote ? (
          <>
            <span className="res-tip-row">
              <span className="res-tip-key">服务器资源</span>
              <span className="res-tip-val">
                CPU {stats.systemCpu.toFixed(1)}% · 内存 {formatMem(stats.systemMemUsedMb)} /{" "}
                {formatMem(stats.systemMemTotalMb)}
                {stats.systemMemTotalMb > 0 ? `（${systemMemPct}%）` : ""}
              </span>
            </span>
            <span className="res-tip-row">
              <span className="res-tip-key">服务器网络</span>
              <span className="res-tip-val">
                ↓ {formatRate(stats.netRxBps)} · ↑ {formatRate(stats.netTxBps)}（每 {pollMs / 1000} 秒采样）
              </span>
            </span>
          </>
        ) : (
          <>
            <span className="res-tip-row">
              <span className="res-tip-key">客户端进程</span>
              <span className="res-tip-val">
                CPU {stats.processCpu.toFixed(1)}% · 内存 {formatMem(stats.processMemMb)}
                {memPct ? `（占整机 ${memPct}）` : ""}
              </span>
            </span>
            <span className="res-tip-row">
              <span className="res-tip-key">整机资源</span>
              <span className="res-tip-val">
                CPU {stats.systemCpu.toFixed(1)}% · 内存 {formatMem(stats.systemMemUsedMb)} /{" "}
                {formatMem(stats.systemMemTotalMb)}
                {stats.systemMemTotalMb > 0 ? `（${systemMemPct}%）` : ""}
              </span>
            </span>
            <span className="res-tip-row">
              <span className="res-tip-key">系统网络</span>
              <span className="res-tip-val">
                ↓ {formatRate(stats.netRxBps)} · ↑ {formatRate(stats.netTxBps)}（每 {pollMs / 1000} 秒采样）
              </span>
            </span>
          </>
        )}
        {disks.map((d, index) => (
          <span className="res-tip-row" key={d.mount}>
            <span className="res-tip-key">
              {index === 0 ? (isRemote ? "服务器磁盘" : "系统磁盘") : `磁盘 ${d.label}`}
            </span>
            <span className="res-tip-val">
              {d.mount} · 已用 {formatMem(d.used)} / {formatMem(d.total)}（{d.pct}%，剩余{" "}
              {formatMem(d.free)}）
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}
