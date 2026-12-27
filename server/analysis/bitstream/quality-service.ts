import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { AnalysisResult, AnalysisStreamTarget, SourcePictureKey } from '../../../shared/analysis/bitstream/contract.ts';
import { ANALYSIS_RECIPE, ANALYZER_VERSION } from '../../../shared/analysis/bitstream/contract.ts';
import { AnalysisFailure, failureInfo } from '../../../shared/analysis/bitstream/failure.ts';
import type { AnalysisFailureInfo } from '../../../shared/analysis/bitstream/failure.ts';
import { openAnalysisInput } from '../../../shared/analysis/bitstream/input.ts';
import {
  OwnedBlocks,
  PRODUCT_SCHEMA,
  analysisClockKey,
  analysisIndexIdentity,
  isProduct,
  isSummary,
  productKey,
} from '../../../shared/analysis/bitstream/products.ts';
import type { AnalysisBlocks, AnalysisSummary, ProductIndexIdentity } from '../../../shared/analysis/bitstream/products.ts';
import {
  QUALITY_ALGORITHM,
  QUALITY_CAUSES,
  QUALITY_SEVERITIES,
  StreamingQualityAccumulator,
  decodePumpingMap,
  encodePumpingMap,
  queryDegradedBlocks,
} from '../../../shared/analysis/bitstream/quality.ts';
import type {
  BlockQualityDetail,
  BlockTemporalHint,
  PictureQualitySummary,
  QualityCause,
  QualityFactors,
  QualityPumpingMap,
  QualitySeverity,
  StreamingQualitySummary,
  WorstQualityBlock,
} from '../../../shared/analysis/bitstream/quality.ts';
import { referenceLayers } from '../../../shared/analysis/bitstream/diagrams.ts';
import type { DiagramPicture } from '../../../shared/analysis/bitstream/diagrams.ts';
import type { StreamProgress } from '../../../shared/analysis/bitstream/stream.ts';
import {
  FLV_MEDIA_INDEX_IDENTITY,
  JS_MATROSKA_MEDIA_INDEX_IDENTITY,
  JS_TS_MEDIA_INDEX_IDENTITY,
  isJsPacketIndexKind,
  jsPacketIndexIdentity,
  mediaIndexIdentityKey,
} from '../../../shared/media/indexing/media-index-identity.ts';
import type { MediaIndexIdentity } from '../../../shared/media/indexing/media-index-identity.ts';
import { FLV_INDEX_BYTES, parseFlvIndex } from '../../../shared/media/indexing/flv-index-cache.ts';
import { parseJsPacketIndex } from '../../../shared/media/indexing/js-packet-index-parser.ts';
import { sealJsIndex } from '../../../shared/media/indexing/js-index-proof.ts';
import type { MediaLibraryIndex } from '../../library.ts';
import { libraryAnalysisIndex } from './index.ts';
import type { AnalysisScheduler } from './scheduler.ts';

export type QualityWindow = { startUs: number; endUs: number; axis: 'pts' | 'dts' };

export interface QualityReportFrame {
  au: number;
  sourcePtsUs: number;
  normalizedPtsUs: number;
  frameType: 'I' | 'P' | 'B' | null;
  qpMean: number | null;
  state: 'ready' | 'unsupported';
  score: number | null;
  mos: number | null;
  streamingScore: number | null;
  streamingMos: number | null;
  temporalDrop: number | null;
  temporalPenalty: number | null;
  pumping: number | null;
  pumpingAreaRatio: number | null;
  degradedAreaRatio: number | null;
  severeAreaRatio: number | null;
  factors: QualityFactors | null;
  worstBlock: WorstQualityBlock | null;
}

interface QualityReportFrameInternal extends QualityReportFrame {
  pumpingMap?: QualityPumpingMap | null;
}

export interface QualityReportDocument {
  schema: 'voidplayer-bitstream-quality-report';
  version: 2;
  algorithm: typeof QUALITY_ALGORITHM;
  generatedAt: string;
  mediaId: string;
  mediaVersion: string;
  sourceVersion: string;
  buildId: string;
  recipe: string;
  productSchema: number;
  indexIdentity: ProductIndexIdentity;
  codec: AnalysisResult['codec'];
  width: number;
  height: number;
  firstPtsUs: number;
  durationUs: number;
  window: QualityWindow | null;
  coverage: {
    complete: boolean;
    analyzedPictures: number;
    totalPictures: number;
    scoredPictures: number;
    unsupportedPictures: number;
  };
  summary: StreamingQualitySummary;
  worstFrames: QualityReportFrame[];
  frames: QualityReportFrameInternal[];
}

// Compact tuple encoding for disk persistence keeps long-stream reports small.
type StoredFrameTuple = [
  au: number,
  sourcePtsUs: number,
  frameTypeCode: number, // 0=null, 1=I, 2=P, 3=B
  qpMean: number | null,
  score: number | null,
  mos: number | null,
  streamingScore: number | null,
  streamingMos: number | null,
  temporalDrop: number | null,
  temporalPenalty: number | null,
  pumping: number | null,
  pumpingAreaRatio: number | null,
  degradedAreaRatio: number | null,
  severeAreaRatio: number | null,
  qFactor: number | null,
  bFactor: number | null,
  blurFactor: number | null,
  hotspotFactor: number | null,
  worstX: number | null,
  worstY: number | null,
  worstW: number | null,
  worstH: number | null,
  worstDeg: number | null,
  worstCauseCode: number,
  worstSeverityCode: number,
  pumpingMap: QualityPumpingMap | null,
];

interface StoredQualityReport extends Omit<QualityReportDocument, 'frames' | 'worstFrames'> {
  tupleEncoding: 'quality-frames-v2';
  worstAus: number[];
  frames: StoredFrameTuple[];
}

const FRAME_TYPES = [null, 'I', 'P', 'B'] as const;

