import { blockCursor } from './block-records.ts';
import type { AnalysisBlock, AnalysisResult, ReadonlyAnalysisResult } from './contract.ts';

export const QUALITY_ALGORITHM = 'bitstream-nr-v2' as const;
export const QUALITY_CAUSES = ['none', 'quantization', 'blocking', 'blur', 'starvation', 'pumping'] as const;
export const QUALITY_SEVERITIES = ['good', 'mild', 'moderate', 'severe'] as const;

export type QualityCause = typeof QUALITY_CAUSES[number];
export type QualitySeverity = typeof QUALITY_SEVERITIES[number];

export interface QualityFactors {
  /** Quantization distortion penalty (0–100, higher = worse). */
  quantization: number;
  /** Blocking & neighbor QP/partition seam artifact penalty (0–100). */
  blocking: number;
  /** High-frequency texture loss / smearing / bit starvation penalty (0–100). */
  blur: number;
  /** Worst-10%-area spatial hotspot degradation (0–100). */
  hotspot: number;
}

export interface WorstQualityBlock {
  x: number;
  y: number;
  width: number;
  height: number;
  degradation: number;
  cause: QualityCause;
  severity: QualitySeverity;
}

/** Deterministic per-picture spatial tile fingerprint (3 bytes/tile packed in base64). */
export interface QualityTileGrid {
  cols: number;
  rows: number;
  data: string;
}

/** Sparse RLE encoding [startTile, count, value, ...] of tile-level breathing/pumping severity. */
export interface QualityPumpingMap {
  cols: number;
  rows: number;
  runs: number[];
}

/** Continuous cross-frame temporal breathing hint for a specific picture. */
export interface BlockTemporalHint {
  cols: number;
  rows: number;
  tilePumping: Uint8Array;
  pumping: number;
  pumpingAreaRatio: number;
  temporalDrop: number;
  temporalPenalty: number;
  streamingScore: number;
  streamingMos: number;
}

export interface PictureQualitySummary {
  algorithm: typeof QUALITY_ALGORITHM;
  state: 'ready' | 'unsupported';
  /** Per-picture spatial NR subjective score (0–100, higher = better). */
  score: number | null;
  /** Mapped subjective MOS equivalent (1.00–5.00, higher = better). */
  mos: number | null;
  /** Fraction of coded pixels in moderate or severe degradation tiers (0–1). */
  degradedAreaRatio: number | null;
  /** Fraction of coded pixels in severe degradation tier (0–1). */
  severeAreaRatio: number | null;
  factors: QualityFactors | null;
  worstBlock: WorstQualityBlock | null;
  /** Compact spatial tile fingerprint used by continuous temporal breathing detection. */
  tiles?: QualityTileGrid;
}

export interface BlockQualityDetail {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  qp: number | null;
  mode: AnalysisBlock['mode'];
  depth?: number;
  bits?: number;
  /** Combined block degradation (0–100, higher = worse). */
  degradation: number;
  severity: QualitySeverity;
  cause: QualityCause;
  quantization: number;
  blocking: number;
  blur: number;
  starvation: number;
  pumping: number;
}

export interface FrameBlockQuality {
  summary: PictureQualitySummary;
  /** Per-block degradation score in [0, 100], indexed identically to frame.blocks. */
  degradation: Float32Array;
  /** Per-block severity code (index into QUALITY_SEVERITIES). */
  severityCode: Uint8Array;
  /** Per-block dominant cause code (index into QUALITY_CAUSES). */
  causeCode: Uint8Array;
  quantization: Float32Array;
  blocking: Float32Array;
  blur: Float32Array;
  starvation: Float32Array;
  pumping: Float32Array;
  /** Block count and coded pixels per severity tier. */
  tiers: Record<QualitySeverity, { count: number; pixels: number }>;
  /** Blocks exhibiting noticeable temporal breathing/pumping (pumping >= mild). */
  pumpingBlocks: { count: number; pixels: number };
}

export interface StreamingQualityFrame {
  au: number;
  sourcePtsUs: number;
  score: number;
  mos: number;
  streamingScore: number;
  streamingMos: number;
  temporalDrop: number;
  temporalPenalty: number;
  /** Continuous tile-level breathing / keyframe pumping severity (0–100). */
  pumping: number;
  /** Fraction of frame tiles actively exhibiting breathing/pumping (0–1). */
  pumpingAreaRatio: number;
  degradedAreaRatio: number;
  severeAreaRatio: number;
  factors: QualityFactors;
  worstBlock: WorstQualityBlock | null;
  /** Tile grid pumping scores (0–100) for overlay block highlighting and block APIs. */
  temporalHint?: BlockTemporalHint;
}

export interface StreamingQualitySummary {
  algorithm: typeof QUALITY_ALGORITHM;
  state: 'ready' | 'unsupported';
  scoredPictures: number;
  unsupportedPictures: number;
  score: {
    mean: number;
    min: number;
    p5: number;
    p10: number;
    p50: number;
    max: number;
    streamingMean: number;
    streamingMin: number;
  } | null;
  mos: {
    mean: number;
    min: number;
    p5: number;
    p10: number;
    streamingMean: number;
    streamingMin: number;
  } | null;
  temporal: {
    stability: number;
    meanDrop: number;
    maxDrop: number;
    flickerFrames: number;
    pumpingMean: number;
    pumpingMax: number;
    pumpingFrames: number;
  } | null;
  factors: {
    mean: QualityFactors;
    max: QualityFactors;
  } | null;
  degradedAreaRatio: { mean: number; max: number } | null;
  severeAreaRatio: { mean: number; max: number } | null;
  degradedFrames: number;
  severeFrames: number;
}

export const QUALITY_THRESHOLDS = Object.freeze({
  mild: 22,
  moderate: 42,
  severe: 65,
  degradedFrameScore: 60,
  severeFrameScore: 40,
  degradedFrameArea: 0.15,
  severeFrameArea: 0.10,
  pumpingBlock: 22,
  pumpingFrame: 20,
  pumpingFrameArea: 0.08,
});

const clamp = (value: number, min: number, max: number) => value < min ? min : value > max ? max : value;
const round1 = (value: number) => Math.round(value * 10) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
const round4 = (value: number) => Math.round(value * 10000) / 10000;

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_REV = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64.length; i++) table[BASE64.charCodeAt(i)] = i;
  return table;
})();

function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1] : 0;
    const c = hasC ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + (hasB ? BASE64[(n >> 6) & 63] : '=') + (hasC ? BASE64[n & 63] : '=');
  }
  return out;
}

function decodeBase64(text: string): Uint8Array | null {
  if (typeof text !== 'string' || text.length % 4 !== 0) return null;
  let pad = 0;
  if (text.endsWith('==')) pad = 2;
  else if (text.endsWith('=')) pad = 1;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let p = 0;
  for (let i = 0; i < text.length; i += 4) {
    const c0 = text.charCodeAt(i), c1 = text.charCodeAt(i + 1), c2 = text.charCodeAt(i + 2), c3 = text.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = BASE64_REV[c0], v1 = BASE64_REV[c1];
    const v2 = c2 === 61 ? 0 : BASE64_REV[c2], v3 = c3 === 61 ? 0 : BASE64_REV[c3];
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (p < out.length) out[p++] = (n >> 16) & 255;
    if (p < out.length) out[p++] = (n >> 8) & 255;
    if (p < out.length) out[p++] = n & 255;
  }
  return out;
}

export function scoreToMos(score: number): number {
  return round2(1 + 4 * clamp(score, 0, 100) / 100);
}

export function qualitySeverity(degradation: number): QualitySeverity {
  if (degradation >= QUALITY_THRESHOLDS.severe) return 'severe';
  if (degradation >= QUALITY_THRESHOLDS.moderate) return 'moderate';
  if (degradation >= QUALITY_THRESHOLDS.mild) return 'mild';
  return 'good';
}

export function severityRank(severity: QualitySeverity): number {
  return QUALITY_SEVERITIES.indexOf(severity);
}

export function unsupportedPictureQuality(): PictureQualitySummary {
  return {
    algorithm: QUALITY_ALGORITHM,
    state: 'unsupported',
    score: null,
    mos: null,
    degradedAreaRatio: null,
    severeAreaRatio: null,
    factors: null,
    worstBlock: null,
  };
}

