import type { AnalysisResult } from '../contract.ts';
import { QUALITY_ALGORITHM, QUALITY_SEVERITIES, QUALITY_THRESHOLDS } from './model.ts';
import type { PictureQualitySummary, QualityPumpingMap, QualitySeverity } from './model.ts';

export const clamp = (value: number, min: number, max: number) => value < min ? min : value > max ? max : value;
export const round1 = (value: number) => Math.round(value * 10) / 10;
export const round2 = (value: number) => Math.round(value * 100) / 100;
export const round4 = (value: number) => Math.round(value * 10000) / 10000;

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

export function codecParams(codec: AnalysisResult['codec'], bitDepth = 8) {
  // 10-bit precision attenuates low-gradient banding/rounding at equal reported QpY.
  const depthBonus = bitDepth >= 10 ? 1.5 : 0;
  if (codec === 'vvc') return { q0: 22 + depthBonus, qMid: 39 + depthBonus, qSpan: 34, maxQp: 63 };
  if (codec === 'hevc') return { q0: 20 + depthBonus, qMid: 36 + depthBonus, qSpan: 30, maxQp: 51 };
  return { q0: 18 + depthBonus, qMid: 34 + depthBonus, qSpan: 30, maxQp: 51 };
}
