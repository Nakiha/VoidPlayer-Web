import {BUDGET} from './limits.ts';
import {validateContainerHeader,validateDiagram} from './diagram-validation.ts';
import type {ProductIndexIdentity} from './products.ts';
import { summaryOf, validateProduct, productKey } from './products.ts';
import type { AnalysisSummary } from './products.ts';
import type { ContainerHeader, NaluRecord } from '../../media/codecs/configuration-nalus.ts';
export { readContainerHeader, readNalus, type ContainerHeader, type NaluRecord } from '../../media/codecs/configuration-nalus.ts';
import type { AnalysisAxis } from '../metadata/types.ts';
import type { AnalysisResult, SourcePictureKey } from './contract.ts';
import { computeStreamingQuality } from './quality.ts';
import type { BlockTemporalHint, PictureQualitySummary, QualityFactors } from './quality.ts';
export interface PictureReferences {
  kind: 'active-lists'; state: 'ready' | 'unsupported'; poc: number;
  frameType: 'I' | 'P' | 'B'; edges: { au: number; list: 0 | 1 }[];
}
export interface DiagramStreamingQuality {
  score: number;
  mos: number;
  temporalDrop: number;
  temporalPenalty: number;
  pumping: number;
  pumpingAreaRatio: number;
}
export type DiagramPicture = Pick<AnalysisResult, 'picture' | 'sourcePtsUs' | 'sourceDtsUs' | 'derivedDtsUs' | 'codec' | 'gop' | 'quality'> & {
  qpMean?: number | null; nalus: NaluRecord[]; references?: PictureReferences; referenceLayer?: ReferenceLayer;
  streamingQuality?: DiagramStreamingQuality;
};
export interface ReferenceLayer { level: number; source: 'temporal-id' | 'inferred'; provisional?: boolean }

/** This is a display hierarchy, not proof of block-level prediction or SVC.
 * Use signaled VCL temporal IDs when the configuration actually has sublayers.
 * Encoders may mark every picture T0 despite hierarchical B references; that
 * single temporal sublayer does not describe the reference display hierarchy.
 * Otherwise keep each interval between consecutive anchors independent of
 * older active-list candidates. Past-only B pictures can serve as anchors.
 * Work from retained source records, not the viewport, so zoom cannot change levels. */