export function encodePumpingMap(cols: number, rows: number, tilePumping: Uint8Array): QualityPumpingMap | null {
  const runs: number[] = [];
  const total = cols * rows;
  let i = 0;
  while (i < total) {
    const q = Math.round(tilePumping[i] / 2) * 2;
    if (q < 16) { i++; continue; }
    let end = i + 1;
    while (end < total && Math.round(tilePumping[end] / 2) * 2 === q) end++;
    runs.push(i, end - i, q);
    i = end;
  }
  return runs.length ? { cols, rows, runs } : null;
}

export function decodePumpingMap(map: QualityPumpingMap): Uint8Array {
  const out = new Uint8Array(map.cols * map.rows);
  for (let i = 0; i + 2 < map.runs.length; i += 3) {
    const start = map.runs[i], count = map.runs[i + 1], value = clamp(map.runs[i + 2], 0, 100);
    if (start >= 0 && count > 0 && start + count <= out.length) out.fill(value, start, start + count);
  }
  return out;
}

type FrameQualityInput = Pick<AnalysisResult, 'codec' | 'width' | 'height' | 'confidence' | 'capabilities' | 'qp' | 'blockDepth'>;

function codecParams(codec: AnalysisResult['codec'], bitDepth = 8) {
  // 10-bit precision attenuates low-gradient banding/rounding at equal reported QpY.
  const depthBonus = bitDepth >= 10 ? 1.5 : 0;
  if (codec === 'vvc') return { q0: 22 + depthBonus, qMid: 39 + depthBonus, qSpan: 34, maxQp: 63 };
  if (codec === 'hevc') return { q0: 20 + depthBonus, qMid: 36 + depthBonus, qSpan: 30, maxQp: 51 };
  return { q0: 18 + depthBonus, qMid: 34 + depthBonus, qSpan: 30, maxQp: 51 };
}

function tileGridDimensions(width: number, height: number): { cols: number; rows: number } {
  const maxCols = Math.max(1, Math.min(20, width >> 2));
  const maxRows = Math.max(1, Math.min(20, height >> 2));
  const aspect = width / Math.max(1, height);
  let cols = Math.round(Math.sqrt(144 * aspect));
  cols = clamp(cols, Math.min(4, maxCols), maxCols);
  let rows = Math.round(144 / Math.max(1, cols));
  rows = clamp(rows, Math.min(4, maxRows), maxRows);
  while (cols * rows > 160 && (cols > 4 || rows > 4)) {
    if (cols >= rows && cols > 4) cols--;
    else if (rows > 4) rows--;
    else break;
  }
  return { cols, rows };
}

function tilePumpingForBlock(
  x: number, y: number, w: number, h: number,
  frameWidth: number, frameHeight: number,
  hint: BlockTemporalHint | null | undefined,
): number {
  if (!hint || !hint.cols || !hint.rows || hint.tilePumping.length !== hint.cols * hint.rows) return 0;
  const c0 = clamp(Math.floor(x * hint.cols / frameWidth), 0, hint.cols - 1);
  const c1 = clamp(Math.floor((x + w - 1) * hint.cols / frameWidth), c0, hint.cols - 1);
  const r0 = clamp(Math.floor(y * hint.rows / frameHeight), 0, hint.rows - 1);
  const r1 = clamp(Math.floor((y + h - 1) * hint.rows / frameHeight), r0, hint.rows - 1);
  let sum = 0, peak = 0, n = 0;
  for (let r = r0; r <= r1; r++) {
    const off = r * hint.cols;
    for (let c = c0; c <= c1; c++) {
      const v = hint.tilePumping[off + c];
      sum += v;
      if (v > peak) peak = v;
      n++;
    }
  }
  return n ? 0.55 * (sum / n) + 0.45 * peak : 0;
}

