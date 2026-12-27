import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RangeReader } from '../../shared/media/io/range-reader.ts';
import { FlvCachedAudio, aacConfig } from '../../src/media/audio/flv-cached-audio.ts';
import { OpportunisticAudio } from '../../src/media/audio/opportunistic-audio.ts';
import type { FlvIndex } from '../../shared/media/containers/flv-demux.ts';
import type { MediaSource } from '../../src/media/contract.ts';
import type { CachedAudioBatch } from '../../shared/media/audio-types.ts';
import { CachedContainerAudio } from '../../src/media/audio/cached-container-audio.ts';
import { ObservedBytes } from '../../src/media/indexing/observed-bytes.ts';
import { TsCachedAudio } from '../../src/media/audio/ts-cached-audio.ts';
import { Mp4CachedMetadata } from '../../src/media/indexing/mp4-cached-metadata.ts';
import { Output, Mp4OutputFormat, BufferTarget, EncodedAudioPacketSource, EncodedPacket } from 'mediabunny';
import {
  AUDIO_BEHAVIOR_KEY, AUDIO_LAST_ENABLED_KEY, AudioAutoEnabler,
  audioPlaybackBehavior, lastAudioEnabled, rememberAudioEnabled,
  resetAudioPreferenceCache, setAudioPlaybackBehavior, shouldAutoEnableAudio,
} from '../../src/ui/audio-preference.ts';

function tag(type: number, time: number, payload: number[]) {
  const bytes = Buffer.alloc(payload.length + 15);
  bytes[0] = type; bytes.writeUIntBE(payload.length, 1, 3);
  bytes.writeUIntBE(time & 0xffffff, 4, 3); bytes[7] = Math.floor(time / 0x1000000);
  bytes.set(payload, 11); bytes.writeUInt32BE(payload.length + 11, bytes.length - 4);
  return bytes;
}
function fixture() {
  const header = Buffer.from([70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]);
  const config = tag(8, 0, [0xaf, 0, 0x11, 0x90]);
  const parts = [header, config]; const packets: FlvIndex['packets'] = [];
  let offset = header.length + config.length;
  for (let i = 0; i < 30; i++) {
    const pts = 2000 + i * 40, video = tag(9, pts, [0x17, 1, 0, 0, 0, 1, 2, 3]);
    packets.push({ offset: offset + 16, size: 3, pts: pts * 1000, dts: pts * 1000, key: true });
    const audio = tag(8, pts + 10, [0xaf, 1, 11, 22, 33]);
    parts.push(video, audio); offset += video.length + audio.length;
  }
  const index: FlvIndex = { codec: 'h264', description: new Uint8Array(), packets,
    order: packets.map((_, i) => i), firstPts: 2000000, duration: 1200000, durations: packets.map(() => 40000) };
  return { bytes: Buffer.concat(parts), index };
}

