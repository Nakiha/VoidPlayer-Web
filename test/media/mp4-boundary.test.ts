import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RangeReader } from '../../shared/media/io/range-reader.ts';
import { readMp4Configurations } from '../../shared/media/containers/mp4-config.ts';
import { Mp4Engine } from '../../src/media/decoding/mp4-engine.ts';
import { mp4BoundaryFixture } from '../../scripts/mp4-boundary-fixture.ts';
import { inspectMp4Playback } from '../../shared/media/containers/mp4-playback.ts';
import { parseMp4Playback, serializeMp4Playback } from '../../shared/media/indexing/mp4-playback-index.ts';

const fixture = await mp4BoundaryFixture();

test('a noncontiguous tkhd ID still selects the first video track for playback', async () => {
  const bytes = Buffer.from(fixture.valid);
  const header = bytes.indexOf('tkhd');
  assert.ok(header > 0);
  const idOffset = header + (bytes[header + 4] === 1 ? 24 : 16);
  assert.equal(bytes.readUInt32BE(idOffset), 1);
  bytes.writeUInt32BE(47, idOffset);
  const reader = new RangeReader({ file: new Blob([bytes]) });
  try {
    const playback = await inspectMp4Playback(reader);
    assert.equal(playback.index.packets.length, 20);
    await assert.rejects(readMp4Configurations(reader, 1), /未找到/);
  } finally { reader.close(); }
});

test('empty video tracks excluded by the demuxer cannot steal a playable MP4 ordinal', async () => {
  const bytes = Buffer.from(fixture.valid);
  const moov = bytes.indexOf('moov') - 4, track = bytes.indexOf('trak') - 4;
  const padding = moov + bytes.readUInt32BE(moov) - 9 * 1024 * 1024;
  assert.equal(bytes.toString('ascii', padding + 4, padding + 8), 'free');
  const length = bytes.readUInt32BE(track);
  // Insert two incomplete tracks in the existing padding. Packet locations,
  // chunk offsets and the original movie length all remain unchanged.
  bytes.copy(bytes, track + 2 * length, track, padding);
  for (const [index, absent] of ['mdhd', 'stsd'].entries()) {
    const start = track + index * length;
    const copy = bytes.subarray(start, start + length);
    if (index) bytes.copy(copy, 0, track + 2 * length, track + 3 * length);
    const tkhd = copy.indexOf('tkhd');
    copy.writeUInt32BE(41 + index, tkhd + (copy[tkhd + 4] === 1 ? 24 : 16));
    assert.ok(copy.indexOf(absent) > 0);
    copy.write('free', copy.indexOf(absent));
    if (absent === 'mdhd') copy.write('xxxx', copy.indexOf('avc1'));
  }
  bytes.writeUInt32BE(9 * 1024 * 1024 - 2 * length, padding + 2 * length);
  bytes.write('free', padding + 2 * length + 4);
  const reader = new RangeReader({ file: new Blob([bytes]) });
  try {
    const playback = await inspectMp4Playback(reader);
    assert.equal(playback.trackMetadata.video?.length, 1);
    assert.equal(playback.index.packets.length, 20);
    assert.deepEqual(await readMp4Configurations(reader, { number: 1 }), await readMp4Configurations(reader, 1));
    await assert.rejects(readMp4Configurations(reader, { number: 2 }), /未找到/);
  } finally { reader.close(); }
});

test('MP4 playback indexes persist original demux clocks and reject missing or corrupt metadata', async () => {
  const reader = new RangeReader({ file: new Blob([fixture.valid]) });
  try {
    const playback = await inspectMp4Playback(reader);
    assert.equal(playback.trackMetadata.container, 'MP4');
    assert.equal(playback.trackMetadata.audio.presence, 'absent');
    const doc = serializeMp4Playback(playback, reader.size, 'fixture');
    assert.deepEqual(parseMp4Playback(JSON.parse(JSON.stringify(doc)), reader.size, 'fixture').trackMetadata, playback.trackMetadata);
    for (const mutate of [
      (d: typeof doc) => { delete (d as Partial<typeof doc>).trackMetadata; },
      (d: typeof doc) => { d.trackMetadata.video![0].timeBase!.denominator = 0; },
      (d: typeof doc) => { d.trackMetadata.audio.presence = 'present'; },
    ]) {
      const corrupt = structuredClone(doc);mutate(corrupt);
      assert.throws(() => parseMp4Playback(corrupt, reader.size, 'fixture'), /播放索引无效/);
    }
  } finally { reader.close(); }
});