function computeQualityCore(
  frame: FrameQualityInput,
  count: number,
  at: (index: number) => AnalysisBlock,
  retainArrays: boolean,
  temporal?: BlockTemporalHint | null,
): { summary: PictureQualitySummary; detail?: Omit<FrameBlockQuality, 'summary'> } {
  if (frame.confidence !== 'exact' || frame.capabilities.qp !== 'ready' || !count || frame.width % 4 || frame.height % 4) {
    return { summary: unsupportedPictureQuality() };
  }

  const cols = frame.width / 4;
  const rows = frame.height / 4;
  const cells = new Int32Array(cols * rows);
  cells.fill(-1);

  const bx = new Uint16Array(count);
  const by = new Uint16Array(count);
  const bw = new Uint16Array(count);
  const bh = new Uint16Array(count);
  const bqp = new Int16Array(count);
  const bmode = new Uint8Array(count); // 0=intra, 1=inter, 2=skip
  const bdepth = new Int8Array(count);
  const bsplit = new Float32Array(count);
  const hasBits = frame.capabilities.bits === 'ready';
  const bbits = hasBits ? new Uint32Array(count) : null;

  for (let i = 0; i < count; i++) {
    const block = at(i);
    if (block.qp === null) return { summary: unsupportedPictureQuality() };
    bx[i] = block.x;
    by[i] = block.y;
    bw[i] = block.width;
    bh[i] = block.height;
    bqp[i] = block.qp;
    bmode[i] = block.mode === 'intra' ? 0 : block.mode === 'inter' ? 1 : 2;
    const depth = block.depth ?? -1;
    bdepth[i] = depth;
    const area = block.width * block.height;
    bsplit[i] = clamp((7 - Math.log2(area)) / 3 + (depth >= 2 ? 0.15 * (depth - 1) : 0), 0, 1);
    if (bbits) bbits[i] = block.bits ?? 0;

    const c0 = block.x >> 2;
    const c1 = (block.x + block.width) >> 2;
    const r0 = block.y >> 2;
    const r1 = (block.y + block.height) >> 2;
    for (let r = r0; r < r1; r++) {
      cells.fill(i, r * cols + c0, r * cols + c1);
    }
  }

  const { q0, qMid, qSpan } = codecParams(frame.codec, frame.qp.bitDepth);
  const totalPixels = frame.width * frame.height;
  // Higher display resolution mildly masks fine transform quantization relative to 360p baseline.
  const resScale = clamp(1.06 - 0.05 * Math.log2(Math.max(1, totalPixels / (640 * 360))), 0.88, 1.10);
  // QStep Hill curve: quantization step doubles every +6 QP (ITU-T P.1204.3-style perceptual mapping).
  const hillGamma = 1.45;
  const hill = (qp: number) => {
    const r = Math.pow(2, ((qp - qMid) / 6) * hillGamma);
    return r / (1 + r);
  };
  const h0 = hill(q0);
  const hNorm = 1 / Math.max(1e-6, 1 - h0);

  const { cols: tCols, rows: tRows } = tileGridDimensions(frame.width, frame.height);
  const tileCount = tCols * tRows;
  const tileArea = new Float64Array(tileCount);
  const tileQpSum = new Float64Array(tileCount);
  const tileDegSum = new Float64Array(tileCount);
  const tileCompSum = new Float64Array(tileCount);
  const tileSkipArea = new Float64Array(tileCount);
  const tileIntraArea = new Float64Array(tileCount);
  const tileInterArea = new Float64Array(tileCount);

  const degradationArr = retainArrays ? new Float32Array(count) : null;
  const severityArr = retainArrays ? new Uint8Array(count) : null;
  const causeArr = retainArrays ? new Uint8Array(count) : null;
  const quantArr = retainArrays ? new Float32Array(count) : null;
  const blockArr = retainArrays ? new Float32Array(count) : null;
  const blurArr = retainArrays ? new Float32Array(count) : null;
  const starveArr = retainArrays ? new Float32Array(count) : null;
  const pumpArr = retainArrays ? new Float32Array(count) : null;

  const tiers: Record<QualitySeverity, { count: number; pixels: number }> = {
    good: { count: 0, pixels: 0 },
    mild: { count: 0, pixels: 0 },
    moderate: { count: 0, pixels: 0 },
    severe: { count: 0, pixels: 0 },
  };
  const pumpingBlocks = { count: 0, pixels: 0 };
  // 101-bin integer degradation pixel histogram computes exact worst-10% spatial hotspot in O(blocks).
  const degHist = new Float64Array(101);

  let sumDeg = 0;
  let sumQuant = 0;
  let sumBlock = 0;
  let sumBlur = 0;
  let degradedPixels = 0;
  let severePixels = 0;
  let worstBlock: WorstQualityBlock | null = null;
  let worstArea = -1;

  for (let i = 0; i < count; i++) {
    const x = bx[i], y = by[i], w = bw[i], h = bh[i];
    const qp = bqp[i], mode = bmode[i];
    const area = w * h;
    const minSide = w < h ? w : h;
    const logArea = Math.log2(area);
    const ownSplit = bsplit[i];

    // 1. Inspect 4-connected neighborhood for partition complexity and seam artifacts.
    const c0 = x >> 2, c1 = (x + w) >> 2, r0 = y >> 2, r1 = (y + h) >> 2;
    let edgeSamples = 0;
    let qpDiffSum = 0;
    let qpDiffMax = 0;
    let sizeCliffSum = 0;
    let modeCliffSamples = 0;
    let nbSplitSum = 0;
    let nbActiveSamples = 0;

    const inspectNeighbor = (nb: number) => {
      if (nb < 0 || nb === i) return;
      edgeSamples++;
      const dq = Math.abs(qp - bqp[nb]);
      qpDiffSum += dq;
      if (dq > qpDiffMax) qpDiffMax = dq;
      const nbArea = bw[nb] * bh[nb];
      const logRatio = Math.abs(logArea - Math.log2(nbArea));
      if (logRatio >= 2) sizeCliffSum += logRatio - 1;
      if (bmode[nb] !== mode && (mode === 0 || bmode[nb] === 0)) modeCliffSamples++;
      nbSplitSum += bsplit[nb];
      if (bmode[nb] !== 2) nbActiveSamples++;
    };

    if (r0 > 0) {
      const rowOff = (r0 - 1) * cols;
      for (let c = c0; c < c1; c++) inspectNeighbor(cells[rowOff + c]);
    }
    if (r1 < rows) {
      const rowOff = r1 * cols;
      for (let c = c0; c < c1; c++) inspectNeighbor(cells[rowOff + c]);
    }
    if (c0 > 0) {
      for (let r = r0; r < r1; r++) inspectNeighbor(cells[r * cols + (c0 - 1)]);
    }
    if (c1 < cols) {
      for (let r = r0; r < r1; r++) inspectNeighbor(cells[r * cols + c1]);
    }

    const meanQpDiff = edgeSamples ? qpDiffSum / edgeSamples : 0;
    const meanSizeCliff = edgeSamples ? sizeCliffSum / edgeSamples : 0;
    const modeCliffRatio = edgeSamples ? modeCliffSamples / edgeSamples : 0;
    const nbSplit = edgeSamples ? nbSplitSum / edgeSamples : ownSplit;
    const nbActive = edgeSamples ? nbActiveSamples / edgeSamples : (mode === 2 ? 0 : 1);
    const complexity = clamp(0.55 * ownSplit + 0.30 * nbSplit + 0.15 * nbActive, 0, 1);

    // 2. QStep perceptual quantization with bit-depth calibration & texture visual masking.
    const qExcess = Math.max(0, qp - q0);
    const rawQuant = qExcess <= 0 ? 0 : 100 * clamp((hill(qp) - h0) * hNorm, 0, 1) * resScale;
    const maskingScale = 1.04 - 0.10 * complexity;
    const modeQuantScale = mode === 0 && qExcess > 6 ? 1.06 : 1.0;
    const quantization = clamp(rawQuant * maskingScale * modeQuantScale, 0, 100);

    // 3. Spatial blocking, banding & seam discontinuity.
    const coarseFactor = minSide >= 32 ? 1.0 : minSide >= 16 ? 0.72 : minSide >= 8 ? 0.30 : 0.12;
    const flatBoost = 1.0 + 0.18 * (1 - complexity);
    const selfBlocking = qExcess > 4 ? clamp(((qExcess - 4) / (qSpan - 2)) * 52 * coarseFactor * flatBoost, 0, 62) : 0;
    const qpGate = clamp((qp - (q0 - 4)) / 18, 0.15, 1.15);
    const seamJump = (Math.max(0, meanQpDiff - 1.5) * 4.8 + Math.max(0, qpDiffMax - 3) * 3.1) * qpGate;
    const partitionSeam = (meanSizeCliff * 7.5 + modeCliffRatio * 10) * clamp(qExcess / 22, 0, 1);
    const blocking = clamp(selfBlocking + seamJump + partitionSeam, 0, 100);

    // 4. Complexity-aware detail collapse / blur & bit starvation (avoids penalizing flat sky skips).
    let blur = 0;
    let starvation = 0;
    const targetBpp = 0.03 + 0.22 * complexity;
    if (bbits) {
      const bits = bbits[i];
      const bpp = bits / area;
      if (qExcess > 3) {
        const qRamp = clamp((qExcess - 3) / (qSpan - 2), 0, 1.2);
        const deficit = clamp(1 - bpp / targetBpp, 0, 1);
        if (bits === 0 && mode === 2) {
          // Flat uniform skip regions are naturally static; only active/complex regions smear under zero-bit skip.
          const activityGate = clamp(0.16 + 0.96 * complexity, 0.16, 1.0);
          blur = clamp(qRamp * 64 * activityGate, 0, 90);
        } else if (bits === 0 && mode !== 2) {
          // Non-skip coded block with zero residual bits at elevated QP -> coefficient deadzoning.
          starvation = clamp(qRamp * (58 + 34 * complexity), 0, 96);
          blur = clamp(starvation * 0.85, 0, 92);
        } else {
          blur = clamp(qRamp * deficit * (40 + 48 * complexity), 0, 96);
          if (complexity >= 0.45 && bpp < 0.08 && qExcess >= 8) {
            starvation = clamp(qRamp * deficit * 90, 0, 98);
          } else if (bpp < 0.02 && qExcess >= 10 && complexity >= 0.2) {
            starvation = clamp(qRamp * deficit * 74, 0, 94);
          }
        }
      }
    } else if (qExcess > 4) {
      const qRamp = clamp((qExcess - 4) / (qSpan - 2), 0, 1.2);
      if (mode === 2) blur = clamp(qRamp * 56 * clamp(0.18 + 0.92 * complexity, 0.18, 1.0), 0, 88);
      else blur = clamp(qRamp * (36 + 42 * complexity), 0, 90);
    }

    const effectiveBlur = blur > starvation ? blur : starvation;
    const peakFactor = Math.max(quantization, blocking, effectiveBlur);
    const spatialDeg = round1(clamp(
      0.52 * quantization + 0.24 * blocking + 0.24 * effectiveBlur + 0.15 * Math.max(0, peakFactor - 42),
      0,
      100,
    ));

    // Accumulate compact spatial tile fingerprint (purely from this frame's spatial values).
    const tc0 = clamp(Math.floor(x * tCols / frame.width), 0, tCols - 1);
    const tc1 = clamp(Math.floor((x + w - 1) * tCols / frame.width), tc0, tCols - 1);
    const tr0 = clamp(Math.floor(y * tRows / frame.height), 0, tRows - 1);
    const tr1 = clamp(Math.floor((y + h - 1) * tRows / frame.height), tr0, tRows - 1);
    for (let tr = tr0; tr <= tr1; tr++) {
      const ty0 = Math.floor(tr * frame.height / tRows), ty1 = Math.floor((tr + 1) * frame.height / tRows);
      const oy = Math.max(0, Math.min(y + h, ty1) - Math.max(y, ty0));
      if (!oy) continue;
      for (let tc = tc0; tc <= tc1; tc++) {
        const tx0 = Math.floor(tc * frame.width / tCols), tx1 = Math.floor((tc + 1) * frame.width / tCols);
        const ox = Math.max(0, Math.min(x + w, tx1) - Math.max(x, tx0));
        const overlap = ox * oy;
        if (!overlap) continue;
        const idx = tr * tCols + tc;
        tileArea[idx] += overlap;
        tileQpSum[idx] += qp * overlap;
        tileDegSum[idx] += spatialDeg * overlap;
        tileCompSum[idx] += complexity * overlap;
        if (mode === 2) tileSkipArea[idx] += overlap;
        else if (mode === 0) tileIntraArea[idx] += overlap;
        else tileInterArea[idx] += overlap;
      }
    }

    // Optional overlay fusion with continuous cross-frame breathing/pumping map.
    const pumping = round1(tilePumpingForBlock(x, y, w, h, frame.width, frame.height, temporal));
    const degradation = temporal && pumping > 0
      ? round1(clamp(Math.max(spatialDeg, 0.35 * spatialDeg + 0.72 * pumping), 0, 100))
      : spatialDeg;
    const severity = qualitySeverity(degradation);
    const sevIndex = QUALITY_SEVERITIES.indexOf(severity);

    let cause: QualityCause = 'none';
    if (degradation >= QUALITY_THRESHOLDS.mild) {
      const candidates: readonly [QualityCause, number][] = [
        ['quantization', quantization],
        ['blocking', blocking * 1.05],
        ['starvation', starvation * 1.08],
        ['blur', blur],
        ['pumping', pumping >= QUALITY_THRESHOLDS.pumpingBlock ? pumping * 1.12 : 0],
      ];
      let bestScore = -1;
      for (const [name, value] of candidates) {
        if (value > bestScore) { bestScore = value; cause = name; }
      }
    }
    const causeIndex = QUALITY_CAUSES.indexOf(cause);

    if (degradationArr) {
      degradationArr[i] = degradation;
      severityArr![i] = sevIndex;
      causeArr![i] = causeIndex;
      quantArr![i] = round1(quantization);
      blockArr![i] = round1(blocking);
      blurArr![i] = round1(blur);
      starveArr![i] = round1(starvation);
      pumpArr![i] = pumping;
    }

    tiers[severity].count++;
    tiers[severity].pixels += area;
    if (pumping >= QUALITY_THRESHOLDS.pumpingBlock) {
      pumpingBlocks.count++;
      pumpingBlocks.pixels += area;
    }
    sumDeg += spatialDeg * area;
    sumQuant += quantization * area;
    sumBlock += blocking * area;
    sumBlur += effectiveBlur * area;
    if (degradation >= QUALITY_THRESHOLDS.moderate) degradedPixels += area;
    if (degradation >= QUALITY_THRESHOLDS.severe) severePixels += area;
    degHist[Math.min(100, Math.round(spatialDeg))] += area;

    if (!worstBlock || degradation > worstBlock.degradation ||
      (degradation === worstBlock.degradation && (area > worstArea ||
        (area === worstArea && (y < worstBlock.y || (y === worstBlock.y && x < worstBlock.x)))))) {
      worstArea = area;
      worstBlock = { x, y, width: w, height: h, degradation, cause, severity };
    }
  }

  // Pack deterministic tile fingerprint (3 bytes/tile):
  // [0]: (domMode << 6) | qp6, [1]: spatialDeg (0..100), [2]: (skipNib << 4) | compNib.
  const packedTiles = new Uint8Array(tileCount * 3);
  for (let t = 0; t < tileCount; t++) {
    const a = tileArea[t] || 1;
    const qpByte = clamp(Math.round(tileQpSum[t] / a), 0, 63);
    const skipFrac = tileSkipArea[t] / a;
    const intraFrac = tileIntraArea[t] / a;
    const interFrac = tileInterArea[t] / a;
    const domMode = skipFrac >= 0.55 ? 0 : intraFrac >= 0.55 ? 2 : interFrac >= 0.55 ? 1 : 3;
    const degByte = clamp(Math.round(tileDegSum[t] / a), 0, 100);
    const skipNib = clamp(Math.round(skipFrac * 15), 0, 15);
    const compNib = clamp(Math.round((tileCompSum[t] / a) * 15), 0, 15);
    const off = t * 3;
    packedTiles[off] = (domMode << 6) | qpByte;
    packedTiles[off + 1] = degByte;
    packedTiles[off + 2] = (skipNib << 4) | compNib;
  }

  // Spatial hotspot pooling: pixel-area-weighted mean of the worst 10% of coded pixels.
  const hotspotTarget = Math.max(1, totalPixels * 0.10);
  let remaining = hotspotTarget;
  let hotspotSum = 0;
  for (let bin = 100; bin >= 0 && remaining > 0; bin--) {
    const px = degHist[bin];
    if (!px) continue;
    const take = px < remaining ? px : remaining;
    hotspotSum += bin * take;
    remaining -= take;
  }
  const hotspot = hotspotSum / hotspotTarget;
  const meanDeg = sumDeg / totalPixels;
  const frameDegradation = clamp(0.62 * meanDeg + 0.38 * hotspot, 0, 100);
  const score = round1(clamp(100 - frameDegradation, 0, 100));

  const summary: PictureQualitySummary = {
    algorithm: QUALITY_ALGORITHM,
    state: 'ready',
    score,
    mos: scoreToMos(score),
    degradedAreaRatio: round4(degradedPixels / totalPixels),
    severeAreaRatio: round4(severePixels / totalPixels),
    factors: {
      quantization: round1(sumQuant / totalPixels),
      blocking: round1(sumBlock / totalPixels),
      blur: round1(sumBlur / totalPixels),
      hotspot: round1(hotspot),
    },
    worstBlock,
    tiles: { cols: tCols, rows: tRows, data: encodeBase64(packedTiles) },
  };

  if (!retainArrays) return { summary };
  return {
    summary,
    detail: {
      degradation: degradationArr!,
      severityCode: severityArr!,
      causeCode: causeArr!,
      quantization: quantArr!,
      blocking: blockArr!,
      blur: blurArr!,
      starvation: starveArr!,
      pumping: pumpArr!,
      tiers,
      pumpingBlocks,
    },
  };
}

