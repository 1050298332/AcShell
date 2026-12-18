import { useEffect, useState } from "react";
import type { ServerTime, SessionKind } from "../types";
import { api } from "../lib/api";
import { IconClock } from "./Icons";

const REFRESH_MS = 30000;
/** 与电脑时间偏差阈值：≤5 秒视为一致，≤60 秒为轻微偏差，>60 秒为明显偏差 */
const SKEW_WARN_MS = 5000;
const SKEW_DANGER_MS = 60000;

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function formatSkew(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 1000) return "不到 1 秒";
  const total = Math.round(abs / 1000);
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return remMinutes ? `${hours} 小时 ${remMinutes} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function formatUtcOffset(minutes: number, compact = false): string {
  const sign = minutes >= 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  if (compact) {
    if (hours === 0 && mins === 0) return "UTC";
    return `UTC${sign}${hours}${mins ? `:${two(mins)}` : ""}`;
  }
  return `UTC${sign}${two(hours)}:${two(mins)}`;
}

/** 底部状态栏的当前服务器时钟：SSH 会话显示远端服务器时间并与电脑时间对比，本机显示本机时间。 */
export function ServerClock({
  termId,
  kind,
  status,
}: {
  termId: string;
  kind: SessionKind;
  status: string;
}) {
  const [info, setInfo] = useState<ServerTime | null>(null);
  const [syncAt, setSyncAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setInfo(null);
    setSyncAt(0);
    if (status !== "open") return;
    let alive = true;
    const sync = () => {
      const at = Date.now();
      api
        .serverTime(termId)
        .then((res) => {
          if (!alive) return;
          setInfo(res);
          setSyncAt(at);
        })
        .catch(() => {});
    };
    sync();
    const id = window.setInterval(sync, REFRESH_MS);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [termId, status]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const remoteLabel = kind === "ssh";
  const label = info && !info.remote ? "本机" : remoteLabel ? "服务器" : "本机";

  const localNow = new Date(now);
  const localTimeText = `${two(localNow.getHours())}:${two(localNow.getMinutes())}:${two(localNow.getSeconds())}`;
  const localOffsetMinutes = -localNow.getTimezoneOffset();
  const localZoneText = formatUtcOffset(localOffsetMinutes);

  let timeText = "--:--:--";
  let zoneBadge = "";
  let skewClass = "";
  let skewText = "";
  let title = `${remoteLabel ? "当前服务器时钟" : "本机时钟"}：等待同步…`;
  if (info) {
    const offsetMs = info.epochMs - syncAt;
    const serverNowMs = now + offsetMs;
    const useServerTz = info.remote;
    const serverOffset = info.utcOffsetMinutes;
    const tzMs = useServerTz ? (serverOffset ?? 0) * 60000 : 0;
    const d = new Date(serverNowMs + tzMs);
    const hh = useServerTz ? d.getUTCHours() : d.getHours();
    const mm = useServerTz ? d.getUTCMinutes() : d.getMinutes();
    const ss = useServerTz ? d.getUTCSeconds() : d.getSeconds();
    timeText = `${two(hh)}:${two(mm)}:${two(ss)}`;
    const y = useServerTz ? d.getUTCFullYear() : d.getFullYear();
    const mo = (useServerTz ? d.getUTCMonth() : d.getMonth()) + 1;
    const day = useServerTz ? d.getUTCDate() : d.getDate();
    const serverZoneShort = info.remote
      ? serverOffset != null
        ? formatUtcOffset(serverOffset, true)
        : info.zone
      : "";
    const serverZoneFull =
      serverOffset != null
        ? `${info.zone && info.zone !== serverZoneShort ? `${info.zone} ` : ""}${formatUtcOffset(serverOffset)}`
        : info.zone;
    zoneBadge = serverZoneShort;
    const titleLines = [
      `${label}时钟：${y}-${two(mo)}-${two(day)} ${timeText}`,
      info.remote && serverZoneFull
        ? `服务器时区：${serverZoneFull}（每 ${REFRESH_MS / 1000} 秒与服务器校准）`
        : remoteLabel
          ? `无法读取远端时间，暂用本机系统时间（每 ${REFRESH_MS / 1000} 秒重试）`
          : "本机系统时间",
    ];
    if (info.remote) {
      const skewMs = serverNowMs - now;
      const absSkew = Math.abs(skewMs);
      const level =
        absSkew > SKEW_DANGER_MS ? "danger" : absSkew > SKEW_WARN_MS ? "warn" : "ok";
      if (level !== "ok") {
        skewClass = `skew-${level}`;
        skewText = `${skewMs > 0 ? "快" : "慢"} ${formatSkew(absSkew)}`;
      }
      const localY = localNow.getFullYear();
      const localMo = localNow.getMonth() + 1;
      const localDay = localNow.getDate();
      titleLines.push(
        `电脑时钟：${localY}-${two(localMo)}-${two(localDay)} ${localTimeText}（${localZoneText}）`,
      );
      const sameZone = serverOffset == null || serverOffset === localOffsetMinutes;
      if (level === "ok") {
        titleLines.push(
          sameZone
            ? `与电脑时间一致（偏差 ${formatSkew(absSkew)}，≤ ${SKEW_WARN_MS / 1000} 秒视为正常）`
            : `与电脑时区不同，按同一时刻比较偏差 ${formatSkew(absSkew)}，时间正常（≤ ${SKEW_WARN_MS / 1000} 秒）`,
        );
      } else {
        const detail = `${level === "warn" ? "轻微偏差" : "明显偏差"}；> ${SKEW_WARN_MS / 1000} 秒变黄，> ${SKEW_DANGER_MS / 1000} 秒变红`;
        titleLines.push(
          sameZone
            ? `与电脑时间相比${skewMs > 0 ? "快" : "慢"} ${formatSkew(absSkew)}（${detail}）`
            : `与电脑时区不同，按同一时刻比较${skewMs > 0 ? "快" : "慢"} ${formatSkew(absSkew)}（${detail}）`,
        );
      }
    }
    title = titleLines.join("\n");
  }

  return (
    <span
      className={`srv-clock${info?.remote ? " remote" : ""}${skewClass ? ` ${skewClass}` : ""}`}
      aria-label={title}
      data-skew={skewClass || "ok"}
    >
      <IconClock size={11} />
      <span className="srv-clock-label">{label}</span>
      <span className="srv-clock-time srv-clock-server">{timeText}</span>
      {zoneBadge && <span className="srv-clock-zone">{zoneBadge}</span>}
      {skewText && <span className={`srv-skew ${skewClass}`}>{skewText}</span>}
      {info?.remote && (
        <>
          <span className="srv-clock-divider" aria-hidden="true" />
          <span className="srv-clock-label srv-clock-pc-label">电脑</span>
          <span className="srv-clock-time srv-clock-pc">{localTimeText}</span>
        </>
      )}
      <span className="srv-clock-tip" role="tooltip">
        {title}
      </span>
    </span>
  );
}
