import { rgbaDescription } from '../../shared/media/frame-description.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameQueue, PlaybackMeasurements, PlaybackStarvationMonitor, VvcGrowthPolicy } from '../../src/session/playback.ts';
import { assessPlayback } from '../../src/session/benchmark.ts';
import { WorkerRpc } from '../../src/media/decoding/ffmpeg-media.ts';
import { nativeReadbackReserve } from '../../src/media/policy/frame-resources.ts';
import { yuvFixture } from '../helpers/yuv-fixture.ts';
const turn = () => new Promise<void>(r => setTimeout(r, 0));

test('presentation ticks before the next frame cannot bypass queue backpressure', async () => {
  let produced = 0, closed = 0;
  async function* frames() {
    for (let i = 1; i <= 200; i++) {
      produced++;
      yield { ptsUs: i * 100000, sourcePtsUs: i * 100000, durationUs: 100000,
        description: rgbaDescription(1920,1080), kind: 'rgba8' as const, width: 1920, height: 1080, byteSize: 1920 * 1080 * 4,
        close() { closed++; } };
    }
  }
  // The display ticks faster than the video's frame rate (also happens while
  // waiting for a slower second track). None of these ticks consumes a frame.
  const q = new FrameQueue(frames());
  try {
    await turn();
    for (let tick = 0; tick < 40; tick++) { assert.equal(q.take(tick * 1000).frame, null); await turn(); }
    assert.equal(produced, 4, 'empty presentation ticks must not allocate more decoded frames');
    assert.equal(q.frames.length, 4);
  } finally { q.stop(); await q.done; }
  assert.equal(closed, produced);
});

test('prefetch is bounded and stopping a full queue releases every frame', async () => {
  let produced = 0, closed = 0, returned = false;
  async function* frames() {
    try { for (let i = 0; i < 100; i++) {
      produced++;
      yield { ptsUs: i, sourcePtsUs: i, durationUs: 1, description: rgbaDescription(10,10), kind: 'video-sample' as const, width: 10, height: 10, byteSize: 400, close() { closed++; } };
    } } finally { returned = true; }
  }
  const q = new FrameQueue(frames()); await turn();
  assert.equal(produced, 4); assert.equal(q.frames.length, 4);
  const { frame, dropped } = q.take(2); frame!.close();
  assert.equal(dropped, 2);
  await turn(); assert.equal(q.frames.length, 4);
  q.stop(); await q.done;
  assert.equal(closed, produced); assert.equal(returned, true);
});

test('only small enough 8-bit raw readbacks use a bounded reserve', () => {
  const nv12 = { ...yuvFixture(8, true).description, byteLength: 3_110_400 };
  const i420 = { ...yuvFixture(8, false).description, format: 'I420', byteLength: 3_110_400 };
  assert.equal(nativeReadbackReserve(nv12, 16667), 6);
  assert.equal(nativeReadbackReserve(i420, 33333), 3);
  assert.equal(nativeReadbackReserve(nv12, 41708), 2);
  assert.equal(nativeReadbackReserve(nv12, 8333), 6);
  assert.equal(nativeReadbackReserve({ ...nv12, byteLength: 12_441_600 }, 16667), 0);
  assert.equal(nativeReadbackReserve({ ...nv12, yuv: undefined }, 16667), 0);
  assert.equal(nativeReadbackReserve({ ...nv12, byteLengthEstimated: true }, 16667), 0);
  assert.equal(nativeReadbackReserve(yuvFixture(10, true).description, 16667), 0);
  assert.equal(nativeReadbackReserve(nv12, 0), 0);
});

