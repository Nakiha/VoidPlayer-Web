import { decodeBase64, encodeBase64, isBase64 } from '../../utils/base64.ts';
import { validFfmpegRecovery } from './index-integrity.ts';
import type { FfmpegIndexRecovery } from './index-integrity.ts';
export const FFMPEG_INDEX_SCHEMA = 3;
export const FFMPEG_INDEX_KIND = 'ffmpeg-container';
export const FFMPEG_INDEX_RECORD_BYTES = 48;
export const FFMPEG_INDEX_RECORD_LIMIT = 2_000_000;
// Base64 for two million 48-byte records is about 128 MiB.
export const FFMPEG_INDEX_BYTES = 160 * 1024 * 1024;

// Presentation order can differ from packet order. Allocate only the touched
// 8192-packet pages, including when validating a small batch near the tail.
const PAGE_SHIFT = 13, PAGE_BYTES = 1 << (PAGE_SHIFT - 3);
export class FfmpegOrdinals {
  private pages: Uint8Array[] = [];
  private highest = -1;
  private count = 0;
  get size() { return this.count; }
  // Every admitted value is unique and nonnegative, so the range is complete
  // exactly when it has as many members as the interval [0, highest].
  get contiguous() { return this.highest + 1 === this.count; }
  has(value: number) {
    return ((this.pages[value >>> PAGE_SHIFT]?.[(value >>> 3) & (PAGE_BYTES - 1)] ?? 0) & (1 << (value & 7))) !== 0;
  }
  add(value: number) {
    if (!Number.isInteger(value) || value < 0 || value >= FFMPEG_INDEX_RECORD_LIMIT) return false;
    const index = value >>> PAGE_SHIFT;
    const page = this.pages[index] ??= new Uint8Array(Math.min(PAGE_BYTES, Math.ceil(FFMPEG_INDEX_RECORD_LIMIT / 8) - index * PAGE_BYTES));
    const byte = (value >>> 3) & (PAGE_BYTES - 1), mask = 1 << (value & 7);
    if (page[byte] & mask) return false;
    page[byte] |= mask;
    this.highest = Math.max(this.highest, value);
    this.count++;
    return true;
  }
  clear() {
    this.pages.length = 0;
    this.highest = -1;
    this.count = 0;
  }
}

export interface FfmpegIndexDocument extends FfmpegIndexRecovery {
  analysisConfiguration?: {framing: 'annexb'; source: 'in-band-nal'; data: string};

  schema: number;
  kind: string;
  size: number;
  codec: string;
  timeBaseNum: number;
  timeBaseDen: number;
  width: number;
  height: number;
  recordBytes: number;
  streamIndex: number;
  indexerBuild: string;
  firstPts?: string;
  originVerified?: boolean;
  count: number;
  records: string;
}
export interface FfmpegIndexMetadata extends FfmpegIndexRecovery {
  analysisConfiguration?: {framing: 'annexb'; source: 'in-band-nal'; data: string};

  size: number;
  codec: string;
  timeBaseNum: number;
  timeBaseDen: number;
  width: number;
  height: number;
  streamIndex: number;
  indexerBuild: string;
  firstPts?: string;
  originVerified?: boolean;
}
export interface ParsedFfmpegIndex {
  document: FfmpegIndexDocument;
  records: Uint8Array;
}

export function serializeFfmpegIndex(metadata: FfmpegIndexMetadata, records: Uint8Array): FfmpegIndexDocument {
  if (records.byteLength === 0 || records.byteLength % FFMPEG_INDEX_RECORD_BYTES !== 0) throw new Error('FFmpeg 索引记录长度无效。');
  const count = records.byteLength / FFMPEG_INDEX_RECORD_BYTES;
  const encoded = encodeBase64(records);
  if (count > FFMPEG_INDEX_RECORD_LIMIT || encoded.length > FFMPEG_INDEX_BYTES) throw new Error('FFmpeg 索引超过缓存上限。');
  return {
    schema: FFMPEG_INDEX_SCHEMA, kind: FFMPEG_INDEX_KIND, ...metadata,
    recordBytes: FFMPEG_INDEX_RECORD_BYTES, count, records: encoded,
  };
}

