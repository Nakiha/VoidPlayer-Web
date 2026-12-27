import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admitReferenceSource, referenceSource, offerVerifiedFrame } from '../../src/media/policy/reference-source.ts';
import { createVerifiedFrameHandoff } from '../../src/media/decoding/verified-frame-handoff.ts';
import { rgbaDescription } from '../../shared/media/frame-description.ts';
import type { DecodedFrame, MediaSource } from '../../src/media/contract.ts';

const color = { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: false };

function yuvFrame(width: number): DecodedFrame {
  const height = 2;
  const chromaWidth = Math.ceil(width / 2);
  const lumaBytes = width * height;
  const pixels = new Uint8ClampedArray(lumaBytes + chromaWidth * 2);
  const description = rgbaDescription(width, height, {
    format: 'YUV',
    byteLength: pixels.byteLength,
    color,
    yuv: {
      bitDepth: 8, bitShift: 0, subsampleX: 1, subsampleY: 1, semiplanar: false, chromaLocation: 1,
      planes: [
        { offset: 0, stride: width, width, height },
        { offset: lumaBytes, stride: chromaWidth, width: chromaWidth, height: 1 },
        { offset: lumaBytes + chromaWidth, stride: chromaWidth, width: chromaWidth, height: 1 },
      ],
    },
  });
  return {
    ptsUs: 0, sourcePtsUs: 0, durationUs: 1, width, height, byteSize: pixels.byteLength,
    kind: 'yuv', pixels, description, close() {},
  };
}

function mediaSource(decoder: string, width: number) {
  let disposed = 0, frameAtCalls = 0, frameCloseCalls = 0;
  let lastFrame: DecodedFrame | undefined;
  const source = {
    info: { decoder },
    frameAt: async () => {
      frameAtCalls++;
      lastFrame = yuvFrame(width);
      const close = lastFrame.close;
      lastFrame.close = () => { frameCloseCalls++; close(); };
      return lastFrame;
    },
    framesAfter: async () => [],
    async *framesFrom() { yield yuvFrame(width); },
    dispose() { disposed++; },
  } as unknown as MediaSource;
  return { source, disposeCount: () => disposed, frameAtCalls: () => frameAtCalls, frameCloseCalls: () => frameCloseCalls, lastFrame: () => lastFrame };
}

test('reference rejection closes each member of an owned batch exactly once', async () => {
  const { source } = mediaSource('ffmpeg-wasm', 2);
  const closed = [0, 0, 0];
  source.framesAfter = async () => closed.map((_, i) => ({
    ...yuvFrame(2), kind: i === 1 ? 'rgba8' : 'yuv', close() { closed[i]++; },
  }));
  const checked = referenceSource(source);
  await assert.rejects(checked.framesAfter(0, 3), /自有色彩/);
  assert.deepEqual(closed, [1, 1, 1]);
  checked.dispose();
});

test('reference views compose over a read-only decoder and forward metadata and observers to the owner', async () => {
  const { source, disposeCount } = mediaSource('ffmpeg-wasm', 2);
  let queries = 0, closed = 0, notified = 0;
  source.requestCachedMetadata = async function() { assert.equal(this, source); queries++; };
  for (const key of ['frameAt', 'framesAfter', 'framesFrom', 'dispose']) Object.defineProperty(source, key, { writable: false });
  const checked = referenceSource(source), first = { ...yuvFrame(2), close() { closed++; } };
  const offered = offerVerifiedFrame(checked, first);
  assert.notEqual(checked, source);
  offered.onInfoChange = () => { notified++; };
  source.onInfoChange?.();
  assert.equal(notified, 1);
  await offered.requestCachedMetadata?.();
  assert.equal(queries, 1);
  const frame = await offered.frameAt(1);
  assert.notEqual(frame, first);
  assert.equal(closed, 1);
  frame.close();
  offered.dispose();
  assert.equal(disposeCount(), 1);
});

class IdleWorker {
  terminate() {}
}

test('a verified origin frame transfers ownership once and is never served for a different target', () => {
  const slot = createVerifiedFrameHandoff();
  let closed = 0;
  const frame = () => ({ ...yuvFrame(2), close() { closed++; } });
  const first = frame();
  slot.offer(first);
  assert.equal(slot.take(0), first);
  assert.equal(slot.take(0), undefined);
  slot.clear();
  assert.equal(closed, 0, 'handed-off frames belong to the caller');
  first.close();
  slot.offer(frame());
  assert.equal(slot.take(1), undefined);
  assert.equal(closed, 2, 'a nonzero seek releases the unconsumed origin');
  slot.offer(frame());
  slot.offer(frame());
  assert.equal(closed, 3, 'replacement closes the old origin');
  slot.clear();
  slot.clear();
  assert.equal(closed, 4, 'invalidating an unconsumed origin closes it once');
});