test('two moderate readback delays within sixteen frames expand only the current reader', async () => {
  async function* stream() {
    for (let ptsUs = 0; ptsUs < 30; ptsUs++) {
      const copyToMs = [0, 16, 20].includes(ptsUs) ? 15 : 14;
      yield { ptsUs, sourcePtsUs: ptsUs, durationUs: 20_000, byteSize: 4, width: 1, height: 1, copyToMs,
        description: rgbaDescription(1, 1), kind: 'rgba8' as const, close() {} };
    }
  }
  const limits = { capacity: 4, readbackReserve: 5 };
  const q = new FrameQueue(stream(), limits);
  try {
    await turn();
    for (let i = 0; i < 4; i++) {
      assert.equal(q.frames.length, 4);
      q.take(i * 4 + 3).frame!.close();
      await turn();
    }
    assert.equal(q.capacity, 4, 'the first slow copy has expired');
    q.takeNext()!.close();
    await turn();
    assert.equal(q.frames.length, 9);
  } finally { q.stop(); await q.done; }
  const next = new FrameQueue(stream(), limits);
  try { await turn(); assert.equal(next.frames.length, 4); }
  finally { next.stop(); await next.done; }
});

test('readback reserve is refilled immediately, in order, unless suspended or byte limited', async () => {
  let produced = 0, closed = 0;
  async function* stream() {
    while (produced < 30) {
      const ptsUs = produced++;
      yield { ptsUs, sourcePtsUs: ptsUs, durationUs: 16667, byteSize: 4, width: 1, height: 1, copyToMs: 14,
        description: rgbaDescription(1, 1), kind: 'rgba8' as const, close() { closed++; } };
    }
  }
  const limits = { capacity: 4, readbackReserve: 6 };
  const q = new FrameQueue(stream(), limits);
  try {
    await turn();
    assert.equal(produced, 10);
    q.takeNext()!.close();
    await turn();
    assert.equal(produced, 11, 'keep all ten frames available for another stall');
    q.suspend();
    for (let i = 0; i < 5; i++) q.takeNext()!.close();
    await turn();
    assert.equal(produced, 11);
    q.resume();
    await turn();
    assert.deepEqual(q.frames.map(f => f.ptsUs), [6,7,8,9,10,11,12,13,14,15]);
    const current = q.take(11);
    assert.equal(current.dropped, 5);
    current.frame!.close();
    await turn();
    assert.equal(produced, 22, 'multiple releases also wake the producer');
  } finally { q.stop(); await q.done; }
  const limited = new FrameQueue(stream(), limits, 12);
  try {
    await turn();
    assert.equal(limited.frames.length, 3);
    limited.takeNext()!.close();
    await turn();
    assert.equal(limited.frames.length, 3);
  } finally { limited.stop(); await limited.done; }
  assert.equal(closed, produced);
});

test('one full queue of Worker latency builds a reserve that drains after two seconds of healthy frames', async () => {
  let closed = 0, produced = 0;
  async function* stream() {
    while (produced < 120) {
      const i = produced++, ptsUs = i * 20_000;
      yield { ptsUs, sourcePtsUs: ptsUs, durationUs: 20_000, byteSize: 4, width: 1, height: 1,
        copyToMs: 2, copyMs: i === 0 ? 80 : 3, description: rgbaDescription(1, 1), kind: 'rgba8' as const, close() { closed++; } };
    }
  }
  const q = new FrameQueue(stream(), { capacity: 4, readbackReserve: 5 });
  try {
    await turn();
    assert.equal(q.frames.length, 9);
    for (let i = 0; i < 90; i += 9) {
      q.take((i + 8) * 20_000).frame!.close();
      await turn();
    }
    assert.equal(q.frames.length, 9);
    for (let i = 90; i < 98; i++) {
      const frame = q.takeNext()!;
      assert.equal(frame.ptsUs, i * 20_000);
      frame.close();
      await turn();
    }
    assert.equal(q.frames.length, 4);
    assert.equal(q.capacity, 4);
    assert.equal(q.frames[0].ptsUs, 98 * 20_000, 'shrinking the queue never discards unseen frames');
  } finally { q.stop(); await q.done; }
  assert.equal(closed, produced);
});