test('cache misses never fetch; cached observations do not issue another Range request', async () => {
  const { bytes, index } = fixture(); const original = globalThis.fetch; let reads = 0;
  globalThis.fetch = async () => { reads++; return new Response(bytes, { status: 206, headers: {
    'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}`, 'content-length': String(bytes.length) } }); };
  const reader = new RangeReader({ url: 'https://example.test/media.flv', size: bytes.length });
  try {
    const audio = new FlvCachedAudio(reader);
    assert.equal(reader.peek(0, 9), undefined); assert.deepEqual(audio.read(index, 2200000).packets, []); assert.equal(reads, 0);
    await reader.read(index.packets[0].offset, 3); audio.prime();
    const baselineReads = reads, result = audio.read(index, 2200000);
    assert.equal(result.config?.sampleRate, 48000); assert.equal(result.config?.numberOfChannels, 2);
    assert.ok(result.packets.length > 0); assert.equal(result.packets[0].ptsUs, 2130000);
    assert.ok(result.packets.every(p => p.ptsUs <= 2600000 && p.durationUs === 21333));
    assert.equal(reads, baselineReads);
    reader.close(); assert.equal(reader.peek(0, 9), undefined);
  } finally { reader.close(); globalThis.fetch = original; }
});

test('configuration survives startup eviction; incomplete tags are silent and traversal is bounded', () => {
  const { bytes, index } = fixture(); let startup = true, cut = bytes.length, peeks = 0;
  const observer = { peek(at: number, length: number) {
    peeks++; if (at < 0 || at + length > cut || (!startup && at < index.packets[0].offset - 16)) return;
    return bytes.subarray(at, at + length);
  } };
  const audio = new FlvCachedAudio(observer); audio.prime(); startup = false;
  assert.ok(audio.read(index, 2300000).packets.length); assert.equal(audio.read(index, 2800000).config?.codec, 'mp4a.40.2');
  cut = index.packets[0].offset + index.packets[0].size + 4;
  assert.deepEqual(audio.read(index, 2000000).packets, []);
  assert.ok(peeks < 300);
  assert.equal(aacConfig(Uint8Array.of(0x29, 0x90)), undefined, 'HE-AAC is not mislabeled as LC');
  assert.equal(aacConfig(Uint8Array.of(0x11, 0x98)), undefined, 'PCE/surround unsupported');
});

test('a changed AAC configuration disables optional audio, including after backward seek', () => {
  const { bytes, index } = fixture();
  const changed = Buffer.concat([bytes, tag(8, 3200, [0xaf, 0, 0x12, 0x10])]);
  const audio = new FlvCachedAudio({ peek(at, length) {
    if (at < 0 || at + length > changed.length) return;
    return changed.subarray(at, at + length);
  } });
  audio.prime(); assert.ok(audio.read(index, 2200000).packets.length);
  assert.deepEqual(audio.read(index, 3000000), { config: undefined, packets: [] });
  assert.deepEqual(audio.read(index, 2200000), { config: undefined, packets: [] });
});

test('container metadata cache misses are bounded and never obtain a file or URL reader', async () => {
  let peeks = 0;
  const audio = new CachedContainerAudio(1024 * 1024 * 1024, async () => { peeks++; return undefined; });
  assert.deepEqual(await audio.read(1000000), { config: undefined, packets: [] });
  assert.ok(peeks <= 5);
  const before = peeks; await audio.read(1100000); assert.equal(peeks, before, 'missing initialization is throttled');
  audio.dispose();
});

test('local observation only exposes consumed bytes, combines adjacent reads and releases enabled retention', () => {
  const cache = new ObservedBytes();
  assert.equal(cache.peek(0, 4), undefined);
  cache.add(0, Uint8Array.of(1, 2)); cache.add(2, Uint8Array.of(3, 4));
  assert.deepEqual(cache.peek(0, 4), Uint8Array.of(1, 2, 3, 4));
  assert.equal(cache.peek(0, 5), undefined);
  cache.setEnabled(true); cache.add(200000, new Uint8Array(256 * 1024).fill(5));
  for (let n = 0; n < 5; n++) cache.add(500000 + n * 256 * 1024, new Uint8Array(256 * 1024).fill(7));
  assert.deepEqual(cache.peek(200000, 2), Uint8Array.of(5, 5));
  cache.setEnabled(false); assert.equal(cache.peek(200000, 2), undefined);
  assert.deepEqual(cache.peek(500000 + 4 * 256 * 1024, 2), Uint8Array.of(7, 7), 'muted video cache still contains recent consumed bytes');
  assert.equal(cache.peek(-1, 1), undefined); assert.equal(cache.peek(0, 65537), undefined);
});

test('MP4 retains already consumed moov metadata after video block eviction, without retaining mdat', () => {
  const metadata = new Mp4CachedMetadata();
  const ftyp = Buffer.alloc(16); ftyp.writeUInt32BE(16); ftyp.write('ftyp', 4);
  const mdat = Buffer.alloc(8); mdat.writeUInt32BE(1024); mdat.write('mdat', 4);
  const moov = Buffer.alloc(8); moov.writeUInt32BE(12); moov.write('moov', 4);
  metadata.observe(0, ftyp); metadata.retainPrefix(ftyp);
  metadata.observe(16, mdat); metadata.observe(1040, moov); metadata.observe(1048, Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(metadata.peek(0, 16), ftyp);
  assert.deepEqual(metadata.peek(1048, 4), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(metadata.peek(1040, 8), moov);
  assert.equal(metadata.peek(16, 8), undefined); assert.equal(metadata.peek(1048, 5), undefined);
});

function tsPacket(pid: number, payload: number[], count = 0) {
  const bytes = Buffer.alloc(188, 255); bytes.set([0x47, 0x40 | (pid >> 8), pid & 255, 0x10 | count]); bytes.set(payload, 4); return bytes;
}
function pes(time: number) {
  const t = Math.round(time * 0.09);
  const timestamp = [0x21 | ((Math.floor(t / 1073741824) & 7) << 1), (t >>> 22) & 255,
    (((t >>> 15) & 127) << 1) | 1, (t >>> 7) & 255, ((t & 127) << 1) | 1];
  // AAC-LC, 48 kHz stereo, one 10-byte ADTS frame (7-byte header + payload).
  return [0, 0, 1, 0xc0, 0, 18, 0x80, 0x80, 5, ...timestamp, 255, 0xf1, 0x4c, 0x80, 1, 0x5f, 0xfc, 11, 22, 33];
}
test('TS reuses cached PAT/PMT and original PES time; missing windows remain silent', async () => {
  const pat = tsPacket(0, [0, 0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0, 0, 0, 0, 0]);
  const pmt = tsPacket(256, [0, 2, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe1, 1, 0xf0, 0, 15, 0xe1, 1, 0xf0, 0, 0, 0, 0, 0]);
  const bytes = Buffer.concat([pat, pmt, tsPacket(257, pes(2000000)), tsPacket(257, pes(2100000), 1)]);
  let available = true, reads = 0;
  const audio = new TsCachedAudio(async (offset, length) => { reads++; return available ? bytes.subarray(offset, offset + length) : undefined; },
    async () => [{ offset: 0, length: bytes.length }]);
  const result = await audio.read(2000000);
  const windows = Array.from({ length: 512 }, (_, i) => ({ offset: i * 65536, length: 65536, playback: i === 406 }));
  const requests: number[] = [];
  let observedPts: number | undefined, active = 0, peak = 0;
  const distant = new TsCachedAudio(async (offset, length) => {
    requests.push(offset);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    assert.ok(length <= 65536);
    if (offset === 0) return Buffer.concat([pat, pmt, tsPacket(8191, [])]);
    if (offset === windows[407].offset) return Buffer.concat([tsPacket(8191, []), tsPacket(257, pes(2000000)), tsPacket(257, pes(2100000), 1)]);
  }, async pts => { observedPts = pts; return windows; });
  assert.deepEqual((await distant.read(2000000)).packets.map(p => p.ptsUs), [2000000, 2100000]);
  assert.equal(observedPts, 2000000);
  assert.ok(peak <= 4, 'shared cache RPC reserves capacity for other readers');
  assert.ok(requests.length <= 8 && new Set(requests).size === requests.length);
  assert.ok(requests.includes(0) && requests.includes(windows[406].offset));
  peak = 0;
  const dedicated = new TsCachedAudio(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return undefined;
  }, async () => windows, 8);
  await dedicated.read(2000000);
  assert.equal(peak, 8, 'a dedicated MessagePort can probe the same windows in one batch');
  assert.equal(result.config?.sampleRate, 48000); assert.equal(result.config?.numberOfChannels, 2);
  assert.deepEqual(result.packets.map(p => p.ptsUs), [2000000, 2100000]);
  assert.deepEqual(result.packets[0].data, Uint8Array.of(11, 22, 33)); assert.ok(reads <= 8);
  available = false; assert.deepEqual((await audio.read(2100000)).packets, []);
  available = true;
  bytes[2 * 188 + 4 + 16] = 0x50; // ADTS sample rate changes to 44.1 kHz.
  assert.deepEqual((await audio.read(2000000)).packets, [], 'mixed configurations never share a decoder batch');
  bytes[2 * 188 + 4 + 16] = 0x4c;
  assert.deepEqual((await audio.read(2000000)).packets, [], 'backward seek cannot reuse a changed configuration');
});

class FakeBuffer {
  duration = 1024 / 48000;
  getChannelData() { return new Float32Array(1024); }
}
class FakeNode {
  onended: (() => void) | null = null; buffer?: FakeBuffer; stopped = false; starts: number[][] = [];
  connect() {} disconnect() {} stop() { this.stopped = true; }
  start(...values: number[]) { this.starts.push(values); }
}
class FakeContext {
  static created = 0; static instances: FakeContext[] = [];
  state = 'running'; currentTime = 0; destination = {}; nodes: FakeNode[] = [];
  constructor() { FakeContext.created++; FakeContext.instances.push(this); }
  async resume() { this.state = 'running'; } async suspend() { this.state = 'suspended'; }
  async close() { this.state = 'closed'; }
  createBuffer() { return new FakeBuffer(); }
  createBufferSource() { const node = new FakeNode(); this.nodes.push(node); return node; }
}
class FakeDecoder {
  static instances: FakeDecoder[] = []; static support = async () => ({ supported: true });
  static isConfigSupported() { return FakeDecoder.support(); }
  state = 'configured'; decodeQueueSize = 0;
  init: { output(frame: any): void; error(error: unknown): void };
  constructor(init: FakeDecoder['init']) { this.init = init; FakeDecoder.instances.push(this); }
  configure() {} close() { this.state = 'closed'; }
  decode(chunk: { timestamp: number }) {
    this.init.output({ timestamp: chunk.timestamp, sampleRate: 48000, numberOfChannels: 2, numberOfFrames: 1024,
      copyTo() {}, close() {} });
  }
}
class FakeChunk { timestamp: number; constructor(init: { timestamp: number }) { this.timestamp = init.timestamp; } }
const platform = { AudioContext: FakeContext, AudioDecoder: FakeDecoder, EncodedAudioChunk: FakeChunk } as any;
function source() {
  const requests: [number, number][] = [];
  const enabled: boolean[] = [];
  const media = { info: { firstPtsUs: 2000000, durationUs: 12000000 },
    setCachedAudioEnabled(value: boolean) { enabled.push(value); },
    requestCachedAudio(pts: number, generation: number) { requests.push([pts, generation]); } } as unknown as MediaSource;
  return { media, requests, enabled };
}
function batch(time: number): CachedAudioBatch {
  return { config: aacConfig(Uint8Array.of(0x11, 0x90)),
    packets: [{ ptsUs: time, durationUs: 21333, data: Uint8Array.of(1, 2) }] };
}
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

test('default output is inert; pause, seek generation, stalled video and selection stop old audio', async () => {
  const before = FakeContext.created, output = new OpportunisticAudio(() => {}, platform), a = source(), b = source();
  output.tick(0, 0, true); assert.equal(FakeContext.created, before); assert.equal(output.status, 'muted');
  assert.deepEqual(a.enabled, []);
  output.select(a.media); await settle(); output.tick(100000, 20000, true);
  assert.equal(a.requests[0][0], 80000);
  const generation = a.requests[0][1];
  a.media.onCachedAudio!(generation, batch(2100000)); await settle(); output.tick(100000, 20000, true);
  const context = FakeContext.instances.at(-1)!;
  assert.equal(context.nodes.length, 1); assert.equal(output.status, 'playing');
  output.tick(100000, 20000, false); assert.ok(context.nodes[0].stopped, 'video stall stops scheduled audio');
  output.pause(); const count = FakeDecoder.instances.length;
  a.media.onCachedAudio!(generation, batch(2500000)); await settle(); assert.equal(FakeDecoder.instances.length, count);
  output.select(b.media); assert.equal(a.media.onCachedAudio, undefined); await settle();
  assert.deepEqual(a.enabled, [true, false]); assert.deepEqual(b.enabled, [true]);
  output.tick(500000, 0, true); assert.equal(b.requests.length, 1);
  output.select(); assert.equal(b.media.onCachedAudio, undefined); assert.equal(output.status, 'muted');
  assert.deepEqual(b.enabled, [true, false]);
  assert.equal(context.state, 'suspended'); output.dispose();
});

test('consecutive audio joins without gaps or overlap when video ticks jitter', async () => {
  const output = new OpportunisticAudio(() => {}, platform), a = source();
  output.select(a.media); await settle(); output.tick(100000, 0, true);
  const context = FakeContext.instances.at(-1)!, generation = a.requests[0][1];
  const durationUs = 1024 / 48000 * 1e6;
  const ticks = [[2120000, 100000, 1], [2120000 + Math.round(durationUs) + 450, 114000, 1.016],
    [2120000 + Math.round(durationUs * 2), 136000, 1.034]];
  for (const [pts, position, time] of ticks) {
    a.media.onCachedAudio!(generation, batch(pts)); await settle();
    context.currentTime = time;
    output.tick(position, 0, true);
  }
  assert.equal(context.nodes.length, 3);
  assert.deepEqual(context.nodes[0].starts, [[1.020, 0]]);
  for (let i = 1; i < context.nodes.length; i++) {
    const prev = context.nodes[i - 1];
    assert.deepEqual(context.nodes[i].starts, [[prev.starts[0][0] + prev.buffer!.duration, 0]]);
  }
  output.dispose();
});

test('audio preserves a missing packet gap and reanchors after clock drift or a video stall', async () => {
  const output = new OpportunisticAudio(() => {}, platform), a = source();
  output.select(a.media); await settle(); output.tick(100000, 0, true);
  const context = FakeContext.instances.at(-1)!, generation = a.requests[0][1];
  const durationUs = 1024 / 48000 * 1e6;
  const ticks = [[2120000, 100000, 1], [2120000 + Math.round(durationUs * 2), 117000, 1.020],
    [2120000 + Math.round(durationUs * 3), 128000, 1.068]];
  for (const [pts, position, time] of ticks) {
    a.media.onCachedAudio!(generation, batch(pts)); await settle();
    context.currentTime = time;
    output.tick(position, 0, true);
  }
  assert.equal(context.nodes.length, 3);
  const missingGap = context.nodes[1].starts[0][0] - context.nodes[0].starts[0][0] - durationUs / 1e6;
  assert.ok(Math.abs(missingGap - durationUs / 1e6) < 1e-6, 'the missing packet stays silent for its source duration');
  assert.deepEqual(context.nodes[2].starts, [[1.124, 0]], 'a substantial clock drift realigns to video');
  output.tick(167000, 0, false);
  assert.ok(context.nodes.every(node => node.stopped));
  context.currentTime = 1.2;
  output.tick(167000, 0, true);
  assert.equal(context.nodes.length, 5);
  assert.equal(context.nodes[3].starts[0][0], 1.2, 'resumption discards the old audio clock');
  assert.ok(Math.abs(context.nodes[3].starts[0][1] - 0.004333) < 1e-6, 'resumption trims audio before the new position');
  output.dispose();
});

test('late codec probe cannot resurrect output after mute or seek; missing bytes do not wait', async () => {
  let resolve!: (result: { supported: boolean }) => void;
  FakeDecoder.support = () => new Promise(r => { resolve = r; });
  const output = new OpportunisticAudio(() => {}, platform), a = source();
  output.select(a.media); await settle(); output.tick(100000, 0, true);
  a.media.onCachedAudio!(a.requests[0][1], batch(2100000));
  const count = FakeDecoder.instances.length; output.select(); resolve({ supported: true }); await settle();
  assert.equal(FakeDecoder.instances.length, count); assert.equal(output.status, 'muted');
  output.dispose(); FakeDecoder.support = async () => ({ supported: true });
});

test('switch stops old node identities while new audio plays and rejects late old-generation output', async () => {
  const output = new OpportunisticAudio(() => {}, platform), a = source(), b = source();
  output.select(a.media); await settle(); output.tick(100000, 0, true);
  const oldReceive = a.media.onCachedAudio!, generation = a.requests[0][1];
  oldReceive(generation, batch(2100000)); await settle(); output.tick(100000, 0, true);
  const context = FakeContext.instances.at(-1)!, oldNodes = [...context.nodes];
  const oldDecoder = FakeDecoder.instances.at(-1)!;
  assert.equal(oldNodes.length, 1);
  output.select(b.media);
  assert.ok(oldNodes.every(node => node.stopped), 'old nodes stop synchronously');
  assert.equal(oldDecoder.state, 'closed');
  await settle(); output.tick(100000, 0, true);
  b.media.onCachedAudio!(b.requests[0][1], batch(2100000)); await settle(); output.tick(100000, 0, true);
  assert.equal(context.nodes.length, 2);
  assert.equal(context.nodes[1].stopped, false, 'new generation may already be audible');
  const decoders = FakeDecoder.instances.length;
  let closed = false;
  oldReceive(generation, batch(2120000));
  oldDecoder.init.output({ timestamp: 120000, numberOfFrames: 1024, sampleRate: 48000,
    numberOfChannels: 2, copyTo() { assert.fail('late old frame must not be copied'); }, close() { closed = true; } });
  await settle(); output.tick(120000, 0, true);
  assert.equal(FakeDecoder.instances.length, decoders);
  assert.equal(context.nodes.length, 2, 'old callbacks cannot schedule new nodes');
  assert.equal(closed, true, 'late old frame is released');
  output.dispose(); assert.ok(context.nodes.every(node => node.stopped));
});

test('CachedContainerAudio recovers after transient CacheMiss without poisoning subsequent reads', async () => {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const track = new EncodedAudioPacketSource('aac');
  output.addAudioTrack(track);
  await output.start();
  const config = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, description: Uint8Array.of(0x11, 0x90) };
  const step = 1024 / 48000;
  for (let i = 0; i < 40; i++) {
    await track.add(new EncodedPacket(new Uint8Array(256).fill(i + 1), 'key', i * step, step), i === 0 ? { decoderConfig: config } : undefined);
  }
  await output.finalize();
  const mp4 = new Uint8Array(target.buffer!);
  const mdatPos = Buffer.from(mp4).indexOf(Buffer.from('mdat')) + 4;
  assert.ok(mdatPos > 100);
  // First 10 packets (2560 bytes) simulate evicted audio at ptsUs - 100ms while later packets remain cached.
  let minMdatCached = mdatPos + 2560;
  const peeked: [number, number][] = [];
  const audio = new CachedContainerAudio(mp4.length, async (offset, length) => {
    peeked.push([offset, length]);
    if (offset >= mdatPos && offset < minMdatCached) return undefined;
    return mp4.slice(offset, offset + length);
  });
  try {
    // 250ms: ptsUs - 100ms (150ms, packet ~7) misses cache, but forward probe at 250ms (packet ~11) hits.
    const first = await audio.read(250000);
    assert.equal(first.config?.codec, 'mp4a.40.2');
    assert.ok(first.packets.length > 0, 'forward probe recovers cached packets after earlier eviction');
    assert.ok(first.packets[0].ptsUs >= 200000);
    // Advance eviction right past packet 20 and hit a CacheMiss at ~450ms; the very next read within 128 KiB must still succeed.
    minMdatCached = mdatPos + 20 * 256;
    const missed = await audio.read(300000);
    assert.ok(missed.packets.length > 0 && missed.packets[0].ptsUs >= Math.round(20 * step * 1e6),
      'read near evicted boundary recovers cached packets inside the scheduling window');
    // Force a full window miss, then restore cache slightly ahead (within mediabunny's old 128 KiB gapTolerance).
    minMdatCached = mp4.length;
    const empty = await audio.read(450000);
    assert.deepEqual(empty.packets, []);
    minMdatCached = mdatPos + 25 * 256;
    const recovered = await audio.read(600000);
    assert.ok(recovered.packets.length > 0, 'a transient CacheMiss never poisons subsequent audio reads');
    assert.ok(peeked.filter(([off]) => off >= mdatPos).every(([, len]) => len <= 512),
      'stateless source reads exact audio packet ranges without bridging intervening gaps');
  } finally { audio.dispose(); }
});

test('RangeReader audio observation extends cache retention without extra reads and shrinks on mute', async () => {
  const total = 12 * 1024 * 1024;
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (_input, init) => {
    requests++;
    const range = new Headers(init?.headers).get('range')!;
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(s), end = Number(e);
    const bytes = new Uint8Array(end - start + 1).fill(start & 255);
    return new Response(bytes, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(bytes.length) } });
  };
  const reader = new RangeReader({ url: 'https://example.test/high-bitrate.mp4', size: total });
  try {
    reader.setAudioObservation(true);
    for (let at = 0; at < 10 * 1024 * 1024; at += 256 * 1024) await reader.read(at, 64);
    const readsAfterScan = requests;
    assert.ok(reader.peek(0, 64), 'blocks beyond 8 MiB remain cached while audio observation is active');
    assert.equal(requests, readsAfterScan, 'peeking retained blocks never initiates extra reads');
    reader.setAudioObservation(false);
    assert.equal(reader.peek(0, 64), undefined, 'disabling audio observation immediately trims cache back to 8 MiB');
    assert.ok(reader.peek(9 * 1024 * 1024, 64), 'recent blocks within the 8 MiB base cache stay cached');
  } finally { reader.close(); globalThis.fetch = original; }
});

test('Mp4CachedMetadata retains multi-slice moov reads without retaining mdat', () => {
  const metadata = new Mp4CachedMetadata();
  const ftyp = Buffer.alloc(16); ftyp.writeUInt32BE(16); ftyp.write('ftyp', 4);
  const mdat = Buffer.alloc(8); mdat.writeUInt32BE(1024); mdat.write('mdat', 4);
  const moovHeader = Buffer.alloc(8); moovHeader.writeUInt32BE(24); moovHeader.write('moov', 4);
  metadata.observe(0, ftyp);
  metadata.observe(16, mdat);
  metadata.observe(1040, moovHeader);
  metadata.observe(1048, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
  metadata.observe(1056, Uint8Array.of(9, 10, 11, 12, 13, 14, 15, 16));
  assert.deepEqual(metadata.peek(1040, 8), moovHeader);
  assert.deepEqual(metadata.peek(1052, 8), Uint8Array.of(5, 6, 7, 8, 9, 10, 11, 12));
  assert.equal(metadata.peek(16, 8), undefined);
});

test('OpportunisticAudio unlock recovers a blocked context across pause and avoids dropping queued PCM', async () => {
  class BlockedContext extends FakeContext {
    allowResume = false;
    constructor() { super(); this.state = 'suspended'; }
    override async resume() { if (this.allowResume) this.state = 'running'; else throw new Error('NotAllowedError'); }
  }
  const blockedPlatform = { AudioContext: BlockedContext, AudioDecoder: FakeDecoder, EncodedAudioChunk: FakeChunk } as any;
  const events: string[] = [];
  const output = new OpportunisticAudio(() => {}, blockedPlatform, event => events.push(`${event.type}:${event.status}`));
  const a = source();
  output.select(a.media); await settle();
  assert.equal(output.status, 'blocked');
  const context = FakeContext.instances.at(-1) as BlockedContext;
  context.allowResume = true;
  // Simulate play() unlocking synchronously before an EOF seek calls pause().
  output.unlock();
  output.pause();
  await settle();
  assert.equal(output.status, 'waiting', 'unlock + pause recovers from blocked once context is running');
  output.tick(100000, 0, true);
  assert.equal(a.requests.length, 1);
  // Fill PCM queue to the 32-frame ceiling and confirm excess packets are NOT marked submitted.
  const generation = a.requests[0][1];
  const packets = Array.from({ length: 36 }, (_, i) => ({ ptsUs: 2110000 + i * 10000, durationUs: 10000, data: Uint8Array.of(i) }));
  a.media.onCachedAudio!(generation, { config: aacConfig(Uint8Array.of(0x11, 0x90)), packets });
  await settle();
  // Advance playhead so early frames schedule and drain, then deliver remaining packets again.
  context.currentTime = 1;
  output.tick(160000, 0, true);
  const playedBefore = output.playedPackets;
  assert.ok(playedBefore > 0);
  // Retire completed fake audio nodes before advancing to the remaining packets.
  for (const node of context.nodes) node.onended?.();
  a.media.onCachedAudio!(generation, { config: aacConfig(Uint8Array.of(0x11, 0x90)), packets: packets.slice(32) });
  await settle();
  context.currentTime = 1.4;
  output.tick(440000, 0, true);
  assert.ok(output.playedPackets > playedBefore, 'packets skipped by PCM ceiling remain eligible once queue drains');
  assert.ok(events.includes('status:blocked') && events.includes('status:playing'));
  output.dispose();
});

test('audio playback behavior preference and AudioAutoEnabler cover remember, off, and on modes', () => {
  const store = new Map<string, string>();
  const originalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  try {
    resetAudioPreferenceCache();
    assert.equal(audioPlaybackBehavior(), 'remember');
    assert.equal(lastAudioEnabled(), false);
    assert.equal(shouldAutoEnableAudio(), false);

    // Fresh profile stays muted even on first load.
    const enabler = new AudioAutoEnabler();
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }] }), null);

    // Explicit enable persists last state; removing the active track mid-session does not auto-enable a peer.
    enabler.manualToggle(true);
    assert.equal(store.get(AUDIO_LAST_ENABLED_KEY), 'true');
    assert.equal(shouldAutoEnableAudio(), true);
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }] }), null);

    // Clearing all tracks resets pending; next session auto-enables first audio-capable track (skipping confirmed silent tracks).
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [] }), null);
    assert.equal(enabler.reconcile({
      audioSlot: null,
      tracks: [
        { slot: 'A', opportunisticAudio: 'cached-container', trackMetadata: { audio: { presence: 'absent' } } },
        { slot: 'B', opportunisticAudio: 'cached-container', trackMetadata: { audio: { presence: 'present' } } },
      ],
    }), 'B');

    // Default off overrides remembered enabled state.
    setAudioPlaybackBehavior('off');
    assert.equal(store.get(AUDIO_BEHAVIOR_KEY), 'off');
    assert.equal(shouldAutoEnableAudio(), false);
    enabler.reconcile({ audioSlot: null, tracks: [] });
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }] }), null);

    // Default on overrides remembered muted state, while respecting manual mute inside the loaded session.
    rememberAudioEnabled(false);
    setAudioPlaybackBehavior('on');
    assert.equal(shouldAutoEnableAudio(), true);
    enabler.reconcile({ audioSlot: null, tracks: [] });
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }] }), 'A');
    enabler.manualToggle(false);
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }, { slot: 'B', opportunisticAudio: 'cached-container' }] }), null);
    enabler.reconcile({ audioSlot: null, tracks: [] });
    assert.equal(enabler.reconcile({ audioSlot: null, tracks: [{ slot: 'A', opportunisticAudio: 'cached-container' }] }), 'A');
  } finally {
    resetAudioPreferenceCache();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
  }
});
