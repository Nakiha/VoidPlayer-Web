import { predictionStride, readPrediction } from '../../../../shared/analysis/bitstream/predictions.ts';
import type { AnalysisPredictions } from '../../../../shared/analysis/bitstream/products.ts';
import { msg, t } from '../../../i18n.ts';

export type PredictionCodec = 'h264' | 'hevc' | 'vvc';
export type PredictionPlane = 'Y' | 'CbCr';
export type IntraRecord = Extract<ReturnType<typeof readPrediction>, { kind: 'intra' }>;
export type InterRecord = Extract<ReturnType<typeof readPrediction>, { kind: 'inter' }>;
export type IntraCategory = 'planar' | 'dc' | 'angular' | 'mip' | 'cclm' | 'bdpcm';
export type InterVisualCategory =
  | 'skip' | 'l0' | 'l1' | 'bi' | 'translation' | 'merge' | 'mmvd' | 'ciip' | 'gpm' | 'affine4' | 'affine6' | 'sbtmvp' | 'ibc';

export interface IntraFrame {
  readonly codec: PredictionCodec;
  readonly width: number;
  readonly height: number;
  readonly yRecords: readonly IntraRecord[];
  readonly chromaRecords: readonly IntraRecord[];
  readonly hasDualTree: boolean;
  records(plane: PredictionPlane): readonly IntraRecord[];
  recordAt(plane: PredictionPlane, coded: { x: number; y: number }): IntraRecord | null;
  allRecords(): Generator<IntraRecord>;
}

// ITU-T H.265 Table 8-5 intraPredAngle for modes 2..34.
const HEVC_ANGLES = [
  32, 26, 21, 17, 13, 9, 5, 2, 0, -2, -5, -9, -13, -17, -21, -26, -32,
  -26, -21, -17, -13, -9, -5, -2, 0, 2, 5, 9, 13, 17, 21, 26, 32,
] as const;

// ITU-T H.266 Table 20 half-table for angular offsets 0..16 from Horz (18) / Vert (50).
const VVC_HALF_ANGLES = [0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 16, 18, 20, 23, 26, 29, 32] as const;

// ITU-T H.266 Table 43 / FFmpeg libavcodec/vvc/data.c GPM lookup tables.
const GPM_ANGLE_IDX = [
  0, 0, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 8, 8, 11, 11, 11, 11, 12, 12, 12, 12, 13, 13, 13, 13,
  14, 14, 14, 14, 16, 16, 18, 18, 18, 19, 19, 19, 20, 20, 20, 21,
  21, 21, 24, 24, 27, 27, 27, 28, 28, 28, 29, 29, 29, 30, 30, 30,
] as const;

const GPM_DISTANCE_IDX = [
  1, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1,
  2, 3, 1, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3,
  0, 1, 2, 3, 1, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1,
  2, 3, 1, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3,
] as const;

const GPM_DISTANCE_LUT = [
  8, 8, 8, 8, 4, 4, 2, 1, 0, -1, -2, -4, -4, -8, -8, -8,
  -8, -8, -8, -8, -4, -4, -2, -1, 0, 1, 2, 4, 4, 8, 8, 8,
] as const;

function normalize(dx: number, dy: number): { dx: number; dy: number } {
  const len = Math.hypot(dx, dy);
  return len > 0 ? { dx: (dx / len) || 0, dy: (dy / len) || 0 } : { dx: 0, dy: 0 };
}

