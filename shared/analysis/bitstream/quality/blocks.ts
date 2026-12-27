import { blockCursor } from '../block-records.ts';
import type { ReadonlyAnalysisResult } from '../contract.ts';
import { QUALITY_CAUSES, QUALITY_SEVERITIES } from './model.ts';
import type { BlockQualityDetail, BlockTemporalHint, FrameBlockQuality, QualityCause, QualitySeverity } from './model.ts';
import { severityRank } from './scoring.ts';
import { computeQualityCore } from './spatial.ts';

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
