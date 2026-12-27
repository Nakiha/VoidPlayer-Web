import { encodeBase64, decodeBase64 } from '../../shared/utils/base64.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffmpegRecordTiming, fillFrameTimes } from '../../src/media/indexing/ffmpeg-timing.ts';
import { FFMPEG_NO_TIMESTAMP, parseFfmpegIndex, serializeFfmpegIndex } from '../../shared/media/indexing/ffmpeg-index-cache.ts';

test('portable Base64 matches the host across unaligned buffers, chunk boundaries and all padding widths', () => {
  const bytes = Uint8Array.from({ length: 74000 }, (_, i) => (i * 53) & 255);
  for (const size of [0, 1, 2, 3, 24575, 24576, 24577, 73730]) {
    const part = bytes.subarray(5, 5 + size);
    const encoded = Buffer.from(part).toString('base64');
    assert.equal(encodeBase64(part), encoded);
    assert.deepEqual(decodeBase64(encoded, part.length), part);
    assert.equal(decodeBase64(encoded, part.length + 1), null);
  }
  for (const bad of [undefined, 1, 'A', 'AA=A', 'A===', 'A1==AD==', 'a\nAA', 'aézz', '__--']) assert.equal(decodeBase64(bad), null);
});

const metadata = {
  size: 1024, codec: 'mpeg2video', timeBaseNum: 1, timeBaseDen: 90000,
  width: 1280, height: 720, streamIndex: 0, indexerBuild: 'a'.repeat(40),
};

function records() {
  const bytes = new Uint8Array(96);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(0, 10n, true); view.setBigInt64(8, 9n, true);
  view.setBigInt64(16, 3000n, true); view.setBigInt64(24, 0n, true);
  view.setInt32(32, 100, true); view.setUint32(36, 3, true);
  view.setBigInt64(48, 20n, true); view.setBigInt64(56, 19n, true);
  view.setBigInt64(64, 3000n, true); view.setBigInt64(72, -1n, true);
  view.setInt32(80, 50, true); view.setUint32(84, 0, true);
  view.setBigUint64(40, 0n, true); view.setBigUint64(88, 1n, true);
  return bytes;
}

test('FFmpeg index documents round-trip v3 seek metadata and enforce stream/build identity', () => {
  const document = serializeFfmpegIndex(metadata, records());
  const parsed = parseFfmpegIndex(document, metadata.size, metadata);
  assert.ok(parsed);
  assert.equal(parsed.document.count, 2);
  assert.deepEqual([...parsed.records], [...records()]);
  assert.equal(parseFfmpegIndex(document, metadata.size + 1), null);
  assert.equal(parseFfmpegIndex(document, metadata.size, { codec: 'h264' }), null);
  assert.equal(parseFfmpegIndex(document, metadata.size, { streamIndex: 1 }), null);
  assert.equal(parseFfmpegIndex(document, metadata.size, { indexerBuild: 'b'.repeat(40) }), null);
});

test('FFmpeg v3 records reject invalid flags, packet positions, sizes, anchors, and PTS ordering', () => {
  for (const mutate of [
    (view: DataView) => view.setUint32(36, 4, true),
    (view: DataView) => view.setInt32(32, -1, true),
    (view: DataView) => view.setBigInt64(24, -2n, true),
    (view: DataView) => view.setUint32(36, 2, true),
    (view: DataView) => { view.setBigInt64(8, -9223372036854775808n, true); },
    (view: DataView) => view.setBigInt64(48, 9n, true),
  ]) {
    const bytes = records(), view = new DataView(bytes.buffer);
    mutate(view);
    assert.equal(parseFfmpegIndex(serializeFfmpegIndex(metadata, bytes), metadata.size), null);
  }
});

test('FFmpeg v3 keeps untimed packet sizes and rejects duplicate original ordinals and old ABI', () => {
  const bytes = records(), view = new DataView(bytes.buffer);
  view.setBigInt64(48, -9223372036854775808n, true);
  view.setBigInt64(56, -9223372036854775808n, true);
  const document = serializeFfmpegIndex(metadata, bytes);
  assert.ok(parseFfmpegIndex(document, metadata.size));
  assert.equal(parseFfmpegIndex({ ...document, schema: 2, recordBytes: 40 }, metadata.size), null);
  view.setBigUint64(88, 0n, true);
  assert.equal(parseFfmpegIndex(serializeFfmpegIndex(metadata, bytes), metadata.size), null);
});