/** Unit direction vector pointing from reference boundary into the predicted block, or null if non-directional. */
export function intraDirectionVector(codec: PredictionCodec, record: Pick<IntraRecord, 'components' | 'width' | 'family' | 'mode'>):
  { dx: number; dy: number } | null {
  if (codec === 'h264') {
    if (record.components === 'CbCr') {
      if (record.mode === 1) return { dx: 1, dy: 0 };
      if (record.mode === 2) return { dx: 0, dy: 1 };
      return null;
    }
    if (record.width === 16) {
      if (record.mode === 0) return { dx: 0, dy: 1 };
      if (record.mode === 1) return { dx: 1, dy: 0 };
      return null;
    }
    switch (record.mode) {
      case 0: return { dx: 0, dy: 1 };
      case 1: return { dx: 1, dy: 0 };
      case 3: return normalize(-1, 1);
      case 4: return normalize(1, 1);
      case 5: return normalize(0.5, 1);
      case 6: return normalize(1, 0.5);
      case 7: return normalize(-0.5, 1);
      case 8: return normalize(1, -0.5);
      default: return null;
    }
  }
  if (codec === 'hevc') {
    if (record.mode < 2 || record.mode > 34) return null;
    const angle = HEVC_ANGLES[record.mode - 2];
    return record.mode < 18 ? normalize(32, -angle) : normalize(-angle, 32);
  }
  if (record.family === 'MIP' || record.family === 'CCLM') return null;
  if (record.family === 'BDPCM') return record.mode === 18 ? { dx: 1, dy: 0 } : record.mode === 50 ? { dx: 0, dy: 1 } : null;
  if (record.mode < 2 || record.mode > 66) return null;
  if (record.mode === 34) return normalize(32, 32);
  if (record.mode > 34) {
    const delta = record.mode - 50;
    const angle = Math.sign(delta) * VVC_HALF_ANGLES[Math.abs(delta)];
    return normalize(-angle, 32);
  }
  const delta = 18 - record.mode;
  const angle = Math.sign(delta) * VVC_HALF_ANGLES[Math.abs(delta)];
  return normalize(32, -angle);
}

export function intraCategory(codec: PredictionCodec, record: Pick<IntraRecord, 'components' | 'width' | 'family' | 'mode'>): IntraCategory {
  if (record.family === 'MIP') return 'mip';
  if (record.family === 'CCLM') return 'cclm';
  if (record.family === 'BDPCM') return 'bdpcm';
  if (codec === 'h264') {
    if (record.components === 'CbCr') return record.mode === 0 ? 'dc' : record.mode === 3 ? 'planar' : 'angular';
    if (record.width === 16) return record.mode === 2 ? 'dc' : record.mode === 3 ? 'planar' : 'angular';
    return record.mode === 2 ? 'dc' : 'angular';
  }
  return record.mode === 0 ? 'planar' : record.mode === 1 ? 'dc' : 'angular';
}

export function intraCategoryColor(category: IntraCategory): string {
  switch (category) {
    case 'angular': return 'rgb(56,189,248)';
    case 'planar': return 'rgb(99,156,255)';
    case 'dc': return 'rgb(120,170,210)';
    case 'mip': return 'rgb(168,120,255)';
    case 'cclm': return 'rgb(232,121,249)';
    case 'bdpcm': return 'rgb(45,212,191)';
  }
}

export function intraShortLabel(codec: PredictionCodec, record: Pick<IntraRecord, 'components' | 'width' | 'family' | 'mode'>): string {
  if (record.family === 'MIP') return `MIP${record.mode}`;
  if (record.family === 'CCLM') return record.mode === 67 ? 'LM' : record.mode === 68 ? 'LM-L' : 'LM-T';
  if (record.family === 'BDPCM') return record.mode === 18 ? 'BD-H' : record.mode === 50 ? 'BD-V' : 'BD';
  if (codec === 'h264') {
    if (record.components === 'CbCr') return ['DC', 'H', 'V', 'P'][record.mode] ?? String(record.mode);
    if (record.width === 16) return ['V', 'H', 'DC', 'P'][record.mode] ?? String(record.mode);
    return ['V', 'H', 'DC', 'DDL', 'DDR', 'VR', 'HD', 'VL', 'HU'][record.mode] ?? String(record.mode);
  }
  if (record.mode === 0) return 'P';
  if (record.mode === 1) return 'DC';
  if (codec === 'hevc') return record.mode === 10 ? 'H' : record.mode === 26 ? 'V' : String(record.mode);
  return record.mode === 18 ? 'H' : record.mode === 50 ? 'V' : String(record.mode);
}