export function referenceLayers(pictures: readonly DiagramPicture[]): Map<number, ReferenceLayer> {
  const ready = pictures.filter(p => p.references?.state === 'ready');
  const temporalIds = new Map<number, number>();
  const layeredConfigurations = new Set<number>();
  for (const p of ready) {
    const vcl = p.nalus.filter(n => p.codec === 'hevc' ? n.type <= 31 : p.codec === 'vvc' && n.type <= 11);
    if (!vcl.length || !vcl.every(n => n.temporalId === vcl[0].temporalId)) continue;
    const id = vcl[0].temporalId;
    temporalIds.set(p.picture.au, id);
    if (id > 0) layeredConfigurations.add(p.picture.configuration);
  }
  const byAu = new Map(ready.map(p => [p.picture.au, p]));
  const anchors = new Map<number, DiagramPicture[]>();
  const anchorAus = new Set<number>();
  for (const p of ready) {
    const { frameType, edges } = p.references!;
    if (frameType === 'B') {
      // GPB-style anchors have both active lists but reference only earlier
      // display pictures. Resolve every edge before trusting that direction.
      if (!edges.some(edge => edge.list === 0) || !edges.some(edge => edge.list === 1)) continue;
      if (!edges.every(edge => {
        const ref = byAu.get(edge.au);
        return ref?.picture.configuration === p.picture.configuration && ref.sourcePtsUs < p.sourcePtsUs;
      })) continue;
    }
    const group = anchors.get(p.picture.configuration) ?? [];
    group.push(p); anchors.set(p.picture.configuration, group);
    anchorAus.add(p.picture.au);
  }
  for (const group of anchors.values()) group.sort((a, b) => a.sourcePtsUs - b.sourcePtsUs || a.picture.au - b.picture.au);
  const intervals = new Map<number, { key: string; complete: boolean }>();
  for (const p of ready) {
    const group = anchors.get(p.picture.configuration) ?? [];
    let lo = 0, hi = group.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (group[mid].sourcePtsUs <= p.sourcePtsUs) lo = mid + 1; else hi = mid; }
    const left = group[lo - 1], right = group[lo];
    intervals.set(p.picture.au, {
      key: `${p.picture.configuration}:${left?.picture.au ?? '-'}:${right?.picture.au ?? '-'}`,
      complete: !!left && !!right && left.sourcePtsUs < p.sourcePtsUs,
    });
  }
  const output = new Map<number, ReferenceLayer>();
  for (const p of [...ready].sort((a, b) => a.picture.au - b.picture.au)) {
    const temporalId = temporalIds.get(p.picture.au);
    if (temporalId !== undefined && layeredConfigurations.has(p.picture.configuration)) {
      output.set(p.picture.au, { level: temporalId, source: 'temporal-id' });
      continue;
    }
    if (anchorAus.has(p.picture.au)) { output.set(p.picture.au, { level: 0, source: 'inferred' }); continue; }
    const interval = intervals.get(p.picture.au)!;
    let level = 1, provisional = !interval.complete;
    for (const edge of p.references!.edges) {
      const ref = byAu.get(edge.au), parent = output.get(edge.au);
      if (!ref) { provisional = true; continue; }
      if (interval.complete && !anchorAus.has(edge.au) && intervals.get(edge.au)?.key === interval.key) {
        if (parent) { level = Math.max(level, parent.level + 1); provisional ||= !!parent.provisional; }
        else provisional = true;
      }
    }
    output.set(p.picture.au, { level, source: 'inferred', ...(provisional ? { provisional: true } : {}) });
  }
  return output;
}
export {validateContainerHeader,validateDiagram} from './diagram-validation.ts';
export interface DiagramBucket {
  startUs: number; endUs: number; pictures: number; naluBytes: number[]; naluCounts: number[];
  qpSum?: number; qpCount?: number;
  qualitySum?: number; qualityCount?: number; qualityMin?: number; qualityUnsupported?: number;
  streamingQualitySum?: number; streamingQualityMin?: number;
  pumpingSum?: number; pumpingMax?: number; pumpingAreaMax?: number;
  degradedAreaMax?: number; severeAreaMax?: number;
  qualityFactorsSum?: QualityFactors;
  maxPictureBytes: number; frames: { I: number; P: number; B: number }; references: number;
}
interface DiagramAxisSummary {
  width: number; count: number; seen: Uint8Array; qpSeen: Uint8Array; qualitySeen: Uint8Array; bins: Map<number, DiagramBucket>;
  min: number; max: number;
}
interface DiagramSummary {
  codec: AnalysisResult['codec']; axes: Record<AnalysisAxis, DiagramAxisSummary>;
  containerHeaders: Map<number, ContainerHeader>;
}
const emptyAxisSummary = (): DiagramAxisSummary => ({ width: 1000, count: 0, seen: new Uint8Array(250001), qpSeen: new Uint8Array(250001), qualitySeen: new Uint8Array(250001), bins: new Map(), min: Infinity, max: -Infinity });
export const diagramTime = (picture: DiagramPicture, axis: AnalysisAxis): number | null => axis === 'pts' ? picture.sourcePtsUs : picture.sourceDtsUs ?? picture.derivedDtsUs ?? null;
const emptyBucket = (startUs: number, endUs: number): DiagramBucket => ({ startUs, endUs, pictures: 0,
  naluBytes: Array(64).fill(0), naluCounts: Array(64).fill(0), qpSum: 0, qpCount: 0,
  qualitySum: 0, qualityCount: 0, qualityMin: undefined, qualityUnsupported: 0,
  degradedAreaMax: 0, severeAreaMax: 0,
  qualityFactorsSum: { quantization: 0, blocking: 0, blur: 0, hotspot: 0 },
  maxPictureBytes: 0, frames: { I: 0, P: 0, B: 0 }, references: 0 });
