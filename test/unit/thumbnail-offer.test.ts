import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rgbaDescription } from '../../shared/media/frame-description.ts';
import type { DecodedFrame } from '../../src/media/contract.ts';
import { offerFirstFrameCandidate, settleOffer } from '../../src/thumbnails/offer.ts';
import type { FirstFrameContext } from '../../src/thumbnails/offer.ts';
import { thumbnailState } from '../../src/thumbnails/state.ts';
import { THUMB_FRAME_BUDGET_BYTES, THUMB_HOLD_MS, THUMB_MAX_HELD_FRAMES } from '../../shared/thumbnails/contract.ts';

function context(overrides: Partial<FirstFrameContext> = {}): FirstFrameContext {
  return {
    cacheKey: `test|${Math.random().toString(36).slice(2)}`,
    sourceGen: 1, sourcePtsUs: 1000, isFileFirst: true, byteSize: 400,
    ...overrides,
  };
}

function rgbaFrame(size = 16): DecodedFrame {
  const pixels = new Uint8ClampedArray(size);
  return {
    ptsUs: 0, sourcePtsUs: 1000, durationUs: 40000,
    description: rgbaDescription(2, 2), kind: 'rgba8', width: 2, height: 2,
    byteSize: size, pixels, close() {},
  };
}

function sampleFrame(): { frame: DecodedFrame; closes: () => number } {
  let closed = 0, clones = 0;
  const sample = {
    rotation: 0,
    clone() { clones++; return { rotation: 0, close() { closed++; } }; },
    close() {},
  };
  const frame = {
    ptsUs: 0, sourcePtsUs: 2000, durationUs: 40000,
    description: rgbaDescription(2, 2), kind: 'video-sample' as const, width: 2, height: 2,
    byteSize: 400, sample, close() {},
  } as unknown as DecodedFrame;
  return { frame, closes: () => closed };
}

test('non-first positions never produce a candidate and never seek', () => {
  thumbnailState.reset();
  const result = offerFirstFrameCandidate(context({ isFileFirst: false }), rgbaFrame());
  assert.equal(result, 'not-first-frame');
  assert.equal(thumbnailState.inFlight.size, 0);
});

test('dedupe: completed and in-flight keys are not re-accepted', () => {
  thumbnailState.reset();
  const key = 'dedupe|1';
  thumbnailState.completed.add(key);
  assert.equal(offerFirstFrameCandidate(context({ cacheKey: key }), rgbaFrame()), 'already-cached');
  thumbnailState.completed.clear();
  thumbnailState.inFlight.add(key);
  assert.equal(offerFirstFrameCandidate(context({ cacheKey: key }), rgbaFrame()), 'in-flight');
});

test('unsupported resources stay missing without holding anything', () => {
  thumbnailState.reset();
  // video-sample without a sample cannot be cloned.
  const bare = { ...rgbaFrame(), kind: 'video-sample' as const, pixels: undefined, sample: undefined };
  assert.equal(offerFirstFrameCandidate(context(), bare), 'unsupported');
  const hdr = { ...rgbaFrame(), description: {
    ...rgbaFrame().description,
    color: { primaries: null, transfer: 'pq', matrix: null, fullRange: true },
    sourceColor: { primaries: null, transfer: 'pq', matrix: null, fullRange: true },
  } };
  assert.equal(offerFirstFrameCandidate(context(), hdr), 'unsupported');
  assert.equal(thumbnailState.holdingFull, false);
  assert.equal(thumbnailState.inFlight.size, 0);
});