function directionModeName(codec: PredictionCodec, record: Pick<IntraRecord, 'components' | 'width' | 'mode'>): string {
  if (codec === 'h264') {
    if (record.components === 'CbCr') {
      const names = [
        'DC (0)',
        `${t(msg('bitstream.dirHorizontal', '水平'))} (1)`,
        `${t(msg('bitstream.dirVertical', '垂直'))} (2)`,
        `Plane (3)`,
      ];
      return names[record.mode] ?? String(record.mode);
    }
    if (record.width === 16) {
      const names = [
        `${t(msg('bitstream.dirVertical', '垂直'))} (0)`,
        `${t(msg('bitstream.dirHorizontal', '水平'))} (1)`,
        'DC (2)',
        'Plane (3)',
      ];
      return names[record.mode] ?? String(record.mode);
    }
    const names = [
      `${t(msg('bitstream.dirVertical', '垂直'))} (0)`,
      `${t(msg('bitstream.dirHorizontal', '水平'))} (1)`,
      'DC (2)',
      'Diag DL (3)',
      'Diag DR (4)',
      'Vert-R (5)',
      'Horz-D (6)',
      'Vert-L (7)',
      'Horz-U (8)',
    ];
    return names[record.mode] ?? String(record.mode);
  }
  if (record.mode === 0) return 'Planar (0)';
  if (record.mode === 1) return 'DC (1)';
  const horz = codec === 'hevc' ? 10 : 18, diag = codec === 'hevc' ? 18 : 34, vert = codec === 'hevc' ? 26 : 50;
  if (record.mode === horz) return `${t(msg('bitstream.dirHorizontal', '水平'))} (${record.mode})`;
  if (record.mode === vert) return `${t(msg('bitstream.dirVertical', '垂直'))} (${record.mode})`;
  if (record.mode === diag) return `${t(msg('bitstream.dirDiagonal', '对角'))} (${record.mode})`;
  return t(msg('bitstream.dirAngular', '角度 {mode}'), { mode: record.mode });
}

export function describeIntraRecord(codec: PredictionCodec, record: IntraRecord): { modeText: string; tags: string[] } {
  let base: string;
  if (record.family === 'MIP') base = `MIP #${record.mode}`;
  else if (record.family === 'CCLM') {
    base = record.mode === 67 ? 'LM_CHROMA (67)' : record.mode === 68 ? 'MDLM_L (68)' : 'MDLM_T (69)';
  } else if (record.family === 'BDPCM') {
    base = `BDPCM · ${record.mode === 18 ? t(msg('bitstream.dirHorizontal', '水平')) : t(msg('bitstream.dirVertical', '垂直'))}`;
  } else {
    base = directionModeName(codec, record);
  }
  const modeText = record.components === 'CbCr' && record.selection === 'chroma-selector' && record.selector === 4
    ? `DM → ${base}` : base;
  const tags: string[] = [];
  if (codec === 'vvc' && record.tree !== 'single') {
    tags.push(record.tree === 'chroma'
      ? t(msg('bitstream.dualTreeChroma', '独立色度树'))
      : t(msg('bitstream.dualTreeLuma', '独立亮度树')));
  }
  if (record.isp === 1) tags.push('ISP-H');
  else if (record.isp === 2) tags.push('ISP-V');
  if (record.referenceLine > 0) tags.push(`MRL #${record.referenceLine}`);
  if (record.act) tags.push('ACT');
  if (record.selection === 'MPM-index' && record.selector !== null) tags.push(`MPM #${record.selector}`);
  return { modeText, tags };
}