function mergeBucket(target: DiagramBucket, input: DiagramBucket) {
  target.pictures += input.pictures; target.maxPictureBytes = Math.max(target.maxPictureBytes, input.maxPictureBytes);
  target.references += input.references;
  target.qpSum = (target.qpSum ?? 0) + (input.qpSum ?? 0); target.qpCount = (target.qpCount ?? 0) + (input.qpCount ?? 0);
  target.qualitySum = (target.qualitySum ?? 0) + (input.qualitySum ?? 0);
  target.qualityCount = (target.qualityCount ?? 0) + (input.qualityCount ?? 0);
  target.qualityUnsupported = (target.qualityUnsupported ?? 0) + (input.qualityUnsupported ?? 0);
  if (input.qualityMin !== undefined) target.qualityMin = target.qualityMin === undefined ? input.qualityMin : Math.min(target.qualityMin, input.qualityMin);
  target.degradedAreaMax = Math.max(target.degradedAreaMax ?? 0, input.degradedAreaMax ?? 0);
  target.severeAreaMax = Math.max(target.severeAreaMax ?? 0, input.severeAreaMax ?? 0);
  if (input.qualityFactorsSum) {
    const dest = target.qualityFactorsSum ?? (target.qualityFactorsSum = { quantization: 0, blocking: 0, blur: 0, hotspot: 0 });
    dest.quantization += input.qualityFactorsSum.quantization;
    dest.blocking += input.qualityFactorsSum.blocking;
    dest.blur += input.qualityFactorsSum.blur;
    dest.hotspot += input.qualityFactorsSum.hotspot;
  }
  for (const type of ['I', 'P', 'B'] as const) target.frames[type] += input.frames[type];
  for (let i = 0; i < 64; i++) { target.naluBytes[i] += input.naluBytes[i]; target.naluCounts[i] += input.naluCounts[i]; }
}
function diagramProjection(value:DiagramPicture):DiagramPicture { return {picture:value.picture,sourcePtsUs:value.sourcePtsUs,sourceDtsUs:value.sourceDtsUs,...(value.derivedDtsUs===undefined?{}:{derivedDtsUs:value.derivedDtsUs}),codec:value.codec,gop:value.gop,qpMean:value.qpMean,nalus:value.nalus,references:value.references,...(value.quality===undefined?{}:{quality:value.quality}),...(value.streamingQuality===undefined?{}:{streamingQuality:value.streamingQuality}),...('referenceLayer' in value?{referenceLayer:value.referenceLayer}:{})}; }
/** Retain lightweight chart records independently of the block LRU. Entries
 * are source/config/AU owned; bounded queries never clone a whole film. */