test('budgets bound concurrent held frames and total held bytes', () => {
  thumbnailState.reset();
  assert.equal(offerFirstFrameCandidate(context({ byteSize: THUMB_FRAME_BUDGET_BYTES + 1 }), rgbaFrame()), 'budget-exceeded');
  assert.equal(thumbnailState.skipped['budget:frame-bytes'], 1);

  // Concurrent small frames up to THUMB_MAX_HELD_FRAMES are all accepted.
  const held: import('../../src/thumbnails/offer.ts').AcceptedOffer[] = [];
  for (let i = 0; i < THUMB_MAX_HELD_FRAMES; i++) {
    const offered = offerFirstFrameCandidate(context({ cacheKey: `slot-${i}`, byteSize: 400 }), rgbaFrame());
    assert.equal(typeof offered, 'object');
    if (typeof offered === 'object') held.push(offered);
  }
  assert.equal(thumbnailState.holdingCount, THUMB_MAX_HELD_FRAMES);
  assert.equal(thumbnailState.holdingBytes, THUMB_MAX_HELD_FRAMES * 400);
  assert.equal(offerFirstFrameCandidate(context({ cacheKey: 'slot-overflow', byteSize: 400 }), rgbaFrame()), 'budget-exceeded');
  assert.equal(thumbnailState.skipped['budget:hold-slot'], 1);
  for (const item of held) { item.release(); settleOffer(item.context.cacheKey, false); }
  assert.equal(thumbnailState.holdingCount, 0);
  assert.equal(thumbnailState.holdingBytes, 0);

  // Combined held bytes across concurrent offers cannot exceed THUMB_FRAME_BUDGET_BYTES.
  const halfPlus = Math.floor(THUMB_FRAME_BUDGET_BYTES / 2) + 1;
  const first = offerFirstFrameCandidate(context({ cacheKey: 'bytes-a', byteSize: halfPlus }), rgbaFrame());
  assert.equal(typeof first, 'object'); if (typeof first !== 'object') return;
  assert.equal(offerFirstFrameCandidate(context({ cacheKey: 'bytes-b', byteSize: halfPlus }), rgbaFrame()), 'budget-exceeded');
  assert.equal(thumbnailState.skipped['budget:hold-bytes'], 1);
  first.release(); settleOffer('bytes-a', false);
  const second = offerFirstFrameCandidate(context({ cacheKey: 'bytes-b', byteSize: halfPlus }), rgbaFrame());
  assert.equal(typeof second, 'object'); if (typeof second !== 'object') return;
  second.release(); settleOffer('bytes-b', false);
  assert.equal(thumbnailState.holdingFull, false);
});

test('stale tracks are rejected', () => {
  thumbnailState.reset();
  assert.equal(offerFirstFrameCandidate(context({ isLive: () => false }), rgbaFrame()), 'stale');
});

test('accepted video-sample clones without touching the original', () => {
  thumbnailState.reset();
  let originalClosed = false;
  const { frame, closes } = sampleFrame();
  (frame as { close: () => void }).close = () => { originalClosed = true; };
  const offered = offerFirstFrameCandidate(context(), frame);
  assert.equal(typeof offered, 'object');
  assert.equal((offered as { result: string }).result, 'accepted');
  assert.equal(originalClosed, false);
  (offered as import('../../src/thumbnails/offer.ts').AcceptedOffer).release();
  assert.equal(closes(), 1);
  assert.equal(originalClosed, false);
  settleOffer((offered as { context: FirstFrameContext }).context.cacheKey, true);
  assert.ok(thumbnailState.completed.has((offered as { context: FirstFrameContext }).context.cacheKey));
});

test('accepted pixel frames copy once and stay independent', () => {
  thumbnailState.reset();
  const frame = rgbaFrame(16);
  const offered = offerFirstFrameCandidate(context(), frame);
  assert.equal((offered as { result: string }).result, 'accepted');
  const owned = (offered as import('../../src/thumbnails/offer.ts').AcceptedOffer).owned;
  assert.notEqual(owned.pixels!.buffer, frame.pixels!.buffer);
  frame.pixels!.fill(9);
  assert.equal(owned.pixels![0], 0);
  (offered as import('../../src/thumbnails/offer.ts').AcceptedOffer).release();
  settleOffer((offered as { context: FirstFrameContext }).context.cacheKey, false);
  assert.equal(thumbnailState.holdingFull, false);
  assert.ok(!thumbnailState.completed.has((offered as { context: FirstFrameContext }).context.cacheKey));
});


