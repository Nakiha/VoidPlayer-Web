import { predictionStride, readPrediction } from '../../../../shared/analysis/bitstream/predictions.ts';
import type { AnalysisPredictions } from '../../../../shared/analysis/bitstream/products.ts';
import type { InterRecord, PredictionCodec } from './prediction-model.ts';

const tools = ['Merge', 'MMVD', 'CIIP', 'GPM'] as const;
const labels = Array.from({ length: 1 << tools.length }, (_, mask) => tools.filter((_, i) => mask & (1 << i)));

export function readInterFrame(frame: AnalysisPredictions) {
  const view = new DataView(frame.payload), count = view.byteLength / predictionStride('prediction-inter');
  const columns = frame.width / 4;
  let list: InterRecord[] | undefined;
  let cells: Uint8Array | undefined;
  let recordCells: Uint32Array | undefined;

  function* records() {
    for (let i = 0; i < count; i++) {
      const record = readPrediction(view, 'prediction-inter', i);
      if (record.kind === 'inter') yield record;
    }
  }

  function allRecords(): readonly InterRecord[] {
    if (!list) list = [...records()];
    return list;
  }

  function toolsAt({x, y}: {x: number; y: number}) {
    if (!cells) {
      // A PU may cover only part of the highlighted analysis block. Index the
      // actual coded point on the same 4×4 lattice as the validated records.
      cells = new Uint8Array(columns * frame.height / 4);
      for (const region of allRecords()) {
        const mask = Number(region.merge) | Number(region.mmvd) << 1 | Number(region.ciip) << 2 | Number(region.gpmPartition !== null) << 3;
        if (!mask) continue;
        for (let row = region.y / 4; row < (region.y + region.height) / 4; row++) {
          cells.fill(mask, row * columns + region.x / 4, row * columns + (region.x + region.width) / 4);
        }
      }
    }
    return labels[cells[Math.floor(y / 4) * columns + Math.floor(x / 4)] ?? 0];
  }

  function recordAt({x, y}: {x: number; y: number}): InterRecord | null {
    const items = allRecords();
    if (!items.length) return null;
    if (!recordCells) {
      recordCells = new Uint32Array(columns * frame.height / 4);
      for (let i = 0; i < items.length; i++) {
        const region = items[i], id = i + 1;
        for (let row = region.y / 4; row < (region.y + region.height) / 4; row++) {
          recordCells.fill(id, row * columns + region.x / 4, row * columns + (region.x + region.width) / 4);
        }
      }
    }
    const id = recordCells[Math.floor(y / 4) * columns + Math.floor(x / 4)];
    return id ? items[id - 1] ?? null : null;
  }

  return { codec: frame.codec as PredictionCodec, width: frame.width, height: frame.height, records, allRecords, toolsAt, recordAt };
}

export type InterFrame = ReturnType<typeof readInterFrame>;
