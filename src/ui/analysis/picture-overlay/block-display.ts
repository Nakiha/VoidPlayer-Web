import { blockCursor } from '../../../../shared/analysis/bitstream/block-records.ts';
import type { AnalysisBlock, ReadonlyAnalysisResult } from '../../../../shared/analysis/bitstream/contract.ts';
import { analyzeBlockQuality, QUALITY_SEVERITIES, QUALITY_THRESHOLDS } from '../../../../shared/analysis/bitstream/quality.ts';
import type { BlockTemporalHint, QualitySeverity } from '../../../../shared/analysis/bitstream/quality.ts';

import type { Slot } from '../../../../shared/review/model.ts';

export const dimensions = ['modes', 'sizes', 'qp', 'depth', 'bits', 'quality'] as const;
export type Dimension = typeof dimensions[number];
export type FillMode = 'none' | Dimension;
export type BlockFilter = { slot: Slot; picture: ReadonlyAnalysisResult; dimension: Dimension; key: string };
export type Bin = { key: string; count: number; pixels: number };

const qualityTierBarColors: Record<QualitySeverity | 'degraded' | 'pumping', string> = {
  good: 'rgb(62,196,128)',
  mild: 'rgb(235,196,52)',
  moderate: 'rgb(245,132,42)',
  severe: 'rgb(235,54,68)',
  degraded: 'rgb(245,132,42)',
  pumping: 'rgb(168,85,247)',
};
export const qualityGradient = 'linear-gradient(to right,rgb(62,196,128),rgb(235,196,52),rgb(245,132,42),rgb(235,54,68))';

/** Smooth degradation color ramp: subtle cool green for clean blocks, vivid amber/orange/red for degraded blocks. */
export function blockQualityFill(degradation: number): string {
  const d = Math.max(0, Math.min(100, degradation));
  if (d < 22) {
    const t = d / 22;
    return `rgba(62,196,128,${(0.20 + t * 0.22).toFixed(2)})`;
  }
  if (d < 42) {
    const t = (d - 22) / 20;
    const r = Math.round(165 + t * 75);
    const g = Math.round(208 - t * 14);
    const b = Math.round(86 - t * 38);
    return `rgb(${r},${g},${b})`;
  }
  if (d < 65) {
    const t = (d - 42) / 23;
    const r = Math.round(240 + t * 8);
    const g = Math.round(190 - t * 78);
    const b = Math.round(48 - t * 12);
    return `rgb(${r},${g},${b})`;
  }
  const t = (d - 65) / 35;
  const r = Math.round(245 - t * 20);
  const g = Math.round(106 - t * 68);
  const b = Math.round(38 + t * 30);
  return `rgb(${r},${g},${b})`;
}

// A fixed scale keeps equal QPs comparable across frames, tracks and codecs.
// Spend most of the hue range on the QPs most often compared in the overlay.
const qpHueStops = [[0, 240], [20, 214], [27, 172], [30, 114], [33, 49], [40, 15], [63, 0]] as const;
const qpColors = Array.from({ length: 64 }, (_, qp) => {
  const right = qpHueStops.findIndex(([stop]) => stop >= qp);
  const [upperQp, upperHue] = qpHueStops[Math.max(1, right)];
  const [lowerQp, lowerHue] = qpHueStops[Math.max(0, right - 1)];
  const hue = lowerHue + (upperHue - lowerHue) * (qp - lowerQp) / (upperQp - lowerQp);
  return `hsl(${hue},90%,50%)`;
});
export const qpGradient = `linear-gradient(to right,${qpColors.join(',')})`;

// Fixed logarithmic bands keep the same color meaning across frames and tracks.
const bitBands = [0, 1, 8, 32, 128, 512, 2048, 8192, 32768] as const;
export const bitBandColors = bitBands.map((_, index) => `hsl(${240 - index * 240 / (bitBands.length - 1)},90%,50%)`);
export function bitBandLabel(key: string) {
  const index = Number(key), min = bitBands[index], next = bitBands[index + 1];
  if (index === 0) return '0 bit';
  return next === undefined ? `≥ ${min} bit` : `${min}–${next - 1} bit`;
}

export function blockKey(block: AnalysisBlock, dimension: Dimension): string | null {
  switch (dimension) {
    case 'modes': return block.mode;
    case 'sizes': return `${block.width}×${block.height}`;
    case 'qp': return block.qp === null ? null : String(block.qp);
    case 'depth': return block.depth === undefined ? null : String(block.depth);
    case 'bits': {
      const bits = block.bits;
      return bits === undefined ? null : String(bitBands.findLastIndex(min => bits >= min));
    }
    case 'quality': return null;
  }
}