test('settling A cannot release B, and each hold expires independently', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  thumbnailState.reset();
  const a = offerFirstFrameCandidate(context({ cacheKey: 'a', byteSize: 400 }), rgbaFrame());
  assert.equal(typeof a, 'object'); if (typeof a !== 'object') return;
  const sample = sampleFrame();
  const b = offerFirstFrameCandidate(context({ cacheKey: 'b', byteSize: 800 }), sample.frame);
  assert.equal(typeof b, 'object'); if (typeof b !== 'object') return;
  assert.equal(thumbnailState.holdingCount, 2);
  assert.equal(thumbnailState.holdingBytes, 1200);
  a.release(); settleOffer('a', true);
  assert.equal(thumbnailState.holdingFull, true);
  assert.equal(thumbnailState.holdingCount, 1);
  assert.equal(thumbnailState.holdingBytes, 800);
  let terminated = 0;
  b.onExpire = () => terminated++;
  t.mock.timers.tick(THUMB_HOLD_MS);
  assert.equal(terminated, 1);
  assert.equal(b.expired, true);
  assert.equal(thumbnailState.holdingFull, false);
  assert.equal(thumbnailState.holdingBytes, 0);
  const c = offerFirstFrameCandidate(context({ cacheKey: 'c', byteSize: 400 }), rgbaFrame());
  assert.equal(typeof c, 'object'); if (typeof c !== 'object') return;
  b.release(); settleOffer('b', false);
  assert.equal(sample.closes(), 1);
  assert.equal(thumbnailState.holdingFull, true);
  assert.equal(thumbnailState.holdingCount, 1);
  c.release(); settleOffer('c', false);
  assert.equal(thumbnailState.holdingFull, false);
});

// Drive the real optional task from its accepted-frame boundary. This worker
// models browser event properties and real structured-clone transfer ownership.
class ThumbnailTestWorker {
  static instances: ThumbnailTestWorker[] = [];
  static failPost = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = 0;
  transferred?: { pixels: Uint8ClampedArray };
  constructor() { ThumbnailTestWorker.instances.push(this); }
  postMessage(message: { pixels: Uint8ClampedArray }, transfer: ArrayBuffer[]) {
    if (ThumbnailTestWorker.failPost) throw new Error('thumbnail clone failure');
    this.transferred = structuredClone(message, { transfer });
  }
  terminate() { this.terminated++; }
}

async function drainThumbnailTask() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

for (const failure of ['messageerror', 'error', 'postMessage', 'expiry', 'success'] as const) {
  test(`optional pixel thumbnail ${failure} settles, detaches and releases only its owned frame`, async t => {
    const { runThumbnailTask, PIXEL_WORKER_IDLE_MS } = await import('../../src/thumbnails/tasks.ts');
    thumbnailState.reset();
    ThumbnailTestWorker.instances = [];
    ThumbnailTestWorker.failPost = failure === 'postMessage';
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    Object.defineProperty(globalThis, 'Worker', { value: ThumbnailTestWorker, configurable: true });
    t.after(() => {
      thumbnailState.reset();
      if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
      else Reflect.deleteProperty(globalThis, 'Worker');
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const original = rgbaFrame();
    let originalCloses = 0;
    original.close = () => { originalCloses++; };
    const accepted = offerFirstFrameCandidate(context(), original);
    assert.equal(typeof accepted, 'object'); if (typeof accepted !== 'object') return;
    let ownedCloses = 0;
    const close = accepted.owned.close.bind(accepted.owned);
    accepted.owned.close = () => { ownedCloses++; close(); };
    try {
      runThumbnailTask(accepted);
      t.mock.timers.tick(0);
      const worker = ThumbnailTestWorker.instances[0];
      assert.ok(worker, 'the real task started its pixel worker');
      const lateMessage = worker.onmessage;
      const lateError = worker.onerror;
      if (failure === 'messageerror') worker.onmessageerror?.();
      else if (failure === 'error') worker.onerror?.();
      else if (failure === 'expiry') t.mock.timers.tick(THUMB_HOLD_MS);
      else if (failure === 'success') worker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
      await drainThumbnailTask();
      assert.equal(worker.terminated, failure === 'success' ? 0 : 1);
      assert.equal(accepted.onExpire, undefined);
      for (const handler of ['onmessage', 'onerror', 'onmessageerror'] as const) assert.equal(worker[handler], null);
      assert.equal(thumbnailState.inFlight.size, 0);
      assert.equal(thumbnailState.holdingFull, false);
      assert.equal(thumbnailState.rendered, failure === 'success' ? 1 : 0);
      assert.equal(thumbnailState.completed.size, failure === 'success' ? 1 : 0);
      assert.equal(ownedCloses, 1);
      assert.equal(originalCloses, 0);
      assert.equal(original.pixels!.byteLength, 16);
      assert.equal(accepted.owned.pixels, undefined);
      if (failure !== 'postMessage') assert.equal(worker.transferred!.pixels.byteLength, 16);
      lateMessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([1, 2]).buffer } });
      lateError?.();
      await drainThumbnailTask();
      assert.equal(worker.terminated, failure === 'success' ? 0 : 1);
      assert.equal(thumbnailState.rendered, failure === 'success' ? 1 : 0);
      assert.equal(ownedCloses, 1);
      if (failure !== 'expiry') {
        t.mock.timers.tick(THUMB_HOLD_MS);
        assert.equal(thumbnailState.skipped['budget:hold-timeout'], undefined);
      }
      // A failed optional job must neither poison the next candidate nor use
      // its callbacks to release the next job's independent hold slot.
      // A healthy worker stays warm for reuse until idle timeout.
      ThumbnailTestWorker.failPost = false;
      const next = offerFirstFrameCandidate(context(), rgbaFrame());
      assert.equal(typeof next, 'object'); if (typeof next !== 'object') return;
      runThumbnailTask(next);
      t.mock.timers.tick(0);
      const nextWorker = failure === 'success' ? ThumbnailTestWorker.instances[0] : ThumbnailTestWorker.instances[1];
      assert.equal(ThumbnailTestWorker.instances.length, failure === 'success' ? 1 : 2);
      assert.ok(nextWorker);
      lateError?.();
      assert.equal(thumbnailState.holdingFull, true);
      nextWorker.onmessage?.({ data: null });
      await drainThumbnailTask();
      assert.equal(nextWorker.terminated, 0);
      assert.equal(thumbnailState.holdingFull, false);
      assert.equal(thumbnailState.inFlight.size, 0);
      t.mock.timers.tick(PIXEL_WORKER_IDLE_MS);
      assert.equal(nextWorker.terminated, 1);
    } finally {
      accepted.onExpire?.(); accepted.release(); settleOffer(accepted.context.cacheKey, false);
      t.mock.timers.tick(THUMB_HOLD_MS + PIXEL_WORKER_IDLE_MS); await drainThumbnailTask();
    }
  });
}