/** Pure deterministic per-picture NR subjective quality summary, computed directly over validated records. */
export function analyzePictureQuality(
  frame: FrameQualityInput,
  count: number,
  at: (index: number) => AnalysisBlock,
): PictureQualitySummary {
  return computeQualityCore(frame, count, at, false).summary;
}

const blockQualityCache = new WeakMap<ReadonlyAnalysisResult, FrameBlockQuality>();
const temporalBlockQualityCache = new WeakMap<ReadonlyAnalysisResult, WeakMap<BlockTemporalHint, FrameBlockQuality>>();

/** Cached per-block degradation map for an exact frame (optionally fused with continuous temporal breathing). */
export function analyzeBlockQuality(frame: ReadonlyAnalysisResult, temporal?: BlockTemporalHint | null): FrameBlockQuality {
  if (!temporal) {
    const cached = blockQualityCache.get(frame);
    if (cached) return cached;
  } else {
    const cached = temporalBlockQualityCache.get(frame)?.get(temporal);
    if (cached) return cached;
  }
  const { summary, detail } = computeQualityCore(frame, frame.blocks.length, blockCursor(frame.blocks), true, temporal);
  const value: FrameBlockQuality = detail ? { summary, ...detail } : {
    summary,
    degradation: new Float32Array(0),
    severityCode: new Uint8Array(0),
    causeCode: new Uint8Array(0),
    quantization: new Float32Array(0),
    blocking: new Float32Array(0),
    blur: new Float32Array(0),
    starvation: new Float32Array(0),
    pumping: new Float32Array(0),
    tiers: {
      good: { count: 0, pixels: 0 },
      mild: { count: 0, pixels: 0 },
      moderate: { count: 0, pixels: 0 },
      severe: { count: 0, pixels: 0 },
    },
    pumpingBlocks: { count: 0, pixels: 0 },
  };
  if (!temporal) {
    blockQualityCache.set(frame, value);
  } else {
    let map = temporalBlockQualityCache.get(frame);
    if (!map) { map = new WeakMap(); temporalBlockQualityCache.set(frame, map); }
    map.set(temporal, value);
  }
  return value;
}

export function blockQualityAt(
  frame: ReadonlyAnalysisResult,
  index: number,
  temporal?: BlockTemporalHint | null,
): BlockQualityDetail | null {
  const analysis = analyzeBlockQuality(frame, temporal);
  if (analysis.summary.state !== 'ready' || index < 0 || index >= frame.blocks.length) return null;
  const block = frame.blocks[index];
  return {
    index,
    x: block.x,
    y: block.y,
    width: block.width,
    height: block.height,
    qp: block.qp,
    mode: block.mode,
    ...(block.depth === undefined ? {} : { depth: block.depth }),
    ...(block.bits === undefined ? {} : { bits: block.bits }),
    degradation: analysis.degradation[index],
    severity: QUALITY_SEVERITIES[analysis.severityCode[index]],
    cause: QUALITY_CAUSES[analysis.causeCode[index]],
    quantization: analysis.quantization[index],
    blocking: analysis.blocking[index],
    blur: analysis.blur[index],
    starvation: analysis.starvation[index],
    pumping: analysis.pumping[index],
  };
}

