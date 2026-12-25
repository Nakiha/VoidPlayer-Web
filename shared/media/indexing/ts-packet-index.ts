import { MEDIABUNNY_VERSION } from '../mediabunny-version.ts';

/** Versioned JS TS metadata shape; complete-source verification belongs to TsPacketSource. */
export const TS_STARTUP_BYTES = 1024 * 1024;
export const JS_TS_INDEX_BYTES = 64 * 1024 * 1024;
export const TS_PACKET_BUILD = `mediabunny-${MEDIABUNNY_VERSION}-ts-packets-v6` as const;
export interface TsPacketRecord {
  au: number;
  transportEnd?:number;
  /** Opaque Mediabunny locator. Never used as a payload byte offset. */
  locator: number;
  configuration: 0;
  /** Validated physical PES header position; never a compressed payload range. */
  pesOffset: number | null;
  timestamp: number;
  ptsUs: number;
  durationUs: number;
  size: number;
  key: boolean;
  timing: { pts: number | null; dts: number | null; timebase: [1, 90000]; origin: 'pes' | 'derived' };
}
export interface TsPacketIndex {
  schema: 2;
  /** Playback packets are usable even when exact coding-picture mapping is unverified. */
  exactPictureMapping?: false;
  /** Physical source alignment of bounded late-PSI broadcast recovery. */
  transportOffset?: number;
  recovery?: 'hevc-late-psi';
  /** Source parsing is terminal; damage is separate from enumeration state. */
  indexIntegrity?:'prefix';
  indexTruncatedAt?:number;
  transportLimit?:number;
  completeness: { state: 'complete'; packets: number };
  kind: 'js-ts-packets';
  build: typeof TS_PACKET_BUILD;
  sourceVersion: string;
  size: number;
  streamKey: 'video:0';
  pid: number;
  codec: 'h264' | 'hevc' | 'mpeg2video';
  configuration: number[];
  packets: TsPacketRecord[];
}
/** Include the demux build and selected PID in exact picture/cache identity. */
export function tsPictureStream(index: TsPacketIndex) { return `${index.streamKey}:${index.pid}@${index.build}`; }

/** Old FFmpeg indexes and mismatched JS builds rebuild with JS; never load an old demuxer. */
export function parseTsPacketIndex(value: unknown, sourceVersion: string, size: number): TsPacketIndex | undefined {
  if (!value || typeof value !== 'object') return;
  const doc = value as Partial<TsPacketIndex>;
  if (doc.schema !== 2 || doc.kind !== 'js-ts-packets' || doc.build !== TS_PACKET_BUILD || doc.sourceVersion !== sourceVersion || doc.size !== size
    || doc.streamKey !== 'video:0' || !['h264','hevc','mpeg2video'].includes(doc.codec ?? '') || !Number.isSafeInteger(doc.pid) || doc.pid! < 1 || doc.pid! > 8190
    || !Array.isArray(doc.configuration) || !doc.configuration.length || doc.configuration.length > 4096 || !doc.configuration.every(n=>Number.isInteger(n)&&n>=0&&n<=255)
    || !Array.isArray(doc.packets) || !doc.packets.length || doc.packets.length > 250000) return;
  if (doc.completeness?.state !== 'complete' || doc.completeness.packets !== doc.packets.length) return;
  const alignment=doc.transportOffset??0;
  if(!Number.isSafeInteger(alignment)||alignment<0||alignment>=188||alignment&&doc.exactPictureMapping!==false)return;
  if(doc.recovery!==undefined&&(doc.recovery!=='hevc-late-psi'||doc.codec!=='hevc'||doc.exactPictureMapping!==false||doc.transportOffset===undefined))return;
  if(doc.transportOffset!==undefined&&doc.recovery===undefined)return;
  if(doc.indexIntegrity!==undefined&&(doc.indexIntegrity!=='prefix'||!Number.isSafeInteger(doc.indexTruncatedAt)||doc.indexTruncatedAt!<188||doc.indexTruncatedAt!>=size||!Number.isSafeInteger(doc.transportLimit)||doc.transportLimit!==doc.indexTruncatedAt||(doc.transportLimit!-alignment)%188))return;
  if(doc.indexIntegrity===undefined&&(doc.indexTruncatedAt!==undefined||doc.transportLimit!==undefined))return;
  if(doc.exactPictureMapping!==undefined&&doc.exactPictureMapping!==false)return;
  if (!validPackets(doc.packets, doc.codec!, size, 0, alignment, doc.transportLimit)) return;
  return doc as TsPacketIndex;
}