test('concurrent multi-track pixel thumbnails queue serially on one warm worker without dropping middle tracks', async t => {
  const { runThumbnailTask, PIXEL_WORKER_IDLE_MS } = await import('../../src/thumbnails/tasks.ts');
  thumbnailState.reset();
  ThumbnailTestWorker.instances = [];
  ThumbnailTestWorker.failPost = false;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: ThumbnailTestWorker, configurable: true });
  t.after(() => {
    thumbnailState.reset();
    if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  const keys = ['track-A', 'track-B', 'track-C', 'track-D'];
  const offers = keys.map(cacheKey => offerFirstFrameCandidate(context({ cacheKey, byteSize: 172032 }), rgbaFrame(16)));
  for (const offered of offers) assert.equal(typeof offered, 'object', 'all concurrent tracks must be accepted');
  assert.equal(thumbnailState.holdingCount, 4);
  assert.equal(thumbnailState.holdingBytes, 4 * 172032);
  assert.equal(thumbnailState.skipped['budget:hold-slot'], undefined);

  for (const offered of offers) if (typeof offered === 'object') runThumbnailTask(offered);
  t.mock.timers.tick(0);
  assert.equal(ThumbnailTestWorker.instances.length, 1, 'concurrent pixel jobs share a single serial worker');
  const worker = ThumbnailTestWorker.instances[0]!;

  for (let i = 0; i < keys.length; i++) {
    worker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
    await drainThumbnailTask();
    assert.equal(thumbnailState.holdingCount, keys.length - i - 1);
    assert.equal(thumbnailState.completed.has(keys[i]!), true);
  }
  assert.equal(ThumbnailTestWorker.instances.length, 1, 'warm worker handled all four tracks without cold restarts');
  assert.equal(thumbnailState.inFlight.size, 0);
  assert.equal(thumbnailState.holdingFull, false);
  assert.equal(worker.terminated, 0);
  t.mock.timers.tick(PIXEL_WORKER_IDLE_MS);
  assert.equal(worker.terminated, 1, 'warm worker disposes cleanly after idle timeout');
});

