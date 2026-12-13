const BIN_PX = 4;
const FRAME_INTERVAL_MS = 32; // ~30 fps pacing keeps main-thread and GPU cost minimal on 60–120 Hz displays.
const MAX_DT = 0.06;
const MAX_DPR = 2;
const EDGE_TAPER_PX = 26;
const MAX_DRIFT_PX = 24;
const MIN_FLAKES = 32;
const MAX_FLAKES = 84;

const clamp = (value: number, min: number, max: number) => (value < min ? min : value > max ? max : value);
const smoothstep = (t: number) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

function createRng(seed = 0x20261225) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) & 0x0fffffff) / 0x10000000;
  };
}

function edgeWeight(x: number, width: number) {
  if (width <= 0) return 0;
  const span = Math.min(EDGE_TAPER_PX, width * 0.12);
  return span <= 0 ? 1 : smoothstep(Math.min(x, width - x) / span);
}

/** Pure procedural snow particle + 1D bottom snowdrift heightfield (zero per-frame heap allocations). */
export class WelcomeSnowField {
  width = 0;
  height = 0;
  maxDrift = MAX_DRIFT_PX;
  count = 0;
  cols = 0;
  elapsed = 0;

  fx = new Float32Array(0);
  fy = new Float32Array(0);
  fr = new Float32Array(0);
  fvy = new Float32Array(0);
  fsway = new Float32Array(0);
  fswaySpeed = new Float32Array(0);
  fphase = new Float32Array(0);
  falpha = new Float32Array(0);

  drift = new Float32Array(0);
  private driftScratch = new Float32Array(0);
  private readonly rng: () => number;

  constructor(seed = 0x20261225) {
    this.rng = createRng(seed);
  }

  resize(width: number, height: number) {
    const w = Math.max(0, Math.round(width));
    const h = Math.max(0, Math.round(height));
    if (w === this.width && h === this.height) return false;
    const prevW = this.width;
    const prevH = this.height;
    const prevMaxDrift = this.maxDrift;
    const prevDrift = this.drift;
    const prevCols = this.cols;
    this.width = w;
    this.height = h;
    this.maxDrift = clamp(Math.min(MAX_DRIFT_PX, h * 0.065), 8, MAX_DRIFT_PX);

    if (w < 32 || h < 32) {
      this.count = 0;
      this.cols = 0;
      return true;
    }

    const nextCols = Math.max(8, Math.ceil(w / BIN_PX) + 1);
    const nextDrift = new Float32Array(nextCols);
    if (prevCols >= 2 && prevW > 0) {
      const scale = prevMaxDrift > 0 ? this.maxDrift / prevMaxDrift : 1;
      for (let i = 0; i < nextCols; i++) {
        const u = (i / (nextCols - 1)) * (prevCols - 1);
        const lo = Math.floor(u), hi = Math.min(prevCols - 1, lo + 1);
        const raw = prevDrift[lo] + (prevDrift[hi] - prevDrift[lo]) * (u - lo);
        nextDrift[i] = clamp(raw * scale, 0, this.maxDrift);
      }
    } else {
      this.seedDrift(nextDrift, nextCols, w);
    }
    this.drift = nextDrift;
    this.driftScratch = new Float32Array(nextCols);
    this.cols = nextCols;

    const target = clamp(Math.round(w / 18), MIN_FLAKES, MAX_FLAKES);
    if (target !== this.count || prevW === 0 || prevH === 0) {
      this.allocateFlakes(target, w, h, prevW, prevH);
    } else {
      const sx = w / prevW, sy = h / prevH;
      for (let i = 0; i < this.count; i++) {
        this.fx[i] = clamp(this.fx[i] * sx, 0, w);
        this.fy[i] = clamp(this.fy[i] * sy, 0, h);
      }
    }
    return true;
  }