test('benchmark rejects slow playback and missing or stalled presentation, even with a healthy timeline', () => {
  const healthy = { firstAdvanceMs: null, firstPresentationMs: null, wallMs: 2000, mediaUs: 2000000, waitingMs: 0, buffers: {}, sourceGenerations: { A: 1 },
    speed: 1, maxFrameLagUs: 16000, maxFrameSkewUs: 16000,
    tracks: { A: { drawn: 120, dropped: 0, fps: 60, p95GapMs: 17, maxGapMs: 20 } } };
  assert.deepEqual(assessPlayback(healthy, 1, false), []);
  assert.ok(assessPlayback({ ...healthy, speed: .5 }, 1, false).includes('below-realtime'));
  assert.ok(assessPlayback({ ...healthy, maxFrameLagUs: 900000 }, 1, false).includes('frame-lag'));
  assert.ok(assessPlayback({ ...healthy, tracks: {} }, 1, false).includes('no-frames'));
  assert.ok(assessPlayback({ ...healthy, tracks: { A: { ...healthy.tracks.A, maxGapMs: 500 } } }, 1, false).includes('A:presentation-stall'));
  assert.ok(assessPlayback(healthy, 1, true).includes('stale-frame-after-pause'));
});

function workerStub() {
  const listeners: Record<string, (e: unknown) => void> = {};
  let terminated = false;
  const worker = { addEventListener(name: string, fn: (e: unknown) => void) { listeners[name] = fn; }, postMessage() {}, terminate() { terminated = true; } };
  return { rpc: new WorkerRpc(worker as unknown as Worker), get terminated() { return terminated; } };
}
test('a silently wedged worker times out and rejects all pending and future work', async () => {
  const w = workerStub();
  const first = assert.rejects(w.rpc.call('extract', { ctx: 1, index: 0 }, [], 10), /超时/);
  const second = assert.rejects(w.rpc.call('extract', { ctx: 1, index: 0 }, [], 1000), /超时/);
  await Promise.all([first, second]);
  assert.equal(w.terminated, true);
  await assert.rejects(w.rpc.call('extract', { ctx: 1, index: 0 }), /超时/);
});
test('disposing a worker settles outstanding extraction promises', async () => {
  const w = workerStub(); const waiting = assert.rejects(w.rpc.call('extract', { ctx: 1, index: 0 }), /释放/);
  w.rpc.terminate(); await waiting; assert.equal(w.terminated, true);
});

test('frame queue also honors its byte budget, not just the frame count', async () => {
  let produced = 0, closed = 0;
  async function* frames() {
    for (let i = 0; i < 100; i++) {
      produced++;
      yield { ptsUs: i, sourcePtsUs: i, durationUs: 1, description: rgbaDescription(10,10), kind: 'rgba8' as const, width: 10, height: 10, byteSize: 1000, close() { closed++; } };
    }
  }
  const q = new FrameQueue(frames(), 4, 1000); // 4-frame cap OR 1000 bytes
  await turn();
  assert.equal(produced, 1); // second frame would exceed 1500 bytes
  const { frame } = q.take(0); frame!.close();
  await turn();
  assert.equal(produced, 2);
  q.stop(); await q.done;
  assert.equal(closed, produced);
});

test('suspending an in-flight oversized frame retains its successor without pulling or skipping', async () => {
  let release!: () => void;
  const pending = new Promise<void>(r => release = r);
  let produced = 0, closed = 0;
  async function* frames() {
    for (let i = 0; i < 5; i++) {
      await pending; produced++;
      yield { ptsUs: i, sourcePtsUs: i, durationUs: 1, description: rgbaDescription(10,10), kind: 'rgba8' as const,
        width: 7680, height: 4320, byteSize: 7680 * 4320 * 4, close() { closed++; } };
    }
  }
  const q = new FrameQueue(frames());
  q.suspend(); release(); await turn();
  assert.equal(produced, 1);
  q.resume(); await turn(); assert.equal(produced, 2, 'default budget reserves two oversized frames, then applies backpressure');
  assert.equal(q.take(0).frame?.ptsUs, 0); closed++;
  await turn(); q.suspend(); await turn();
  assert.equal(produced, 3);
  assert.equal(q.frames[0].ptsUs, 1, 'unseen successor is retained, not discarded');
  q.stop(); await q.done; assert.equal(closed, produced);
});