test('damaged FFmpeg prefixes round-trip their terminal decode boundary and reject forged coverage', () => {
  const recovery = { indexIntegrity: 'prefix' as const, indexTruncatedAt: 900, indexEndDts: '19' };
  const document = serializeFfmpegIndex({ ...metadata, ...recovery }, records());
  assert.ok(parseFfmpegIndex(document, metadata.size));
  for (const patch of [
    { indexIntegrity: 'recovered' }, { indexIntegrity: 'complete' }, { indexTruncatedAt: -1 },
    { indexTruncatedAt: metadata.size }, { indexEndDts: undefined }, { indexEndDts: '18' },
    { indexEndDts: '-9223372036854775808' }, { indexEndDts: '9223372036854775808' },
  ]) assert.equal(parseFfmpegIndex({ ...document, ...patch }, metadata.size), null);
  const broken = records(); new DataView(broken.buffer).setBigInt64(56, -9223372036854775808n, true);
  assert.equal(parseFfmpegIndex(serializeFfmpegIndex({ ...metadata, ...recovery }, broken), metadata.size), null);
});

test('FFmpeg timing reads signed, unaligned v3 fields and excludes untimed packets without collapsing duplicates', () => {
  const data = new Uint8Array(3 * 48 + 1).subarray(1);
  const view = new DataView(data.buffer, data.byteOffset);
  view.setBigInt64(0, -100n, true);
  view.setBigInt64(16, 42n, true);
  view.setBigInt64(48, -100n, true);
  view.setBigInt64(64, -2n, true);
  view.setBigInt64(96, FFMPEG_NO_TIMESTAMP, true);
  assert.deepEqual(ffmpegRecordTiming(data), { ticks: [-100, -100], durations: [42, -2] });
  assert.throws(() => ffmpegRecordTiming(data.subarray(1)));
  view.setBigInt64(96, 2n ** 54n, true);
  assert.throws(() => ffmpegRecordTiming(data));
});

test('progressive timing only revisits the old tail and agrees with one-shot VFR durations', () => {
  const ticks: number[] = [], durations: number[] = [], relative: number[] = [], lengths: number[] = [];
  let conversions = 0;
  const us = (t: number) => Math.round(t * 1e6 / 90_000);
  for (let i = 0; i < 1024; i++) {
    ticks.push(i ? ticks[i - 1] + (i % 5) * 123 : -110);
    durations.push(i % 3 ? 0 : 250);
    fillFrameTimes(ticks, durations, relative, lengths, ticks[0], t => { conversions++; return us(t); });
  }
  assert.ok(conversions < ticks.length * 7, 'no prefix rescan');
  assert.deepEqual(relative, ticks.map(t => us(t) - us(ticks[0])));
  assert.deepEqual(lengths, ticks.map((t, i) => us(durations[i] || (i + 1 < ticks.length ? ticks[i + 1] - t : t - ticks[i - 1]))));
});

test('typed-array Base64 codecs are used when present, reject invalid input and never read adjacent bytes', t => {
  const encode = t.mock.fn(function (this: Uint8Array) { return Buffer.from(this).toString('base64'); });
  const decode = t.mock.fn((text: string) => {
    if (/[^A-Za-z0-9+/=\s]/.test(text)) throw new SyntaxError();
    return Uint8Array.from(atob(text), c => c.charCodeAt(0));
  });
  for (const [object, key, value] of [[Uint8Array, 'fromBase64', decode], [Uint8Array.prototype, 'toBase64', encode]] as const) {
    const previous = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(object, key, previous);
      else Reflect.deleteProperty(object, key);
    });
  }
  const bytes = new Uint8Array([99, 0, 255, 238, 30, 99]).subarray(1, 5);
  assert.equal(encodeBase64(bytes), 'AP/uHg==');
  assert.equal(encode.mock.callCount(), 1);
  assert.equal(decodeBase64('AP/uHg==', 3), null);
  assert.equal(decode.mock.callCount(), 0, 'reject size mismatches before allocating the decoded buffer');
  assert.deepEqual(decodeBase64('AP/uHg==', 4), bytes);
  assert.equal(decode.mock.callCount(), 1);
  for (const value of ['    ', 'AA==    ', 'AA==AA==', 'AAA=', 'AAA ', '__--', 'A1==AD==', 'a\nAA', 'aézz']) {
    if (value === 'AAA=') assert.deepEqual(decodeBase64(value), new Uint8Array(2));
    else assert.equal(decodeBase64(value), null, value);
  }
});