/** Query degraded blocks sorted by highest degradation (supports cause='pumping' when temporal hint is supplied). */
export function queryDegradedBlocks(
  frame: ReadonlyAnalysisResult,
  options: {
    minSeverity?: QualitySeverity;
    minDegradation?: number;
    cause?: QualityCause;
    offset?: number;
    limit?: number;
    temporal?: BlockTemporalHint | null;
  } = {},
) {
  const analysis = analyzeBlockQuality(frame, options.temporal);
  if (analysis.summary.state !== 'ready') {
    return {
      summary: analysis.summary, tiers: analysis.tiers, pumpingBlocks: analysis.pumpingBlocks,
      totalBlocks: frame.blocks.length, filteredBlocks: 0, blocks: [] as BlockQualityDetail[],
    };
  }
  const minRank = options.minSeverity ? severityRank(options.minSeverity) : 0;
  const minDeg = options.minDegradation ?? 0;
  const causeFilter = options.cause;
  const indices: number[] = [];
  for (let i = 0; i < frame.blocks.length; i++) {
    if (analysis.severityCode[i] < minRank) continue;
    if (analysis.degradation[i] < minDeg) continue;
    if (causeFilter && QUALITY_CAUSES[analysis.causeCode[i]] !== causeFilter) continue;
    indices.push(i);
  }
  indices.sort((a, b) =>
    analysis.degradation[b] - analysis.degradation[a] ||
    (frame.blocks[b].width * frame.blocks[b].height) - (frame.blocks[a].width * frame.blocks[a].height) ||
    frame.blocks[a].y - frame.blocks[b].y || frame.blocks[a].x - frame.blocks[b].x);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(2000, options.limit ?? 200));
  const blocks = indices.slice(offset, offset + limit).map(i => blockQualityAt(frame, i, options.temporal)!);
  return {
    summary: analysis.summary, tiers: analysis.tiers, pumpingBlocks: analysis.pumpingBlocks,
    totalBlocks: frame.blocks.length, filteredBlocks: indices.length, blocks,
  };
}

export interface TemporalPictureMeta {
  frameType?: 'I' | 'P' | 'B' | null;
  referenceLevel?: number | null;
  codec?: AnalysisResult['codec'];
  bitDepth?: number;
}

export interface TemporalScorer {
  push: StreamingQualityAccumulator['push'];
  checkpoint(): TemporalScorer;
}

/**
 * Incremental continuous PTS-ordered temporal quality & breathing/pumping processor.
 * Tracks hierarchy-aware B-frame bias (suppressing normal Hierarchical-B sawtooth)
 * and a per-tile spatial-temporal state grid to catch both global keyframe pumping
 * and local static-background breathing while rejecting hard scene cuts.
 */
export class StreamingQualityAccumulator {
  /** Only a timeline needs rollback. A checkpoint copies the bounded tile and
   * reference state, never the film-length score lists required for summaries. */
  static timeline() {
    const acc = new StreamingQualityAccumulator();
    acc.timelineOnly = true;
    return acc.scorer();
  }
  private timelineOnly = false;
  private scorer(): TemporalScorer {
    return {
      push: this.push.bind(this),
      checkpoint: () => Object.assign(new StreamingQualityAccumulator(),
        structuredClone(this)).scorer(),
    };
  }

  private frameIndex = 0;
  private prevDetrendedScore: number | null = null;
  private anchorEma: number | null = null;
  private anchorQpEma: number | null = null;
  private anchorHasNonI = false;
  private readonly layerScoreBias = new Float64Array(8);
  private readonly layerQpBias = new Float64Array(8);
  private readonly layerSeen = new Uint8Array(8);

  private tileCols = 0;
  private tileRows = 0;
  private tileAnchorPrevQp: Float32Array | null = null;
  private tileAnchorEmaQp: Float32Array | null = null;
  private tileAnchorPrevDeg: Float32Array | null = null;
  private tileAnchorEmaDeg: Float32Array | null = null;
  private tileRefreshQp: Float32Array | null = null;
  private tileRefreshDeg: Float32Array | null = null;
  private tilePrevComp: Float32Array | null = null;
  private tilePrevSkip: Float32Array | null = null;
  private tilePrevMode: Uint8Array | null = null;
  private tileStaticRun: Uint16Array | null = null;
  private tilePulse: Float32Array | null = null;
  private tileOscEnergy: Float32Array | null = null;
  private tileLastJumpSign: Int8Array | null = null;
  private tileLastJumpFrame: Int32Array | null = null;

  private scored = 0;
  private unsupported = 0;
  private spatialScores: number[] = [];
  private streamingScores: number[] = [];
  private sumSpatial = 0;
  private sumStreaming = 0;
  private minSpatial = Infinity;
  private maxSpatial = -Infinity;
  private minStreaming = Infinity;
  private sumDrop = 0;
  private maxDrop = 0;
  private dropTransitions = 0;
  private flickerFrames = 0;
  private sumPumping = 0;
  private maxPumping = 0;
  private pumpingFrames = 0;
  private sumQuant = 0;
  private sumBlock = 0;
  private sumBlur = 0;
  private sumHotspot = 0;
  private maxQuant = 0;
  private maxBlock = 0;
  private maxBlur = 0;
  private maxHotspot = 0;
  private sumDegradedArea = 0;
  private maxDegradedArea = 0;
  private sumSevereArea = 0;
  private maxSevereArea = 0;
  private degradedFrames = 0;
  private severeFrames = 0;

  private resetTiles(cols: number, rows: number) {
    const n = cols * rows;
    this.tileCols = cols;
    this.tileRows = rows;
    this.tileAnchorPrevQp = new Float32Array(n);
    this.tileAnchorEmaQp = new Float32Array(n);
    this.tileAnchorPrevDeg = new Float32Array(n);
    this.tileAnchorEmaDeg = new Float32Array(n);
    this.tileRefreshQp = new Float32Array(n);
    this.tileRefreshDeg = new Float32Array(n);
    this.tilePrevComp = new Float32Array(n);
    this.tilePrevSkip = new Float32Array(n);
    this.tilePrevMode = new Uint8Array(n);
    this.tileStaticRun = new Uint16Array(n);
    this.tilePulse = new Float32Array(n);
    this.tileOscEnergy = new Float32Array(n);
    this.tileLastJumpSign = new Int8Array(n);
    this.tileLastJumpFrame = new Int32Array(n).fill(-1000);
  }