/** Clip the exact ITU-T H.266 GPM geometric split line to [x, x+w] x [y, y+h]. */
export function gpmSplitSegment(x: number, y: number, w: number, h: number, partition: number):
  [{ x: number; y: number }, { x: number; y: number }] | null {
  if (!Number.isInteger(partition) || partition < 0 || partition >= GPM_ANGLE_IDX.length || w <= 0 || h <= 0) return null;
  const angleIdx = GPM_ANGLE_IDX[partition], distanceIdx = GPM_DISTANCE_IDX[partition];
  const dx = GPM_DISTANCE_LUT[angleIdx], dy = GPM_DISTANCE_LUT[(angleIdx + 8) & 31];
  const shiftHor = angleIdx % 16 === 8 || (angleIdx % 16 !== 0 && h >= w) ? 0 : 1;
  const sign = angleIdx < 16 ? 1 : -1;
  const ox = -w / 2 + (shiftHor ? sign * distanceIdx * w / 8 : 0);
  const oy = -h / 2 + (!shiftHor ? sign * distanceIdx * h / 8 : 0);
  // Line in local coords (u, v) in [0, w] x [0, h]: dx * u + dy * v + c = 0.
  const c = dx * ox + dy * oy;
  const hits: { x: number; y: number }[] = [];
  const push = (u: number, v: number) => {
    if (u < -1e-6 || u > w + 1e-6 || v < -1e-6 || v > h + 1e-6) return;
    const px = x + Math.max(0, Math.min(w, u)), py = y + Math.max(0, Math.min(h, v));
    if (!hits.some(p => Math.hypot(p.x - px, p.y - py) < 1e-3)) hits.push({ x: px, y: py });
  };
  if (dy !== 0) { push(0, -c / dy); push(w, -(c + dx * w) / dy); }
  if (dx !== 0) { push(-c / dx, 0); push(-(c + dy * h) / dx, h); }
  return hits.length >= 2 ? [hits[0], hits[1]] : null;
}

export function interVisualCategory(codec: PredictionCodec, record: InterRecord): InterVisualCategory {
  if (codec === 'hevc') {
    if (record.skip) return 'skip';
    if (record.l0 && record.l1) return 'bi';
    if (record.l1) return 'l1';
    return 'l0';
  }
  if (record.model === 'IBC') return 'ibc';
  if (record.gpmPartition !== null) return 'gpm';
  if (record.ciip) return 'ciip';
  if (record.model === 'affine-6') return 'affine6';
  if (record.model === 'affine-4') return 'affine4';
  if (record.model === 'SbTMVP') return 'sbtmvp';
  if (record.mmvd) return 'mmvd';
  if (record.skip) return 'skip';
  if (record.merge) return 'merge';
  return 'translation';
}

export function interCategoryColor(category: InterVisualCategory): string {
  switch (category) {
    case 'skip': return 'rgb(74,210,118)';
    case 'l0': return 'rgb(255,146,52)';
    case 'l1': return 'rgb(52,211,153)';
    case 'bi': return 'rgb(245,196,66)';
    case 'translation': return 'rgb(255,156,64)';
    case 'merge': return 'rgb(244,180,72)';
    case 'mmvd': return 'rgb(250,204,21)';
    case 'ciip': return 'rgb(56,196,214)';
    case 'gpm': return 'rgb(244,114,182)';
    case 'affine4': return 'rgb(168,85,247)';
    case 'affine6': return 'rgb(192,132,252)';
    case 'sbtmvp': return 'rgb(96,165,250)';
    case 'ibc': return 'rgb(251,113,133)';
  }
}

export function interModelLabel(model: InterRecord['model']): string {
  switch (model) {
    case 'translation': return t(msg('bitstream.interModelTranslation', '平移'));
    case 'affine-4': return t(msg('bitstream.interModelAffine4', '4 参数仿射'));
    case 'affine-6': return t(msg('bitstream.interModelAffine6', '6 参数仿射'));
    case 'SbTMVP': return 'SbTMVP';
    case 'IBC': return 'IBC';
    default: return t(msg('bitstream.interModelOther', '其他模型'));
  }
}

