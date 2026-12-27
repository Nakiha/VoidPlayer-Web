import type { AnalysisBlock } from '../contract.ts';
import { decodeBase64 } from '../../../utils/base64.ts';
import { isRecord, oneOf } from '../../../utils/values.ts';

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

/** Validate a serialized PictureQualitySummary against picture geometry and algorithm bounds. */
export function validatePictureQuality(value: unknown, width: number, height: number): void {
  if (!isRecord(value)) throw new Error('Invalid picture quality');
  const q = value;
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
  const inRange = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!inRange(q.score, 0, 100) || !inRange(q.mos, 1, 5) || !inRange(q.degradedAreaRatio, 0, 1) ||
      !inRange(q.severeAreaRatio, 0, 1) || q.severeAreaRatio > q.degradedAreaRatio + 1e-6) {
    throw new Error('Invalid picture quality scores');
  }
  if (!isRecord(q.factors) ||
      !inRange(q.factors.quantization, 0, 100) || !inRange(q.factors.blocking, 0, 100) ||
      !inRange(q.factors.blur, 0, 100) || !inRange(q.factors.hotspot, 0, 100)) {
    throw new Error('Invalid picture quality factors');
  }
  if (q.worstBlock !== null) {
    const b = q.worstBlock;
    const aligned = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n % 4 === 0;
    if (!isRecord(b) || !aligned(b.x) || !aligned(b.y) || !aligned(b.width) || !aligned(b.height) ||
        b.x < 0 || b.y < 0 || b.width <= 0 || b.height <= 0 || b.x + b.width > width || b.y + b.height > height ||
        !inRange(b.degradation, 0, 100) || !oneOf(b.cause, QUALITY_CAUSES) || !oneOf(b.severity, QUALITY_SEVERITIES)) {
      throw new Error('Invalid picture quality worst block');
    }
  }
  if (q.tiles !== undefined) {
    const t = q.tiles;
    if (!isRecord(t) || typeof t.cols !== 'number' || typeof t.rows !== 'number' ||
        !Number.isInteger(t.cols) || !Number.isInteger(t.rows) ||
        t.cols < 1 || t.rows < 1 || t.cols > 32 || t.rows > 32 || t.cols * t.rows > 256) {
      throw new Error('Invalid picture quality tile grid');
    }
    if (!decodeBase64(t.data, t.cols * t.rows * 3)) throw new Error('Invalid picture quality tile payload');
  }
}
