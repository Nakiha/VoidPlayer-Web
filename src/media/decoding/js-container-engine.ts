import { checkPacketInput, remoteInputError } from '../policy/input-profile.ts';
import { localOnly } from '../../services/build-profile.ts';
import { annexBTime } from '../../../shared/media/indexing/annex-b-index.ts';
import type { ReadPacket } from '../policy/packet-threads.ts';
import { hasLightPlaybackCadence, preparePacketThreads } from '../policy/packet-threads.ts';
import type { DecodeThreads } from '../policy/wasm-threads.ts';
import { RangeReader, type RandomAccessInput } from '../../../shared/media/io/range-reader.ts';
import { TsPacketSource } from '../../../shared/media/containers/ts-packet-source.ts';
import type { TsPlaybackPrefix } from '../../../shared/media/containers/ts-packet-source.ts';
import {TsContainerPacketSource} from '../../../shared/media/containers/mpeg2-ts-packet-source.ts';
import {MatroskaPacketSource} from '../../../shared/media/containers/matroska-packet-source.ts';
import { AnnexBPacketSource, type AnnexBPlaybackBatch } from '../../../shared/media/containers/annex-b-packet-source.ts';
import type { JsPacketFormat, JsPacketIndex } from '../../../shared/media/containers/matroska-packet-index.ts';
import {jsPictureStream} from '../../../shared/media/containers/matroska-packet-index.ts';
import {jsDecodeIndex} from '../indexing/js-decode-index.ts';
import { PacketTimeline } from './packet-timeline.ts';
import { nativePacketDecoder, wasmPacketDecoder } from './flv-decoder.ts';
import type { PacketFrame, PacketDecoder } from './flv-decoder.ts';
import type { PacketDecodeIndex } from '../../../shared/media/indexing/packet-decode-index.ts';
import type { PacketView } from '../../../shared/analysis/metadata/adapters.ts';
import type { MediaOpenProgress } from '../progress.ts';
import type { IndexProgress } from '../workers/worker-protocol.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import { inspectCachedTracks } from '../../../shared/media/containers/cached-track-metadata.ts';
import { TS_PACKET_BUILD, TS_STARTUP_BYTES } from '../../../shared/media/indexing/ts-packet-index.ts';
import type { TsPacketIndex } from '../../../shared/media/indexing/ts-packet-index.ts';
import {loadServerJsIndex} from '../indexing/js-packet-index-client.ts';

/** Finite static JS container admission. Both decoders consume one JS source;
 * the engine has no FFmpeg container entry or alternative demux path. */
export class JsContainerEngine {
  private reader: RangeReader;
  readonly format: JsPacketFormat;
  private controller = new AbortController();
  private source?: TsPacketSource | TsContainerPacketSource | MatroskaPacketSource | AnnexBPacketSource;
  private input:RandomAccessInput;private sourceVersion:string;private persistent:boolean;
  private index?: PacketDecodeIndex;
  private document?: JsPacketIndex;
  private statistics?: {packets: PacketView[]};
  private timeline?: PacketTimeline;
  private primed: PacketFrame | null = null;
  private closed = false;
  private indexPacketsScanned=0;
  private indexOrigin:'client'|'server'='client';
  private outputSize?: { width: number; height: number };
  private createNative:typeof nativePacketDecoder;
  private createSoftware:typeof wasmPacketDecoder;
  private prefix?:Uint8Array;
  private startup?: TsPlaybackPrefix;
  private tsScan?: Promise<TsPacketIndex>;
  private resumeTs?: () => void;
  private tsProgress?: (data: IndexProgress) => void;
  private annexBStartup?: AnnexBPlaybackBatch['track'];
  private firstPtsUs?: number;
  private waiters = new Set<()=>void>();
  onIndexWaiting?: (waiting: boolean)=>void;