function validPackets(packets: TsPacketRecord[], codec: TsPacketIndex['codec'], size: number, first: number, alignment = 0, limit?: number) {
  const times = new Set<number>();
  for (let au = 0; au < packets.length; au++) {
    const p = packets[au];
    if (!p || p.au !== first + au || p.configuration !== 0 || !Number.isSafeInteger(p.locator) || p.locator < 0 || p.locator >= size
      || au > 0 && p.locator <= packets[au - 1].locator || !Number.isFinite(p.timestamp) || !Number.isSafeInteger(p.ptsUs) || Math.round(p.timestamp*1e6)!==p.ptsUs
      || !Number.isSafeInteger(p.durationUs) || p.durationUs < 0 || !Number.isSafeInteger(p.size) || p.size <= 0 || p.size > 32*1024*1024 || typeof p.key !== 'boolean'
      || times.has(p.ptsUs) || !p.timing || p.timing.timebase?.[0] !== 1 || p.timing.timebase?.[1] !== 90000) return false;
    if(p.transportEnd!==undefined&&(!Number.isSafeInteger(p.transportEnd)||p.transportEnd<=p.locator||p.transportEnd>size||(p.transportEnd-alignment)%188))return false;
    if(codec==='mpeg2video'&&(!Number.isSafeInteger(p.transportEnd)||p.transportEnd!<=p.locator||p.transportEnd!>size||(p.transportEnd!-alignment)%188||p.pesOffset!==p.locator))return false;
    if(limit!==undefined&&(p.pesOffset===null||p.pesOffset>=limit))return false;
    times.add(p.ptsUs);
    for (const clock of [p.timing.pts,p.timing.dts]) if(clock!==null&&(!Number.isSafeInteger(clock)||clock<0||clock>=2**33))return false;
    if(p.pesOffset!==null&&(!Number.isSafeInteger(p.pesOffset)||p.pesOffset<0||(p.pesOffset-alignment)%188||p.pesOffset+188>size))return false;
    if(p.timing.pts!==null&&p.timing.dts!==null&&Math.abs(p.timing.pts-p.timing.dts)>2**32)return false;
    if(p.timing.origin==='pes') {if(p.timing.pts===null||p.pesOffset===null||Math.round(p.timing.pts*1e6/90000)!==p.ptsUs)return false;}
    else if(p.timing.origin!=='derived'||p.timing.pts!==null||p.timing.dts!==null)return false;
  }
  return true;
}

export type TsPlaybackPrefix = Pick<TsPacketIndex, 'codec' | 'pid' | 'configuration' | 'packets'> & { nextPtsUs: number };
export type TsPlaybackBatch = TsPlaybackPrefix & Pick<TsPacketIndex, 'sourceVersion' | 'build'>;
// Keep each optional progress event inside the NDJSON transport's line limit.
export const TS_PLAYBACK_BATCH_PACKETS = 256;

/** A long GOP can exceed one NDJSON event. Split it only where every
 * remaining PTS follows the whole chunk, including reordered pictures. */
export function* tsPlaybackBatches(prefix: TsPlaybackPrefix, first: number, sourceVersion: string): Generator<TsPlaybackBatch> {
  const { packets, nextPtsUs, codec, configuration, pid } = prefix;
  const count = packets.length - first;
  const minimum = new Float64Array(count + 1);
  minimum[count] = nextPtsUs;
  for (let i = count - 1; i >= 0; i--) minimum[i] = Math.min(packets[first + i].ptsUs, minimum[i + 1]);
  for (let start = 0; start < count;) {
    let high = -Infinity, end = start;
    for (let i = start; i < Math.min(count, start + TS_PLAYBACK_BATCH_PACKETS); i++) {
      high = Math.max(high, packets[first + i].ptsUs);
      if (high < minimum[i + 1]) end = i + 1;
    }
    if (end === start) return;
    yield { codec, configuration, pid, sourceVersion, build: TS_PACKET_BUILD,
      packets: packets.slice(first + start, first + end), nextPtsUs: minimum[end] };
    start = end;
  }
}

/** A contiguous, source-bound playback hint. It never carries a completeness
 * proof, and is superseded only by the separately verified final document. */
export function parseTsPlaybackBatch(value: unknown, version: string, size: number, previous?: TsPlaybackPrefix): TsPlaybackBatch | undefined {
  if (!value || typeof value !== 'object') return;
  const batch = value as TsPlaybackBatch, { codec, pid, configuration, packets, nextPtsUs } = batch;
  const start = previous?.packets.length ?? 0;
  if (batch.sourceVersion !== version || batch.build !== TS_PACKET_BUILD || !['h264', 'hevc', 'mpeg2video'].includes(codec)
    || !Number.isSafeInteger(pid) || pid < 1 || pid > 8190 || !Number.isSafeInteger(nextPtsUs)
    || !Array.isArray(configuration) || !configuration.length || configuration.length > 4096
    || !configuration.every(b => Number.isInteger(b) && b >= 0 && b <= 255)
    || !Array.isArray(packets) || !packets.length || packets.length > TS_PLAYBACK_BATCH_PACKETS || start + packets.length > 250000
    || !validPackets(packets, codec, size, start) || packets.some(p => p.ptsUs >= nextPtsUs)) return;
  if (previous) {
    if (codec !== previous.codec || pid !== previous.pid || configuration.length !== previous.configuration.length
      || configuration.some((b, i) => b !== previous.configuration[i]) || packets[0].locator <= previous.packets.at(-1)!.locator
      || packets.some(p => p.ptsUs < previous.nextPtsUs)) return;
  } else if (!packets[0].key) return;
  return batch;
}