test('appended MP4 garbage preserves all verified samples and exact seek pixels', async () => {
  const glue = new URL('../../public/vendor/voidplayer-core/voidplayer-core.js', import.meta.url).href;
  const wasm = await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm', import.meta.url));
  const clean = new Mp4Engine({ file: new Blob([fixture.valid]) });
  const hash = (frame: Awaited<ReturnType<Mp4Engine['at']>>) => createHash('sha256').update(new Uint8Array(frame.pixels!)).digest('hex');
  try {
    const normal = await clean.open(glue, wasm);
    const expected = new Map<number, string>();
    for (const time of normal.times) expected.set(time, hash(await clean.at(time + normal.firstPtsUs)));
    for (const garbage of [Buffer.alloc(3, 0xa5), Buffer.alloc(5828, 0xa5), Buffer.alloc(190 * 1024, 0xa5)]) {
      const damaged = new Mp4Engine({ file: new Blob([fixture.valid, garbage]) });
      try {
        const info = await damaged.open(glue, wasm);
        assert.equal(info.indexIntegrity, 'recovered');
        assert.equal(info.durationUs, normal.durationUs);
        assert.deepEqual(info.times, normal.times);
        assert.match(info.indexWarning!, /异常数据/);
        for (const time of [...info.times, 0, info.times.at(-1)!])
          assert.equal(hash(await damaged.at(time + info.firstPtsUs)), expected.get(time));
      } finally { damaged.close(); }
    }
  } finally { clean.close(); }
});
test('only top-level mdat overstatement is recoverable; missing suffix samples are excluded', async () => {
  for (const mode of ['valid', 'oversized', 'missing-sample', 'bad-moov', 'bad-child']) {
    const bytes = Buffer.from(mode === 'valid' ? fixture.valid : fixture.oversized);
    if (mode === 'bad-moov') bytes.writeUInt32BE(bytes.length + 100, fixture.moov);
    if (mode === 'bad-child') bytes.writeUInt32BE(bytes.length + 100, fixture.moov + 8);
    const input = mode === 'missing-sample' ? bytes.subarray(0, bytes.length - 1000) : bytes;
    const reader = new RangeReader({ file: new Blob([input]) });
    try {
      if (['bad-moov', 'bad-child'].includes(mode)) await assert.rejects(readMp4Configurations(reader, 1), /越界|样本缺失/);
      else {
        const config = await readMp4Configurations(reader, 1);
        assert.equal(config.sampleSizes!.length, 20);
        assert.equal(!!config.warning, mode !== 'valid');
        const available = config.availableSamples!;
        assert.equal(available < 20, mode === 'missing-sample');
        assert.ok(config.sampleOffsets!.slice(0, available).every((p, i) => p >= fixture.mdat + 16 && p + config.sampleSizes![i] <= input.length));
      }
    } finally { reader.close(); }
  }
});

test('real packet decoding retains a usable overdeclared mdat and exposes its warning', async () => {
  const engine = new Mp4Engine({ file: new Blob([fixture.oversized]) });
  try {
    const info = await engine.open(new URL('../../public/vendor/voidplayer-core/voidplayer-core.js', import.meta.url).href,
      await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm', import.meta.url)));
    assert.match(info.indexWarning!, /mdat/); assert.equal(info.width, 160);
    for (const pts of [0, 1500000, 0]) {
      const frame = await engine.at(pts); assert.equal(frame.pts, pts); assert.equal(frame.pixels!.byteLength, 160 * 96 * 1.5);
    }
  } finally { engine.close(); }
});

for (const variant of ['valid', 'oversized'] as const) test(`real JS packet Range opens 9 MiB moov, ${variant} mdat and seeks`, { timeout: 30000 }, async t => {
  const bytes = fixture[variant]; let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec((options.headers as Record<string, string>).Range)!;
    assert.ok(+b - +a + 1 <= 256 * 1024); requests++;
    return new Response(bytes.subarray(+a, +b + 1), { status: 206, headers: { 'Content-Range': `bytes ${a}-${b}/${bytes.length}` } });
  });
  const engine=new Mp4Engine({url:'https://test.invalid/video',size:bytes.length});
  try{
    const info=await engine.open(new URL('../../public/vendor/voidplayer-core/voidplayer-core.js',import.meta.url).href,await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm',import.meta.url)),true);
    assert.equal(info.times.length,20);
    for(const index of [0,15,19,0]){const frame=await engine.extract(index);assert.equal(frame.pixels!.byteLength,160*96*1.5);frame.frame?.close();}
    assert.ok(requests>0);
  }finally{engine.close();}
});


