import type {AudioPeek} from '../../../shared/media/audio-types.ts';
export type {AudioPeek} from '../../../shared/media/audio-types.ts';
import { Input, Source, MP4, QTFF, MATROSKA, WEBM, MPEG_TS, EncodedPacketSink, MpegTsInputFormat } from 'mediabunny';
import type { CachedAudioBatch, CachedAudioConfig, CachedWindow } from '../../../shared/media/audio-types.ts';


import { TsCachedAudio } from './ts-cached-audio.ts';
class CacheMiss extends Error {}

/** Stateless cache-only Source for Mediabunny. CustomSource's ReadOrchestrator
 * retains errored workers and merges reads across a 128 KiB gapTolerance, which
 * reads intervening video bytes and permanently poisons subsequent audio reads
 * after a single transient CacheMiss. */
class CachedPeekSource extends Source {
  private readonly size: number;
  private readonly readRange: (start: number, end: number) => Promise<Uint8Array>;
  constructor(size: number, readRange: (start: number, end: number) => Promise<Uint8Array>) {
    super(); this.size = size; this.readRange = readRange;
  }
  _getFileSize() { return this.size; }
  async _read(start: number, end: number) {
    if (start < 0 || end < start || end > this.size) return null;
    const bytes = await this.readRange(start, end);
    return { bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset: start };
  }
  _dispose() {}
}

/** Runs in a separate optional worker. The only byte API observes the video cache.
 * No URL/Blob source, decoder, full packet iteration or media IO is available. */
export class CachedContainerAudio {
  private input?: Input;
  private ts?: TsCachedAudio;
  private sink?: EncodedPacketSink;
  private config?: CachedAudioConfig;
  private budget = 0;
  private calls = 0;
  private retryAt = 0;
  private size: number;
  private peek: AudioPeek;
  private windows: (ptsUs: number) => Promise<CachedWindow[]>;
  private parallel: 4 | 8;
  constructor(size: number, peek: AudioPeek, windows: (ptsUs: number) => Promise<CachedWindow[]> = async () => [],
    container?: string, parallel: 4 | 8 = 4) {
    this.parallel = parallel;
    this.size = size; this.peek = peek; this.windows = windows;
    if (container === 'mpegts') this.ts = new TsCachedAudio(peek, windows, this.parallel);
  }
  private createInput() {
    return new Input({ formats: [MP4, QTFF, MATROSKA, WEBM, MPEG_TS], source: new CachedPeekSource(this.size, async (start, end) => {
      const length = end - start;
      if (!Number.isSafeInteger(length) || length < 0 || length > this.budget || ++this.calls > 128) throw new CacheMiss();
      this.budget -= length;
      const parts: Uint8Array[] = [];
      for (let at = start; at < end; at += 65536) {
        const bytes = await this.peek(at, Math.min(65536, end - at));
        if (!bytes) throw new CacheMiss();
        parts.push(bytes);
      }
      const result = new Uint8Array(length); let at = 0;
      for (const bytes of parts) { result.set(bytes, at); at += bytes.length; }
      return result;
    }) });
  }
  async read(ptsUs: number): Promise<CachedAudioBatch> {
    const packets: CachedAudioBatch['packets'] = [];
    if (!Number.isSafeInteger(ptsUs) || performance.now() < this.retryAt) return { packets };
    this.budget = this.sink ? 512 * 1024 : 8 * 1024 * 1024; this.calls = 0;
    try {
      if (this.ts) return await this.ts.read(ptsUs);
      if (!this.sink) {
        this.input ??= this.createInput();
        if (await this.input.getFormat() instanceof MpegTsInputFormat) {
          this.ts ??= new TsCachedAudio(this.peek, this.windows, this.parallel); return await this.ts.read(ptsUs);
        }
        const track = await this.input.getPrimaryAudioTrack();
        const config = await track?.getDecoderConfig();
        if (!track || !config || config.numberOfChannels > 2) { this.retryAt = Infinity; return { packets }; }
        const raw = config.description;
        const description = !raw ? new Uint8Array() : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice() : new Uint8Array(raw).slice();
        this.config = { codec: config.codec, sampleRate: config.sampleRate, numberOfChannels: config.numberOfChannels, description };
        this.sink = new EncodedPacketSink(track);
      }
      // If an earlier block at ptsUs - 100 ms was evicted, probe forward inside
      // the active scheduling window rather than aborting the whole read.
      const probes = ptsUs > 100000
        ? [ptsUs - 100000, ptsUs, ptsUs + 100000, ptsUs + 200000, ptsUs + 300000]
        : [0, 100000, 200000, 300000];
      let packet = null;
      for (const probe of probes) {
        try {
          packet = await this.sink.getPacket(probe / 1e6);
          if (!packet && probe <= 100000) packet = await this.sink.getFirstPacket();
          if (packet) break;
        } catch (error) {
          if (!(error instanceof CacheMiss)) throw error;
        }
      }
      for (let n = 0; packet && n < 48 && packets.length < 32; n++) {
        const timestamp = Math.round(packet.timestamp * 1e6), duration = Math.round(packet.duration * 1e6);
        if (timestamp > ptsUs + 400000) break;
        if (packet.data.length > 16384) break;
        if (timestamp + duration > ptsUs - 100000) packets.push({ ptsUs: timestamp, durationUs: duration, data: packet.data.slice() });
        try { packet = await this.sink.getNextPacket(packet); }
        catch (error) { if (error instanceof CacheMiss) break; throw error; }
      }
    } catch {
      // Failed initialization promises cannot be reused when video later fills a gap.
      if (!this.sink) { this.input?.dispose(); this.input = undefined; this.retryAt = performance.now() + 500; }
    }
    return { config: this.config, packets };
  }
  dispose() { this.input?.dispose(); this.input = undefined; this.sink = undefined; this.config = undefined; this.ts = undefined; }
}
