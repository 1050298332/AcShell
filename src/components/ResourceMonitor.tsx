import { useEffect, useState } from "react";
import type { ClientStats } from "../types";
import { api } from "../lib/api";

const MAX_POINTS = 18;
const POLL_MS = 2000;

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
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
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
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/// 客户端底部状态栏的资源使用情况：主程序 + RDP 引擎进程占用，以及系统网络吞吐。
export function ResourceMonitor() {
  const [stats, setStats] = useState<ClientStats | null>(null);
  const [hist, setHist] = useState<{ cpu: number[]; mem: number[]; net: number[] }>({
    cpu: [],
    mem: [],
    net: [],
  });

  useEffect(() => {
    let alive = true;
    const tick = () => {
      api
        .clientStats()
        .then((s) => {
          if (!alive) return;
          setStats(s);
          setHist((h) => ({
            cpu: [...h.cpu, Math.max(0, s.processCpu)].slice(-MAX_POINTS),
            mem: [...h.mem, Math.max(0, s.processMemMb)].slice(-MAX_POINTS),
            net: [...h.net, Math.max(0, s.netRxBps + s.netTxBps)].slice(-MAX_POINTS),
          }));
        })
        .catch(() => {});
    };
    tick();
    const id = window.setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  if (!stats) return null;
  const cpu = Math.max(0, stats.processCpu);
  const cpuText = cpu >= 10 ? `${Math.round(cpu)}%` : `${cpu.toFixed(1)}%`;
  const memPct =
    stats.systemMemTotalMb > 0
      ? `${Math.round((stats.processMemMb / stats.systemMemTotalMb) * 100)}%`
      : "";

  return (
    <span
      className="res-monitor"
      title={`客户端进程 CPU ${cpu.toFixed(1)}% · 整机 CPU ${stats.systemCpu.toFixed(1)}%\n进程内存 ${formatMem(stats.processMemMb)}${memPct ? `（占整机 ${memPct}）` : ""} · 整机内存 ${formatMem(stats.systemMemUsedMb)} / ${formatMem(stats.systemMemTotalMb)}\n系统网络吞吐（每 ${POLL_MS / 1000} 秒采样）`}
    >
      <span className="res-chip">
        <span className="res-label">CPU</span>
        <Spark values={hist.cpu} color="#38d9a9" />
        <span className="res-value">{cpuText}</span>
      </span>
      <span className="res-chip">
        <span className="res-label">内存</span>
        <Spark values={hist.mem} color="#5aa9ff" />
        <span className="res-value">{formatMem(stats.processMemMb)}</span>
      </span>
      <span className="res-chip net">
        <span className="res-label">网络</span>
        <span className="res-value rx">↓ {formatRate(stats.netRxBps)}</span>
        <span className="res-value tx">↑ {formatRate(stats.netTxBps)}</span>
      </span>
    </span>
  );
}