export function interShortLabel(codec: PredictionCodec, record: InterRecord): string {
  if (codec === 'hevc') {
    if (record.skip) return 'Skip';
    if (record.l0 && record.l1) return 'Bi';
    return record.l1 ? 'L1' : 'L0';
  }
  if (record.model === 'IBC') return 'IBC';
  if (record.gpmPartition !== null) return `GPM${record.gpmPartition}`;
  if (record.ciip) return 'CIIP';
  if (record.model === 'affine-6') return 'Aff6';
  if (record.model === 'affine-4') return 'Aff4';
  if (record.model === 'SbTMVP') return 'SbTM';
  if (record.mmvd) return 'MMVD';
  if (record.skip) return 'Skip';
  return record.merge ? 'Mrg' : 'MV';
}

function formatMvComponent(quarter: number): string {
  const value = quarter / 4;
  return `${value > 0 ? '+' : ''}${Number.isInteger(value) ? value : value.toFixed(2).replace(/0$/, '')}`;
}

export function describeInterRecord(codec: PredictionCodec, record: InterRecord): string[] {
  const parts: string[] = [];
  if (codec === 'hevc') {
    if (record.l0) parts.push(`L0[${record.l0.index}]→AU ${record.l0.au} (${formatMvComponent(record.l0.x)}, ${formatMvComponent(record.l0.y)})`);
    if (record.l1) parts.push(`L1[${record.l1.index}]→AU ${record.l1.au} (${formatMvComponent(record.l1.x)}, ${formatMvComponent(record.l1.y)})`);
    if (record.merge && record.mergeIndex !== null) parts.push(`Merge #${record.mergeIndex}`);
    return parts;
  }
  if (record.model !== 'translation' && record.model !== 'other') parts.push(interModelLabel(record.model));
  if (record.gpmPartition !== null) parts.push(`GPM #${record.gpmPartition}`);
  if (record.subblockMerge && record.model === 'translation') parts.push('Subblock Merge');
  return parts;
}

export function readIntraFrame(frame: AnalysisPredictions): IntraFrame {
  const view = new DataView(frame.payload), count = view.byteLength / predictionStride('prediction-intra');
  const yRecords: IntraRecord[] = [], chromaRecords: IntraRecord[] = [];
  let hasDualTree = false;
  for (let i = 0; i < count; i++) {
    const record = readPrediction(view, 'prediction-intra', i);
    if (record.kind !== 'intra') continue;
    if (record.tree !== 'single') hasDualTree = true;
    if (record.components === 'Y') yRecords.push(record);
    else chromaRecords.push(record);
  }
  const columns = frame.width / 4;
  let yCells: Uint32Array | undefined, chromaCells: Uint32Array | undefined;
  const buildCells = (list: readonly IntraRecord[]) => {
    const cells = new Uint32Array(columns * frame.height / 4);
    for (let i = 0; i < list.length; i++) {
      const r = list[i], id = i + 1;
      for (let row = r.y / 4; row < (r.y + r.height) / 4; row++) {
        cells.fill(id, row * columns + r.x / 4, row * columns + (r.x + r.width) / 4);
      }
    }
    return cells;
  };
  return {
    codec: frame.codec,
    width: frame.width,
    height: frame.height,
    yRecords,
    chromaRecords,
    hasDualTree,
    records(plane: PredictionPlane) { return plane === 'CbCr' ? chromaRecords : yRecords; },
    recordAt(plane: PredictionPlane, coded: { x: number; y: number }) {
      const list = plane === 'CbCr' ? chromaRecords : yRecords;
      if (!list.length) return null;
      const cells = plane === 'CbCr'
        ? (chromaCells ??= buildCells(chromaRecords))
        : (yCells ??= buildCells(yRecords));
      const idx = cells[Math.floor(coded.y / 4) * columns + Math.floor(coded.x / 4)];
      return idx ? list[idx - 1] ?? null : null;
    },
    *allRecords() {
      for (const r of yRecords) yield r;
      for (const r of chromaRecords) yield r;
    },
  };
}