test('verified frame delivery uses the finalized namespace without inventing or changing its AU witness', () => {
  let version = 'temporary', closed = 0;
  const slot = createVerifiedFrameHandoff(() => version);
  const sourcePicture = { sourceVersion: version, stream: 'video', configuration: 2, au: 17, picture: 0 as const, layer: 0 as const, field: 'frame' as const };
  slot.offer({ ...yuvFrame(2), sourcePicture, close() { closed++; } });
  version = 'library@version';
  const delivered = slot.take(0)!;
  assert.deepEqual(delivered.sourcePicture, { ...sourcePicture, sourceVersion: version });
  delivered.close();
  slot.clear();
  assert.equal(closed, 1);
  slot.offer(yuvFrame(2));
  assert.equal(slot.take(0)?.sourcePicture, undefined, 'an unverified frame never gains an inferred AU');
});

test('a native probe defect releases both sources without silently selecting the software witness', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = IdleWorker as unknown as typeof Worker;
  const native = mediaSource('webcodecs', 2), software = mediaSource('ffmpeg-wasm', 2);
  const failure = new TypeError('unclassified read failure');
  native.source.frameAt = async () => { throw failure; };
  try {
    await assert.rejects(admitReferenceSource(native.source, async () => software.source, 1), cause => cause === failure);
    assert.equal(native.disposeCount(), 1);
    assert.equal(software.disposeCount(), 1);
    assert.equal(software.frameCloseCalls(), 1);
  } finally { globalThis.Worker = original; }
});

test('reference admission reuses a validated software witness when native geometry mismatches', async () => {
  const originalWorker = globalThis.Worker;
  globalThis.Worker = IdleWorker as unknown as typeof Worker;
  const native = mediaSource('webcodecs', 4);
  const software = mediaSource('ffmpeg-wasm', 2);
  let softwareOpens = 0;
  try {
    const selected = await admitReferenceSource(native.source, async () => {
      softwareOpens++;
      return software.source;
    }, 1);

    assert.equal(selected.info.decoder, 'ffmpeg-wasm');
    assert.equal(softwareOpens, 1);
    assert.equal(native.disposeCount(), 1);
    assert.equal(software.disposeCount(), 0);

    const frame = await selected.frameAt(0);
    assert.equal(frame.kind, 'yuv');
    assert.equal(frame, software.lastFrame(), 'the verified software witness is presented without a second decode');
    assert.equal(software.frameAtCalls(), 1);
    frame.close();
    selected.dispose();
    assert.equal(software.disposeCount(), 1);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('reference admission closes an unconsumed witness when the selected source is disposed', async () => {
  const originalWorker = globalThis.Worker;
  globalThis.Worker = IdleWorker as unknown as typeof Worker;
  const native = mediaSource('webcodecs', 4);
  const software = mediaSource('ffmpeg-wasm', 2);
  try {
    const selected = await admitReferenceSource(native.source, async () => software.source, 1);
    const witness = software.lastFrame();
    assert.ok(witness);
    assert.equal(software.frameCloseCalls(), 0);
    selected.dispose();
    assert.equal(software.frameCloseCalls(), 1, 'abandoning the pending first frame must close it');
    assert.equal(software.disposeCount(), 1);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('reference admission still selects native output after a matching witness', async () => {
  const originalWorker = globalThis.Worker;
  globalThis.Worker = IdleWorker as unknown as typeof Worker;
  const native = mediaSource('webcodecs', 2);
  const software = mediaSource('ffmpeg-wasm', 2);
  try {
    const selected = await admitReferenceSource(native.source, async () => software.source, 1);
    assert.equal(selected.info.decoder, 'webcodecs');
    assert.equal(software.disposeCount(), 1);
    const frame = await selected.frameAt(0);
    assert.equal(frame, native.lastFrame(), 'the verified native probe is presented without another readback');
    assert.equal(native.frameAtCalls(), 1);
    frame.close();
    selected.dispose();
    assert.equal(native.disposeCount(), 1);
  } finally {
    globalThis.Worker = originalWorker;
  }
});