  push(
    au: number,
    sourcePtsUs: number,
    quality?: PictureQualitySummary | null,
    meta?: TemporalPictureMeta,
  ): StreamingQualityFrame | null {
    if (!quality || quality.state !== 'ready' || quality.score === null || quality.factors === null ||
        quality.degradedAreaRatio === null || quality.severeAreaRatio === null) {
      this.unsupported++;
      return null;
    }

    const idx = this.frameIndex++;
    const score = quality.score;
    const frameType = meta?.frameType ?? null;
    const refLevel = meta?.referenceLevel ?? null;
    // Respect inferred/signaled temporal hierarchy: GPB-anchor B frames in HEVC/VVC RA have referenceLevel === 0.
    const layer = refLevel !== null ? clamp(Math.round(refLevel), 0, 7) : (frameType === 'B' ? 1 : 0);
    const isAnchor = layer === 0;
    const isKeyframe = frameType === 'I';
    const { q0 } = codecParams(meta?.codec ?? 'h264', meta?.bitDepth ?? 8);

    // 1. Decode per-tile fingerprint and run anchor-coupled continuous breathing/pumping tracking.
    let pumping = 0;
    let pumpingAreaRatio = 0;
    let tilePumpingOut: Uint8Array | undefined;
    let meanTileQp = 0;
    let meanSkipFrac = 0;
    let hasTiles = false;
    let continuityGate = 1.0;

    if (quality.tiles) {
      const { cols, rows, data } = quality.tiles;
      const raw = decodeBase64(data);
      const n = cols * rows;
      if (raw && raw.length === n * 3 && n > 0) {
        hasTiles = true;
        const qpArr = new Float32Array(n);
        const degArr = new Float32Array(n);
        const modeArr = new Uint8Array(n);
        const skipArr = new Float32Array(n);
        const compArr = new Float32Array(n);
        let intraTiles = 0;
        for (let t = 0; t < n; t++) {
          const off = t * 3;
          const b0 = raw[off], b1 = raw[off + 1], b2 = raw[off + 2];
          qpArr[t] = b0 & 63;
          modeArr[t] = (b0 >> 6) & 3;
          degArr[t] = b1;
          skipArr[t] = ((b2 >> 4) & 15) / 15;
          compArr[t] = (b2 & 15) / 15;
          meanTileQp += qpArr[t];
          meanSkipFrac += skipArr[t];
          if (modeArr[t] === 2) intraTiles++;
        }
        meanTileQp /= n;
        meanSkipFrac /= n;
        const intraFrac = intraTiles / n;
        const refreshFrame = isKeyframe || intraFrac >= 0.75;

        if (cols !== this.tileCols || rows !== this.tileRows || !this.tileAnchorPrevQp) {
          this.resetTiles(cols, rows);
          this.tileAnchorPrevQp!.set(qpArr);
          this.tileAnchorEmaQp!.set(qpArr);
          this.tileAnchorPrevDeg!.set(degArr);
          this.tileAnchorEmaDeg!.set(degArr);
          this.tileRefreshQp!.set(qpArr);
          this.tileRefreshDeg!.set(degArr);
          this.tilePrevComp!.set(compArr);
          this.tilePrevSkip!.set(skipArr);
          this.tilePrevMode!.set(modeArr);
          for (let t = 0; t < n; t++) {
            this.tileStaticRun![t] = skipArr[t] >= 0.45 ? 1 : 0;
          }
          tilePumpingOut = new Uint8Array(n);
        } else {
          const anchorPrevQp = this.tileAnchorPrevQp!;
          const anchorEmaQp = this.tileAnchorEmaQp!;
          const anchorPrevDeg = this.tileAnchorPrevDeg!;
          const anchorEmaDeg = this.tileAnchorEmaDeg!;
          const refreshQp = this.tileRefreshQp!;
          const refreshDeg = this.tileRefreshDeg!;
          const prevComp = this.tilePrevComp!;
          const prevSkip = this.tilePrevSkip!;
          const staticRun = this.tileStaticRun!;
          const pulse = this.tilePulse!;
          const oscEnergy = this.tileOscEnergy!;
          const lastSign = this.tileLastJumpSign!;
          const lastFrame = this.tileLastJumpFrame!;

          // Scene-cut guard: true hard cuts scramble the spatial complexity layout simultaneously with full intra refresh.
          let compDiffSum = 0;
          let prevStaticTiles = 0;
          for (let t = 0; t < n; t++) {
            compDiffSum += Math.abs(compArr[t] - prevComp[t]);
            if (staticRun[t] >= 2 || prevSkip[t] >= 0.45) prevStaticTiles++;
          }
          const meanCompDiff = compDiffSum / n;
          const prevStaticFrac = prevStaticTiles / n;
          if (refreshFrame && meanCompDiff > 0.24 && prevStaticFrac < 0.35) {
            continuityGate = clamp(1 - (meanCompDiff - 0.22) / 0.20, 0.10, 1.0);
          } else if (refreshFrame && meanCompDiff > 0.36) {
            continuityGate = clamp(1 - (meanCompDiff - 0.32) / 0.20, 0.15, 1.0);
          }
          const hardSceneCut = continuityGate <= 0.25;

          // Seed this temporal layer's bias before evaluating tiles to prevent cold-start sawtooth.
          if (!isAnchor && !this.layerSeen[layer] && this.anchorEma !== null) {
            this.layerScoreBias[layer] = clamp(this.anchorEma - score, 0, 46);
            if (this.anchorQpEma !== null) this.layerQpBias[layer] = clamp(meanTileQp - this.anchorQpEma, 0, 24);
            this.layerSeen[layer] = 1;
          }
          const layerQpOffset = !isAnchor && this.layerSeen[layer] ? this.layerQpBias[layer] : 0;
          const layerDegOffset = !isAnchor && this.layerSeen[layer] ? this.layerScoreBias[layer] : 0;
          const firstNonIAnchor = isAnchor && !refreshFrame && !this.anchorHasNonI;

          const tilePumping = new Uint8Array(n);
          const pumpHist = new Uint16Array(101);
          let pumpSum = 0;
          let pumpingTiles = 0;

          for (let t = 0; t < n; t++) {
            if (hardSceneCut) {
              staticRun[t] = 0;
              pulse[t] = 0;
              oscEnergy[t] = 0;
              lastSign[t] = 0;
              anchorEmaQp[t] = qpArr[t];
              anchorEmaDeg[t] = degArr[t];
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
              refreshQp[t] = qpArr[t];
              refreshDeg[t] = degArr[t];
              prevComp[t] = compArr[t];
              prevSkip[t] = skipArr[t];
              this.tilePrevMode![t] = modeArr[t];
              continue;
            }

            const effQp = Math.max(0, qpArr[t] - layerQpOffset);
            const effDeg = Math.max(0, degArr[t] - layerDegOffset);
            const qpDropEma = anchorEmaQp[t] - effQp;
            const degDropEma = anchorEmaDeg[t] - effDeg;
            const wasStatic = staticRun[t] >= 2 || prevSkip[t] >= 0.45;
            const hadCompression = anchorEmaQp[t] >= q0 + 5.0 || anchorEmaDeg[t] >= 18;

            // Signal 1: Static-background keyframe / intra refresh pumping (deadzone clears normal ~2–4 QP ipratio).
            let refreshPump = 0;
            if (wasStatic && hadCompression && (modeArr[t] === 2 || refreshFrame) &&
                (qpDropEma >= 5.0 || (degDropEma >= 13.0 && qpDropEma >= 3.5))) {
              const staticBoost = clamp(0.72 + 0.28 * Math.min(1, staticRun[t] / 6), 0.72, 1.12);
              const qpImpulse = Math.max(0, qpDropEma - 4.0) * 7.2;
              const degImpulse = Math.max(0, degDropEma - 10.0) * 1.45;
              refreshPump = clamp((qpImpulse + degImpulse) * staticBoost * continuityGate, 0, 96);
              if (refreshPump >= 16) {
                refreshQp[t] = effQp;
                refreshDeg[t] = effDeg;
              }
            }

            // Signal 2: Post-refresh rebound (quality drops back down into compression right after a real refresh pulse).
            let reboundPump = 0;
            if (pulse[t] >= 18 && !refreshFrame && (isAnchor || layer === 1)) {
              const qpJumpRefresh = effQp - refreshQp[t];
              const degJumpRefresh = effDeg - refreshDeg[t];
              if (qpJumpRefresh >= 5.0 || degJumpRefresh >= 12.0) {
                reboundPump = clamp(
                  (Math.max(0, qpJumpRefresh - 4.0) * 6.0 + Math.max(0, degJumpRefresh - 9.0) * 1.3 + pulse[t] * 0.32) * continuityGate,
                  0,
                  94,
                );
              }
            }

            // Signal 3: Low-frequency anchor-coupled oscillation (catches CBR/VBV breathing, immune to 1-frame B-pyramid sawtooth).
            if (isAnchor && !firstNonIAnchor) {
              const qpDelta = qpArr[t] - anchorPrevQp[t];
              const degDelta = degArr[t] - anchorPrevDeg[t];
              const inCompressedBand = Math.max(degArr[t], anchorPrevDeg[t], anchorEmaDeg[t]) >= 22;
              let jumpSign = 0;
              if (inCompressedBand && (degDelta <= -11.0 || qpDelta <= -5.0)) jumpSign = 1;
              else if (inCompressedBand && (degDelta >= 11.0 || qpDelta >= 5.0)) jumpSign = -1;
              if (jumpSign !== 0) {
                const dt = idx - lastFrame[t];
                if (lastSign[t] !== 0 && lastSign[t] !== jumpSign && dt >= 3 && dt <= 90) {
                  const swing = Math.max(0, Math.abs(degDelta) - 8.0) * 1.45 + Math.max(0, Math.abs(qpDelta) - 3.5) * 5.2;
                  oscEnergy[t] = clamp(oscEnergy[t] * 0.80 + swing * continuityGate, 0, 100);
                } else {
                  oscEnergy[t] *= 0.84;
                }
                lastSign[t] = jumpSign;
                lastFrame[t] = idx;
              } else {
                oscEnergy[t] *= 0.80;
              }
            } else {
              oscEnergy[t] *= 0.94;
            }
            const oscPump = oscEnergy[t] >= 22 ? clamp((oscEnergy[t] - 16) * 1.10, 0, 95) : 0;

            const instantPump = Math.max(refreshPump, reboundPump, oscPump);
            pulse[t] = Math.max(refreshPump, pulse[t] * 0.76);
            const tileVal = Math.round(clamp(Math.max(instantPump, pulse[t] * 0.50), 0, 100));
            tilePumping[t] = tileVal;
            pumpHist[tileVal]++;
            pumpSum += tileVal;
            if (tileVal >= QUALITY_THRESHOLDS.pumpingBlock) pumpingTiles++;

            // Advance static-run on every frame; advance anchor baselines only on L0 anchors so B-pyramid never drifts them.
            const isNowStatic = skipArr[t] >= 0.45;
            staticRun[t] = isNowStatic ? Math.min(60000, staticRun[t] + 1) : 0;
            if (firstNonIAnchor) {
              anchorEmaQp[t] = qpArr[t];
              anchorEmaDeg[t] = degArr[t];
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
            } else if (isAnchor) {
              if (!refreshFrame || !this.anchorHasNonI) {
                anchorEmaQp[t] = 0.22 * qpArr[t] + 0.78 * anchorEmaQp[t];
                anchorEmaDeg[t] = 0.22 * degArr[t] + 0.78 * anchorEmaDeg[t];
              }
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
            }
            prevComp[t] = compArr[t];
            prevSkip[t] = skipArr[t];
            this.tilePrevMode![t] = modeArr[t];
          }

          // Top-15%-tile hotspot pooling captures local 8–15% wall/face breathing without being diluted by clean background.
          const topTarget = Math.max(1, Math.ceil(n * 0.15));
          let rem = topTarget;
          let topSum = 0;
          for (let bin = 100; bin >= 0 && rem > 0; bin--) {
            const c = pumpHist[bin];
            if (!c) continue;
            const take = c < rem ? c : rem;
            topSum += bin * take;
            rem -= take;
          }
          const pumpMean = pumpSum / n;
          const pumpHotspot = topSum / topTarget;
          pumping = round1(clamp(0.45 * pumpMean + 0.55 * pumpHotspot, 0, 100));
          pumpingAreaRatio = round4(pumpingTiles / n);
          tilePumpingOut = tilePumping;
        }
      }
    }

    // 2. Multi-layer hierarchy detrending & skip-inherited continuous streaming quality.
    const firstNonIAnchor = isAnchor && !isKeyframe && !this.anchorHasNonI;
    if (!isAnchor && !this.layerSeen[layer] && this.anchorEma !== null) {
      this.layerScoreBias[layer] = clamp(this.anchorEma - score, 0, 46);
      if (hasTiles && this.anchorQpEma !== null) this.layerQpBias[layer] = clamp(meanTileQp - this.anchorQpEma, 0, 24);
      this.layerSeen[layer] = 1;
    }
    // Non-anchor hierarchical B-frames with high skip copy reconstructed reference pixels directly from L0/L1 anchors.
    const inheritWeight = !isAnchor && this.anchorEma !== null && this.anchorEma > score && continuityGate > 0.25
      ? clamp(meanSkipFrac * (0.62 + 0.08 * Math.min(3, layer)), 0, 0.80)
      : 0;
    const effectiveScore = score + inheritWeight * ((this.anchorEma ?? score) - score);

    const scoreOffset = !isAnchor && this.layerSeen[layer] ? this.layerScoreBias[layer] : 0;
    const detrendedScore = clamp(Math.max(score + scoreOffset, effectiveScore), 0, 100);
    const ignoreTransition = this.prevDetrendedScore === null || continuityGate <= 0.25 || firstNonIAnchor;
    const temporalDrop = ignoreTransition ? 0 : Math.max(0, this.prevDetrendedScore! - detrendedScore);
    const baselineGap = this.anchorEma === null || continuityGate <= 0.25 || firstNonIAnchor
      ? 0
      : Math.max(0, this.anchorEma - detrendedScore);
    const anchorWeight = isAnchor ? 1.0 : 0.75;
    const pumpingPenalty = 0.24 * Math.max(0, pumping - 14);
    const temporalPenalty = round1(clamp(
      (0.30 * Math.max(0, temporalDrop - 3.0) + 0.20 * Math.max(0, baselineGap - 3.5)) * anchorWeight + pumpingPenalty,
      0,
      28,
    ));

    const streamingScore = round1(clamp(effectiveScore - temporalPenalty, 0, 100));
    const streamingMos = scoreToMos(streamingScore);

    if (!ignoreTransition) {
      this.dropTransitions++;
      this.sumDrop += temporalDrop;
      if (temporalDrop > this.maxDrop) this.maxDrop = temporalDrop;
      if (Math.abs(detrendedScore - this.prevDetrendedScore!) >= 6.5) this.flickerFrames++;
    }

    // Update anchor & per-layer baselines smoothly; re-anchor once on the first non-I L0 frame so initial IDR ipratio doesn't skew layers.
    if (continuityGate <= 0.25) {
      this.anchorEma = score;
      if (hasTiles) this.anchorQpEma = meanTileQp;
      this.anchorHasNonI = !isKeyframe;
      this.layerSeen.fill(0);
    } else if (firstNonIAnchor) {
      this.anchorEma = score;
      if (hasTiles) this.anchorQpEma = meanTileQp;
      this.anchorHasNonI = true;
      this.layerSeen.fill(0);
    } else if (isAnchor) {
      if (!isKeyframe || !this.anchorHasNonI) {
        this.anchorEma = this.anchorEma === null ? score : 0.22 * score + 0.78 * this.anchorEma;
        if (hasTiles) this.anchorQpEma = this.anchorQpEma === null ? meanTileQp : 0.22 * meanTileQp + 0.78 * this.anchorQpEma;
      }
    } else if (this.anchorEma !== null) {
      const obsScoreBias = clamp(this.anchorEma - score, 0, 46);
      this.layerScoreBias[layer] = this.layerSeen[layer]
        ? 0.22 * obsScoreBias + 0.78 * this.layerScoreBias[layer]
        : obsScoreBias;
      if (hasTiles && this.anchorQpEma !== null) {
        const obsQpBias = clamp(meanTileQp - this.anchorQpEma, 0, 24);
        this.layerQpBias[layer] = this.layerSeen[layer]
          ? 0.22 * obsQpBias + 0.78 * this.layerQpBias[layer]
          : obsQpBias;
      }
      this.layerSeen[layer] = 1;
    }
    this.prevDetrendedScore = firstNonIAnchor ? score : detrendedScore;

    this.scored++;
    if (!this.timelineOnly) { this.spatialScores.push(score); this.streamingScores.push(streamingScore); }
    this.sumSpatial += score;
    this.sumStreaming += streamingScore;
    if (score < this.minSpatial) this.minSpatial = score;
    if (score > this.maxSpatial) this.maxSpatial = score;
    if (streamingScore < this.minStreaming) this.minStreaming = streamingScore;

    this.sumPumping += pumping;
    if (pumping > this.maxPumping) this.maxPumping = pumping;
    if (pumping >= QUALITY_THRESHOLDS.pumpingFrame || pumpingAreaRatio >= QUALITY_THRESHOLDS.pumpingFrameArea) {
      this.pumpingFrames++;
    }

    const { quantization, blocking, blur, hotspot } = quality.factors;
    this.sumQuant += quantization; this.sumBlock += blocking; this.sumBlur += blur; this.sumHotspot += hotspot;
    if (quantization > this.maxQuant) this.maxQuant = quantization;
    if (blocking > this.maxBlock) this.maxBlock = blocking;
    if (blur > this.maxBlur) this.maxBlur = blur;
    if (hotspot > this.maxHotspot) this.maxHotspot = hotspot;

    const effDegradedArea = inheritWeight >= 0.35 ? quality.degradedAreaRatio * (1 - inheritWeight) : quality.degradedAreaRatio;
    const effSevereArea = inheritWeight >= 0.35 ? quality.severeAreaRatio * (1 - inheritWeight) : quality.severeAreaRatio;
    this.sumDegradedArea += effDegradedArea;
    if (effDegradedArea > this.maxDegradedArea) this.maxDegradedArea = effDegradedArea;
    this.sumSevereArea += effSevereArea;
    if (effSevereArea > this.maxSevereArea) this.maxSevereArea = effSevereArea;

    if (streamingScore < QUALITY_THRESHOLDS.degradedFrameScore || effDegradedArea >= QUALITY_THRESHOLDS.degradedFrameArea) {
      this.degradedFrames++;
    }
    if (streamingScore < QUALITY_THRESHOLDS.severeFrameScore || effSevereArea >= QUALITY_THRESHOLDS.severeFrameArea) {
      this.severeFrames++;
    }

    const temporalHint: BlockTemporalHint | undefined = tilePumpingOut ? {
      cols: this.tileCols,
      rows: this.tileRows,
      tilePumping: tilePumpingOut,
      pumping,
      pumpingAreaRatio,
      temporalDrop: round1(temporalDrop),
      temporalPenalty,
      streamingScore,
      streamingMos,
    } : undefined;

    return {
      au,
      sourcePtsUs,
      score,
      mos: quality.mos ?? scoreToMos(score),
      streamingScore,
      streamingMos,
      temporalDrop: round1(temporalDrop),
      temporalPenalty,
      pumping,
      pumpingAreaRatio,
      degradedAreaRatio: quality.degradedAreaRatio,
      severeAreaRatio: quality.severeAreaRatio,
      factors: quality.factors,
      worstBlock: quality.worstBlock,
      temporalHint,
    };
  }

