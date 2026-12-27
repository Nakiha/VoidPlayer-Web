import type { AnalysisAxis } from '../metadata/types.ts';
import type { DiagramPicture, ReferenceLayer } from './diagrams.ts';
import { ReferenceIndex, displayOrder } from './reference-layers.ts';
import { StreamingQualityAccumulator, type TemporalScorer } from './quality/temporal.ts';
import type { BlockTemporalHint } from './quality/model.ts';

type Picture = DiagramPicture & { qp?: { bitDepth?: number } };
export function diagramTime(p: DiagramPicture, axis: AnalysisAxis): number | null {
  return axis === 'pts' ? p.sourcePtsUs : p.sourceDtsUs ?? p.derivedDtsUs ?? null;
}
function lowerBound(pictures: Picture[], axis: AnalysisAxis, time: number, au = -Infinity) {
  let lo = 0, hi = pictures.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1, p = pictures[mid], t = diagramTime(p, axis)!;
    if (t < time || (t === time && p.picture.au < au)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const decodeOrder = (a: Picture, b: Picture) => a.picture.au - b.picture.au;
const decodeTime = (a: Picture, b: Picture) => diagramTime(a, 'dts')! - diagramTime(b, 'dts')! || decodeOrder(a, b);

/** Append-only while the retained record set grows. Replacements, eviction and
 * build changes discard this index; the next query starts from retained data. */
export class DiagramHistory {
  private references: ReferenceIndex;
  private layers = new Map<number, ReferenceLayer>();
  private display: Picture[];
  private decode?: Picture[];
  private dirty = 0;
  private firstNew = 0;
  private scorer = StreamingQualityAccumulator.timeline();
  private checkpoints = new Map<number, TemporalScorer>();
  readonly hints = new Map<number, BlockTemporalHint>();

  constructor(values: Picture[]) {
    this.display = values.sort(displayOrder);
    this.references = new ReferenceIndex(values);
  }

  append(p: Picture) {
    const index = lowerBound(this.display, 'pts', p.sourcePtsUs, p.picture.au);
    this.display.splice(index, 0, p);
    this.firstNew = Math.min(this.firstNew, index);
    const time = diagramTime(p, 'dts');
    if (this.decode && time !== null) this.decode.splice(lowerBound(this.decode, 'dts', time, p.picture.au), 0, p);
    const dirtyTime = this.references.add(p);
    this.dirty = Math.min(this.dirty, index, lowerBound(this.display, 'pts', dirtyTime));
  }

  *range(axis: AnalysisAxis, start: number, end: number) {
    const pictures = axis === 'pts' ? this.display : (this.decode ??= this.display.filter(p => diagramTime(p, 'dts') !== null).sort(decodeTime));
    const last = lowerBound(pictures, axis, end);
    for (let i = lowerBound(pictures, axis, start); i < last; i++) yield pictures[i];
  }

  derive() {
    if (this.dirty === this.display.length) return;
    let first = this.firstNew;
    for (const p of this.display.slice(this.dirty).sort(decodeOrder)) {
      const layer = this.references.layer(p, this.layers);
      if (layer) this.layers.set(p.picture.au, layer);
      if (layer?.level !== p.referenceLayer?.level) first = Math.min(first, lowerBound(this.display, 'pts', p.sourcePtsUs, p.picture.au));
      p.referenceLayer = layer;
    }
    // Reordered B pictures may precede the last scored P picture. Roll back
    // to a recent PTS checkpoint; an older correction restarts the recurrence.
    if (first < this.scoredCount) {
      let resume = 0;
      for (const n of this.checkpoints.keys()) {
        if (n > first) this.checkpoints.delete(n);
        else resume = n;
      }
      this.scorer = this.checkpoints.get(resume)?.checkpoint() ?? StreamingQualityAccumulator.timeline();
      first = resume;
    }
    for (let i = first; i < this.display.length; i++) {
      const p = this.display[i], au = p.picture.au;
      const sq = this.scorer.push(au, p.sourcePtsUs, p.quality, {
        frameType: p.references?.frameType ?? null, referenceLevel: p.referenceLayer?.level ?? null,
        codec: p.codec, bitDepth: p.qp?.bitDepth,
      });
      p.streamingQuality = sq ? {
        score: sq.streamingScore, mos: sq.streamingMos, temporalDrop: sq.temporalDrop, temporalPenalty: sq.temporalPenalty,
        pumping: sq.pumping, pumpingAreaRatio: sq.pumpingAreaRatio,
      } : undefined;
      if (sq?.temporalHint) this.hints.set(au, sq.temporalHint);
      else this.hints.delete(au);
      if ((i + 1) % 8 === 0 && i + 1 > this.display.length - 32) {
        this.checkpoints.set(i + 1, this.scorer.checkpoint());
        if (this.checkpoints.size > 4) this.checkpoints.delete(this.checkpoints.keys().next().value!);
      }
    }
    this.scoredCount = this.dirty = this.firstNew = this.display.length;
  }
  private scoredCount = 0;
}