  private seedDrift(out: Float32Array, cols: number, width: number) {
    const baseScale = this.maxDrift / MAX_DRIFT_PX;
    const p1 = this.rng() * Math.PI * 2;
    const p2 = this.rng() * Math.PI * 2;
    const p3 = this.rng() * Math.PI * 2;
    for (let i = 0; i < cols; i++) {
      const x = Math.min(width, i * BIN_PX);
      const t = x / Math.max(1, width);
      const wave =
        9.2 +
        2.1 * Math.sin(t * Math.PI * 3.1 + p1) +
        1.25 * Math.sin(t * Math.PI * 7.7 + p2) +
        0.65 * Math.sin(t * Math.PI * 17.3 + p3) +
        (this.rng() - 0.5) * 1.0;
      out[i] = clamp(wave * baseScale, 3.5 * baseScale, this.maxDrift * 0.62);
    }
    // Two gentle Neumann-boundary diffusion passes keep the initial snow contour soft and powdery.
    const tmp = new Float32Array(cols);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < cols; i++) {
        const l = out[i > 0 ? i - 1 : i];
        const r = out[i + 1 < cols ? i + 1 : i];
        tmp[i] = 0.25 * l + 0.5 * out[i] + 0.25 * r;
      }
      out.set(tmp);
    }
  }

  private spawnFlake(index: number, width: number, height: number, scatterY: boolean) {
    const rRoll = this.rng();
    // Three parallax depth tiers: far (45%), mid (40%), near (15%).
    const tier = rRoll < 0.45 ? 0 : rRoll < 0.85 ? 1 : 2;
    const radius = tier === 0 ? 0.85 + this.rng() * 0.45 : tier === 1 ? 1.35 + this.rng() * 0.65 : 2.05 + this.rng() * 0.75;
    const vy = tier === 0 ? 11 + this.rng() * 8 : tier === 1 ? 19 + this.rng() * 11 : 28 + this.rng() * 13;
    const alpha = tier === 0 ? 0.26 + this.rng() * 0.18 : tier === 1 ? 0.46 + this.rng() * 0.26 : 0.68 + this.rng() * 0.24;
    this.fx[index] = this.rng() * width;
    this.fy[index] = scatterY ? this.rng() * Math.max(1, height - this.maxDrift) : -radius - this.rng() * 18;
    this.fr[index] = radius;
    this.fvy[index] = vy;
    this.fsway[index] = (tier === 0 ? 4 : tier === 1 ? 7.5 : 10.5) + this.rng() * 5;
    this.fswaySpeed[index] = 0.45 + this.rng() * 0.65;
    this.fphase[index] = this.rng() * Math.PI * 2;
    this.falpha[index] = alpha;
  }

  private allocateFlakes(target: number, width: number, height: number, prevW: number, prevH: number) {
    const prevCount = this.count;
    const prevFx = this.fx, prevFy = this.fy, prevFr = this.fr, prevFvy = this.fvy;
    const prevSway = this.fsway, prevSpeed = this.fswaySpeed, prevPhase = this.fphase, prevAlpha = this.falpha;
    this.fx = new Float32Array(target);
    this.fy = new Float32Array(target);
    this.fr = new Float32Array(target);
    this.fvy = new Float32Array(target);
    this.fsway = new Float32Array(target);
    this.fswaySpeed = new Float32Array(target);
    this.fphase = new Float32Array(target);
    this.falpha = new Float32Array(target);
    this.count = target;
    const keep = prevW > 0 && prevH > 0 ? Math.min(prevCount, target) : 0;
    const sx = prevW > 0 ? width / prevW : 1, sy = prevH > 0 ? height / prevH : 1;
    for (let i = 0; i < keep; i++) {
      this.fx[i] = clamp(prevFx[i] * sx, 0, width);
      this.fy[i] = clamp(prevFy[i] * sy, 0, height);
      this.fr[i] = prevFr[i];
      this.fvy[i] = prevFvy[i];
      this.fsway[i] = prevSway[i];
      this.fswaySpeed[i] = prevSpeed[i];
      this.fphase[i] = prevPhase[i];
      this.falpha[i] = prevAlpha[i];
    }
    for (let i = keep; i < target; i++) this.spawnFlake(i, width, height, true);
  }

  driftAt(x: number): number {
    if (this.cols < 2) return 0;
    const pos = clamp(x / BIN_PX, 0, this.cols - 1);
    const lo = Math.floor(pos), hi = Math.min(this.cols - 1, lo + 1);
    const raw = this.drift[lo] + (this.drift[hi] - this.drift[lo]) * (pos - lo);
    return raw * edgeWeight(x, this.width);
  }

  surfaceHeightAtBin(i: number): number {
    const x = Math.min(this.width, i * BIN_PX);
    return this.drift[i] * edgeWeight(x, this.width);
  }

  private deposit(x: number, radius: number) {
    if (this.cols < 3) return;
    const center = clamp(Math.round(x / BIN_PX), 0, this.cols - 1);
    const amount = (1.1 + radius * 0.8) * (this.maxDrift / MAX_DRIFT_PX);
    const weights = [0.14, 0.44, 0.82, 1.0, 0.82, 0.44, 0.14];
    for (let offset = -3; offset <= 3; offset++) {
      const idx = center + offset;
      if (idx < 0 || idx >= this.cols) continue;
      const headroom = Math.max(0, 1 - this.drift[idx] / this.maxDrift);
      // Asymptotic growth keeps the snowbank organic and bounded below maxDrift.
      this.drift[idx] = Math.min(this.maxDrift, this.drift[idx] + amount * weights[offset + 3] * (0.15 + 0.85 * headroom * headroom));
    }
  }

  step(dtSeconds: number) {
    if (this.count <= 0 || this.width < 32 || this.height < 32) return;
    const dt = clamp(dtSeconds, 0, MAX_DT);
    if (dt <= 0) return;
    this.elapsed += dt;
    const wind = Math.sin(this.elapsed * 0.19) * 6.5 + Math.cos(this.elapsed * 0.07) * 3.0;
    const w = this.width, h = this.height;
    let landed = false;

    for (let i = 0; i < this.count; i++) {
      const phase = this.fphase[i] + this.fswaySpeed[i] * dt;
      this.fphase[i] = phase;
      let x = this.fx[i] + (wind + Math.sin(phase) * this.fsway[i]) * dt;
      if (x < -4) x += w + 8;
      else if (x > w + 4) x -= w + 8;
      const y = this.fy[i] + this.fvy[i] * dt;
      const surface = h - this.driftAt(x);
      if (y >= surface + 1) {
        this.deposit(x, this.fr[i]);
        this.spawnFlake(i, w, h, false);
        landed = true;
      } else {
        this.fx[i] = x;
        this.fy[i] = y;
      }
    }

    // Mass-conserving 1D diffusion turns discrete flake landings into smooth powdery snowdrifts.
    if (this.cols >= 3 && landed) {
      const k = Math.min(0.22, dt * 3.0);
      const settle = dt * 0.015;
      const src = this.drift, dst = this.driftScratch;
      for (let i = 0; i < this.cols; i++) {
        const l = src[i > 0 ? i - 1 : i];
        const r = src[i + 1 < this.cols ? i + 1 : i];
        let next = src[i] + k * (l + r - 2 * src[i]);
        // Subtle wind settling near saturation keeps fresh flakes subtly reshaping the crest.
        if (next > this.maxDrift * 0.84) next -= (next - this.maxDrift * 0.84) * settle;
        dst[i] = clamp(next, 0, this.maxDrift);
      }
      src.set(dst);
    }
  }
}