function stripInternalFrame(frame: QualityReportFrameInternal): QualityReportFrame {
  const { pumpingMap: _map, ...publicFrame } = frame;
  return publicFrame;
}

function encodeFrame(frame: QualityReportFrameInternal): StoredFrameTuple {
  const f = frame.factors;
  const w = frame.worstBlock;
  return [
    frame.au,
    frame.sourcePtsUs,
    frame.frameType === 'I' ? 1 : frame.frameType === 'P' ? 2 : frame.frameType === 'B' ? 3 : 0,
    frame.qpMean,
    frame.score,
    frame.mos,
    frame.streamingScore,
    frame.streamingMos,
    frame.temporalDrop,
    frame.temporalPenalty,
    frame.pumping,
    frame.pumpingAreaRatio,
    frame.degradedAreaRatio,
    frame.severeAreaRatio,
    f ? f.quantization : null,
    f ? f.blocking : null,
    f ? f.blur : null,
    f ? f.hotspot : null,
    w ? w.x : null,
    w ? w.y : null,
    w ? w.width : null,
    w ? w.height : null,
    w ? w.degradation : null,
    w ? QUALITY_CAUSES.indexOf(w.cause) : -1,
    w ? QUALITY_SEVERITIES.indexOf(w.severity) : -1,
    frame.pumpingMap ?? null,
  ];
}

function decodeFrame(row: StoredFrameTuple, firstPtsUs: number): QualityReportFrameInternal {
  const ready = row[4] !== null;
  return {
    au: row[0],
    sourcePtsUs: row[1],
    normalizedPtsUs: row[1] - firstPtsUs,
    frameType: FRAME_TYPES[row[2]] ?? null,
    qpMean: row[3],
    state: ready ? 'ready' : 'unsupported',
    score: row[4],
    mos: row[5],
    streamingScore: row[6],
    streamingMos: row[7],
    temporalDrop: row[8],
    temporalPenalty: row[9],
    pumping: row[10],
    pumpingAreaRatio: row[11],
    degradedAreaRatio: row[12],
    severeAreaRatio: row[13],
    factors: ready && row[14] !== null && row[15] !== null && row[16] !== null && row[17] !== null
      ? { quantization: row[14], blocking: row[15], blur: row[16], hotspot: row[17] } : null,
    worstBlock: row[18] !== null && row[19] !== null && row[20] !== null && row[21] !== null && row[22] !== null &&
      row[23] >= 0 && row[24] >= 0
      ? {
        x: row[18], y: row[19], width: row[20], height: row[21], degradation: row[22],
        cause: QUALITY_CAUSES[row[23]] ?? 'none', severity: QUALITY_SEVERITIES[row[24]] ?? 'good',
      } : null,
    pumpingMap: row[25] ?? null,
  };
}

function deflateReport(doc: QualityReportDocument): StoredQualityReport {
  const { frames, worstFrames, ...rest } = doc;
  return {
    ...rest,
    tupleEncoding: 'quality-frames-v2',
    worstAus: worstFrames.map(frame => frame.au),
    frames: frames.map(encodeFrame),
  };
}

function inflateReport(raw: StoredQualityReport): QualityReportDocument | null {
  if (!raw || raw.schema !== 'voidplayer-bitstream-quality-report' || raw.version !== 2 ||
      raw.algorithm !== QUALITY_ALGORITHM || raw.tupleEncoding !== 'quality-frames-v2' ||
      !Array.isArray(raw.frames) || !Array.isArray(raw.worstAus)) {
    return null;
  }
  const frames = raw.frames.map(row => decodeFrame(row, raw.firstPtsUs));
  const byAu = new Map(frames.map(frame => [frame.au, frame]));
  const worstFrames = raw.worstAus.map(au => byAu.get(au)).filter((frame): frame is QualityReportFrameInternal => !!frame).map(stripInternalFrame);
  const { tupleEncoding: _enc, worstAus: _worst, ...rest } = raw;
  return { ...rest, worstFrames, frames };
}

export interface QualityJobSnapshot {
  jobId: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled';
  mediaId: string;
  version: string;
  sourceVersion: string;
  window: QualityWindow | null;
  progress: (StreamProgress & { percent: number }) | null;
  error?: string;
  reason?: AnalysisFailureInfo;
  startedAt: string;
  completedAt?: string;
}

interface InternalQualityJob {
  id: string;
  reportId: string;
  mediaId: string;
  version: string;
  sourceVersion: string;
  window: QualityWindow | null;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled';
  progress: StreamProgress | null;
  error?: string;
  reason?: AnalysisFailureInfo;
  startedAt: string;
  completedAt?: string;
  requestId?: string;
  owner: string;
  buildId: string;
  controller: AbortController;
  done: Promise<void>;
}

const MAX_RETAINED_JOBS = 32;

export function qualityReportKey(
  sourceVersion: string,
  buildId: string,
  indexIdentity: ProductIndexIdentity | null,
  window: QualityWindow | null = null,
) {
  return createHash('sha256').update(JSON.stringify([
    'quality-report',
    2,
    QUALITY_ALGORITHM,
    'hier-ra-v2.1',
    sourceVersion,
    buildId,
    ANALYSIS_RECIPE,
    ANALYZER_VERSION,
    PRODUCT_SCHEMA,
    analysisIndexIdentity(indexIdentity),
    ...analysisClockKey(indexIdentity),
    window ?? null,
  ])).digest('hex');
}

async function detectContainerIdentity(filePath: string): Promise<MediaIndexIdentity | undefined> {
  const probe = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(9);
    await probe.read(header, 0, 9, 0);
    if (header[0] === 0x47) return JS_TS_MEDIA_INDEX_IDENTITY;
    if (header.readUInt32BE(0) === 0x1a45dfa3) return JS_MATROSKA_MEDIA_INDEX_IDENTITY;
    if (header.toString('ascii', 0, 3) === 'FLV') return FLV_MEDIA_INDEX_IDENTITY;
    return undefined;
  } finally {
    await probe.close();
  }
}