test('truncated MP4 indexes and decodes only complete samples, including repeat seeks', async () => {
  const reader = new RangeReader({ file: new Blob([fixture.valid]) });
  const table = await readMp4Configurations(reader, 1); reader.close();
  // Cut halfway through sample 13; neither that packet nor the suffix may be read.
  const bytes = fixture.valid.subarray(0, table.sampleOffsets![13] + Math.floor(table.sampleSizes![13] / 2));
  const engine = new Mp4Engine({ file: new Blob([bytes]) });
  try {
    const info = await engine.open(new URL('../../public/vendor/voidplayer-core/voidplayer-core.js', import.meta.url).href,
      await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm', import.meta.url)));
    assert.match(info.indexWarning!, /前 10 个完整视频包/);
    assert.equal(info.durationUs, 1000000);
    for (const pts of [0, 900000, 500000, 0]) {
      const frame = await engine.at(pts);
      assert.equal(frame.pts, pts); assert.equal(frame.pixels!.byteLength, 160 * 96 * 1.5);
    }
  } finally { engine.close(); }
});

test('truncation recovery rejects arbitrary offsets and an empty video prefix without fallback', async () => {
  for (const mode of ['outside-mdat', 'empty']) {
    const bytes = Buffer.from(fixture.oversized);
    if (mode === 'outside-mdat') {
      const at = bytes.indexOf(Buffer.from('stco'));
      bytes.writeUInt32BE(1, at + 12); // First chunk points into the file header.
    }
    const reader = new RangeReader({ file: new Blob([mode === 'empty' ? bytes.subarray(0, fixture.mdat + 16) : bytes]) });
    try {
      await assert.rejects(readMp4Configurations(reader, 1), (error: any) => error.stage === 'input' && /无法安全恢复/.test(error.message));
    } finally { reader.close(); }
  }
});


test('co64 with B-frame reordering keeps decode-order prefix and presentation timestamps', async () => {
  const source = await mp4BoundaryFixture(2, true);
  const reader = new RangeReader({ file: new Blob([source.valid]) });
  const table = await readMp4Configurations(reader, 1); reader.close();
  assert.ok(source.valid.includes(Buffer.from('co64')));
  assert.ok(new Set(table.compositionOffsets).size > 1);
  const bytes = source.valid.subarray(0, table.sampleOffsets![13] + 1);
  const engine = new Mp4Engine({ file: new Blob([bytes]) });
  const oracle = new Mp4Engine({ file: new Blob([source.valid]) });
  try {
    const glue = new URL('../../public/vendor/voidplayer-core/voidplayer-core.js', import.meta.url).href;
    const wasm = await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm', import.meta.url));
    const info = await engine.open(glue, wasm);
    await oracle.open(glue, wasm);
    assert.match(info.indexWarning!, /前 10 个完整视频包/);
    assert.equal(info.times.length, 10);
    assert.ok(info.durationUs < 2000000);
    for (const pts of [...info.times, 0, info.times.at(-1)!]) {
      const frame = await engine.at(pts + info.firstPtsUs);
      assert.equal(frame.pts, pts + info.firstPtsUs);
      assert.equal(frame.pixels!.byteLength, 160 * 96 * 1.5);
      assert.deepEqual(new Uint8Array(frame.pixels!), new Uint8Array((await oracle.at(frame.pts)).pixels!), 'retained reordered frames keep the original pixels');
    }
  } finally { engine.close(); oracle.close(); }
});

test('duplicate MP4 PTS retains all decode packets, warns, validates index roundtrip, and decodes cleanly', async () => {
  const source = await mp4BoundaryFixture(2, true);
  const bytes = Buffer.from(source.valid);
  // Locate the stbl/ctts box and force one later sample's composition time to collide with its predecessor.
  const cttsAt = bytes.indexOf(Buffer.from('ctts'));
  assert.ok(cttsAt > 4);
  const cttsStart = cttsAt - 4;
  const entryCount = bytes.readUInt32BE(cttsStart + 12);
  assert.ok(entryCount >= 5);
  // Find two consecutive 1-sample entries (index i and i+1) and adjust sample i+1's offset down by one frame delta.
  const sttsAt = bytes.indexOf(Buffer.from('stts'));
  assert.ok(sttsAt > 4);
  const sampleDelta = bytes.readUInt32BE(sttsAt - 4 + 20);
  let patched = false;
  for (let i = 1; i + 1 < entryCount; i++) {
    const aPos = cttsStart + 16 + i * 8, bPos = aPos + 8;
    const countA = bytes.readUInt32BE(aPos), countB = bytes.readUInt32BE(bPos);
    const offA = bytes.readUInt32BE(aPos + 4), offB = bytes.readUInt32BE(bPos + 4);
    if (countA === 1 && countB === 1 && offA >= sampleDelta && offB !== offA - sampleDelta) {
      // Setting offB = offA - sampleDelta gives sample (i+1) the exact same PTS as sample i:
      // (dts_i + sampleDelta) + (offA - sampleDelta) === dts_i + offA.
      bytes.writeUInt32BE(offA - sampleDelta, bPos + 4);
      patched = true;
      break;
    }
  }
  assert.ok(patched, 'expected consecutive single-sample ctts entries to inject a duplicate PTS');

  const reader = new RangeReader({ file: new Blob([bytes]) });
  try {
    const playback = await inspectMp4Playback(reader);
    assert.equal(playback.index.packets.length, 20);
    assert.equal(playback.index.order.length, 20);
    assert.equal(playback.index.displayOrder?.length, 19);
    assert.ok(playback.index.durations.every(d => d > 0));
    assert.match(playback.indexWarning!, /1 个重复 PTS/);

    const doc = serializeMp4Playback(playback, reader.size, 'dup-fixture');
    const parsed = parseMp4Playback(JSON.parse(JSON.stringify(doc)), reader.size, 'dup-fixture');
    assert.deepEqual(parsed.index.displayOrder, playback.index.displayOrder);
    assert.equal(parsed.indexWarning, playback.indexWarning);

    // Corrupt duplicate-order index (non-permutation), missing displayOrder, or mismatched displayOrder must be rejected.
    const dupPos = playback.index.order.findIndex((p, i) => i > 0 && playback.index.packets[p].pts === playback.index.packets[playback.index.order[i - 1]].pts);
    assert.ok(dupPos > 0);
    for (const mutate of [
      (d: typeof doc) => { d.index.order[dupPos] = d.index.order[dupPos - 1]; },
      (d: typeof doc) => { delete d.index.displayOrder; },
      (d: typeof doc) => { d.index.displayOrder = d.index.order.slice(); },
    ]) {
      const corrupt = structuredClone(doc); mutate(corrupt);
      assert.throws(() => parseMp4Playback(corrupt, reader.size, 'dup-fixture'), /播放索引无效/);
    }
    // Clean MP4 must reject an unexpected displayOrder field.
    const cleanReader = new RangeReader({ file: new Blob([fixture.valid]) });
    try {
      const cleanDoc = serializeMp4Playback(await inspectMp4Playback(cleanReader), cleanReader.size, 'clean');
      const corruptClean = structuredClone(cleanDoc);
      corruptClean.index.displayOrder = corruptClean.index.order.slice();
      assert.throws(() => parseMp4Playback(corruptClean, cleanReader.size, 'clean'), /播放索引无效/);
    } finally { cleanReader.close(); }

    const collidingPts = playback.index.packets[playback.index.order[dupPos]].pts;
    const engine = new Mp4Engine({ file: new Blob([bytes]) });
    try {
      const glue = new URL('../../public/vendor/voidplayer-core/voidplayer-core.js', import.meta.url).href;
      const wasm = await readFile(new URL('../../public/vendor/voidplayer-core/voidplayer-core.wasm', import.meta.url));
      const info = await engine.open(glue, wasm);
      assert.equal(info.times.length, 19);
      assert.equal(info.durations.length, 19);
      assert.ok(info.durations.every(d => d > 0));
      assert.match(info.indexWarning!, /1 个重复 PTS/);

      const first = await engine.at(info.firstPtsUs);
      assert.ok(first.packetPicture, 'unique PTS frame preserves exact picture identity');
      const hit = await engine.at(collidingPts);
      assert.equal(hit.pts, collidingPts);
      assert.equal(hit.packetPicture, undefined, 'colliding PTS frame must not claim exact picture identity');
      let cur = first, steps = 1;
      while (true) {
        const next = await engine.next(cur.pts);
        if (!next) break;
        assert.ok(next.pts > cur.pts);
        cur = next;
        steps++;
      }
      assert.ok(steps >= 18);
      const tail = await engine.extract(info.times.length - 1);
      assert.equal(tail.pts, info.times.at(-1)! + info.firstPtsUs);
    } finally { engine.close(); }
  } finally { reader.close(); }
});