test('readiness diagnostics keep missing advancement/presentation explicit and retain the first actual draw time', t => {
  t.mock.method(performance,'now',()=>1000);
  const measurements=new PlaybackMeasurements();
  assert.equal(measurements.snapshot().firstAdvanceMs,null);assert.equal(measurements.snapshot().firstPresentationMs,null);
  measurements.firstAdvanceMs=250;
  measurements.draw('A',measurements.startedMs+275,0);
  measurements.draw('A',measurements.startedMs+500,0);
  assert.equal(measurements.snapshot().firstAdvanceMs,250);assert.equal(measurements.snapshot().firstPresentationMs,275);
  assert.equal(measurements.snapshot().tracks.A.drawn,2);
});

test('playback separates copyTo, round trip and CPU presentation time and expires old samples', () => {
  const m = new PlaybackMeasurements();
  const start = m.startedMs;
  m.draw('A', start + 10, 0, 1, { copyMs: 0, copyToMs: 0 });
  m.draw('B', start + 10, 0, 5);
  assert.equal(m.snapshot().tracks.A.p95CopyMs, 0);
  assert.equal(m.snapshot().tracks.A.p95CopyToMs, 0);
  assert.equal(m.snapshot().tracks.B.p95CopyMs, undefined);
  assert.equal(m.snapshot().tracks.B.p95CopyToMs, undefined);
  assert.equal(m.snapshot().tracks.B.p95PresentCpuMs, 5);
  for (let i = 1; i <= 20; i++) m.draw('A', start + 10 + i * 16, 0, i, { copyMs: 100 + i, copyToMs: 50 + i });
  assert.equal(m.snapshot().tracks.A.p95CopyMs, 119);
  assert.equal(m.snapshot().tracks.A.p95CopyToMs, 69);
  assert.equal(m.snapshot().tracks.A.p95PresentCpuMs, 19);
  for (let i = 1; i <= 256; i++) m.draw('A', start + 330 + i * 16, 0, 2);
  assert.equal(m.snapshot().tracks.A.p95CopyMs, undefined);
  assert.equal(m.snapshot().tracks.A.p95CopyToMs, undefined);
  assert.equal(m.snapshot().tracks.A.p95PresentCpuMs, 2);
});

test('queue diagnostics distinguish an in-flight producer from queued frame coverage', async () => {
  let release!:()=>void,closed=0;
  const gate=new Promise<void>(resolve=>release=resolve);
  const frame=(ptsUs:number)=>({ptsUs,sourcePtsUs:ptsUs,durationUs:1,description:rgbaDescription(10,10),kind:'rgba8' as const,width:10,height:10,byteSize:400,close(){closed++;}});
  async function* frames(){yield frame(0);await gate;yield frame(1);}
  const queue=new FrameQueue(frames());
  try {
    await turn();const blocked=queue.snapshot();
    assert.equal(blocked.firstPtsUs,0);assert.equal(blocked.lastPtsUs,0);assert.ok(blocked.producerWaitMs!==null&&blocked.producerWaitMs>=0);
    queue.take(0).frame!.close();release();await turn();
    const ready=queue.snapshot();assert.equal(ready.firstPtsUs,1);assert.equal(ready.lastPtsUs,1);assert.equal(ready.producerWaitMs,null);assert.equal(ready.ended,true);
  } finally {release();queue.stop();await queue.done;}
  assert.equal(closed,2);
});