test('queued pixel thumbnails recover from active worker failure and isolate queued expiry', async t => {
  const { runThumbnailTask, PIXEL_WORKER_IDLE_MS } = await import('../../src/thumbnails/tasks.ts');
  thumbnailState.reset();
  ThumbnailTestWorker.instances = [];
  ThumbnailTestWorker.failPost = false;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: ThumbnailTestWorker, configurable: true });
  t.after(() => {
    thumbnailState.reset();
    if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  // Active worker error discards only the broken worker and drains queued siblings on a fresh worker.
  const a = offerFirstFrameCandidate(context({ cacheKey: 'err-A' }), rgbaFrame());
  const b = offerFirstFrameCandidate(context({ cacheKey: 'err-B' }), rgbaFrame());
  const c = offerFirstFrameCandidate(context({ cacheKey: 'err-C' }), rgbaFrame());
  assert.equal(typeof a, 'object'); assert.equal(typeof b, 'object'); assert.equal(typeof c, 'object');
  if (typeof a !== 'object' || typeof b !== 'object' || typeof c !== 'object') return;
  runThumbnailTask(a); runThumbnailTask(b); runThumbnailTask(c);
  t.mock.timers.tick(0);
  const firstWorker = ThumbnailTestWorker.instances[0]!;
  firstWorker.onerror?.();
  await drainThumbnailTask();
  assert.equal(firstWorker.terminated, 1);
  assert.equal(thumbnailState.completed.has('err-A'), false);
  assert.equal(ThumbnailTestWorker.instances.length, 2, 'queued B immediately recovers on a clean worker');
  const secondWorker = ThumbnailTestWorker.instances[1]!;
  secondWorker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
  await drainThumbnailTask();
  secondWorker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
  await drainThumbnailTask();
  assert.equal(thumbnailState.completed.has('err-B'), true);
  assert.equal(thumbnailState.completed.has('err-C'), true);
  assert.equal(ThumbnailTestWorker.instances.length, 2);

  // Expiring a queued middle job removes only itself without terminating the active worker.
  const x = offerFirstFrameCandidate(context({ cacheKey: 'exp-X' }), rgbaFrame());
  const y = offerFirstFrameCandidate(context({ cacheKey: 'exp-Y' }), rgbaFrame());
  const z = offerFirstFrameCandidate(context({ cacheKey: 'exp-Z' }), rgbaFrame());
  assert.equal(typeof x, 'object'); assert.equal(typeof y, 'object'); assert.equal(typeof z, 'object');
  if (typeof x !== 'object' || typeof y !== 'object' || typeof z !== 'object') return;
  runThumbnailTask(x); runThumbnailTask(y); runThumbnailTask(z);
  t.mock.timers.tick(0);
  y.expired = true; y.release(); y.onExpire?.();
  await drainThumbnailTask();
  assert.equal(secondWorker.terminated, 0, 'queued expiry does not kill the active job worker');
  assert.equal(thumbnailState.inFlight.has('exp-Y'), false);
  secondWorker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
  await drainThumbnailTask();
  secondWorker.onmessage?.({ data: { width: 2, height: 2, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer } });
  await drainThumbnailTask();
  assert.equal(thumbnailState.completed.has('exp-X'), true);
  assert.equal(thumbnailState.completed.has('exp-Y'), false);
  assert.equal(thumbnailState.completed.has('exp-Z'), true);
  assert.equal(thumbnailState.holdingFull, false);
  assert.equal(thumbnailState.inFlight.size, 0);
  t.mock.timers.tick(PIXEL_WORKER_IDLE_MS);
  assert.equal(secondWorker.terminated, 1);
});