  private wakeIndex() {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private waitForGrowth = async () => {
    if (this.indexComplete) return;
    this.onIndexWaiting?.(true);
    await new Promise<void>(resolve=>this.waiters.add(resolve));
    this.onIndexWaiting?.(false);
    this.check();
  };
  private indexTask?: Promise<ReturnType<JsContainerEngine['completedTiming']>>;
  private singleSliceLayout = false;
  get indexComplete() { return !this.startup && !this.annexBStartup; }
  private get track() {
    return this.document ?? this.annexBStartup ?? (this.startup && {
      kind: 'js-ts-packets' as const, sourceVersion: this.sourceVersion, streamKey: 'video:0' as const, build: TS_PACKET_BUILD,
      codec: this.startup.codec, pid: this.startup.pid, recovery: undefined, indexIntegrity: undefined, indexTruncatedAt: undefined,
    });
  }
  get playbackSourceVersion() { return this.track?.sourceVersion; }
  tuneVvc(axis?: import('../contract.ts').VvcTuningAxis) { return this.timeline?.decoder.tuneVvc?.(axis) ?? null; }

  private async retainTsAudioPrefix() {
    let prefix = await this.reader.read(0, Math.min(65536, this.reader.size));
    const tracks = await inspectCachedTracks(this.reader.size, async (at, n) => this.reader.peek(at, n));
    if (tracks.audio.presence === 'present') prefix = await this.reader.read(0, Math.min(1024 * 1024, this.reader.size));
    this.prefix = prefix;
  }

  private async prepareServerTsPlayback(input: Extract<RandomAccessInput, { url: string }>, progress?: (data: IndexProgress) => void) {
    if (localOnly) throw remoteInputError();
    const source = new TsContainerPacketSource(this.reader, this.sourceVersion, this.controller.signal);
    this.source = source;
    this.indexOrigin = 'server';
    this.tsProgress = progress;
    let ready!: (value: TsPlaybackPrefix) => void;
    const first = new Promise<TsPlaybackPrefix>(resolve => { ready = resolve; });
    let playing = false, latest: IndexProgress | undefined;
    this.tsScan = loadServerJsIndex(input.url, this.sourceVersion, input.size, 'ts', this.controller.signal,
      data => {
        latest = data;
        this.tsProgress?.(data);
      }, input.library, prefix => {
        if (playing) this.extendPlayback(prefix);
        else ready(prefix);
      }).then(document => {
        if (document?.kind !== 'js-ts-packets') throw new MediaOpenError('input', 'Server TS index unavailable');
        return document;
      });
    const initial = await Promise.race([first, this.tsScan]);
    this.check();
    if ('nextPtsUs' in initial) {
      this.tsProgress = undefined;
      await source.startServerPlayback(initial);
      this.check();
      this.extendPlayback(initial);
      // Transfer can continue during decoder setup. Publish any intervening
      // groups only after startup, so the primed decoder sees a stable index.
      this.resumeTs = () => {
        playing = true;
        this.extendPlayback(initial);
        if (latest) this.tsProgress?.(latest);
      };
    } else {
      this.document = await source.open(initial, progress, true);
      this.index = jsDecodeIndex(this.document);
      this.updateStatistics(this.document);
      this.tsScan = this.tsProgress = undefined;
    }
  }

  /** Suspend this very scan at the first displayable prefix. A finite result
   * (e.g. late PSI recovery) can also win the race without a second open. */
  private async prepareTsPlayback(progress?: (data: IndexProgress) => void) {
    await this.retainTsAudioPrefix();
    this.check();
    const source = new TsContainerPacketSource(this.reader, this.sourceVersion, this.controller.signal);
    this.source = source;
    this.tsProgress = progress;
    let ready!: () => void;
    const first = new Promise<void>(resolve => { ready = resolve; });
    this.tsScan = source.open(undefined, data => this.tsProgress?.(data), false, prefix => {
      this.check();
      const initial = !this.startup;
      this.extendPlayback(prefix);
      if (initial) {
        this.tsProgress = undefined;
        const paused = new Promise<void>(resolve => { this.resumeTs = resolve; });
        ready();
        return paused;
      }
    });
    // race observes both outcomes even after the prefix wins. Keep the original
    // promise for completeTsIndex so a late read failure is still reported.
    const document = await Promise.race([this.tsScan, first]);
    this.check();
    if (document) {
      this.document = document;
      this.index = jsDecodeIndex(document);
      this.updateStatistics(document);
      this.tsScan = this.tsProgress = undefined;
    }
    this.indexPacketsScanned = source.packetsRead;
  }

  private updateStatistics(index: JsPacketIndex | Pick<JsPacketIndex, 'packets'>) {
    const frameRate = 'kind' in index && index.kind === 'js-annexb-packets' ? index.frameRate : null;
    this.statistics = { packets: index.packets.map(packet => this.packetStatistics(packet, frameRate)) };
  }

  private packetStatistics(packet: JsPacketIndex['packets'][number], frameRate: number | null): PacketView {
    return {pts:packet.timing.pts===null&&this.format!=='annexb'?null:packet.ptsUs,
      dts:packet.timing.dts===null?null:Math.round(packet.timing.dts*1e6*packet.timing.timebase[0]/packet.timing.timebase[1]),
      ...(frameRate === null ? {} : {originalPts:null, derivedDts:annexBTime(packet.au, frameRate)}), size:packet.size,key:packet.key};
  }

  private timing() {
    const index = this.index!, document = this.track!, origin = this.firstPtsUs!;
    return { firstPtsUs:origin,durationUs:index.firstPts+index.duration-origin,
      times:index.order.map(au=>index.packets[au].pts-origin),durations:index.durations,indexSource:this.indexOrigin,
      seekAnchorCount:index.packets.filter(packet=>packet.key).length,jsIndexPacketsScanned:this.indexPacketsScanned,
      indexIntegrity:document.indexIntegrity==='prefix'?'prefix' as const:'complete' as const,indexTruncatedAt:document.indexTruncatedAt,
      ...(document.kind === 'js-annexb-packets' ? { timelineSource: 'annex-b' as const,
        annexBFrameRate: { fps: document.frameRate, source: document.rateSource } } : {}),
      ...(document.kind === 'js-ts-packets' && document.recovery ? { indexWarning: '广播采集恢复：保留原始时钟；部分尾包，画面身份未验证。' }
        : document.indexIntegrity === 'prefix' ? { indexWarning: '封装损坏：仅保留已确认的有效前段。' } : {}) };
  }

  private checkContinuation(document: Pick<TsPacketIndex,'codec'|'pid'|'configuration'|'packets'>, index: PacketDecodeIndex) {
    const previous = this.index!, prefix = this.startup!, records = prefix.packets;
    const samePacket = (a: TsPacketIndex['packets'][number], b: TsPacketIndex['packets'][number]) =>
      a.locator===b.locator && a.pesOffset===b.pesOffset && a.transportEnd===b.transportEnd && a.size===b.size && a.ptsUs===b.ptsUs && a.key===b.key &&
      a.timing.pts===b.timing.pts && a.timing.dts===b.timing.dts;
    if (document.codec!==prefix.codec || document.pid!==prefix.pid ||
      JSON.stringify(document.configuration)!==JSON.stringify(prefix.configuration) ||
      previous.packets.some((_,i)=>!document.packets[i] || !samePacket(records[i],document.packets[i])) ||
      previous.order.some((au,i)=>index.order[i]!==au)) throw new MediaOpenError('container','TS 完整索引与已播放前段不一致。');
  }

  private extendPlayback(prefix: TsPlaybackPrefix) {
    const start = this.index?.packets.length ?? 0;
    const added = prefix.packets.slice(start);
    if (!added.length) return;
    const order = added.map(p => p.au).sort((a, b) => prefix.packets[a].ptsUs - prefix.packets[b].ptsUs);
    const firstPts = prefix.packets[order[0]].ptsUs;
    if (this.index && firstPts < this.index.firstPts + this.index.duration) throw new MediaOpenError('container', 'TS display order crossed playback coverage');
    if (!this.index) {
      const description = Uint8Array.from(prefix.configuration);
      this.index = { codec: prefix.codec, description, configurations: [description], packets: [], order: [], durations: [], firstPts, duration: 0 };
      this.statistics = { packets: [] };
    }
    const index = this.index;
    for (const p of added) {
      index.packets.push({ sequenceNumber: p.au, configuration: p.configuration, offset: p.locator, size: p.size, pts: p.ptsUs,
        dts: p.timing.dts === null ? null : Math.round(p.timing.dts * 1e6 / 90000), key: p.key, identityKnown: false });
      this.statistics!.packets.push(this.packetStatistics(p, null));
    }
    for (const [i, au] of order.entries()) {
      index.order.push(au);
      index.durations.push((prefix.packets[order[i + 1]]?.ptsUs ?? prefix.nextPtsUs) - prefix.packets[au].ptsUs);
    }
    index.duration = prefix.nextPtsUs - index.firstPts;
    this.startup = prefix;
    this.wakeIndex();
  }

  private completedTiming() {
    return { ...this.timing(), lightweight: this.singleSliceLayout && this.document?.indexIntegrity !== 'prefix' && hasLightPlaybackCadence(this.index!) };
  }
  async completeIndex(publish?: (progress: IndexProgress)=>void) {
    this.check();
    if (this.annexBStartup) return this.indexTask ??= this.completeAnnexBIndex(publish);
    if (!this.startup) return this.completedTiming();
    return this.indexTask ??= this.completeTsIndex(publish);
  }

  private async completeTsIndex(publish?: (progress: IndexProgress) => void) {
    this.tsProgress = data => publish?.({ ...data, durationUs: this.index!.firstPts + this.index!.duration - this.firstPtsUs! });
    try {
      this.resumeTs!();
      this.resumeTs = undefined;
      const document = await this.tsScan!;
      this.check();
      const index = jsDecodeIndex(document);
      this.checkContinuation(document, index);
      if (this.indexOrigin === 'server') (this.source as TsContainerPacketSource).finishServerPlayback(document);
      this.document = document;
      this.index = index;
      this.indexPacketsScanned = this.indexOrigin === 'server' ? 0 : document.packets.length;
      this.startup = undefined;
      this.updateStatistics(document);
      this.timeline?.appendIndex(index);
      return this.completedTiming();
    } finally {
      this.tsProgress = this.tsScan = undefined;
      this.timeline?.setGrowth();
      this.wakeIndex();
    }
  }
  async preparePlayback(onProgress?: (data: IndexProgress) => void) {
    this.check();
    if (!this.document && !this.startup && this.persistent && this.format === 'ts' && this.reader.size > TS_STARTUP_BYTES) {
      if ('url' in this.input && this.input.library) await this.prepareServerTsPlayback(this.input, onProgress);
      else await this.prepareTsPlayback(onProgress);
    }
    if (this.startup) return { sourceVersion: this.sourceVersion, hasDts: this.startup.packets.some(p => p.timing.dts !== null) };
    if (!this.document && !this.annexBStartup && this.persistent && this.format === 'annexb' && 'file' in this.input
        && this.reader.size > 4 * 1024 * 1024) {
      const source = new AnnexBPacketSource(this.reader, this.sourceVersion, this.controller.signal);
      this.source = source;
      const batch = await source.preparePlayback(onProgress);
      this.check();
      this.annexBStartup = batch.track;
      const description = Uint8Array.from(batch.track.configuration);
      this.index = { codec: batch.track.codec, description, configurations: [description], packets: [], order: [],
        durations: [], firstPts: 0, duration: 0 };
      this.statistics = { packets: [] };
      this.extendAnnexBPlayback(batch);
    }
    if (this.annexBStartup) return { sourceVersion: this.annexBStartup.sourceVersion, hasDts: true };
    const index = await this.prepare(onProgress);
    return { sourceVersion: index.sourceVersion, hasDts: index.kind === 'js-annexb-packets' || index.packets.some(p => p.timing.dts !== null) };
  }

  private extendAnnexBPlayback(batch: AnnexBPlaybackBatch) {
    const index = this.index!, start = index.packets.length;
    for (const p of batch.packets) {
      index.packets.push({ sequenceNumber: p.au, configuration: p.configuration, offset: p.locator, size: p.size,
        pts: p.ptsUs, dts: null, key: p.key, identityKnown: true });
      this.statistics!.packets.push(this.packetStatistics(p, batch.track.frameRate));
    }
    for (const au of batch.order) {
      index.order.push(au);
      index.durations.push(batch.packets[au - start].durationUs);
    }
    index.duration = annexBTime(index.order.length, batch.track.frameRate);
    this.wakeIndex();
  }

  private async completeAnnexBIndex(publish?: (progress: IndexProgress) => void) {
    const source = this.source as AnnexBPacketSource;
    let scannedBytes = 0;
    const progress = (data: IndexProgress) => {
      scannedBytes = Math.max(scannedBytes, data.scannedBytes);
      publish?.({ ...data, scannedBytes, durationUs: this.index!.duration });
    };
    try {
      this.document = await source.completePlayback(progress, batch => {
        this.check();
        this.extendAnnexBPlayback(batch);
        const last = batch.packets.at(-1)!;
        progress({ scannedBytes: last.locator + last.size, totalBytes: batch.track.size, packets: source.packetsRead });
      });
      this.check();
      this.indexPacketsScanned = source.packetsRead;
      this.annexBStartup = undefined;
      return this.completedTiming();
    } finally {
      this.timeline?.setGrowth();
      this.wakeIndex();
    }
  }

  constructor(input: RandomAccessInput, sourceVersion: string,
    decoders: {native?:typeof nativePacketDecoder;software?:typeof wasmPacketDecoder;persistent?:boolean} = {}, format: JsPacketFormat = 'ts') {
    checkPacketInput(input);
    this.format=format;this.reader = new RangeReader(input);
    this.input=input;this.sourceVersion=sourceVersion;this.persistent=!!decoders.persistent;
    this.createNative=decoders.native??nativePacketDecoder;
    this.createSoftware=decoders.software??wasmPacketDecoder;
  }
  setAudioObservation(enabled: boolean) {
    this.reader.setAudioObservation(enabled);
  }
  cachedWindows(ptsUs?: number) {
    const windows = new Map(this.reader.cachedWindows().map(w => [w.offset, w]));
    for (let offset = 0; offset < (this.prefix?.length ?? 0); offset += 65536) {
      if (!windows.has(offset)) windows.set(offset, { offset, length: Math.min(65536, this.prefix!.length - offset) });
    }
    const sorted: import('../../../shared/media/audio-types.ts').CachedWindow[] = [...windows.values()].sort((a, b) => a.offset - b.offset);
    if (this.format === 'ts' && ptsUs !== undefined && this.index?.order.length) {
      // TS often muxes a complete audio PES only after several video packets.
      // Cover the scheduling horizon without reading or indexing audio.
      for (const delta of [0, 250_000, 400_000]) {
        const offset = this.index.packets[this.index.order[this.positionAt(ptsUs + delta)]].offset;
        const window = sorted.find(w => w.offset <= offset && offset < w.offset + w.length);
        if (window) window[delta ? 'upcoming' : 'playback'] = true;
      }
    }
    return sorted;
  }
  peekCachedBytes(offset: number, length: number) {
    return this.reader.peek(offset,length)??(Number.isSafeInteger(offset)&&Number.isSafeInteger(length)&&offset>=0&&length>=0
      &&length<=65536&&this.prefix&&offset+length<=this.prefix.length?this.prefix.slice(offset,offset+length):undefined);
  }
  get analysisIndex() { return this.statistics; }
  /** Untrusted when serialized across runtimes; recipients must verify/rebuild. */
  get packetIndex() { return this.document; }
  private check() { if (this.closed) throw new MediaOpenError('input', 'JS TS engine is closed'); }
  private readPacket: ReadPacket = packet => {
    const source = this.source!, au = packet.sequenceNumber!;
    // Preserve existing codec admission. In particular, FFV1 key evidence
    // does not confer picture identity for bitstream products.
    if (source instanceof AnnexBPacketSource || this.index!.codec === 'ffv1') return source.readUnit(au);
    return source.readPacket(au);
  };
  private makeTimeline(decoder: PacketDecoder, read = this.readPacket) {
    if (this.closed) { decoder.close(); this.check(); }
    return new PacketTimeline(this.index!, decoder, read,
      true, () => !this.closed && (this.indexComplete || this.format === 'annexb'),
      jsPictureStream(this.track!));
  }
  private async first(timeline: PacketTimeline, pts: number) {
    const frame = await timeline.at(pts);
    if (this.closed) { frame.frame?.close(); this.check(); }
    return frame;
  }
  async prepare(onIndexProgress?: (data:IndexProgress)=>void) {
    this.check();
    if (this.document) return this.document;
    const libraryPlayback = 'url' in this.input && !!this.input.library;
    if (this.startup) {
      await this.completeIndex(onIndexProgress);
      return this.document!;
    }
    if (this.format === 'ts' && !libraryPlayback) await this.retainTsAudioPrefix();
    let cached:JsPacketIndex|undefined;
    if (!localOnly && 'url' in this.input && (this.persistent || libraryPlayback)) {
      cached=await loadServerJsIndex(this.input.url,this.sourceVersion,this.reader.size,this.format,this.controller.signal,onIndexProgress,this.input.library);
      if(cached)this.indexOrigin='server';
    }
    const Source = this.format === 'ts' ? TsContainerPacketSource : this.format === 'matroska' ? MatroskaPacketSource : AnnexBPacketSource;
    this.source = new Source(this.reader, this.sourceVersion, this.controller.signal);
    this.document = await this.source!.open(cached,onIndexProgress,libraryPlayback);
    this.indexPacketsScanned=this.source!.packetsRead;
    this.check();
    this.index = jsDecodeIndex(this.document);
    this.updateStatistics(this.document);
    return this.document;
  }
  async open(glueURL: string, wasmBinary?: Uint8Array, forceWasm = true, threads: DecodeThreads = 1, onProgress?: MediaOpenProgress, onIndexProgress?: (data:IndexProgress)=>void) {
    try {
      this.check();
      onProgress?.('index');
      if (!this.track) await this.preparePlayback(onIndexProgress);
      const index = this.index!;
      const plan = await preparePacketThreads(index, this.indexComplete, threads, this.readPacket);
      this.singleSliceLayout = plan.singleSliceLayout;
      onProgress?.('decoder');
      let native:PacketDecoder|null=null;
      if(!forceWasm)try{native=await this.createNative(index,this.source!.nativeConfig);}catch(error){
        const codecFailure=error instanceof MediaOpenError&&error.stage==='decode'||error instanceof DOMException&&['NotSupportedError','EncodingError'].includes(error.name);
        if(!codecFailure)throw error;
      }
      const decoder = native ?? await this.createSoftware(index, glueURL, wasmBinary, plan.budget);
      this.timeline = this.makeTimeline(decoder, plan.read);
      onProgress?.('first-frame');
      try { this.primed = await this.first(this.timeline, index.firstPts); }
      catch (error) {
        const failed = this.timeline;
        this.timeline = undefined;
        failed?.close();
        if (decoder.kind !== 'webcodecs' || !(error instanceof MediaOpenError) || error.stage !== 'decode') throw error;
        const software = await this.createSoftware(index, glueURL, wasmBinary, plan.budget);
        this.timeline = this.makeTimeline(software, plan.read);
        this.primed = await this.first(this.timeline, index.firstPts);
      }
      this.outputSize = { width: this.primed.width, height: this.primed.height };
      this.firstPtsUs = this.primed.pts;
      if (!this.indexComplete) { this.timeline.replaceIndex(index); this.timeline.setGrowth(this.waitForGrowth); }
      return { lightweight: plan.lightweight, codecFeatures: plan.features && { ...plan.features, firstPacket: this.timeline.firstPacket },
        ...this.decoderInfo(),...this.timing(),indexState:this.indexComplete?'complete' as const:'building' as const,
        jsIndexReused:this.source!.indexReused };
    } catch (error) { this.close(); throw error; }
  }
  private decoderInfo() {
    const decoder = this.timeline!.decoder;
    const track = this.track!;
    return { codec: track.codec,demuxBackend:track.kind,indexBackend:`js-${this.format}-packet-index`, decoder: decoder.kind, hardwareAcceleration: decoder.hardwareAcceleration,
      width: this.outputSize!.width, height: this.outputSize!.height, ...decoder.metadata?.() };
  }
  private positionAt(ptsUs: number) {
    const index = this.index!;
    let lo = 0, hi = index.order.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (index.packets[index.order[mid]].pts <= ptsUs) lo = mid + 1; else hi = mid;
    }
    return Math.max(0, lo - 1);
  }
  private timed(frame: PacketFrame): PacketFrame {
    frame.durationUs = this.index!.durations[this.positionAt(frame.pts)];
    return frame;
  }
  async at(pts: number, recycle?: ArrayBuffer) {
    this.check();
    this.setPlaybackReadAhead(false);
    if (this.primed?.pts === pts) { const frame = this.primed; this.primed = null; return this.timed(frame); }
    this.primed?.frame?.close(); this.primed = null;
    // A buffered decoder may need a drain to return the last verified picture.
    // A seek inside that coverage can finish even if the scanner is stalled.
    const withinPrefix = !this.indexComplete && pts < this.index!.firstPts + this.index!.duration;
    return this.timed(await this.timeline!.at(pts, recycle, !withinPrefix));
  }
  async next(pts: number, recycle?: ArrayBuffer) {
    this.check();
    this.setPlaybackReadAhead(true);
    const frame = await this.timeline!.next(pts, recycle);
    return frame && this.timed(frame);
  }
  extract(position: number, recycle?: ArrayBuffer) {
    this.check();
    if (!Number.isInteger(position) || position < 0 || position >= this.index!.order.length)
      throw new MediaOpenError('input', 'JS TS frame position out of bounds');
    return this.at(this.index!.packets[this.index!.order[position]].pts, recycle);
  }
  async referenceWitness(glueURL: string, wasmBinary?: Uint8Array, threads: DecodeThreads = 1) {
    this.check();
    this.setPlaybackReadAhead(false);
    if (this.timeline?.decoder.kind !== 'webcodecs') throw new MediaOpenError('decode', 'JS TS native decoder is not ready');
    const decoder = await this.createSoftware(this.index!, glueURL, wasmBinary, threads);
    const witness = this.makeTimeline(decoder);
    try { return await witness.at(this.index!.firstPts); }
    finally { witness.close(); }
  }
  private async replaceDecoder(decoder: PacketDecoder, pts = this.index!.firstPts) {
    this.setPlaybackReadAhead(false);
    const next = this.makeTimeline(decoder);
    let first:PacketFrame;
    try {first=await this.first(next,pts);}
    catch(error){next.close();throw error;}
    // Commit only after the candidate produced a valid actual frame. A failed
    // candidate leaves the previous decoder/source usable for transaction rollback.
    this.primed?.frame?.close(); this.timeline!.close();
    next.appendIndex(this.index!);
    this.timeline = next; this.primed = first;
    if (!this.indexComplete) { next.replaceIndex(this.index!); next.setGrowth(this.waitForGrowth); }
    this.outputSize = { width: first.width, height: first.height };
  }
  async switchToSoftware(glueURL: string, wasmBinary?: Uint8Array, threads: DecodeThreads = 1, replace = false, pts?: number) {
    this.check();
    if (replace || this.timeline!.decoder.kind === 'webcodecs')
      await this.replaceDecoder(await this.createSoftware(this.index!, glueURL, wasmBinary, threads), pts);
    return this.decoderInfo();
  }
  async switchToNative() {
    this.check();
    if (this.timeline!.decoder.kind === 'ffmpeg-wasm') {
      const native = await this.createNative(this.index!, this.source!.nativeConfig);
      if (native) await this.replaceDecoder(native);
    }
    return this.decoderInfo();
  }
  private setPlaybackReadAhead(enabled: boolean) {
    // The scan and the first frame share cached blocks. Keep speculative IO
    // off until the scanner relinquishes the reader.
    this.reader.setPlaybackReadAhead(enabled && this.indexComplete);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.primed?.frame?.close(); this.primed = null;
    try { this.timeline?.close(); }
    finally {
      this.timeline = undefined; this.document = undefined; this.index = undefined; this.statistics = undefined;this.prefix=undefined;
      this.controller.abort(); this.wakeIndex();
      if (this.indexOrigin === 'client') this.resumeTs?.();
      try { this.source?.close(); } finally {
        this.source = undefined;
        this.resumeTs = this.tsProgress = this.tsScan = undefined;
        this.startup = undefined;
        this.annexBStartup = undefined;
        this.indexTask = undefined;
        this.reader.close();
      }
    }
  }
}