export function parseFfmpegIndex(value: unknown, size: number, expected?: Partial<FfmpegIndexMetadata>): ParsedFfmpegIndex | null {
  const doc = value as FfmpegIndexDocument | null;
  if (!doc || !validFfmpegRecovery(doc, size) || doc.schema !== FFMPEG_INDEX_SCHEMA || doc.kind !== FFMPEG_INDEX_KIND || doc.size !== size
    || typeof doc.codec !== 'string' || !/^[a-z0-9_+-]{1,64}$/i.test(doc.codec)
    || !Number.isSafeInteger(doc.timeBaseNum) || doc.timeBaseNum <= 0 || doc.timeBaseNum > 1_000_000_000
    || !Number.isSafeInteger(doc.timeBaseDen) || doc.timeBaseDen <= 0 || doc.timeBaseDen > 1_000_000_000
    || !Number.isSafeInteger(doc.width) || doc.width <= 0 || doc.width > 16384
    || !Number.isSafeInteger(doc.height) || doc.height <= 0 || doc.height > 16384
    || !Number.isSafeInteger(doc.streamIndex) || doc.streamIndex < 0 || doc.streamIndex > 64
    || typeof doc.indexerBuild !== 'string' || !/^[a-f0-9]{40}$/.test(doc.indexerBuild)
    || (doc.firstPts !== undefined && (typeof doc.firstPts !== 'string' || !/^-?\d+$/.test(doc.firstPts)))
    || (doc.originVerified !== undefined && typeof doc.originVerified !== 'boolean')
    || doc.recordBytes !== FFMPEG_INDEX_RECORD_BYTES
    || !Number.isSafeInteger(doc.count) || doc.count <= 0 || doc.count > FFMPEG_INDEX_RECORD_LIMIT
    || typeof doc.records !== 'string' || doc.records.length > FFMPEG_INDEX_BYTES
    || doc.records.length !== doc.count * FFMPEG_INDEX_RECORD_BYTES / 3 * 4) return null;
  const config=doc.analysisConfiguration;
  if(config && (config.framing!=='annexb' || config.source!=='in-band-nal' || typeof config.data!=='string' || config.data.length<4 || config.data.length>10936 ||
    !isBase64(config.data))) return null;
  for (const key of ['codec', 'timeBaseNum', 'timeBaseDen', 'width', 'height', 'streamIndex', 'indexerBuild'] as const) {
    if (expected?.[key] !== undefined && expected[key] !== doc[key]) return null;
  }
  const records = decodeBase64(doc.records, doc.count * FFMPEG_INDEX_RECORD_BYTES);
  if (!records) return null;
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  let previous: bigint | undefined;
  let unknownPts = false;
  const ordinals = new FfmpegOrdinals();
  const noTimestamp = -9223372036854775808n;
  for (let i = 0; i < doc.count; i++) {
    const offset = i * FFMPEG_INDEX_RECORD_BYTES;
    const pts = view.getBigInt64(offset, true);
    const dts = view.getBigInt64(offset + 8, true);
    const pos = view.getBigInt64(offset + 24, true);
    const packetSize = view.getInt32(offset + 32, true);
    const flags = view.getUint32(offset + 36, true);
    if (doc.indexIntegrity === 'prefix' && (pts === noTimestamp || dts === noTimestamp || dts > BigInt(doc.indexEndDts!))) return null;
    const key = (flags & 1) !== 0;
    const seekAnchor = (flags & 2) !== 0;
    if (packetSize < 0 || pos < -1n || (flags & ~3) !== 0
      || view.getUint32(offset + 44, true) !== 0 || !ordinals.add(view.getUint32(offset + 40, true))
      || (seekAnchor && (!key || pos < 0n || pts === noTimestamp || dts === noTimestamp))
      || (pts !== noTimestamp && (unknownPts || (previous !== undefined && pts < previous)))) return null;
    if (pts === noTimestamp) unknownPts = true; else previous = pts;
  }
  return { document: doc, records };
}

/** Signed timestamp sentinel is kept out of arithmetic and playback views. */
export const FFMPEG_NO_TIMESTAMP = -9223372036854775808n;
export function ffmpegTicksToUs(ticks: bigint, num: number, den: number): number {
  const numerator = ticks * BigInt(num) * 1_000_000n, divisor = BigInt(den);
  let rounded = numerator / divisor;
  const remainder = numerator % divisor;
  if (remainder * 2n >= divisor) rounded++;
  else if (remainder * 2n < -divisor) rounded--;
  const value = Number(rounded);
  if (!Number.isSafeInteger(value)) throw new Error('FFmpeg 时间戳超出安全范围。');
  return value;
}
/** The frontier ignores untimed records at the tail of the shared packet index. */
export function lastFfmpegPts(records: Uint8Array, previous: bigint = FFMPEG_NO_TIMESTAMP): bigint {
  if (records.byteLength % FFMPEG_INDEX_RECORD_BYTES) throw new Error('FFmpeg 索引记录长度无效。');
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  for (let offset = records.byteLength - FFMPEG_INDEX_RECORD_BYTES; offset >= 0; offset -= FFMPEG_INDEX_RECORD_BYTES) {
    const pts = view.getBigInt64(offset, true);
    if (pts !== FFMPEG_NO_TIMESTAMP) return pts;
  }
  return previous;
}
