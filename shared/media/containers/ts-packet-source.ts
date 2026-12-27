import { abortableWait } from '../io/media-abort.ts';
import { CustomSource, EncodedPacketSink, Input, MPEG_TS, ReadableStreamSource } from 'mediabunny';
import type { EncodedPacket } from 'mediabunny';
import { staticTsPsi, TsCombinationNotMigrated } from './ts-static-psi.ts';
import { TsTransportScan, TsVideoTransport, withTsHead, type PesClock } from './ts-transport.ts';
export { readTsPesClocks } from './ts-transport.ts';
export { TsCombinationNotMigrated } from './ts-static-psi.ts';
import { MediaOpenError } from '../io/media-errors.ts';
import { inspectPacketPicture } from '../codecs/packet-picture.ts';
import { isAnnexB, nalRanges } from '../codecs/nal-framing.ts';
import { parseAvcSps } from '../codecs/avc-geometry.ts';
import {sealJsIndex,isSealedJsIndex} from '../indexing/js-index-proof.ts';
import {HevcPictureOrder,UnsupportedHevcPictureStructure} from '../codecs/hevc-timeline.ts';
import {hevcFieldPictures} from '../codecs/hevc-geometry.ts';

import { TS_PACKET_BUILD, parseTsPacketIndex } from '../indexing/ts-packet-index.ts';
import type { TsPacketIndex, TsPacketRecord, TsPlaybackPrefix } from '../indexing/ts-packet-index.ts';
export { TS_PACKET_BUILD, parseTsPacketIndex, tsPictureStream } from '../indexing/ts-packet-index.ts';
export type { TsPacketIndex, TsPacketRecord, TsPlaybackPrefix } from '../indexing/ts-packet-index.ts';

export interface TsPacketReader {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** If present, observe the exact same versioned block cache as read(). */
  peek?(offset: number, length: number): Uint8Array | undefined;
  close(): void;
}
// A document's own flags/checksum cannot prove AU completeness. Only this
// module's complete source enumeration can mint a reusable metadata proof.
// Weak references retain no index storage and the registry is bounded.
const sealedIndexes = new WeakSet<TsPacketIndex>();
const verifiedIndexes: WeakRef<TsPacketIndex>[] = [];
function sealCompleteIndex(index: TsPacketIndex): TsPacketIndex {
  for (const packet of index.packets) { Object.freeze(packet.timing.timebase); Object.freeze(packet.timing); Object.freeze(packet); }
  Object.freeze(index.configuration); Object.freeze(index.packets); Object.freeze(index.completeness); Object.freeze(index);
  sealedIndexes.add(index);
  verifiedIndexes.push(new WeakRef(index));
  if (verifiedIndexes.length > 32) verifiedIndexes.shift();
  return sealJsIndex(index);
}
/** Exact metadata equality to a still-live, immutable complete scan. Serialized
 * documents alone (including self-reported completeness) are untrusted. */
export function isVerifiedCompleteTsIndex(index: TsPacketIndex): boolean {
  if (index.schema !== 2 || index.kind !== 'js-ts-packets' || !['h264','hevc','mpeg2video'].includes(index.codec) || index.streamKey !== 'video:0'
    || index.completeness?.state !== 'complete' || index.completeness.packets !== index.packets.length) return false;
  if (sealedIndexes.has(index)||isSealedJsIndex(index)) return true;
  return verifiedIndexes.some(reference => {
    const known = reference.deref();
    if (known === index) return true;
    if (!known || known.sourceVersion !== index.sourceVersion || known.size !== index.size || known.pid !== index.pid || known.codec !== index.codec || known.exactPictureMapping !== index.exactPictureMapping || known.recovery !== index.recovery || known.transportOffset !== index.transportOffset || known.transportLimit !== index.transportLimit || known.indexIntegrity !== index.indexIntegrity
      || known.build !== index.build || known.schema !== index.schema || known.packets.length !== index.packets.length
      || known.configuration.length !== index.configuration.length || known.configuration.some((v,i)=>v!==index.configuration[i])) return false;
    return known.packets.every((p,i)=>{
      const candidate = index.packets[i];
      return p.au === candidate.au && p.locator === candidate.locator && p.configuration === candidate.configuration
        && p.pesOffset === candidate.pesOffset && p.transportEnd === candidate.transportEnd && p.timestamp === candidate.timestamp && p.ptsUs === candidate.ptsUs
        && p.durationUs === candidate.durationUs && p.size === candidate.size && p.key === candidate.key
        && p.timing.pts === candidate.timing.pts && p.timing.dts === candidate.timing.dts
        && p.timing.origin === candidate.timing.origin && p.timing.timebase[0] === candidate.timing.timebase[0]
        && p.timing.timebase[1] === candidate.timing.timebase[1];
    });
  });
}