export class DiagramStore {
  private sources = new Map<string, Map<number, { value: DiagramPicture & Partial<AnalysisSummary>; bytes: number; id: string }>>();
  private fifo = new Map<string, { source: string; au: number; bytes: number }>();
  private bytes = 0;
  private maxBytes: number;
  constructor(maxBytes = BUDGET.cacheBytes) { this.maxBytes = maxBytes; }
  // Whole-source summaries survive detailed-record eviction. At most eight
  // sources, 1024 adaptive time bins and a 2M-AU dedup bitset per source.
  private summaries = new Map<string, DiagramSummary>();
  revision = 0;
  private bounds = new Map<string, { min: number; max: number }>();
  private layersDirty = new Set<string>();
  private qualityTemporals = new Map<string, Map<number, BlockTemporalHint>>();
  private ensureLayers(source: string) {
    if (!this.layersDirty.has(source)) return;
    const entries = this.sources.get(source);
    if (entries) {
      const values = [...entries.values()].map(entry => entry.value);
      const layers = referenceLayers(values);
      for (const [au, entry] of entries) entry.value.referenceLayer = layers.get(au);
      const { byAu } = computeStreamingQuality(values);
      const hints = new Map<number, BlockTemporalHint>();
      for (const [au, entry] of entries) {
        const sq = byAu.get(au);
        entry.value.streamingQuality = sq ? {
          score: sq.streamingScore, mos: sq.streamingMos,
          temporalDrop: sq.temporalDrop, temporalPenalty: sq.temporalPenalty,
          pumping: sq.pumping, pumpingAreaRatio: sq.pumpingAreaRatio,
        } : undefined;
        if (sq?.temporalHint) hints.set(au, sq.temporalHint);
      }
      this.qualityTemporals.set(source, hints);
    } else {
      this.qualityTemporals.delete(source);
    }
    this.layersDirty.delete(source);
  }
  qualityTemporalAt(source: string, au: number): BlockTemporalHint | null {
    this.ensureLayers(source);
    return this.qualityTemporals.get(source)?.get(au) ?? null;
  }
  summaryAt(source:string,au:number) { const value=this.sources.get(source)?.get(au)?.value; if(value?.product!=='summary')return null;const {qpMean,referenceLayer,streamingQuality,...summary}=value;return structuredClone(summary) as AnalysisSummary; }
  getSummary(picture: SourcePictureKey, buildId: string, indexIdentity: ProductIndexIdentity | null) {
    const entry = this.sources.get(picture.sourceVersion)?.get(picture.au);
    if (!entry || entry.value.product !== 'summary' || entry.id !== productKey(picture,buildId,indexIdentity,'summary')) return null;
    const {qpMean, referenceLayer, streamingQuality, ...value} = entry.value;
    return structuredClone(value) as AnalysisSummary;
  }
  put(result: AnalysisResult) { this.putSummary(summaryOf(result)); }
  private identities = new Map<string,string>();
  putSummary(result: AnalysisSummary) {
    validateProduct(result);
    const sourceKey = result.picture.sourceVersion;
    const identity = JSON.stringify([result.buildId,result.recipe,result.analyzerVersion,result.indexIdentity,result.picture.stream,result.productSchema,result.encoding]);
    const oldIdentity = this.identities.get(sourceKey);
    if (oldIdentity && oldIdentity !== identity) {
      for (const entry of this.sources.get(sourceKey)?.values() ?? []) { this.bytes -= entry.bytes; this.fifo.delete(entry.id); }
      this.sources.delete(sourceKey); this.summaries.delete(sourceKey); this.bounds.delete(sourceKey); this.layersDirty.delete(sourceKey); this.qualityTemporals.delete(sourceKey);
    }
    if(!this.identities.has(sourceKey) && this.identities.size>=8){const oldSource=this.identities.keys().next().value!;for(const entry of this.sources.get(oldSource)?.values() ?? []){this.bytes-=entry.bytes;this.fifo.delete(entry.id);}this.sources.delete(oldSource);this.summaries.delete(oldSource);this.bounds.delete(oldSource);this.layersDirty.delete(oldSource);this.qualityTemporals.delete(oldSource);this.identities.delete(oldSource);}
    this.identities.set(sourceKey,identity);
    if (!result.nalus) return;
    validateDiagram(result as DiagramPicture);
    if (result.containerHeader) validateContainerHeader(result.codec, result.containerHeader);
    const prior=this.sources.get(sourceKey)?.get(result.picture.au);
    const preservedGop=!result.gop && prior?.id===productKey(result.picture,result.buildId,result.indexIdentity,'summary') ? prior.value.gop : undefined;
    const value = structuredClone({ ...result, ...(preservedGop?{gop:preservedGop}:{}), qpMean: result.confidence === 'exact' && result.capabilities.qp === 'ready' ? result.qp.mean : null }) as DiagramPicture & AnalysisSummary;
    // Reserve space for derived layout metadata without retaining another source-sized map.
    const source = value.picture.sourceVersion, au = value.picture.au, id = productKey(value.picture,result.buildId,result.indexIdentity,'summary'), bytes = JSON.stringify(value).length * 2 + 256;
    let entries = this.sources.get(source);
    this.summarize(value);
    if (result.containerHeader) { this.summaries.get(source)?.containerHeaders.set(result.picture.configuration, structuredClone(result.containerHeader)); }
    const previous = entries?.get(au);
    if (previous) { this.bytes -= previous.bytes; this.fifo.delete(previous.id); }
    while (this.bytes + bytes > this.maxBytes && this.fifo.size) {
      const [key, old] = this.fifo.entries().next().value!;
      this.sources.get(old.source)?.delete(old.au); this.bounds.delete(old.source); this.fifo.delete(key); this.bytes -= old.bytes;
      this.layersDirty.add(old.source);
      if (!this.sources.get(old.source)?.size) { this.sources.delete(old.source); this.layersDirty.delete(old.source); this.qualityTemporals.delete(old.source); }
    }
    entries = this.sources.get(source) ?? new Map(); this.sources.set(source, entries);
    const bounds = this.bounds.get(source); if (bounds) { bounds.min = Math.min(bounds.min, au); bounds.max = Math.max(bounds.max, au); }
    entries.set(au, { value, bytes, id }); this.fifo.set(id, { source, au, bytes }); this.bytes += bytes; this.revision++;
    this.layersDirty.add(source);
  }
  private summarize(value: DiagramPicture) {
    const source = value.picture.sourceVersion, au = value.picture.au;
    if (au > 2_000_000) return; // Matches the stream/core AU identity ceiling.
    let summary = this.summaries.get(source);
    if (!summary) {
      if (this.summaries.size >= 8) this.summaries.delete(this.summaries.keys().next().value!);
      summary = { codec: value.codec, axes: { pts: emptyAxisSummary(), dts: emptyAxisSummary() }, containerHeaders: new Map() };
      this.summaries.set(source, summary);
    }
    for (const axis of ['pts', 'dts'] as const) {
      const time = diagramTime(value, axis); if (time == null) continue;
      this.summarizeAxis(summary.axes[axis], value, time);
    }
  }
  private summarizeAxis(summary: DiagramAxisSummary, value: DiagramPicture, time: number) {
    const au = value.picture.au;
    // Same immutable source/AU can arrive again through single-frame analysis,
    // rechecking or cache hits; its compressed NAL records do not change.
    const mask = 1 << (au % 8), index = Math.floor(au / 8);
    if (summary.seen[index] & mask) {
      const bucket = summary.bins.get(Math.floor(time / summary.width));
      // A later exact result may fill QP or quality missing from an earlier partial record.
      if (bucket && value.qpMean != null && !(summary.qpSeen[index] & mask)) {
        bucket.qpSum = (bucket.qpSum ?? 0) + value.qpMean; bucket.qpCount = (bucket.qpCount ?? 0) + 1; summary.qpSeen[index] |= mask;
      }
      if (bucket && value.quality?.state === 'ready' && value.quality.score !== null && !(summary.qualitySeen[index] & mask)) {
        this.accumulateBucketQuality(bucket, value.quality);
        summary.qualitySeen[index] |= mask;
      }
      return;
    }
    summary.seen[index] |= mask; summary.count++;
    summary.min = Math.min(summary.min, time); summary.max = Math.max(summary.max, time);
    const key = Math.floor(time / summary.width);
    let bucket = summary.bins.get(key);
    if (!bucket) { bucket = emptyBucket(key * summary.width, (key + 1) * summary.width); summary.bins.set(key, bucket); }
    bucket.pictures++;
    if (value.qpMean != null) { summary.qpSeen[index]|=mask; bucket.qpSum = (bucket.qpSum ?? 0) + value.qpMean; bucket.qpCount = (bucket.qpCount ?? 0) + 1; }
    if (value.quality?.state === 'ready' && value.quality.score !== null) {
      summary.qualitySeen[index] |= mask;
      this.accumulateBucketQuality(bucket, value.quality);
    } else if (value.quality?.state === 'unsupported') {
      bucket.qualityUnsupported = (bucket.qualityUnsupported ?? 0) + 1;
    }
    let bytes = 0;
    for (const n of value.nalus) { bucket.naluBytes[n.type] += n.size; bucket.naluCounts[n.type]++; bytes += n.size; }
    bucket.maxPictureBytes = Math.max(bucket.maxPictureBytes, bytes);
    if (value.references?.state === 'ready') { bucket.frames[value.references.frameType]++; bucket.references += value.references.edges.length; }
    while (summary.bins.size > 1024) {
      summary.width *= 2;
      const bins = new Map<number, DiagramBucket>();
      for (const bin of summary.bins.values()) {
        const key = Math.floor(bin.startUs / summary.width);
        let merged = bins.get(key);
        if (!merged) { merged = emptyBucket(key * summary.width, (key + 1) * summary.width); bins.set(key, merged); }
        mergeBucket(merged, bin);
      }
      summary.bins = bins;
    }
  }
  private accumulateBucketQuality(bucket: DiagramBucket, quality: PictureQualitySummary) {
    if (quality.state !== 'ready' || quality.score === null) return;
    bucket.qualitySum = (bucket.qualitySum ?? 0) + quality.score;
    bucket.qualityCount = (bucket.qualityCount ?? 0) + 1;
    bucket.qualityMin = bucket.qualityMin === undefined ? quality.score : Math.min(bucket.qualityMin, quality.score);
    bucket.degradedAreaMax = Math.max(bucket.degradedAreaMax ?? 0, quality.degradedAreaRatio ?? 0);
    bucket.severeAreaMax = Math.max(bucket.severeAreaMax ?? 0, quality.severeAreaRatio ?? 0);
    if (quality.factors) {
      const dest = bucket.qualityFactorsSum ?? (bucket.qualityFactorsSum = { quantization: 0, blocking: 0, blur: 0, hotspot: 0 });
      dest.quantization += quality.factors.quantization;
      dest.blocking += quality.factors.blocking;
      dest.blur += quality.factors.blur;
      dest.hotspot += quality.factors.hotspot;
    }
  }
  queryChart(source: string, startUs: number, endUs: number, pixelWidth = 512, axis: AnalysisAxis = 'pts') {
    this.ensureLayers(source);
    const sourceSummary = this.summaries.get(source), summary = sourceSummary?.axes[axis];
    const base = { revision: this.revision, count: summary?.count ?? 0, codec: sourceSummary?.codec ?? null,
      containerHeaders: [...(sourceSummary?.containerHeaders ?? [])].sort(([a], [b]) => a - b).map(([configuration, header]) => ({ configuration, ...structuredClone(header) })),
      types: [] as number[], pictures: [] as DiagramPicture[], buckets: [] as DiagramBucket[], aggregated: false, detailMissing: false };
    if (!summary) return base;
    const bins = [...summary.bins.values()].filter(b => b.endUs > startUs && b.startUs < endUs);
    const types = new Set<number>();
    for (const bin of summary.bins.values()) for (let i = 0; i < 64; i++) if (bin.naluCounts[i]) types.add(i);
    base.types = [...types].sort((a, b) => a - b);
    const count = bins.reduce((sum, b) => sum + b.pictures, 0);
    // Read only the viewport, but verify full intersecting-bin coverage before
    // trusting the raw cache. This also lets sub-bin zoom resolve recent frames
    // after the whole-film summary has coarsened for a long source.
    if (count > 0) {
      const first = Math.min(...bins.map(b => b.startUs)), last = Math.max(...bins.map(b => b.endUs));
      const coverage = new Map<number, number>(); let bytes = 0, rawCount = 0;
      for (const entry of this.sources.get(source)?.values() ?? []) {
        const time = diagramTime(entry.value, axis);
        if (time == null || time < first || time >= last) continue;
        const key = Math.floor(time / summary.width); coverage.set(key, (coverage.get(key) ?? 0) + 1);
        if (time >= startUs && time < endUs) {
          rawCount++; bytes += entry.bytes;
          if (rawCount <= 256 && bytes <= 2 * 1024 * 1024) base.pictures.push(diagramProjection(entry.value));
        }
      }
      const complete = bins.every(b => coverage.get(Math.floor(b.startUs / summary.width)) === b.pictures);
      if (complete && rawCount <= 256 && bytes <= 2 * 1024 * 1024) {
        this.ensureLayers(source);
        base.pictures.sort((a, b) => diagramTime(a, axis)! - diagramTime(b, axis)! || a.picture.au - b.picture.au);
        return structuredClone(base);
      }
      base.detailMissing = !complete;
      base.pictures = [];
    }
    // Group to the display's resolution; totals/counts are additive and an
    // independent maximum retains size peaks. Coarse bins are explicit.
    const target = Math.max(1, Math.min(256, Math.floor(pixelWidth / 5)));
    let width = summary.width;
    while (width < (endUs - startUs) / target) width *= 2;
    const output = new Map<number, DiagramBucket>();
    for (const bin of bins) {
      const key = Math.floor(bin.startUs / width);
      let merged = output.get(key);
      if (!merged) { merged = emptyBucket(key * width, (key + 1) * width); output.set(key, merged); }
      mergeBucket(merged, bin);
    }
    if (count > 0 && !base.detailMissing) {
      const entries = this.sources.get(source);
      if (entries) {
        for (const entry of entries.values()) {
          const sq = entry.value.streamingQuality;
          if (!sq) continue;
          const time = diagramTime(entry.value, axis);
          if (time == null) continue;
          const bucket = output.get(Math.floor(time / width));
          if (!bucket) continue;
          bucket.streamingQualitySum = (bucket.streamingQualitySum ?? 0) + sq.score;
          bucket.streamingQualityMin = bucket.streamingQualityMin === undefined ? sq.score : Math.min(bucket.streamingQualityMin, sq.score);
          bucket.pumpingSum = (bucket.pumpingSum ?? 0) + sq.pumping;
          bucket.pumpingMax = Math.max(bucket.pumpingMax ?? 0, sq.pumping);
          bucket.pumpingAreaMax = Math.max(bucket.pumpingAreaMax ?? 0, sq.pumpingAreaRatio);
        }
      }
    }
    base.buckets = [...output.values()].sort((a, b) => a.startUs - b.startUs); base.aggregated = !!count;
    return structuredClone(base);
  }
  chartBounds(source: string, axis: AnalysisAxis) {
    const summary = this.summaries.get(source)?.axes[axis];
    return summary?.count ? { start: summary.min, end: summary.max + 1 } : null;
  }
  query(source: string, anchorAu: number | null, sourcePtsUs: number, startAu?: number, limit = 128) {
    this.ensureLayers(source);
    const entries = this.sources.get(source);
    if (!entries?.size) return { revision: this.revision, count: 0, startAu: 0, endAu: 0, pictures: [] as DiagramPicture[], anchor: null as DiagramPicture | null };
    // Seek lookup is linear only on explicit navigation/current-picture change.
    let anchor = anchorAu === null ? undefined : entries.get(anchorAu)?.value;
    let { min, max } = this.bounds.get(source) ?? { min: Infinity, max: -1 };
    if (min === Infinity || anchorAu === null) for (const [au, entry] of entries) {
      min = Math.min(min, au); max = Math.max(max, au);
      if (anchorAu === null && (!anchor || Math.abs(entry.value.sourcePtsUs - sourcePtsUs) < Math.abs(anchor.sourcePtsUs - sourcePtsUs))) anchor = entry.value;
    }
    this.bounds.set(source, { min, max });
    const start = Math.max(0, startAu ?? anchor?.gop?.startAu ?? Math.max(min, (anchor?.picture.au ?? min) - 16));
    const pictures: DiagramPicture[] = []; let queryBytes = anchor ? entries.get(anchor.picture.au)?.bytes ?? 0 : 0;
    for (let au = start; au < start + Math.max(1, Math.min(256, limit)); au++) { const entry = entries.get(au); if (entry) { if (pictures.length && queryBytes + entry.bytes > 2 * 1024 * 1024) break; queryBytes += entry.bytes; pictures.push(diagramProjection(entry.value)); } }
    return structuredClone({ revision: this.revision, count: entries.size, startAu: min, endAu: max + 1, pictures, anchor: anchor ? diagramProjection(anchor) : null });
  }
  clear() { this.identities.clear(); this.summaries.clear(); this.sources.clear(); this.bounds.clear(); this.layersDirty.clear(); this.qualityTemporals.clear(); this.fifo.clear(); this.bytes = 0; this.revision++; }
}
const names: Record<string, Record<number, string>> = {
  h264: { 1: 'SLICE', 5: 'IDR', 6: 'SEI', 7: 'SPS', 8: 'PPS', 9: 'AUD', 10: 'EOS', 11: 'EOB', 12: 'FILLER' },
  hevc: { 0: 'TRAIL_N', 1: 'TRAIL_R', 2: 'TSA_N', 3: 'TSA_R', 4: 'STSA_N', 5: 'STSA_R', 6: 'RADL_N', 7: 'RADL_R', 8: 'RASL_N', 9: 'RASL_R', 16: 'BLA_W_LP', 17: 'BLA_W_RADL', 18: 'BLA_N_LP', 19: 'IDR_W_RADL', 20: 'IDR_N_LP', 21: 'CRA', 32: 'VPS', 33: 'SPS', 34: 'PPS', 35: 'AUD', 36: 'EOS', 37: 'EOB', 38: 'FILLER', 39: 'PREFIX_SEI', 40: 'SUFFIX_SEI' },
  vvc: { 0: 'TRAIL', 1: 'STSA', 2: 'RADL', 3: 'RASL', 7: 'IDR_W_RADL', 8: 'IDR_N_LP', 9: 'CRA', 10: 'GDR', 12: 'OPI', 13: 'DCI', 14: 'VPS', 15: 'SPS', 16: 'PPS', 17: 'PREFIX_APS', 18: 'SUFFIX_APS', 19: 'PH', 20: 'AUD', 21: 'EOS', 22: 'EOB', 23: 'PREFIX_SEI', 24: 'SUFFIX_SEI', 25: 'FILLER' },
};
export const naluName = (codec: string, type: number) => names[codec]?.[type] ?? `NAL ${type}`;
export type DiagramQuery = ReturnType<DiagramStore['query']>;
export type DiagramIdentity = SourcePictureKey;