async function openFileInput(
  library: MediaLibraryIndex,
  mediaId: string,
  version: string,
  filePath: string,
  indexIdentity: MediaIndexIdentity | undefined,
  signal: AbortSignal,
  readOnly = false,
) {
  const sourceVersion = `${mediaId}@${version}`;
  let flvSnapshot: Awaited<ReturnType<Awaited<ReturnType<typeof libraryAnalysisIndex>>['snapshot']>> | undefined;
  let jsSnapshot: Awaited<ReturnType<Awaited<ReturnType<typeof libraryAnalysisIndex>>['jsSnapshot']>> | undefined;
  if (indexIdentity?.kind === 'flv' || (indexIdentity && isJsPacketIndexKind(indexIdentity.kind))) {
    if (readOnly) {
      const metadata = library.metadata(mediaId);
      if (!metadata || metadata.version !== version) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
      const bytes = await library.indexJobs.call('get', { id: mediaId, version, identity: indexIdentity });
      if (!bytes) return null;
      if (indexIdentity.kind === 'flv') {
        if (bytes.length > FLV_INDEX_BYTES + 1024) return null;
        const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
        const doc = envelope.index ?? envelope;
        parseFlvIndex(doc, metadata.size);
        flvSnapshot = doc;
      } else {
        if (bytes.length > 64 * 1024 * 1024) return null;
        const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
        const doc = parseJsPacketIndex(envelope.index ?? envelope, sourceVersion, metadata.size);
        if (!doc || mediaIndexIdentityKey(jsPacketIndexIdentity(doc)) !== mediaIndexIdentityKey(indexIdentity)) return null;
        jsSnapshot = doc;
      }
    } else {
      const index = await libraryAnalysisIndex(library, mediaId, version, filePath, indexIdentity);
      try {
        if (indexIdentity.kind === 'flv') flvSnapshot = await index.snapshot(() => !signal.aborted);
        else jsSnapshot = await index.jsSnapshot(() => !signal.aborted);
      } finally {
        index.close();
      }
    }
  }
  const file = await open(filePath, 'r');
  const info = await file.stat().catch(async error => { await file.close(); throw error; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= file.close();
  const reader = {
    size: info.size,
    ...(jsSnapshot ? { jsIndex: async () => sealJsIndex(jsSnapshot) } : {}),
    ...(flvSnapshot ? { flvIndex: async () => flvSnapshot } : {}),
    async read(offset: number, length: number) {
      if (!Number.isSafeInteger(offset) || length < 0 || length > 32 * 1024 * 1024 || offset + length > info.size) {
        throw new AnalysisFailure('resource-limit', 'Analysis read budget exceeded');
      }
      const bytes = new Uint8Array(length);
      let count = 0;
      while (count < length) {
        const r = await file.read(bytes, count, length - count, offset + count);
        if (!r.bytesRead) throw new AnalysisFailure('source-changed', 'Analysis source changed');
        count += r.bytesRead;
      }
      return bytes;
    },
    close() { void close().catch(() => {}); },
  };
  try {
    const input = await openAnalysisInput(reader, signal, false, { sourceVersion, indexIdentity });
    return { packets: input.packets, picture: input.picture.bind(input), async close() {
      try { input.close(); } finally { await close(); }
    } };
  } catch (error) {
    await close();
    throw error;
  }
}

function estimateTiming(packets: readonly { pts: number }[]) {
  if (!packets.length) throw new AnalysisFailure('unsupported-container', 'Media contains no video packets');
  let minPts = Infinity, maxPts = -Infinity;
  const sortedPts = packets.map(p => p.pts).sort((a, b) => a - b);
  minPts = sortedPts[0];
  maxPts = sortedPts[sortedPts.length - 1];
  const deltas: number[] = [];
  for (let i = 1; i < Math.min(sortedPts.length, 65); i++) {
    const d = sortedPts[i] - sortedPts[i - 1];
    if (d > 0) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const tailUs = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 33333;
  const durationUs = Math.max(1, maxPts - minPts + tailUs);
  return { firstPtsUs: minPts, durationUs };
}

function buildQualityReport(
  summaries: readonly AnalysisSummary[],
  meta: {
    mediaId: string;
    mediaVersion: string;
    sourceVersion: string;
    buildId: string;
    indexIdentity: ProductIndexIdentity;
    firstPtsUs: number;
    durationUs: number;
    totalPictures: number;
    window: QualityWindow | null;
  },
): QualityReportDocument {
  const ordered = [...summaries].sort((a, b) => a.sourcePtsUs - b.sourcePtsUs || a.picture.au - b.picture.au);
  const layers = referenceLayers(ordered.filter(s => Array.isArray(s.nalus)) as DiagramPicture[]);
  const acc = new StreamingQualityAccumulator();
  const frames: QualityReportFrameInternal[] = [];
  for (const item of ordered) {
    const frameType = item.references?.state === 'ready' ? item.references.frameType : null;
    const sq = acc.push(item.picture.au, item.sourcePtsUs, item.quality, {
      frameType,
      referenceLevel: layers.get(item.picture.au)?.level ?? null,
      codec: item.codec,
      bitDepth: item.qp.bitDepth,
    });
    const q: PictureQualitySummary | undefined = item.quality;
    const hint = sq?.temporalHint;
    const pumpingMap = hint ? encodePumpingMap(hint.cols, hint.rows, hint.tilePumping) : null;
    frames.push({
      au: item.picture.au,
      sourcePtsUs: item.sourcePtsUs,
      normalizedPtsUs: item.sourcePtsUs - meta.firstPtsUs,
      frameType,
      qpMean: item.capabilities.qp === 'ready' ? item.qp.mean : null,
      state: sq ? 'ready' : 'unsupported',
      score: sq ? sq.score : null,
      mos: sq ? sq.mos : null,
      streamingScore: sq ? sq.streamingScore : null,
      streamingMos: sq ? sq.streamingMos : null,
      temporalDrop: sq ? sq.temporalDrop : null,
      temporalPenalty: sq ? sq.temporalPenalty : null,
      pumping: sq ? sq.pumping : null,
      pumpingAreaRatio: sq ? sq.pumpingAreaRatio : null,
      degradedAreaRatio: sq ? sq.degradedAreaRatio : null,
      severeAreaRatio: sq ? sq.severeAreaRatio : null,
      factors: sq ? sq.factors : null,
      worstBlock: sq ? sq.worstBlock : q?.worstBlock ?? null,
      pumpingMap,
    });
  }
  const summary = acc.summarize();
  const worstFrames = frames
    .filter(f => f.state === 'ready' && f.streamingScore !== null)
    .sort((a, b) =>
      (a.streamingScore! - b.streamingScore!) ||
      ((b.pumping ?? 0) - (a.pumping ?? 0)) ||
      ((b.degradedAreaRatio ?? 0) - (a.degradedAreaRatio ?? 0)) ||
      a.sourcePtsUs - b.sourcePtsUs || a.au - b.au)
    .slice(0, 100)
    .map(stripInternalFrame);
  const first = ordered[0];
  return {
    schema: 'voidplayer-bitstream-quality-report',
    version: 2,
    algorithm: QUALITY_ALGORITHM,
    generatedAt: new Date().toISOString(),
    mediaId: meta.mediaId,
    mediaVersion: meta.mediaVersion,
    sourceVersion: meta.sourceVersion,
    buildId: meta.buildId,
    recipe: ANALYSIS_RECIPE,
    productSchema: PRODUCT_SCHEMA,
    indexIdentity: meta.indexIdentity,
    codec: first.codec,
    width: first.width,
    height: first.height,
    firstPtsUs: meta.firstPtsUs,
    durationUs: meta.durationUs,
    window: meta.window,
    coverage: {
      complete: ordered.length >= meta.totalPictures,
      analyzedPictures: ordered.length,
      totalPictures: meta.totalPictures,
      scoredPictures: summary.scoredPictures,
      unsupportedPictures: summary.unsupportedPictures,
    },
    summary,
    worstFrames,
    frames,
  };
}

function progressSnapshot(progress: StreamProgress | null): (StreamProgress & { percent: number }) | null {
  if (!progress) return null;
  const percent = progress.totalUs > 0
    ? Math.min(100, Math.max(0, Math.floor(progress.checkedUs / progress.totalUs * 100)))
    : progress.totalPictures ? Math.min(100, Math.floor(progress.pictures / progress.totalPictures * 100)) : 0;
  return { ...progress, percent };
}

function jobSnapshot(job: InternalQualityJob): QualityJobSnapshot {
  return {
    jobId: job.id,
    status: job.status,
    mediaId: job.mediaId,
    version: job.version,
    sourceVersion: job.sourceVersion,
    window: job.window,
    progress: progressSnapshot(job.progress),
    ...(job.error ? { error: job.error } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    startedAt: job.startedAt,
    ...(job.completedAt ? { completedAt: job.completedAt } : {}),
  };
}

export function validateQualityWindow(value: unknown): QualityWindow | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new AnalysisFailure('invalid-request', 'Invalid quality window');
  const w = value as QualityWindow;
  if (!Number.isSafeInteger(w.startUs) || !Number.isSafeInteger(w.endUs) || !Number.isSafeInteger(w.endUs - w.startUs) ||
      w.endUs <= w.startUs || (w.axis !== 'pts' && w.axis !== 'dts')) {
    throw new AnalysisFailure('invalid-request', 'Invalid quality window');
  }
  return { startUs: w.startUs, endUs: w.endUs, axis: w.axis };
}

export interface QualityQueryOptions {
  window?: QualityWindow | null;
  view?: 'summary' | 'frames';
  startUs?: number;
  endUs?: number;
  maxScore?: number;
  minDegradedArea?: number;
  minPumping?: number;
  sort?: 'pts' | 'score' | 'degradedArea' | 'pumping';
  offset?: number;
  limit?: number;
  worstLimit?: number;
}

export interface BlockQualityQueryOptions {
  au?: number;
  sourcePtsUs?: number;
  minSeverity?: QualitySeverity;
  minDegradation?: number;
  cause?: QualityCause;
  offset?: number;
  limit?: number;
}

/** Server-owned orchestration for streaming NR quality reports & block queries. */
export class QualityService {
  private readonly library: MediaLibraryIndex;
  private readonly scheduler: AnalysisScheduler;
  private jobsById = new Map<string, InternalQualityJob>();
  private jobsByKey = new Map<string, InternalQualityJob>();
  private closed = false;

  constructor(library: MediaLibraryIndex, scheduler: AnalysisScheduler) {
    this.library = library;
    this.scheduler = scheduler;
  }

  private linksFor(mediaId: string, version: string, jobId?: string) {
    const base = `/api/media/${mediaId}/bitstream-analysis`;
    return {
      capabilities: `${base}/capabilities?v=${version}`,
      quality: `${base}/quality?v=${version}`,
      frames: `${base}/quality?v=${version}&view=frames`,
      blocks: `${base}/quality/blocks?v=${version}`,
      ...(jobId ? { job: `/api/bitstream-analysis/quality-jobs/${jobId}` } : {}),
    };
  }

  private reserveJob() {
    if (this.jobsById.size < MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobsById) {
      if (job.status === 'queued' || job.status === 'running') continue;
      this.jobsById.delete(id);
      if (this.jobsByKey.get(job.reportId) === job) this.jobsByKey.delete(job.reportId);
      return;
    }
    throw new AnalysisFailure('resource-limit', 'Quality analysis queue is full');
  }

  private async readStoredReport(reportId: string, sourceVersion: string, buildId: string): Promise<QualityReportDocument | null> {
    const raw = await this.scheduler.store.getQualityReport<StoredQualityReport>(reportId);
    if (!raw) return null;
    if (raw.sourceVersion !== sourceVersion || raw.buildId !== buildId ||
        raw.recipe !== ANALYSIS_RECIPE || raw.productSchema !== PRODUCT_SCHEMA) {
      return null;
    }
    return inflateReport(raw);
  }

  private formatQueryResult(
    report: QualityReportDocument,
    mediaId: string,
    version: string,
    options: QualityQueryOptions,
    cacheHit: boolean,
    jobId?: string,
  ) {
    const links = this.linksFor(mediaId, version, jobId);
    const worstLimit = Math.max(0, Math.min(100, options.worstLimit ?? 10));
    const { frames: allFrames, worstFrames, ...meta } = report;
    if (options.view !== 'frames') {
      return {
        status: 'ready' as const,
        cacheHit,
        ...(jobId ? { jobId } : {}),
        report: { ...meta, worstFrames: worstFrames.slice(0, worstLimit) },
        links,
      };
    }
    let filtered = allFrames;
    if (options.startUs !== undefined) filtered = filtered.filter(f => f.normalizedPtsUs >= options.startUs!);
    if (options.endUs !== undefined) filtered = filtered.filter(f => f.normalizedPtsUs < options.endUs!);
    if (options.maxScore !== undefined) filtered = filtered.filter(f => f.streamingScore !== null && f.streamingScore <= options.maxScore!);
    if (options.minDegradedArea !== undefined) {
      filtered = filtered.filter(f => f.degradedAreaRatio !== null && f.degradedAreaRatio >= options.minDegradedArea!);
    }
    if (options.minPumping !== undefined) {
      filtered = filtered.filter(f => f.pumping !== null && f.pumping >= options.minPumping!);
    }
    if (options.sort === 'score') {
      filtered = [...filtered].sort((a, b) =>
        (a.streamingScore ?? Infinity) - (b.streamingScore ?? Infinity) || a.sourcePtsUs - b.sourcePtsUs || a.au - b.au);
    } else if (options.sort === 'degradedArea') {
      filtered = [...filtered].sort((a, b) =>
        (b.degradedAreaRatio ?? -1) - (a.degradedAreaRatio ?? -1) || a.sourcePtsUs - b.sourcePtsUs || a.au - b.au);
    } else if (options.sort === 'pumping') {
      filtered = [...filtered].sort((a, b) =>
        (b.pumping ?? -1) - (a.pumping ?? -1) || a.sourcePtsUs - b.sourcePtsUs || a.au - b.au);
    }
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(2000, options.limit ?? 200));
    const page = filtered.slice(offset, offset + limit).map(stripInternalFrame);
    const nextOffset = offset + page.length < filtered.length ? offset + page.length : null;
    return {
      status: 'ready' as const,
      cacheHit,
      ...(jobId ? { jobId } : {}),
      report: { ...meta, worstFrames: worstFrames.slice(0, worstLimit) },
      totalFrames: allFrames.length,
      filteredFrames: filtered.length,
      offset,
      limit,
      nextOffset,
      frames: page,
      links,
    };
  }

  /** Strictly read-only query of stored report or in-flight job status. Never starts work. */
  async query(mediaId: string, version: string, options: QualityQueryOptions = {}) {
    const filePath = await this.library.resolve(mediaId, version);
    if (!filePath) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
    const sourceVersion = `${mediaId}@${version}`;
    const buildId = await this.scheduler.buildIdentity();
    const detectedIdentity = await detectContainerIdentity(filePath);
    const reportId = qualityReportKey(sourceVersion, buildId, detectedIdentity ?? null, options.window ?? null);
    const active = this.jobsByKey.get(reportId);
    if (active && (active.status === 'queued' || active.status === 'running')) {
      return {
        status: active.status,
        cacheHit: false,
        jobId: active.id,
        job: jobSnapshot(active),
        report: null,
        links: this.linksFor(mediaId, version, active.id),
      };
    }
    const stored = await this.readStoredReport(reportId, sourceVersion, buildId);
    if (stored) {
      return this.formatQueryResult(stored, mediaId, version, options, true, active?.status === 'ready' ? active.id : undefined);
    }
    if (active && (active.status === 'failed' || active.status === 'cancelled')) {
      return {
        status: active.status,
        cacheHit: false,
        jobId: active.id,
        job: jobSnapshot(active),
        error: active.error,
        reason: active.reason,
        report: null,
        links: this.linksFor(mediaId, version, active.id),
      };
    }
    return {
      status: 'not-analyzed' as const,
      cacheHit: false,
      report: null,
      links: this.linksFor(mediaId, version),
    };
  }

  /** Explicit trigger for streaming NR quality analysis; deduplicates active jobs and reuses persisted reports. */
  async trigger(
    mediaId: string,
    version: string,
    options: { window?: QualityWindow | null; wait?: boolean; waitMs?: number; worstLimit?: number } = {},
    signal?: AbortSignal,
  ) {
    if (this.closed) throw new AnalysisFailure('cancelled', 'Analysis service closed');
    const filePath = await this.library.resolve(mediaId, version);
    if (!filePath) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
    const sourceVersion = `${mediaId}@${version}`;
    const buildId = await this.scheduler.buildIdentity();
    const detectedIdentity = await detectContainerIdentity(filePath);
    const window = options.window ?? null;
    const reportId = qualityReportKey(sourceVersion, buildId, detectedIdentity ?? null, window);

    const cached = await this.readStoredReport(reportId, sourceVersion, buildId);
    if (cached) {
      return {
        httpStatus: 200 as const,
        body: this.formatQueryResult(cached, mediaId, version, { worstLimit: options.worstLimit }, true),
      };
    }

    if (this.closed || signal?.aborted) throw new AnalysisFailure('cancelled', 'Analysis request closed');
    let job = this.jobsByKey.get(reportId);
    // A completed job is a receipt, not a second unbounded report cache.
    // A miss after eviction can only be rebuilt by an explicit trigger.
    if (!job || (job.status !== 'running' && job.status !== 'queued')) {
      this.reserveJob();
      const controller = new AbortController();
      const id = randomUUID();
      const next: InternalQualityJob = {
        id,
        reportId,
        buildId,
        mediaId,
        version,
        sourceVersion,
        window,
        status: 'queued',
        progress: null,
        startedAt: new Date().toISOString(),
        owner: `quality-job:${id}`,
        controller,
        done: Promise.resolve(),
      };
      next.done = this.runJob(next, filePath, buildId, detectedIdentity);
      this.jobsById.set(id, next);
      this.jobsByKey.set(reportId, next);
      job = next;
    }

    if (options.wait) {
      const waitMs = Math.max(100, Math.min(30000, options.waitMs ?? 15000));
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        signal?.addEventListener('abort', finish, { once: true });
        void job!.done.then(finish, finish);
      });
    }

    if (job.status === 'ready') {
      const report = await this.readStoredReport(reportId, sourceVersion, buildId);
      if (!report) throw new AnalysisFailure('resource-limit', 'Quality report no longer available');
      return {
        httpStatus: 200 as const,
        body: this.formatQueryResult(report, mediaId, version, { worstLimit: options.worstLimit }, false, job.id),
      };
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      const reason = job.reason ?? new AnalysisFailure('internal-error', job.error ?? 'Quality analysis failed').info;
      const httpStatus = reason.kind === 'limited' ? 429 : reason.code === 'source-changed' ? 409 : reason.code === 'internal-error' ? 500 : 400;
      return {
        httpStatus: httpStatus as 400 | 409 | 429 | 500,
        body: {
          status: job.status,
          jobId: job.id,
          error: job.error ?? reason.message,
          reason,
          links: this.linksFor(mediaId, version, job.id),
        },
      };
    }
    return {
      httpStatus: 202 as const,
      body: {
        status: job.status,
        cacheHit: false,
        jobId: job.id,
        job: jobSnapshot(job),
        links: this.linksFor(mediaId, version, job.id),
      },
    };
  }

  private async runJob(
    job: InternalQualityJob,
    filePath: string,
    buildId: string,
    detectedIdentity: MediaIndexIdentity | undefined,
  ) {
    let requestId: string | undefined;
    try {
      const input = await openFileInput(this.library, job.mediaId, job.version, filePath, detectedIdentity, job.controller.signal);
      if (!input) throw new AnalysisFailure('incomplete-reference-state', 'Media index unavailable');
      let firstPtsUs: number;
      let durationUs: number;
      let totalPackets: number;
      try {
        const timing = estimateTiming(input.packets);
        firstPtsUs = timing.firstPtsUs;
        durationUs = timing.durationUs;
        totalPackets = input.packets.length;
      } finally {
        await input.close();
      }
      job.controller.signal.throwIfAborted();

      const target: AnalysisStreamTarget = {
        mode: 'stream',
        product: 'summary',
        sourceVersion: job.sourceVersion,
        firstPtsUs,
        durationUs,
        ...(job.window ? { window: job.window } : {}),
        ...(detectedIdentity ? { indexIdentity: detectedIdentity } : {}),
      };
      const submitted = await this.scheduler.submit(job.mediaId, job.version, target, job.owner);
      requestId = submitted.requestId;
      job.requestId = requestId;
      job.status = submitted.state === 'running' ? 'running' : 'queued';

      const summaries = new Map<number, AnalysisSummary>();
      let cursor = 0;
      for (;;) {
        job.controller.signal.throwIfAborted();
        const status = await this.scheduler.streamStatus(requestId, job.owner, cursor, 'summary');
        if (!status) throw new AnalysisFailure('cancelled', 'Analysis lease expired');
        if (status.state === 'running') job.status = 'running';
        if (status.progress) job.progress = status.progress;

        let progressed = false;
        for (const chunk of status.chunks) {
          if (chunk.cachedGop) {
            for (const item of chunk.cachedGop) summaries.set(item.picture.au, item);
            cursor = chunk.cursor;
            progressed = true;
          } else if (chunk.summaryBatch) {
            for (const item of chunk.summaryBatch) summaries.set(item.picture.au, item);
            cursor = chunk.cursor;
            progressed = true;
          } else {
            const output = await this.scheduler.store.getOutput(chunk.id, chunk.au);
            if (!output || !isSummary(output)) throw new Error('Quality stream member unavailable');
            summaries.set(output.picture.au, output);
            cursor = chunk.cursor;
            progressed = true;
          }
        }

        if (status.state === 'complete' && cursor === status.published) break;
        if (['error', 'cancelled', 'limited', 'unsupported'].includes(status.state)) {
          if (cursor < status.published && status.chunks.length) continue;
          throw new AnalysisFailure(
            status.reason?.code ?? 'internal-error',
            status.error ?? status.reason?.message ?? 'Bitstream analysis failed',
          );
        }
        if (!progressed) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => { clearTimeout(timer); reject(job.controller.signal.reason); };
            const timer = setTimeout(() => { job.controller.signal.removeEventListener('abort', onAbort); resolve(); }, 30);
            job.controller.signal.addEventListener('abort', onAbort, { once: true });
          });
        }
      }

      if (!summaries.size) throw new AnalysisFailure('incomplete-reference-state', 'No pictures produced for quality report');
      const report = buildQualityReport([...summaries.values()], {
        mediaId: job.mediaId,
        mediaVersion: job.version,
        sourceVersion: job.sourceVersion,
        buildId,
        indexIdentity: analysisIndexIdentity(detectedIdentity ?? null),
        firstPtsUs,
        durationUs,
        totalPictures: job.progress?.totalPictures ?? totalPackets,
        window: job.window,
      });
      await this.scheduler.store.putQualityReport(job.reportId, deflateReport(report));
      job.status = 'ready';
      job.completedAt = new Date().toISOString();
    } catch (error) {
      const aborted = job.controller.signal.aborted;
      const reason = failureInfo(aborted ? job.controller.signal.reason ?? new AnalysisFailure('cancelled', 'Quality job cancelled') : error);
      job.reason = reason;
      job.error = error instanceof Error ? error.message : String(error);
      job.status = aborted || reason.kind === 'cancelled' ? 'cancelled' : 'failed';
      job.completedAt = new Date().toISOString();
    } finally {
      if (requestId) this.scheduler.release(requestId, job.owner);
      job.requestId = undefined;
    }
  }

  async getJob(jobId: string) {
    const job = this.jobsById.get(jobId);
    if (!job) return null;
    const base = jobSnapshot(job);
    const links = this.linksFor(job.mediaId, job.version, job.id);
    if (job.status === 'ready') {
      const report = await this.readStoredReport(job.reportId, job.sourceVersion, job.buildId);
      if (!report) return null;
      const { frames: _frames, worstFrames, ...meta } = report;
      return { ...base, report: { ...meta, worstFrames: worstFrames.slice(0, 10) }, links };
    }
    return { ...base, links };
  }

  cancelJob(jobId: string): boolean {
    const job = this.jobsById.get(jobId);
    if (!job) return false;
    if (job.status === 'queued' || job.status === 'running') {
      job.controller.abort(new AnalysisFailure('cancelled', 'Quality job cancelled'));
      if (job.requestId) this.scheduler.release(job.requestId, job.owner);
    }
    return true;
  }

  async cancelForMedia(mediaId: string, version: string, window: QualityWindow | null = null): Promise<boolean> {
    const filePath = await this.library.resolve(mediaId, version);
    if (!filePath) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
    const sourceVersion = `${mediaId}@${version}`;
    const buildId = await this.scheduler.buildIdentity();
    const detectedIdentity = await detectContainerIdentity(filePath);
    const reportId = qualityReportKey(sourceVersion, buildId, detectedIdentity ?? null, window);
    const job = this.jobsByKey.get(reportId);
    return job ? this.cancelJob(job.id) : false;
  }

  private async resolvePictureTarget(
    mediaId: string,
    version: string,
    filePath: string,
    indexIdentity: MediaIndexIdentity | undefined,
    options: Pick<BlockQualityQueryOptions, 'au' | 'sourcePtsUs'>,
    signal: AbortSignal,
    readOnly = false,
  ): Promise<{ picture: SourcePictureKey; sourcePtsUs: number; normalizedMediaUs: number } | null> {
    const input = await openFileInput(this.library, mediaId, version, filePath, indexIdentity, signal, readOnly);
    if (!input) return null;
    try {
      const { firstPtsUs } = estimateTiming(input.packets);
      let packet: (typeof input.packets)[number] | undefined;
      if (options.au !== undefined) {
        packet = input.packets[options.au];
      } else if (options.sourcePtsUs !== undefined) {
        packet = input.packets.find(p => p.pts === options.sourcePtsUs);
      } else {
        throw new AnalysisFailure('invalid-request', 'Specify au or sourcePtsUs to inspect block quality');
      }
      if (!packet) throw new AnalysisFailure('ambiguous-picture-identity', 'Requested picture does not exist in media');
      return {
        picture: input.picture(packet, `${mediaId}@${version}`),
        sourcePtsUs: packet.pts,
        normalizedMediaUs: Math.max(0, packet.pts - firstPtsUs),
      };
    } finally {
      await input.close();
    }
  }

  private async storedTemporalHint(
    sourceVersion: string,
    buildId: string,
    indexIdentity: MediaIndexIdentity | undefined,
    au: number,
  ): Promise<BlockTemporalHint | null> {
    const reportId = qualityReportKey(sourceVersion, buildId, indexIdentity ?? null, null);
    const report = await this.readStoredReport(reportId, sourceVersion, buildId);
    const frame = report?.frames.find(f => f.au === au);
    if (!frame || frame.state !== 'ready' || frame.streamingScore === null || frame.streamingMos === null) return null;
    const map = frame.pumpingMap;
    return {
      cols: map?.cols ?? 0,
      rows: map?.rows ?? 0,
      tilePumping: map ? decodePumpingMap(map) : new Uint8Array(0),
      pumping: frame.pumping ?? 0,
      pumpingAreaRatio: frame.pumpingAreaRatio ?? 0,
      temporalDrop: frame.temporalDrop ?? 0,
      temporalPenalty: frame.temporalPenalty ?? 0,
      streamingScore: frame.streamingScore,
      streamingMos: frame.streamingMos,
    };
  }

  private formatBlockResult(
    product: AnalysisBlocks,
    mediaId: string,
    version: string,
    options: BlockQualityQueryOptions,
    cacheHit: boolean,
    temporal: BlockTemporalHint | null = null,
  ) {
    const view = new OwnedBlocks(product).view();
    const queried = queryDegradedBlocks(view, {
      minSeverity: options.minSeverity,
      minDegradation: options.minDegradation,
      cause: options.cause,
      offset: options.offset,
      limit: options.limit,
      temporal,
    });
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(2000, options.limit ?? 200));
    const nextOffset = offset + queried.blocks.length < queried.filteredBlocks ? offset + queried.blocks.length : null;
    return {
      status: 'ready' as const,
      cacheHit,
      algorithm: QUALITY_ALGORITHM,
      frame: {
        picture: view.picture,
        codec: view.codec,
        width: view.width,
        height: view.height,
        sourcePtsUs: view.sourcePtsUs,
        qp: view.qp,
        frameType: view.references?.state === 'ready' ? view.references.frameType : null,
      },
      quality: queried.summary,
      temporal: temporal ? {
        pumping: temporal.pumping,
        pumpingAreaRatio: temporal.pumpingAreaRatio,
        temporalDrop: temporal.temporalDrop,
        temporalPenalty: temporal.temporalPenalty,
        streamingScore: temporal.streamingScore,
        streamingMos: temporal.streamingMos,
      } : null,
      tiers: queried.tiers,
      pumpingBlocks: queried.pumpingBlocks,
      totalBlocks: queried.totalBlocks,
      filteredBlocks: queried.filteredBlocks,
      offset,
      limit,
      nextOffset,
      blocks: queried.blocks as BlockQualityDetail[],
      links: this.linksFor(mediaId, version),
    };
  }

  /** Strictly read-only inspection of cached exact blocks for a frame. Never starts decode. */
  async queryBlocks(mediaId: string, version: string, options: BlockQualityQueryOptions, signal?: AbortSignal) {
    if (options.au === undefined && options.sourcePtsUs === undefined) {
      throw new AnalysisFailure('invalid-request', 'Specify au or sourcePtsUs to inspect block quality');
    }
    const filePath = await this.library.resolve(mediaId, version);
    if (!filePath) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
    const buildId = await this.scheduler.buildIdentity();
    const detectedIdentity = await detectContainerIdentity(filePath);
    const resolved = await this.resolvePictureTarget(mediaId, version, filePath, detectedIdentity, options, signal ?? new AbortController().signal, true);
    if (!resolved) {
      return {
        status: 'not-analyzed' as const,
        cacheHit: false,
        picture: null,
        sourcePtsUs: options.sourcePtsUs ?? null,
        links: this.linksFor(mediaId, version),
      };
    }
    const chunkId = createHash('sha256')
      .update(productKey(resolved.picture, buildId, detectedIdentity ?? null, 'blocks'))
      .digest('hex');
    const cached = await this.scheduler.store.getOutput(chunkId, resolved.picture.au);
    if (!cached || !isProduct(cached) || cached.product !== 'blocks' || cached.buildId !== buildId) {
      return {
        status: 'not-analyzed' as const,
        cacheHit: false,
        picture: resolved.picture,
        sourcePtsUs: resolved.sourcePtsUs,
        links: this.linksFor(mediaId, version),
      };
    }
    const temporal = await this.storedTemporalHint(`${mediaId}@${version}`, buildId, detectedIdentity, resolved.picture.au);
    return this.formatBlockResult(cached, mediaId, version, options, true, temporal);
  }

  /** Compute (or reuse cached) exact per-block quality degradation details for a specific frame. */
  async computeBlocks(mediaId: string, version: string, options: BlockQualityQueryOptions, signal?: AbortSignal) {
    if (this.closed) throw new AnalysisFailure('cancelled', 'Analysis service closed');
    const filePath = await this.library.resolve(mediaId, version);
    if (!filePath) throw new AnalysisFailure('source-changed', 'Analysis media version changed');
    const buildId = await this.scheduler.buildIdentity();
    const detectedIdentity = await detectContainerIdentity(filePath);
    const abort = signal ?? new AbortController().signal;
    const resolved = await this.resolvePictureTarget(mediaId, version, filePath, detectedIdentity, options, abort, false);
    if (!resolved) throw new AnalysisFailure('incomplete-reference-state', 'Media index unavailable');
    const owner = `quality-blocks:${randomUUID()}`;
    const submitted = await this.scheduler.submit(mediaId, version, {
      product: 'blocks',
      sourceVersion: `${mediaId}@${version}`,
      sourcePtsUs: resolved.sourcePtsUs,
      normalizedMediaUs: resolved.normalizedMediaUs,
      picture: resolved.picture,
      ...(detectedIdentity ? { indexIdentity: detectedIdentity } : {}),
    }, owner);
    try {
      const deadline = Date.now() + 30000;
      for (;;) {
        abort.throwIfAborted();
        const status = this.scheduler.status(submitted.requestId, owner);
        if (!status) throw new AnalysisFailure('cancelled', 'Analysis lease expired');
        if (status.state === 'complete') {
          const chunkId = createHash('sha256')
            .update(productKey(resolved.picture, buildId, detectedIdentity ?? null, 'blocks'))
            .digest('hex');
          const output = await this.scheduler.store.getOutput(chunkId, resolved.picture.au);
          if (!output || !isProduct(output) || output.product !== 'blocks') {
            throw new Error('Completed block product unavailable');
          }
          const temporal = await this.storedTemporalHint(`${mediaId}@${version}`, buildId, detectedIdentity, resolved.picture.au);
          return this.formatBlockResult(output, mediaId, version, options, submitted.cacheHit, temporal);
        }
        if (['error', 'cancelled', 'limited', 'unsupported'].includes(status.state)) {
          throw new AnalysisFailure(
            status.reason?.code ?? 'internal-error',
            status.error ?? status.reason?.message ?? 'Block quality analysis failed',
          );
        }
        if (Date.now() > deadline) throw new AnalysisFailure('resource-limit', 'Block quality request timed out');
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => { clearTimeout(timer); reject(abort.reason); };
          const timer = setTimeout(() => { abort.removeEventListener('abort', onAbort); resolve(); }, 25);
          abort.addEventListener('abort', onAbort, { once: true });
        });
      }
    } finally {
      this.scheduler.release(submitted.requestId, owner);
    }
  }

  async close() {
    this.closed = true;
    const pending: Promise<void>[] = [];
    for (const job of this.jobsById.values()) {
      if (job.status === 'queued' || job.status === 'running') {
        job.controller.abort(new AnalysisFailure('cancelled', 'Analysis service closed'));
        if (job.requestId) this.scheduler.release(job.requestId, job.owner);
      }
      pending.push(job.done.catch(() => {}));
    }
    await Promise.all(pending);
  }
}