/** Retain a previously proven clone independently of its original owner. */
export function retainVerifiedTsIndex(index: TsPacketIndex): TsPacketIndex | undefined {
  return isVerifiedCompleteTsIndex(index) ? sealCompleteIndex(index) : undefined;
}
export class TsSourceChangedError extends MediaOpenError {
  constructor() { super('input', 'JS TS: source changed after complete index verification'); }
}
function fail(message: string): never { throw new MediaOpenError('container', `JS TS: ${message}`); }
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);
/** Thin, independently owned demux/index cursor shared by decoder and analysis
 * consumers. No WASM, decoder, playback seek or persistent cache is owned here. */
export type PublishTsPrefix = (prefix: TsPlaybackPrefix) => void | Promise<void>;
/** One append-only playback view. Copy each stable reference once, even
 * for all-intra video. Consumers use their own imported packet count. */
export function extendTsPrefix(previous: TsPlaybackPrefix | undefined, codec: TsPlaybackPrefix['codec'], pid: number,
  configuration: Uint8Array, packets: TsPacketRecord[], count: number, nextPtsUs: number): TsPlaybackPrefix {
  const prefix: TsPlaybackPrefix = previous ?? { codec, pid, configuration: [...configuration], packets: [], nextPtsUs };
  for (let i = prefix.packets.length; i < count; i++) prefix.packets.push(packets[i]);
  prefix.nextPtsUs = nextPtsUs;
  return prefix;
}
export class TsPacketSource {
  private input?: Input;
  private scanning?: Input;
  private first?: EncodedPacket;
  private sink?: EncodedPacketSink;
  private closed = false;
  private cursor?: { au: number; packet: EncodedPacket };
  private sets = new Map<number, Uint8Array>();
  private configuration!: Uint8Array;
  private codec: 'h264' | 'hevc' = 'h264';
  private exactPictureMapping=true;
  index?: TsPacketIndex;
  private playbackPrefix?: TsPlaybackPrefix;
  nativeConfig?: VideoDecoderConfig;
  bytesRead = 0;
  packetsRead = 0;
  indexReused = false;
  private progress?: (value: {packets:number;scannedBytes:number;totalBytes:number;bytesRead:number})=>void;
  private scannedBytes=0;
  private indexedPackets=0;
  private indexBytesRead:number|undefined;
  private readonly indexByteBudget:number;
  private lastProgressMs=-Infinity;
  private publishProgress(force=false) {
    if (!this.progress) return;
    const now=performance.now();
    if (!force && now-this.lastProgressMs<25) return;
    this.lastProgressMs=now;
    this.progress({packets:this.indexedPackets,scannedBytes:this.scannedBytes,totalBytes:this.reader.size,bytesRead:this.bytesRead});
  }
  private reader: TsPacketReader;
  private sourceVersion: string;
  private signal: AbortSignal;
  private abort = () => this.close();
  constructor(reader: TsPacketReader, sourceVersion: string, signal: AbortSignal) {
    this.reader = reader; this.sourceVersion = sourceVersion; this.signal = signal;
    this.indexByteBudget=Math.min(Number.MAX_SAFE_INTEGER,reader.size*4+32*1024*1024);
    try {
    signal.throwIfAborted();
    if (!sourceVersion || !Number.isSafeInteger(reader.size) || reader.size <= 0) fail('missing source identity/size');
    signal.addEventListener('abort', this.abort, { once: true });
    } catch (error) { reader.close(); throw error; }
  }
  private check() { this.signal.throwIfAborted(); if (this.closed) throw new MediaOpenError('input', 'JS TS source is closed'); }
  private async read(offset: number, size: number, indexing = false) {
    this.check();
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || size > 32*1024*1024 || offset+size > this.reader.size) fail('read bounds exceeded');
    const bytes = await abortableWait(this.reader.read(offset, size), this.signal); this.check();
    if (!(bytes instanceof Uint8Array) || bytes.length !== size) fail('short transport read');
    this.bytesRead += bytes.length;
    // The scan budget belongs to indexing, independently of observation.
    // Playback/analysis readUnit IO has separate per-read/AU bounds and must
    // not exhaust a lifetime scan counter after repeated legitimate seeks.
    if (indexing && this.indexBytesRead !== undefined) {
      this.indexBytesRead += bytes.length;
      if (!Number.isSafeInteger(this.indexBytesRead) || this.indexBytesRead > this.indexByteBudget)
        throw new MediaOpenError('resource','JS TS: index IO budget exceeded');
    }
    this.publishProgress(); return bytes;
  }
  private validatePicture(bytes: Uint8Array, configuration: Uint8Array, framing?: ReturnType<typeof nalRanges>) {
    if (!isAnnexB(bytes)) fail('expected Annex-B access unit');
    let vclNalUnits: number | undefined;
    try { framing ??= nalRanges(this.codec, configuration, bytes); }
    catch { return fail('unverified picture layout: truncated-nal'); }
    let evidence = inspectPacketPicture(this.codec, configuration, bytes, count => { vclNalUnits = count; }, framing);
    if (!evidence.singlePicture) {
      const slices=this.codec==='h264'?framing.filter(n=>[1,5].includes(bytes[n.offset]&31)):[];
      // Preserve the former TS playback capability. Multiple slices in one
      // demuxed packet are decoder input, not proof of one exact picture.
      // Require one first slice and homogeneous IDR/non-IDR coding before
      // using an IDR packet as a closed seek anchor.
      if(evidence.reason==='unsupported-ts-multiple-slices'&&slices.length>1
        &&slices.every(n=>n.size>=2)&&slices.filter(n=>bytes[n.offset+1]&128).length===1
        &&slices.every(n=>(bytes[n.offset]&31)===(bytes[slices[0].offset]&31))){
        this.exactPictureMapping=false;
        evidence={singlePicture:false,closedRandomAccess:(bytes[slices[0].offset]&31)===5};
      }else fail(`unverified picture layout: ${evidence.reason}`);
    }
    let irap = false;
    for (const nal of framing) {
      const header = bytes[nal.offset], type = this.codec === 'h264' ? header & 31 : (header >> 1) & 63;
      if (this.codec === 'hevc' && type >= 16 && type <= 23) irap = true;
      if (!(this.codec==='h264'?[7,8]:[32,33,34]).includes(type)) continue;
      const data = bytes.subarray(nal.offset, nal.offset + nal.size), stored = this.sets.get(type);
      if (!stored || !equal(stored, data)) throw new TsCombinationNotMigrated('parameter-set changes are outside static admission');
    }
    return { ...evidence, vclNalUnits, irap };
  }
  /** InputTrack.id is the parser's track ordinal. Only the transport PSI
   * identifies the PID. Reuse the probed prefix in both IO paths. */
  private async transportHead(indexing: boolean, expected?: number) {
    const size = Math.min(188 * 348, Math.floor(this.reader.size / 188) * 188);
    const head = await this.read(0, size, indexing);
    let valid = 0;
    while (valid < size && head[valid] === 0x47) valid += 188;
    const psi = staticTsPsi(head.subarray(0, valid));
    if (psi.videoStreams.length !== 1) throw new TsCombinationNotMigrated('requires one video stream');
    const { pid, type } = psi.videoStreams[0];
    if (expected !== undefined && pid !== expected) throw new TsSourceChangedError();
    return { head, psi, pid, type };
  }
  /** Seeking has its own cursor. It can never pull the forward-only scanner
   * ahead, or count playback IO against the index budget. */
  private playbackInput(head: Uint8Array) {
    const read = withTsHead((at, n) => this.read(at, n), head);
    return this.input ??= new Input({ formats: [MPEG_TS], source: new CustomSource({
      getSize: () => this.index?.transportLimit ?? this.reader.size,
      read: (start, end) => read(start, end - start), maxCacheSize: 1024 * 1024, prefetchProfile: 'fileSystem',
    }) });
  }
  private async videoTrack(input: Input, type: number) {
    await input.getFormat();
    this.check();
    const tracks = await input.getVideoTracks();
    if (tracks.length !== 1) throw new TsCombinationNotMigrated('requires one H.264/HEVC video track');
    if (await tracks[0].getInternalCodecId() !== type) throw new TsSourceChangedError();
    return tracks[0];
  }
  private async initialize(input: Input, type: number) {
    const track = await this.videoTrack(input, type);
    const codec = await track.getCodec();
    if(codec!=='avc'&&codec!=='hevc')throw new TsCombinationNotMigrated('requires H.264/HEVC video');
    this.codec=codec==='avc'?'h264':'hevc';
    this.nativeConfig = await track.getDecoderConfig() ?? undefined;
    const sink = new EncodedPacketSink(track);
    const first = await sink.getFirstPacket(); this.check();
    if (!first || !isAnnexB(first.data)) fail('missing Annex-B first packet');
    if (first.byteLength > 32*1024*1024) throw new MediaOpenError('resource', 'JS TS: access-unit size budget exceeded');
    const framing = nalRanges(this.codec, new Uint8Array([0, 0, 1]), first.data);
    for (const nal of framing) {
      const header = first.data[nal.offset], type = this.codec === 'h264' ? header & 31 : (header >> 1) & 63;
      if (!(this.codec==='h264'?[7,8]:[32,33,34]).includes(type)) continue;
      if (this.sets.has(type)) throw new TsCombinationNotMigrated('multiple parameter sets are outside initial admission');
      if (nal.size > 4096) fail('configuration budget exceeded');
      const data = first.data.subarray(nal.offset, nal.offset + nal.size);
      if (this.codec==='h264' && type === 7 && parseAvcSps(data).interlaced) this.exactPictureMapping=false;
      this.sets.set(type, data.slice());
    }
    const setTypes=this.codec==='h264'?[7,8]:[32,33,34];
    if (this.sets.size !== setTypes.length) fail('missing static parameter sets');
    const configuration = Uint8Array.from(setTypes.flatMap(type=>[0,0,0,1,...this.sets.get(type)!]));
    if (configuration.length > 4096) fail('configuration budget exceeded');
    if(this.codec==='hevc')try{new HevcPictureOrder(configuration);if(hevcFieldPictures(configuration))throw new UnsupportedHevcPictureStructure('HEVC field pictures require separate admission');}catch(error){if(error instanceof UnsupportedHevcPictureStructure)throw new TsCombinationNotMigrated(error.message);fail('invalid progressive HEVC configuration');}
    this.configuration = configuration;
    const firstPicture = this.validatePicture(first.data, configuration, framing);
    if (!firstPicture.closedRandomAccess) fail('first picture must prove IDR');
    return { sink, first, configuration, firstPicture };
  }
  finishServerPlayback(index: TsPacketIndex) {
    this.index = index;
    this.playbackPrefix = undefined;
  }
  async startServerPlayback(prefix: TsPlaybackPrefix) {
    const { head, type } = await this.transportHead(false, prefix.pid);
    const { sink, first, configuration } = await this.initialize(this.playbackInput(head), type);
    if (prefix.codec !== this.codec || !equal(Uint8Array.from(prefix.configuration), configuration)) throw new TsSourceChangedError();
    this.sink = sink;
    this.cursor = { au: 0, packet: first };
    this.playbackPrefix = prefix;
    await this.readUnit(0);
    this.indexReused = true;
  }
  async open(cached?: unknown, progress?: typeof this.progress, serverPlayback = false, publishPrefix?: PublishTsPrefix): Promise<TsPacketIndex> {
    try {
      this.indexBytesRead=0;this.progress=progress; this.publishProgress(true);
      this.check();
      const candidate = parseTsPacketIndex(cached, this.sourceVersion, this.reader.size);
      const restored = candidate && isVerifiedCompleteTsIndex(candidate) ? candidate : undefined;
      if (serverPlayback && !restored) throw new MediaOpenError('input', '服务端 TS 播放索引与媒体不一致。');
      const scan = new TsTransportScan(this.reader.size), clocks = new Map<number, PesClock>();
      const { head, psi, pid, type } = await this.transportHead(true, restored?.pid);
      let input: Input;
      if (restored) input = this.playbackInput(head);
      else {
        // Hand the same aligned blocks to PSI, raw-clock validation and the
        // demuxer. A zero high-water mark keeps the first-frame pause real.
        const video = new TsVideoTransport();
        const blocks = scan.blocks(withTsHead((at, n) => this.read(at, n, true), head), pid, psi);
        const stream = new ReadableStream<Uint8Array>({
          pull: async controller => {
            const next = await blocks.next();
            this.check();
            if (next.done) { controller.close(); return; }
            video.collect(next.value, this.scannedBytes, pid, clocks);
            this.scannedBytes += next.value.length;
            this.publishProgress();
            controller.enqueue(next.value);
          },
          cancel: async () => { await blocks.return(undefined); },
        }, { highWaterMark: 0 });
        input = this.scanning = new Input({ formats: [MPEG_TS], source: new ReadableStreamSource(stream) });
      }
      const { sink, first, configuration, firstPicture } = await this.initialize(input, type);
      if (restored) {
        this.sink = sink;
        if (!this.exactPictureMapping && restored.exactPictureMapping!==false || restored.codec !== this.codec || !equal(Uint8Array.from(restored.configuration), configuration)
          || restored.packets[0].locator !== first.sequenceNumber || restored.packets[0].size !== first.byteLength
          || restored.packets[0].timestamp !== first.timestamp) throw new TsSourceChangedError();
        this.index = sealCompleteIndex(restored); this.indexReused = true; this.cursor = { au: 0, packet: first }; return restored;
      }
      this.first = first;
      const packets: TsPacketRecord[] = [], presentationTimes = new Set<number>();
      let highPts = -Infinity, lastIrap = -1;
      const publish = async (nextPtsUs: number) => {
        const prefix = extendTsPrefix(this.playbackPrefix, this.codec, pid, configuration, packets, packets.length, nextPtsUs);
        this.playbackPrefix = prefix;
        await publishPrefix!(prefix);
        this.check();
      };
      // Explicit advancement avoids the sink iterator's speculative packet
      // queue while the decoder is priming or an index consumer is paused.
      for (let packet: EncodedPacket | null = first; packet; packet = await sink.getNextPacket(packet)) {
        this.check();
        if (packets.length >= 250000 || !Number.isSafeInteger(packet.sequenceNumber) || packet.sequenceNumber < 0
          || (packets.length && packet.sequenceNumber <= packets.at(-1)!.locator)) fail('unstable packet locator or index budget exceeded');
        if (packet.byteLength > 32*1024*1024) throw new MediaOpenError('resource', 'JS TS: access-unit size budget exceeded');
        const evidence = packet === first ? firstPicture : this.validatePicture(packet.data, configuration);
        const previous = packets.at(-1);
        if (previous && Math.abs(packet.timestamp-previous.timestamp)>2**32/90000) fail('clock wrap/jump is outside initial admission');
        const ptsUs = Math.round(packet.timestamp * 1e6), durationUs = Math.round(packet.duration * 1e6);
        if (!Number.isSafeInteger(ptsUs) || !Number.isSafeInteger(durationUs) || durationUs < 0 || !Number.isSafeInteger(packet.byteLength) || packet.byteLength <= 0) fail('invalid packet metadata');
        // PES clocks apply only to the first AU at this locator. Additional AUs
        // have explicitly derived PTS and unknown raw PTS/DTS; never duplicate clocks.
        const raw = clocks.get(packet.sequenceNumber);
        clocks.delete(packet.sequenceNumber);
        if (raw?.pts != null && raw.dts != null && Math.abs(raw.pts-raw.dts)>2**32) fail('wrapped DTS is outside initial admission');
        if (raw?.pts != null && Math.round(raw.pts * 1e6 / 90000) !== ptsUs) fail('PES/packet timestamp mapping mismatch');
        if (presentationTimes.has(ptsUs)) fail('ambiguous packet presentation timestamps');
        presentationTimes.add(ptsUs);
        if (this.playbackPrefix && ptsUs < this.playbackPrefix.nextPtsUs) fail('display order crosses the published GOP boundary');
        if (evidence.closedRandomAccess || evidence.irap) lastIrap = packets.length;
        const published = this.playbackPrefix?.packets.length ?? 0;
        if (publishPrefix && evidence.closedRandomAccess && ptsUs > highPts && packets.length > published) await publish(ptsUs);
        highPts = Math.max(highPts,ptsUs);
        packets.push({ au: packets.length, locator: packet.sequenceNumber, configuration: 0, pesOffset: raw ? packet.sequenceNumber : null, timestamp: packet.timestamp, ptsUs, durationUs, size: packet.byteLength, key: evidence.closedRandomAccess,
          timing: { pts: raw?.pts ?? null, dts: raw?.dts ?? null, timebase: [1, 90000], origin: raw?.pts != null ? 'pes' : 'derived' } });
        this.packetsRead++;this.indexedPackets=packets.length;this.publishProgress();
        // The demuxer has already looked through the reorder window for
        // the first IDR's presentation successor. No second IDR is needed.
        if (publishPrefix && packets.length === 1 && durationUs > 0) await publish(Math.round((packet.timestamp + packet.duration) * 1e6));
      }
      clocks.clear();
      if (this.scannedBytes !== scan.limit) fail('incomplete transport scan');
      if (scan.damage === 'gap') {
        if (lastIrap <= 0 || packets[lastIrap].pesOffset === null) fail('no safe complete GOP before transport damage');
        scan.limit = packets[lastIrap].pesOffset!;
        packets.length = lastIrap;
      }
      if (!packets.length) fail('missing packet presentation timestamps');
      this.index = { schema: 2, ...(!this.exactPictureMapping?{exactPictureMapping:false as const}:{}), completeness: { state: 'complete', packets: packets.length }, kind: 'js-ts-packets', build: TS_PACKET_BUILD, sourceVersion: this.sourceVersion, size: this.reader.size,
        ...(scan.damage ? { indexIntegrity: 'prefix', indexTruncatedAt: scan.limit, transportLimit: scan.limit } : {}),
        streamKey: 'video:0', pid, codec: this.codec, configuration: [...configuration], packets };
      this.indexedPackets = packets.length;
      this.index = sealCompleteIndex(this.index);
      this.publishProgress(true);
      this.playbackPrefix = undefined;
      return this.index;
    } catch (error) { if (!this.playbackPrefix) this.close(); this.signal.throwIfAborted(); throw error; }
    finally {
      this.progress = undefined;
      this.indexBytesRead = undefined;
      this.scanning?.dispose();
      this.scanning = undefined;
    }
  }
  async readUnit(au: number) { return (await this.readPacket(au)).bytes; }
  async readPacket(au: number) {
    try {
    this.check();
    const index = this.index ?? this.playbackPrefix;
    const target = index?.packets[au];
    if (!target || !Number.isSafeInteger(au) || au < 0) fail('access-unit ordinal out of bounds');
    let packet: EncodedPacket | null;
    if (!this.sink && au === 0 && this.first) packet = this.first;
    else {
      if (!this.sink) {
        const { head, type } = await this.transportHead(false, index!.pid);
        const track = await this.videoTrack(this.playbackInput(head), type);
        this.sink = new EncodedPacketSink(track);
        this.first = undefined;
        if (au === 1) {
          const initial = await this.sink.getFirstPacket();
          if (!initial) fail('missing first packet');
          this.cursor = { au: 0, packet: initial };
        }
      }
      if (this.cursor?.au === au) packet = this.cursor.packet;
      else if (this.cursor?.au === au - 1) packet = await this.sink.getNextPacket(this.cursor.packet);
      else packet = await this.sink.getPacket(target.timestamp);
    }
    this.check(); this.packetsRead++;
    // Timestamp lookup is only a candidate. Require exact opaque locator,
    // length and timestamp equality, not nearest-PTS association.
    if (!packet || packet.sequenceNumber !== target.locator || packet.byteLength !== target.size || Math.round(packet.timestamp * 1e6) !== target.ptsUs) fail('packet/index identity mismatch');
    if (target.pesOffset !== null) {
      const header = this.reader.peek?.(target.pesOffset, 188) ?? await this.read(target.pesOffset, 188);
      if (header.length !== 188) fail('short transport read');
      const video = new TsVideoTransport();
      const offset = video.payload(header, 0, index!.pid);
      if (offset === undefined || !(header[1] & 64)) fail('missing indexed PES start');
      const actual = video.clock(header.subarray(offset));
      if (actual.pts !== target.timing.pts || actual.dts !== target.timing.dts) fail('cached PES clock identity mismatch');
    }
    const evidence = this.validatePicture(packet.data, this.configuration);
    if (target.key && !evidence.closedRandomAccess) fail('container key does not prove a closed IDR anchor');
    this.cursor = { au, packet };
    return { bytes: packet.data, picture: evidence };
    } catch(error) {this.signal.throwIfAborted();throw error;}
  }
  close() { if (this.closed) return; this.closed = true; this.signal.removeEventListener('abort', this.abort); this.cursor = undefined; this.index = undefined; this.playbackPrefix = undefined; this.nativeConfig = undefined; this.sink = undefined; this.sets.clear(); this.first = undefined; try { this.scanning?.dispose(); this.input?.dispose(); } finally { this.reader.close(); } }
}

/** Feed the existing packet timeline; keep unknown DTS distinct from PTS. */
export function tsDecodeIndex(index: TsPacketIndex): import('../indexing/packet-decode-index.ts').PacketDecodeIndex {
  if (!isVerifiedCompleteTsIndex(index)) fail('unverified complete index cannot mint decode identities');
  const packets = index.packets.map(packet => ({ sequenceNumber: packet.au, configuration: packet.configuration,
    offset: packet.locator, size: packet.size, pts: packet.ptsUs, identityKnown: index.exactPictureMapping!==false && packet.timing.pts !== null,
    dts: packet.timing.dts === null ? null : Math.round(packet.timing.dts * 1e6 / 90000), key: packet.key }));
  const order = packets.map((_, au) => au).sort((a, b) => packets[a].pts - packets[b].pts);
  const firstPts = packets[order[0]].pts;
  const durations = order.map((au, i) => i + 1 < order.length ? packets[order[i + 1]].pts - packets[au].pts : index.packets[au].durationUs);
  return { codec: index.codec, description: Uint8Array.from(index.configuration), configurations: [Uint8Array.from(index.configuration)], packets, order, firstPts,
    duration: packets[order.at(-1)!].pts - firstPts + durations.at(-1)!, durations };
}
