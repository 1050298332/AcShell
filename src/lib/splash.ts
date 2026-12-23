/**
 * 启动加载层控制：驱动进度、背景微光粒子，并在应用就绪后淡出。
 * 加载层的 DOM 与样式内联在 index.html 中，保证 WebView 首帧即可显示，不出现白屏。
 */

const MIN_SHOW_MS = 1250;
const HOLD_AFTER_FULL_MS = 200;
const FAILSAFE_MS = 6000;

const STAGES: Array<[number, string]> = [
  [0, "正在唤醒终端引擎"],
  [18, "加载会话与密钥"],
  [46, "初始化 SSH / SFTP 通道"],
  [74, "准备界面组件"],
  [94, "即将进入工作台"],
  [100, "准备就绪"],
];

let appReady = false;

/** React 应用首屏与初始数据就绪后调用，通知加载层可以退场。 */
export function markAppReady() {
  appReady = true;
}

function easeOutCubic(t: number) {
  return 1 - Math.pow(1 - t, 3);
}

export function initSplash() {
  const splash = document.getElementById("app-splash");
  if (!splash) return;

  const canvas = document.getElementById("splashFx") as HTMLCanvasElement | null;
  const statusEl = document.getElementById("splashStatus");
  const pctEl = document.getElementById("splashPct");
  const barEl = document.getElementById("splashBar");
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

  let finished = false;
  let leaving = false;
  let rafId = 0;
  let particleRaf = 0;
  let failsafeTimer = 0;
  let lastStatus = "";

  // ---- 背景漂浮粒子 ----
  let removeParticleListener: (() => void) | null = null;
  if (canvas && !reducedMotion) {
    const ctx = canvas.getContext("2d");
    if (ctx) {
      let width = 0;
      let height = 0;
      let dpr = 1;
      const particles: Array<{
        x: number;
        y: number;
        r: number;
        vx: number;
        vy: number;
        a: number;
        phase: number;
      }> = [];

      const resize = () => {
        dpr = Math.min(2, window.devicePixelRatio || 1);
        width = canvas.clientWidth;
        height = canvas.clientHeight;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      const seed = () => {
        particles.length = 0;
        const count = Math.max(26, Math.min(58, Math.round((width * height) / 26000)));
        for (let i = 0; i < count; i++) {
          particles.push({
            x: Math.random() * width,
            y: Math.random() * height,
            r: 0.6 + Math.random() * 1.5,
            vx: (Math.random() - 0.5) * 0.16,
            vy: -0.05 - Math.random() * 0.2,
            a: 0.18 + Math.random() * 0.5,
            phase: Math.random() * Math.PI * 2,
          });
        }
      };
      resize();
      seed();
      const onResize = () => {
        resize();
        seed();
      };
      window.addEventListener("resize", onResize);
      removeParticleListener = () => {
        window.removeEventListener("resize", onResize);
        cancelAnimationFrame(particleRaf);
      };

      let lastT = performance.now();
      const drawFx = (now: number) => {
        if (finished || leaving) return;
        const dt = Math.min(32, now - lastT) / 16.67;
        lastT = now;
        ctx.clearRect(0, 0, width, height);
        for (const p of particles) {
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.phase += 0.02 * dt;
          if (p.y < -8) {
            p.y = height + 8;
            p.x = Math.random() * width;
          }
          if (p.x < -8) p.x = width + 8;
          if (p.x > width + 8) p.x = -8;
          const twinkle = 0.62 + 0.38 * Math.sin(p.phase);
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(94, 240, 200, ${p.a * twinkle})`;
          ctx.fill();
        }
        particleRaf = requestAnimationFrame(drawFx);
      };
      particleRaf = requestAnimationFrame(drawFx);
    }
  }

  // ---- 进度与退场 ----
  const setProgress = (value: number) => {
    const pct = Math.max(0, Math.min(100, Math.round(value)));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (barEl) barEl.style.width = `${pct}%`;
    let label = STAGES[0][1];
    for (const [at, text] of STAGES) {
      if (pct >= at) label = text;
    }
    if (statusEl && label !== lastStatus) {
      lastStatus = label;
      statusEl.textContent = label;
    }
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(rafId);
    clearTimeout(failsafeTimer);
    setProgress(100);
    document.body.classList.add("app-ready");
    window.setTimeout(() => {
      leaving = true;
      splash.classList.add("leaving");
      removeParticleListener?.();
      window.setTimeout(() => {
        splash.remove();
      }, 720);
    }, HOLD_AFTER_FULL_MS);
  };

  const start = performance.now();
  let readyAt = 0;
  let fromAtReady = 0;

  const tick = (now: number) => {
    if (finished) return;
    const elapsed = now - start;
    let shown: number;

    if (!appReady) {
      const p = Math.min(1, elapsed / MIN_SHOW_MS);
      shown = easeOutCubic(p) * 84;
    } else {
      if (!readyAt) {
        readyAt = now;
        fromAtReady = Number.parseFloat(pctEl?.textContent ?? "84") || 84;
      }
      const k = Math.min(1, (now - readyAt) / 380);
      shown = fromAtReady + (100 - fromAtReady) * easeOutCubic(k);
    }

    if (appReady && shown >= 99.5 && elapsed >= MIN_SHOW_MS) {
      finish();
      return;
    }
    setProgress(shown);
    rafId = requestAnimationFrame(tick);
  };

  failsafeTimer = window.setTimeout(() => {
    markAppReady();
  }, FAILSAFE_MS);

  setProgress(0);
  rafId = requestAnimationFrame(tick);
}