function parseRgbLuminance(color: string): number | null {
  const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(color);
  if (!m) return null;
  const r = Number(m[1]) / 255, g = Number(m[2]) / 255, b = Number(m[3]) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function isDarkSurface(host: HTMLElement): boolean {
  const rootTheme = document.documentElement.dataset.theme;
  const bg = getComputedStyle(host.closest('.screens') ?? host).backgroundColor;
  const lum = parseRgbLuminance(bg);
  if (lum !== null) return lum < 0.45;
  return rootTheme === 'dark';
}

interface SnowPalette {
  dark: boolean;
  flakeCore: string;
  flakeRim: string;
  driftTop: string;
  driftMid: string;
  driftBottom: string;
  crestStroke: string;
}

function paletteFor(dark: boolean): SnowPalette {
  return dark ? {
    dark: true,
    flakeCore: 'rgb(236,245,255)',
    flakeRim: 'rgb(214,232,252)',
    driftTop: 'rgba(240,247,255,0.95)',
    driftMid: 'rgba(218,232,249,0.90)',
    driftBottom: 'rgba(188,209,235,0.82)',
    crestStroke: 'rgba(255,255,255,0.65)',
  } : {
    dark: false,
    flakeCore: 'rgb(255,255,255)',
    flakeRim: 'rgb(112,148,194)',
    driftTop: 'rgba(255,255,255,0.98)',
    driftMid: 'rgba(232,241,252,0.94)',
    driftBottom: 'rgba(206,223,244,0.88)',
    crestStroke: 'rgba(116,152,196,0.55)',
  };
}

/** Install a lightweight seasonal background snowfall and bottom snowdrift inside the welcome pane. */
export function installWelcomeSnow(host: HTMLElement, canvas: HTMLCanvasElement, signal: AbortSignal) {
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return { sync() {} };

  const field = new WelcomeSnowField();
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let dpr = 1;
  let dark = isDarkSurface(host);
  let palette = paletteFor(dark);
  let driftGradient: CanvasGradient | null = null;
  let rafId = 0;
  let lastFrame = 0;
  let lastDraw = 0;

  function rebuildGradient() {
    if (field.height < 32) { driftGradient = null; return; }
    const top = Math.max(0, field.height - field.maxDrift - 2);
    const grad = ctx!.createLinearGradient(0, top, 0, field.height);
    grad.addColorStop(0, palette.driftTop);
    grad.addColorStop(0.5, palette.driftMid);
    grad.addColorStop(1, palette.driftBottom);
    driftGradient = grad;
  }

  function refreshTheme() {
    const nextDark = isDarkSurface(host);
    if (nextDark === dark && driftGradient) return;
    dark = nextDark;
    palette = paletteFor(dark);
    rebuildGradient();
    if (isActive()) draw();
  }

  function resizeCanvas() {
    const w = host.clientWidth, h = host.clientHeight;
    const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const changed = field.resize(w, h) || nextDpr !== dpr;
    if (!changed) return;
    dpr = nextDpr;
    const bw = Math.max(1, Math.round(field.width * dpr));
    const bh = Math.max(1, Math.round(field.height * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    rebuildGradient();
  }

  function draw() {
    const w = field.width, h = field.height;
    if (w < 32 || h < 32) return;
    ctx!.clearRect(0, 0, w, h);

    // 1. Background snowfall (zero shadowBlur; lightweight halo only for ~15% near flakes).
    const fx = field.fx, fy = field.fy, fr = field.fr, falpha = field.falpha;
    const count = field.count;
    if (palette.dark) {
      ctx!.fillStyle = palette.flakeRim;
      for (let i = 0; i < count; i++) {
        const r = fr[i];
        if (r < 1.95) continue;
        const y = fy[i];
        const surface = h - field.driftAt(fx[i]);
        const fade = Math.min(y < 28 ? Math.max(0, y / 28) : 1, surface - y < 10 ? Math.max(0, (surface - y) / 10) : 1);
        if (fade <= 0.02) continue;
        ctx!.globalAlpha = falpha[i] * fade * 0.22;
        ctx!.beginPath();
        ctx!.arc(fx[i], y, r * 2.05, 0, Math.PI * 2);
        ctx!.fill();
      }
      ctx!.fillStyle = palette.flakeCore;
      for (let i = 0; i < count; i++) {
        const y = fy[i];
        const surface = h - field.driftAt(fx[i]);
        const fade = Math.min(y < 28 ? Math.max(0, y / 28) : 1, surface - y < 10 ? Math.max(0, (surface - y) / 10) : 1);
        if (fade <= 0.02) continue;
        ctx!.globalAlpha = falpha[i] * fade;
        ctx!.beginPath();
        ctx!.arc(fx[i], y, fr[i], 0, Math.PI * 2);
        ctx!.fill();
      }
    } else {
      ctx!.fillStyle = palette.flakeRim;
      for (let i = 0; i < count; i++) {
        const y = fy[i];
        const surface = h - field.driftAt(fx[i]);
        const fade = Math.min(y < 28 ? Math.max(0, y / 28) : 1, surface - y < 10 ? Math.max(0, (surface - y) / 10) : 1);
        if (fade <= 0.02) continue;
        ctx!.globalAlpha = falpha[i] * fade * 0.56;
        ctx!.beginPath();
        ctx!.arc(fx[i], y, fr[i] + 0.75, 0, Math.PI * 2);
        ctx!.fill();
      }
      ctx!.fillStyle = palette.flakeCore;
      for (let i = 0; i < count; i++) {
        const y = fy[i];
        const surface = h - field.driftAt(fx[i]);
        const fade = Math.min(y < 28 ? Math.max(0, y / 28) : 1, surface - y < 10 ? Math.max(0, (surface - y) / 10) : 1);
        if (fade <= 0.02) continue;
        ctx!.globalAlpha = Math.min(0.96, falpha[i] * fade * 1.15);
        ctx!.beginPath();
        ctx!.arc(fx[i], y, fr[i], 0, Math.PI * 2);
        ctx!.fill();
      }
    }

    // 2. Smooth organic bottom snowdrift contour (with rounded left/right edge tapers).
    const cols = field.cols;
    if (cols >= 3) {
      const firstY = h - field.surfaceHeightAtBin(0);
      const lastY = h - field.surfaceHeightAtBin(cols - 1);
      ctx!.globalAlpha = 1;
      ctx!.beginPath();
      ctx!.moveTo(0, h);
      ctx!.lineTo(0, firstY);
      for (let i = 1; i < cols - 1; i++) {
        const x1 = Math.min(w, i * BIN_PX), y1 = h - field.surfaceHeightAtBin(i);
        const x2 = Math.min(w, (i + 1) * BIN_PX), y2 = h - field.surfaceHeightAtBin(i + 1);
        ctx!.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
      }
      ctx!.lineTo(w, lastY);
      ctx!.lineTo(w, h);
      ctx!.closePath();
      ctx!.fillStyle = driftGradient ?? palette.driftMid;
      ctx!.fill();

      // Delicate frosted top ridge highlight (open contour, no box border).
      ctx!.beginPath();
      ctx!.moveTo(0, firstY);
      for (let i = 1; i < cols - 1; i++) {
        const x1 = Math.min(w, i * BIN_PX), y1 = h - field.surfaceHeightAtBin(i);
        const x2 = Math.min(w, (i + 1) * BIN_PX), y2 = h - field.surfaceHeightAtBin(i + 1);
        ctx!.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
      }
      ctx!.lineTo(w, lastY);
      ctx!.lineWidth = 1;
      ctx!.strokeStyle = palette.crestStroke;
      ctx!.stroke();
    }
    ctx!.globalAlpha = 1;
  }

  function isActive() {
    return !signal.aborted && !host.hidden && !document.hidden && host.clientWidth >= 32 && host.clientHeight >= 32;
  }

  function stop() {
    if (!rafId) return;
    cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function tick(now: number) {
    rafId = 0;
    if (!isActive() || motion.matches) return;
    rafId = requestAnimationFrame(tick);
    if (lastDraw && now - lastDraw < FRAME_INTERVAL_MS) return;
    const dt = lastFrame ? (now - lastFrame) / 1000 : FRAME_INTERVAL_MS / 1000;
    lastFrame = now;
    lastDraw = now;
    field.step(dt);
    draw();
  }

  function sync() {
    if (signal.aborted) { stop(); return; }
    if (!isActive()) { stop(); return; }
    resizeCanvas();
    dark = isDarkSurface(host);
    palette = paletteFor(dark);
    rebuildGradient();
    if (motion.matches) {
      stop();
      draw();
      return;
    }
    if (!rafId) {
      lastFrame = 0;
      lastDraw = 0;
      draw();
      rafId = requestAnimationFrame(tick);
    }
  }

  const resizeObserver = new ResizeObserver(sync);
  resizeObserver.observe(host);

  const hiddenObserver = new MutationObserver(sync);
  hiddenObserver.observe(host, { attributes: true, attributeFilter: ['hidden'] });

  const themeObserver = new MutationObserver(refreshTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });

  document.addEventListener('visibilitychange', sync, { signal });
  motion.addEventListener('change', sync, { signal });
  signal.addEventListener('abort', () => {
    stop();
    resizeObserver.disconnect();
    hiddenObserver.disconnect();
    themeObserver.disconnect();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }, { once: true });

  sync();
  return { sync };
}