  summarize(): StreamingQualitySummary {
    if (!this.scored) {
      return {
        algorithm: QUALITY_ALGORITHM,
        state: 'unsupported',
        scoredPictures: 0,
        unsupportedPictures: this.unsupported,
        score: null,
        mos: null,
        temporal: null,
        factors: null,
        degradedAreaRatio: null,
        severeAreaRatio: null,
        degradedFrames: 0,
        severeFrames: 0,
      };
    }
    const sorted = [...this.streamingScores].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))];
    const n = this.scored;
    const mean = round1(this.sumSpatial / n);
    const streamingMean = round1(this.sumStreaming / n);
    const p5 = round1(percentile(0.05));
    const p10 = round1(percentile(0.10));
    const p50 = round1(percentile(0.50));
    const min = round1(this.minSpatial);
    const max = round1(this.maxSpatial);
    const streamingMin = round1(this.minStreaming);
    const meanDrop = this.dropTransitions ? round2(this.sumDrop / this.dropTransitions) : 0;
    const maxDrop = round1(this.maxDrop);
    const flickerRate = this.dropTransitions ? this.flickerFrames / this.dropTransitions : 0;
    const pumpingMean = round1(this.sumPumping / n);
    const pumpingMax = round1(this.maxPumping);
    const pumpingRate = this.pumpingFrames / n;
    const stability = round1(clamp(
      100 - meanDrop * 4.0 - maxDrop * 0.55 - flickerRate * 30 - pumpingMean * 0.65 - pumpingRate * 25,
      0,
      100,
    ));

    return {
      algorithm: QUALITY_ALGORITHM,
      state: 'ready',
      scoredPictures: n,
      unsupportedPictures: this.unsupported,
      score: { mean, min, p5, p10, p50, max, streamingMean, streamingMin },
      mos: {
        mean: scoreToMos(mean),
        min: scoreToMos(min),
        p5: scoreToMos(p5),
        p10: scoreToMos(p10),
        streamingMean: scoreToMos(streamingMean),
        streamingMin: scoreToMos(streamingMin),
      },
      temporal: {
        stability, meanDrop, maxDrop, flickerFrames: this.flickerFrames,
        pumpingMean, pumpingMax, pumpingFrames: this.pumpingFrames,
      },
      factors: {
        mean: {
          quantization: round1(this.sumQuant / n),
          blocking: round1(this.sumBlock / n),
          blur: round1(this.sumBlur / n),
          hotspot: round1(this.sumHotspot / n),
        },
        max: {
          quantization: round1(this.maxQuant),
          blocking: round1(this.maxBlock),
          blur: round1(this.maxBlur),
          hotspot: round1(this.maxHotspot),
        },
      },
      degradedAreaRatio: { mean: round4(this.sumDegradedArea / n), max: round4(this.maxDegradedArea) },
      severeAreaRatio: { mean: round4(this.sumSevereArea / n), max: round4(this.maxSevereArea) },
      degradedFrames: this.degradedFrames,
      severeFrames: this.severeFrames,
    };
  }
}