test('VVC growth needs consecutive windows of slow playback with an empty decode queue', () => {
  const monitor = new PlaybackStarvationMonitor();
  const window = (starved: boolean, longTick = false) => {
    let result: ReturnType<PlaybackStarvationMonitor['sample']>;
    if (longTick) monitor.sample(150, 0, true, true);
    for (let i = 0; i < (longTick ? 37 : 40); i++) result = monitor.sample(50, 40000, starved, true);
    assert.ok(result);
    return result;
  };
  assert.equal(window(false).grow, false);
  assert.equal(window(true).grow, false);
  assert.equal(window(true, true).grow, true);
  assert.equal(monitor.sample(2000, 0, true, true)?.grow, false);
  assert.equal(window(true).grow, false);
  monitor.sample(50, 0, true, false);
  assert.equal(window(true).grow, false);
});

test('VVC growth chooses one axis, waits for two measured windows and blocks an unhelpful increase', () => {
  const blocked = new Set<'threads' | 'contexts'>();
  const policy = new VvcGrowthPolicy(blocked);
  const slow = { speed: .8, starvation: .2, skipped: 0, grow: true };
  const core = { threads: 6, contexts: 6, inFlight: 5, dispatched: 100, saturated: 50,
    submitted: 30, full: 30, maxFrameWaitUs: 4000, heapBytes: 100, maxThreads: 12, maxContexts: 12 };
  assert.equal(policy.choose(slow, { ...core, inputWaitMs: 1500, sampleMs: 2000 }), undefined);
  assert.equal(policy.choose(slow, { ...core, inputWaitMs: 20, sampleMs: 2000 }), 'contexts');
  assert.equal(policy.choose(slow, { ...core, full: 0 }), 'threads');
  assert.equal(policy.choose(slow, { ...core, maxFrameWaitUs: 0 }), 'threads');
  assert.equal(policy.choose(slow, { ...core, contexts: core.maxContexts }), 'threads');
  policy.applied('threads', slow, core, { ...core, threads: 8 });
  assert.equal(policy.choose(slow, core), undefined);
  assert.equal(policy.assess(slow), undefined); // Warm-up.
  assert.equal(policy.assess(slow), undefined);
  assert.equal(policy.assess(slow)?.helpful, false);
  assert.ok(blocked.has('threads'));
  assert.equal(policy.choose(slow, { ...core, full: 0 }), undefined);
  assert.equal(policy.choose(slow, core), 'contexts');
  const contextLimited = { ...core, threads: 8, saturated: 2 };
  assert.equal(policy.choose(slow, contextLimited), 'contexts');
  policy.applied('contexts', slow, contextLimited, { ...contextLimited, contexts: 8 });
  const faster = { ...slow, speed: .92, starvation: .12 };
  assert.equal(policy.assess({ ...faster, skipped: .8 }), undefined);
  assert.equal(policy.assess(faster), undefined);
  assert.equal(policy.assess(faster), undefined);
  assert.equal(policy.assess(faster)?.helpful, true);
  assert.equal(policy.choose({ ...faster, speed: 1, grow: false }, contextLimited), undefined);
  assert.equal(policy.choose(slow, contextLimited), 'contexts');
});

test('persistent pressure on both VVC resources probes each before growing either twice', () => {
  const policy = new VvcGrowthPolicy(new Set());
  const slow = { speed: .70, starvation: .30, skipped: 0, grow: true };
  let core = { threads: 6, contexts: 6, inFlight: 6, dispatched: 100, saturated: 50,
    submitted: 30, full: 30, maxFrameWaitUs: 4000, heapBytes: 100, maxThreads: 12, maxContexts: 12 };
  for (const axis of ['contexts', 'threads', 'contexts'] as const) {
    assert.equal(policy.choose(slow, core), axis);
    const next = { ...core, [axis]: core[axis] + 2 };
    policy.applied(axis, slow, core, next);
    const improved = { ...slow, speed: slow.speed + .04 };
    assert.equal(policy.assess(improved), undefined);
    assert.equal(policy.assess(improved), undefined);
    assert.equal(policy.assess(improved)?.helpful, true);
    core = next;
    slow.speed = improved.speed;
  }
});