test('pixel thumbnail task persists transferred JPEG bytes after worker termination without reading a Blob',async t=>{
  const {IDBFactory}=await import('fake-indexeddb');
  const {runThumbnailTask,disposePixelWorker}=await import('../../src/thumbnails/tasks.ts');
  const {getLocalThumbnail,closeThumbnailDatabase}=await import('../../src/thumbnails/local-store.ts');
  const descriptors=new Map(['Worker','indexedDB'].map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  closeThumbnailDatabase();thumbnailState.reset();ThumbnailTestWorker.instances=[];ThumbnailTestWorker.failPost=false;
  Object.defineProperty(globalThis,'Worker',{configurable:true,value:ThumbnailTestWorker});
  Object.defineProperty(globalThis,'indexedDB',{configurable:true,value:new IDBFactory()});
  t.after(()=>{thumbnailState.reset();closeThumbnailDatabase();for(const [name,descriptor] of descriptors){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}});
  let reads=0;
  const read=t.mock.method(Blob.prototype,'arrayBuffer',async()=>{reads++;throw new Error('byte-backed task must not load an internal Blob URL');});
  const accepted=offerFirstFrameCandidate(context({cacheKey:'worker-byte-storage'}),rgbaFrame());assert.equal(typeof accepted,'object');if(typeof accepted!=='object')return;
  try{
    runThumbnailTask(accepted);await new Promise<void>(resolve=>setTimeout(resolve,0));
    const worker=ThumbnailTestWorker.instances[0];assert.ok(worker);
    const jpeg=Uint8Array.of(0xff,0xd8,0xff,0xd9),expected=jpeg.slice();
    worker.onmessage?.({data:{width:2,height:2,bytes:jpeg.buffer}});
    assert.equal(thumbnailState.holdingFull,false,'full-frame hold releases immediately when worker replies');
    disposePixelWorker();
    assert.equal(worker.terminated,1,'worker can be disposed before persistence completes');
    const deadline=Date.now()+2000;while(thumbnailState.inFlight.size&&Date.now()<deadline)await drainThumbnailTask();
    assert.equal(thumbnailState.inFlight.size,0);assert.equal(thumbnailState.holdingFull,false);
    assert.equal(reads,0,'the whole task and persistence path use the returned ArrayBuffer directly');
    assert.ok(thumbnailState.completed.has('worker-byte-storage'));
    read.mock.restore();jpeg.fill(0);closeThumbnailDatabase();
    const stored=await getLocalThumbnail('worker-byte-storage');assert.ok(stored,'actual IndexedDB bytes survive closing and reopening the connection');
    assert.deepEqual(new Uint8Array(await stored.blob.arrayBuffer()),expected);assert.equal(stored.width,2);assert.equal(stored.height,2);
  }finally{accepted.onExpire?.();accepted.release();settleOffer(accepted.context.cacheKey,false);}
});

test('thumbnail reads are readonly, misses do not write and recent hits share a bounded metadata update', async t => {
  const { IDBDatabase, IDBFactory } = await import('fake-indexeddb');
  const store = await import('../../src/thumbnails/local-store.ts');
  const previous = globalThis.indexedDB;
  store.closeThumbnailDatabase();
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { store.closeThumbnailDatabase(); globalThis.indexedDB = previous; });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const tx = t.mock.method(IDBDatabase.prototype, 'transaction');
  const writes = () => tx.mock.calls.filter(call => call.arguments[1] === 'readwrite').length;
  assert.equal(await store.getLocalThumbnail('missing'), undefined);
  assert.equal(writes(), 0);
  const entry = { width: 1, height: 1, sourcePtsUs: 0, updatedAt: 0, bytes: new ArrayBuffer(5) };
  for (const key of ['a', 'b']) assert.ok(await store.putLocalThumbnail({ ...entry, key }));
  tx.mock.resetCalls();
  t.mock.timers.tick(500);
  await Promise.all(['a', 'b', 'a', 'missing'].map(store.getLocalThumbnail));
  assert.equal(writes(), 0, 'a hit only queues an LRU update');
  t.mock.timers.tick(500);
  const entries = await store.localThumbnailCacheEntries();
  assert.equal(writes(), 1);
  assert.deepEqual(entries.map(e => [e.key, e.updatedAt]), [['a', 1500], ['b', 1500]]);
  await store.getLocalThumbnail('a');
  await store.deleteLocalThumbnail('a');
  t.mock.timers.tick(500);
  assert.deepEqual((await store.localThumbnailCacheEntries()).map(e => e.key), ['b'], 'late touches never recreate removed metadata');
  await store.getLocalThumbnail('b');
  store.closeThumbnailDatabase();
  assert.equal((await store.localThumbnailCacheEntries())[0]?.updatedAt, 2500, 'close flushes pending touches without reopening');
});

test('a blocked thumbnail upgrade can be retried and late successes release the connection', async t => {
  const { IDBFactory } = await import('fake-indexeddb');
  const { closeThumbnailDatabase, localThumbnailCacheEntries } = await import('../../src/thumbnails/local-store.ts');
  const previous = globalThis.indexedDB;
  closeThumbnailDatabase();
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { closeThumbnailDatabase(); globalThis.indexedDB = previous; });
  const name = 'voidplayer-thumbnails';
  const blocking = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('thumbs', { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try { await assert.rejects(localThumbnailCacheEntries(), /阻塞/); }
  finally { blocking.close(); }
  assert.deepEqual(await localThumbnailCacheEntries(), []);
  closeThumbnailDatabase();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => reject(new Error('orphaned thumbnail connection'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
});