/** Compute streaming temporal scores & per-tile breathing maps for an arbitrary set of pictures (sorted internally by PTS). */
export function computeStreamingQuality(
  pictures: readonly {
    picture: { au: number };
    sourcePtsUs: number;
    codec?: AnalysisResult['codec'];
    qp?: { bitDepth?: number };
    references?: { frameType: 'I' | 'P' | 'B' } | null;
    referenceLayer?: { level: number } | null;
    quality?: PictureQualitySummary | null;
  }[],
): { byAu: Map<number, StreamingQualityFrame>; summary: StreamingQualitySummary } {
  const ordered = [...pictures].sort((a, b) => a.sourcePtsUs - b.sourcePtsUs || a.picture.au - b.picture.au);
  const acc = new StreamingQualityAccumulator();
  const byAu = new Map<number, StreamingQualityFrame>();
  for (const item of ordered) {
    const entry = acc.push(item.picture.au, item.sourcePtsUs, item.quality, {
      frameType: item.references?.frameType ?? null,
      referenceLevel: item.referenceLayer?.level ?? null,
      codec: item.codec,
      bitDepth: item.qp?.bitDepth,
    });
    if (entry) byAu.set(item.picture.au, entry);
  }
  return { byAu, summary: acc.summarize() };
}

/** Validate a serialized PictureQualitySummary against picture geometry and algorithm bounds. */
export function validatePictureQuality(value: unknown, width: number, height: number): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid picture quality');
  const q = value as PictureQualitySummary;
  if (q.algorithm !== QUALITY_ALGORITHM || (q.state !== 'ready' && q.state !== 'unsupported')) {
    throw new Error('Invalid picture quality algorithm or state');
  }
  if (q.state === 'unsupported') {
    if (q.score !== null || q.mos !== null || q.degradedAreaRatio !== null || q.severeAreaRatio !== null ||
        q.factors !== null || q.worstBlock !== null || q.tiles !== undefined) {
      throw new Error('Unsupported picture quality must have null fields');
    }
    return;
  }
  const inRange = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!inRange(q.score, 0, 100) || !inRange(q.mos, 1, 5) || !inRange(q.degradedAreaRatio, 0, 1) ||
      !inRange(q.severeAreaRatio, 0, 1) || q.severeAreaRatio! > q.degradedAreaRatio! + 1e-6) {
    throw new Error('Invalid picture quality scores');
  }
  if (!q.factors || typeof q.factors !== 'object' || Array.isArray(q.factors) ||
      !inRange(q.factors.quantization, 0, 100) || !inRange(q.factors.blocking, 0, 100) ||
      !inRange(q.factors.blur, 0, 100) || !inRange(q.factors.hotspot, 0, 100)) {
    throw new Error('Invalid picture quality factors');
  }
  if (q.worstBlock !== null) {
    const b = q.worstBlock;
    const aligned = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n % 4 === 0;
    if (!b || typeof b !== 'object' || Array.isArray(b) || !aligned(b.x) || !aligned(b.y) || !aligned(b.width) || !aligned(b.height) ||
        b.x < 0 || b.y < 0 || b.width <= 0 || b.height <= 0 || b.x + b.width > width || b.y + b.height > height ||
        !inRange(b.degradation, 0, 100) || !QUALITY_CAUSES.includes(b.cause) || !QUALITY_SEVERITIES.includes(b.severity)) {
      throw new Error('Invalid picture quality worst block');
    }
  }
  if (q.tiles !== undefined) {
    const t = q.tiles;
    if (!t || typeof t !== 'object' || Array.isArray(t) ||
        !Number.isInteger(t.cols) || !Number.isInteger(t.rows) ||
        t.cols < 1 || t.rows < 1 || t.cols > 32 || t.rows > 32 || t.cols * t.rows > 256) {
      throw new Error('Invalid picture quality tile grid');
    }
    const raw = decodeBase64(t.data);
    if (!raw || raw.length !== t.cols * t.rows * 3) throw new Error('Invalid picture quality tile payload');
  }
}