export function blockKeyInFrame(
  frame: ReadonlyAnalysisResult,
  index: number,
  block: AnalysisBlock,
  dimension: Dimension,
  temporal?: BlockTemporalHint | null,
): string | null {
  if (dimension !== 'quality') return blockKey(block, dimension);
  const analysis = analyzeBlockQuality(frame, temporal);
  if (analysis.summary.state !== 'ready' || index < 0 || index >= analysis.severityCode.length) return null;
  return QUALITY_SEVERITIES[analysis.severityCode[index]];
}

export function matchesBlockFilter(
  frame: ReadonlyAnalysisResult,
  index: number,
  block: AnalysisBlock,
  filter: BlockFilter,
  temporal?: BlockTemporalHint | null,
): boolean {
  if (filter.dimension === 'quality' && filter.key === 'pumping') {
    const analysis = analyzeBlockQuality(frame, temporal);
    return analysis.summary.state === 'ready' && index >= 0 && index < analysis.pumping.length && analysis.pumping[index] >= QUALITY_THRESHOLDS.pumpingBlock;
  }
  const key = blockKeyInFrame(frame, index, block, filter.dimension, temporal);
  if (key === null) return false;
  if (filter.dimension === 'quality' && filter.key === 'degraded') return key === 'moderate' || key === 'severe';
  return key === filter.key;
}

export function blockColor(dimension: Dimension, key: string) {
  if (dimension === 'modes') return key === 'intra' ? 'rgb(64,200,255)' : key === 'skip' ? 'rgb(80,220,110)' : 'rgb(255,160,60)';
  if (dimension === 'qp') return qpColors[Number(key)];
  if (dimension === 'bits') return bitBandColors[Number(key)];
  if (dimension === 'depth') return `hsl(${220 - Number(key) * 40},80%,58%)`;
  if (dimension === 'quality') return qualityTierBarColors[key as QualitySeverity | 'degraded' | 'pumping'] ?? 'rgb(160,160,160)';
  const [width, height] = key.split('×').map(Number);
  const scale = Math.log2(width * height) / 2, aspect = Math.log2(width / height);
  return `hsl(${260 - scale * 37 + aspect * 12},75%,${55 + Math.max(-12, Math.min(12, aspect * 3))}%)`;
}

export function summarizeBlocks(frame: ReadonlyAnalysisResult, temporal?: BlockTemporalHint | null) {
  const maps = { modes: new Map<string, Bin>(), sizes: new Map<string, Bin>(), qp: new Map<string, Bin>(), depth: new Map<string, Bin>(),
    bits: new Map<string, Bin>() };
  const read = blockCursor(frame.blocks);
  for (let i = 0; i < frame.blocks.length; i++) {
    const block = read(i);
    for (const dimension of ['modes', 'sizes', 'qp', 'depth', 'bits'] as const) {
      const key = blockKey(block, dimension);
      if (key === null) continue;
      const bins = maps[dimension];
      let bin = bins.get(key);
      if (!bin) { bin = { key, count: 0, pixels: 0 }; bins.set(key, bin); }
      bin.count++;
      bin.pixels += block.width * block.height;
    }
  }
  const blockQuality = analyzeBlockQuality(frame, temporal);
  const qualityBins: Bin[] = [];
  if (blockQuality.summary.state === 'ready') {
    for (const tier of ['severe', 'moderate', 'mild', 'good'] as const) {
      const entry = blockQuality.tiers[tier];
      if (entry.count > 0) qualityBins.push({ key: tier, count: entry.count, pixels: entry.pixels });
    }
  }
  const numeric = (a: Bin, b: Bin) => Number(a.key) - Number(b.key);
  const qp = [...maps.qp.values()].sort(numeric);
  return {
    blockCount: frame.blocks.length, codedPixels: frame.width * frame.height,
    qp: { min: qp.length ? Number(qp[0].key) : null, mean: frame.qp.mean, max: qp.length ? Number(qp[qp.length - 1].key) : null },
    quality: blockQuality.summary,
    pumpingBlocks: blockQuality.pumpingBlocks,
    temporal: temporal ? {
      pumping: temporal.pumping,
      pumpingAreaRatio: temporal.pumpingAreaRatio,
      temporalDrop: temporal.temporalDrop,
      temporalPenalty: temporal.temporalPenalty,
      streamingScore: temporal.streamingScore,
      streamingMos: temporal.streamingMos,
    } : null,
    distributions: { modes: [...maps.modes.values()], sizes: [...maps.sizes.values()].sort((a, b) => b.pixels - a.pixels),
      qp, depth: [...maps.depth.values()].sort(numeric), bits: [...maps.bits.values()].sort(numeric), quality: qualityBins },
  };
}
