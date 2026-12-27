import { rgbaDescription } from '../../shared/media/frame-description.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReviewSession } from '../../src/session.ts';
import { SessionConfiguration } from '../../src/session/configuration.ts';
import { setWasmThreadMode, wasmThreadMode } from '../../src/media/policy/wasm-threads.ts';
import { minFrameDurationUs, planBackwardStep, planForwardStep, regionValue, timeUs, SLOTS } from '../../shared/review/model.ts';
import { reviewTools } from '../../src/agent.ts';
import type { MediaSource } from '../../src/media/contract.ts';
import type { DecodedFrame } from '../../src/media/contract.ts';
import type { AnnotationDocument } from '../../shared/review/annotation-record.ts';

function colorSession(colorMode: 'browser' | 'reference', decoder: 'hardware' | 'software' = 'hardware') {
  const configuration = new SessionConfiguration({ colorMode, referenceDecode: { decoder, depth: 2 } });
  return new ReviewSession(() => {}, undefined, configuration);
}

function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; }
test('presentation recovery updates actual output without decoding or advancing identity; stale commits are ignored', async () => {
  let commit = 0, reads = 0, presented!: DecodedFrame;
  const session = new ReviewSession((_slot, frame) => {
    frame.presentedCommit = ++commit;
    frame.presentation = {requestedTarget:'sdr',actualTarget:'sdr',captureTarget:'sdr',executor:'webgpu-yuv',contract:'common-yuv-sdr',
      displayHdr:false,outputColorSpace:'srgb',outputFormat:'unorm8',toneMapping:'standard'};
    presented = frame;
  });
  try {
    const source = media('recovery').source, read = source.frameAt.bind(source);
    source.frameAt = async time => { reads++; return read(time); };
    await session.load('A', async () => source);
    const token = session.getPresentedFrame('A'), before = session.getState(), readCount = reads;
    const recovered = {...presented,presentation:{...presented.presentation!,executor:'webgpu-browser-sdr'}};
    session.recordRecoveredPresentation('A', recovered);
    assert.equal(session.getState().tracks[0].presentation?.executor, 'webgpu-browser-sdr');
    assert.deepEqual(session.getPresentedFrame('A'), token);
    assert.equal(session.getState().positionUs, before.positionUs); assert.equal(reads, readCount);
    await session.seek(40000);
    session.recordRecoveredPresentation('A', recovered);
    assert.equal(session.getState().tracks[0].presentation?.executor, 'webgpu-yuv');
  } finally { await session.dispose(); }
});
test('session accounting does not mutate source methods and follows decoder changes in place', async () => {
  const source = media('protected').source;
  const original = source.frameAt.bind(source);
  let decoder = original, draws = 0;
  source.reconfigureColorMode = async () => {
    decoder = async pts => ({ ...await original(pts), byteSize: 4242 });
  };
  Object.defineProperty(source, 'frameAt', { value: (pts: number) => decoder(pts), writable: false });
  const counts: number[] = [];
  const session = new ReviewSession(() => { draws++; counts.push(session.resources.snapshot().frames); });
  try {
    await session.load('A', async () => source);
    await session.setColorMode('reference');
    await session.seek(40000);
    assert.equal(draws, 3);
    assert.deepEqual(counts.slice(-2), [4242, 4242]);
    assert.equal(session.resources.totalBytes, 0);
  } finally { await session.dispose(); }
});

test('reference decoder changes reload tracks and roll back failed depth changes',async()=>{
 const session = colorSession('reference', 'software');let fail=false,opens=0;
 try{
  await session.load('A',async()=>{opens++;if(fail)throw Error('copy failed');return media('decoder').source;});
  await session.seek(40000);session.addMark({slot:'A',text:'keep'});const before=session.getState();
  await session.setReferenceDecode({decoder:'hardware',depth:4});const after=session.getState();
  assert.equal(opens,2);assert.equal(after.positionUs,before.positionUs);assert.equal(after.tracks[0].id,before.tracks[0].id);assert.deepEqual(after.marks,before.marks);
  assert.deepEqual(after.referenceDecode,{decoder:'hardware',depth:4});
  fail=true;await assert.rejects(session.setReferenceDecode({decoder:'hardware',depth:8}),/copy failed/);
  assert.deepEqual(session.getState().referenceDecode,{decoder:'hardware',depth:4});assert.deepEqual(session.getState().tracks,after.tracks);
  await assert.rejects(session.setReferenceDecode({decoder:'hardware',depth:3 as 2}),/无效/);
 }finally{await session.dispose();}
});
test('color mode reload preserves identity, marks and offset; failed replacement rolls back',async()=>{
 const session=new ReviewSession(()=>{});let count=0,fail=false;
 try{
  await session.load('A',async()=>{if(fail)throw Error('unsupported color resource');return media(`version-${++count}`).source;});
  await session.setTrackOffset('A',10000);await session.seek(50000);session.addMark({slot:'A',text:'color check'});
  const before=session.getState();await session.setColorMode('browser');const after=session.getState();
  assert.equal(after.tracks[0].id,before.tracks[0].id);assert.equal(after.tracks[0].offsetUs,10000);assert.equal(after.positionUs,before.positionUs);assert.deepEqual(after.marks,before.marks);
  fail=true;await assert.rejects(session.setColorMode('reference'),/unsupported/);assert.equal(session.getState().colorMode,'browser');assert.deepEqual(session.getState().tracks,after.tracks);
 }finally{await session.dispose();}
});
test('container sessions reconfigure color mode in place without reopening media',async()=>{
 const session = colorSession('browser'),opened=media('shared-container');let opens=0;
 const changes:Array<[string,string,number]> = [];
 opened.source.reconfigureColorMode=async(mode,preference)=>{changes.push([mode,preference.decoder,preference.depth]);};
 try{
  await session.load('A',async()=>{opens++;return opened.source;});
  await session.setColorMode('reference',{decoder:'hardware',depth:4});
  await session.setColorMode('browser',{decoder:'software',depth:8});
  assert.equal(opens,1);
  assert.deepEqual(changes,[['reference','hardware',4],['browser','software',8]]);
  assert.equal(opened.disposed,0);
 }finally{await session.dispose();}
 assert.equal(opened.disposed,1);
});
function media(name = 'A', starts = [0, 40000, 120000, 160000], end = 200000) {
  let closed = 0, disposed = 0;
  const frame = (pts: number) => ({
    ptsUs: pts, sourcePtsUs: pts + 300000, durationUs: (starts[starts.indexOf(pts) + 1] ?? end) - pts,
    description: rgbaDescription(10,10), kind: 'video-sample' as const, width: 10, height: 10, byteSize: 400, close() { closed++; },
  });
  const source: MediaSource = {
    info: { id: name, name, size: 10, lastModified: 0, codec: 'test', decoder: 'webcodecs', width: 10, height: 10, firstPtsUs: 300000, durationUs: end },
    async frameAt(time) {
      const i = Math.max(0, starts.findLastIndex(t => t <= time));
      return frame(starts[i]);
    },
    async framesAfter(pts, count) { return starts.filter(t => t > pts).slice(0, count).map(frame); },
    async *framesFrom(pts) {
      for (let i = Math.max(0, starts.findLastIndex(t => t <= pts)); i < starts.length; i++) yield frame(starts[i]);
    },
    dispose() { disposed++; },
  };
  return { source, get closed() { return closed; }, get disposed() { return disposed; } };
}

test('drawing-only annotations retain frame and source anchors in detached exports', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('drawing-source').source);
  await session.seek(40000);
  const drawings = [{ tool: 'ellipse', points: [{ x: .1, y: .2 }, { x: .8, y: .9 }] }];
  const mark = session.addMark({ slot: 'A', text: '', drawings });
  assert.equal(mark.frame.ptsUs, 40000);
  drawings[0].points[0].x = .9;
  assert.equal(session.exportReview().marks[0].drawings![0].points[0].x, .1);
  await session.removeTrack('A');
  await session.load('A', async () => media('next-source').source);
  assert.equal(session.exportReview().marks[0].mediaId, 'drawing-source');
  assert.throws(() => session.addMark({ slot: 'A', text: '' }));
  assert.throws(() => session.addMark({ slot: 'A', text: 'note', drawings: [{ tool: 'bad' }] }));
  await session.dispose();
});

test('occupied slots reject before opening or cancelling an incoming source; reorder preserves source and frame identity', async () => {
  const drawn: string[] = [], session = new ReviewSession(slot => drawn.push(slot)), a = media('original'), b = media('added');
  const entered = deferred<void>(), pending = deferred<MediaSource>();
  try {
    await session.load('A', async () => a.source);
    const mark = session.addMark({ slot: 'A', text: 'source stays attached' });
    const load = session.load('B', async () => { entered.resolve(); return pending.promise; }, 'added');
    await entered.promise;
    const startedAt = session.getState().mediaLoad!.startedAt;
    let opened = 0;
    await assert.rejects(session.load('A', async () => { opened++; throw Error('must not open'); }), /已有视频.*不能覆盖/);
    assert.equal(opened, 0); assert.equal(a.disposed, 0);
    assert.equal(session.getState().mediaLoad!.slot, 'B'); assert.equal(session.getState().mediaLoad!.state, 'loading');
    assert.equal(session.getState().mediaLoad!.startedAt, startedAt);
    pending.resolve(b.source); await load;
    const identities = () => session.getState().tracks.map(({ slot, id, sourceGen, frame, offsetUs }) => ({ slot, id, sourceGen, frame, offsetUs })).sort((a, b) => a.slot.localeCompare(b.slot));
    const before = identities(), draws = drawn.length;
    session.reorderTracks(['B', 'A']);
    assert.deepEqual(session.getState().tracks.map(track => track.slot), ['B', 'A']);
    assert.deepEqual(identities(), before); assert.equal(drawn.length, draws);
    assert.equal(session.getState().marks[0].mediaId, mark.mediaId);
    assert.equal(a.disposed, 0); assert.equal(b.disposed, 0);
  } finally { pending.resolve(b.source); await session.dispose(); }
});

test('VFR stepping uses frame boundaries rather than an assumed frame rate', async () => {
  const session = new ReviewSession(() => {}); const m = media();
  await session.load('A', async () => m.source);
  await session.step(1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 40000);
  await session.step(1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 120000);
  await session.step(-1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 40000);
  assert.equal(m.closed, 5);
  await session.dispose(); assert.equal(m.disposed, 1);
});

test('a failed addition preserves the active source and frame', async () => {
  const session = new ReviewSession(() => {}); const good = media(); const bad = media('bad');
  await session.load('A', async () => good.source);
  bad.source.frameAt = async () => { throw new Error('unsupported codec'); };
  await assert.rejects(session.load('B', async () => bad.source), /unsupported/);
  assert.equal(session.getState().tracks[0].id, 'A'); assert.equal(good.disposed, 0); assert.equal(bad.disposed, 1);
  await session.dispose();
});

test('a failed second-track seek quarantines only that source and commits healthy frames', async () => {
  const drawn: number[] = [];
  const session = new ReviewSession((_, frame) => drawn.push(frame.ptsUs));
  const a = media(), b = media('B');
  await session.load('A', async () => a.source); await session.load('B', async () => b.source);
  const closed = a.closed; const drawCount = drawn.length;
  b.source.frameAt = async () => { throw new Error('decode error'); };
  await session.seek(120000);
  assert.equal(a.closed, closed + 1); assert.equal(drawn.length, drawCount + 1);
  assert.equal(session.getState().positionUs, 120000);
  assert.match(session.getState().tracks.find(t => t.slot === 'B')!.failure!.message, /decode error/);
  assert.equal(b.disposed, 1);
  await session.dispose();
});

test('new seek supersedes a pending seek without drawing its stale frames', async () => {
  const drawn: number[] = []; const session = new ReviewSession((_, frame) => drawn.push(frame.ptsUs)); const a = media();
  await session.load('A', async () => a.source);
  const started = deferred<void>(); const release = deferred<void>(); const original = a.source.frameAt;
  a.source.frameAt = async time => { if (time === 40000) { started.resolve(); await release.promise; } return original(time); };
  const first = session.seek(40000); const rejection = assert.rejects(first, /取消|取代/);
  await started.promise;
  const second = session.seek(120000); release.resolve();
  await Promise.all([rejection, second]);
  assert.deepEqual(drawn, [0, 120000]); assert.equal(session.getState().busy, false);
  await session.dispose();
});

test('pause cancels an in-flight seek and preserves mark anchor', async () => {
  const session = new ReviewSession(() => {}); const a = media(); await session.load('A', async () => a.source);
  const started = deferred<void>(), release = deferred<void>(); const original = a.source.frameAt;
  a.source.frameAt = async time => { started.resolve(); await release.promise; return original(time); };
  const seek = session.seek(120000); const rejection = assert.rejects(seek, /取消|取代/);
  await started.promise; session.pause();
  const mark = session.addMark({ slot: 'A', text: 'Paused frame' });
  assert.equal(mark.frame.ptsUs, 0); release.resolve(); await rejection;
  assert.equal(session.getState().tracks[0].frame?.ptsUs, 0);
  await session.dispose();
});

test('review export keeps original media lineage after closing and reopening and returns a detached copy', async () => {
  const session = new ReviewSession(() => {}); await session.load('A', async () => media('original').source);
  await session.seek(45000);
  const mark = session.addMark({ slot: 'A', text: '  banding  ', severity: 4, region: { left: .1, top: .2, width: .3, height: .4 } });
  assert.equal(mark.frame.ptsUs, 40000); assert.equal(mark.frame.sourcePtsUs, 340000);
  await session.removeTrack('A');
  await session.load('A', async () => media('next-source').source);
  const doc = session.exportReview(); assert.equal(doc.media.length, 2); assert.equal(doc.marks[0].mediaId, 'original');
  doc.marks[0].text = 'mutated'; assert.equal(session.exportReview().marks[0].text, 'banding');
  session.deleteMark(mark.id); assert.equal(session.getState().marks.length, 0);
  await session.dispose();
});

test('WebMCP tool contracts validate inputs and use the same session state', async () => {
  const session = new ReviewSession(() => {}); await session.load('A', async () => media().source);
  const tools = reviewTools(session); const get = (name: string) => tools.find(t => t.name === name)!;
  assert.deepEqual(tools.map(t => t.name), ['list_frame_indexes', 'clear_frame_indexes', 'request_bitstream_range', 'get_presented_frame', 'request_bitstream_analysis', 'cancel_bitstream_analysis', 'pause_bitstream_analysis', 'resume_bitstream_analysis', 'get_bitstream_analysis_state', 'benchmark_review', 'get_review_session', 'get_review_marks', 'get_analysis_capabilities', 'request_bitstream_stream', 'query_bitstream_chart', 'query_bitstream_diagrams', 'query_analysis', 'set_review_color_mode', 'set_review_color_output', 'set_reference_decode', 'seek_review', 'step_review', 'reorder_review_tracks', 'remove_review_track', 'set_review_track_visibility', 'set_review_track_offset', 'pause_review', 'cancel_review_load', 'add_review_mark', 'update_review_mark', 'export_review', 'get_review_logs', 'list_review_log_sessions', 'list_library', 'load_library_item']); assert.equal(get('get_review_session').annotations.readOnlyHint, true);
  assert.equal(get('get_presented_frame').annotations.readOnlyHint,true);
  assert.equal(get('get_bitstream_analysis_state').annotations.readOnlyHint,true);
  assert.equal(get('get_presented_frame').execute({slot:'A'}),null,'fake draw without a presenter commit cannot invent a picture token');
  assert.deepEqual(get('get_bitstream_analysis_state').execute({}),{state:'idle'});
  assert.equal(get('list_frame_indexes').annotations.readOnlyHint, true);
  assert.equal(get('clear_frame_indexes').annotations.readOnlyHint, false);
  for (const input of [{}, { scope: 'other' }, { scope: 'media' }, { scope: 'all', id: 'unexpected' }]) assert.throws(() => get('clear_frame_indexes').execute(input));
  await get('seek_review').execute({ ptsUs: 45000 });
  assert.equal(session.getState().tracks[0].frame?.ptsUs, 40000);
  get('add_review_mark').execute({ slot: 'A', text: 'Agent note' });
  assert.equal(session.getState().marks[0].origin, 'agent');
  for (const input of [{ ptsUs: -1 }, { ptsUs: '40000' }, { ptsUs: 1, extra: true }, {}]) {
    assert.throws(() => get('seek_review').execute(input));
  }
  assert.throws(() => get('add_review_mark').execute({ slot: 'C', text: 'no' }));
  assert.equal(session.getState().marks.length, 1);
  get('pause_review').execute({});
  await get('step_review').execute({ direction: 1 });
  assert.throws(() => get('step_review').execute({ slot: 'A', direction: 1 }));
  assert.equal((get('export_review').execute({}) as { version: number }).version, 1);
  assert.equal(get('query_analysis').annotations.readOnlyHint, true);
  assert.equal(get('get_analysis_capabilities').annotations.readOnlyHint, true);
  const caps = get('get_analysis_capabilities').execute({}) as { slot: string; capability: { hasSize: boolean } }[];
  assert.equal(caps.length, 1);
  assert.equal(caps[0].slot, 'A');
  assert.equal(caps[0].capability.hasSize, false); // mock 源无分析能力，明确 unsupported
  await assert.rejects(get('query_analysis').execute({ slot: 'A', startUs: 0, endUs: 1000 }) as Promise<unknown>, /暂不支持/);
  for (const input of [{ slot: 'A', startUs: 0.5, endUs: 10 }, { slot: 'Z', startUs: 0, endUs: 10 }, { slot: 'A', startUs: 0 }]) {
    assert.throws(() => get('query_analysis').execute(input));
  }
  await session.dispose();
});

test('invalid inputs cannot create ambiguous frame anchors', () => {
  for (const value of [-1, 0.3, NaN, Infinity, '10']) assert.throws(() => timeUs(value));
  assert.throws(() => regionValue({ left: .9, top: 0, width: .2, height: .1 }));
});

test('forward planner prefers the target that steps the most tracks', () => {
  const a = { currentUs: 0, durationUs: 33333, nextUs: 33333, nextNextUs: 66667 };
  const b = { currentUs: 0, durationUs: 41667, nextUs: 41667, nextNextUs: 83334 };
  assert.equal(planForwardStep([a, b]), 41667);
});

test('forward planner never skips a track\'s intermediate frame', () => {
  const a = { currentUs: 0, durationUs: 100, nextUs: 100, nextNextUs: 150 };
  const b = { currentUs: 0, durationUs: 200, nextUs: 200, nextNextUs: 250 };
  assert.equal(planForwardStep([a, b]), 100);
});

test('forward planner rejects targets that jump a suspicious gap', () => {
  const a = { currentUs: 0, durationUs: 1000000, nextUs: 1000000, nextNextUs: null };
  const b = { currentUs: 0, durationUs: 33333, nextUs: 33333, nextNextUs: 66667 };
  assert.equal(planForwardStep([a, b]), 33333);
});

test('forward planner may land past a last frame without a next-next successor', () => {
  const a = { currentUs: 0, durationUs: 100, nextUs: 100, nextNextUs: null };
  const b = { currentUs: 0, durationUs: 200, nextUs: 200, nextNextUs: 300 };
  assert.equal(planForwardStep([a, b]), 200);
  assert.equal(planForwardStep([{ currentUs: 0, durationUs: 33333, nextUs: null, nextNextUs: null }]), null);
});

test('backward planner steps the most tracks and rejects targets below a predecessor', () => {
  assert.equal(planBackwardStep([{ currentUs: 120000, previousUs: 40000 }, { currentUs: 120000, previousUs: 90000 }]), 90000);
  assert.equal(planBackwardStep([{ currentUs: 120000, previousUs: 110000 }, { currentUs: 120000, previousUs: 90000 }]), 110000);
  assert.equal(planBackwardStep([{ currentUs: 0, previousUs: null }]), null);
});

test('min frame duration falls back when no current duration is trustworthy', () => {
  assert.equal(minFrameDurationUs([33333, 41667]), 33333);
  assert.equal(minFrameDurationUs([100000]), 100000);
  assert.equal(minFrameDurationUs([100001, 0]), 33333);
});

test('forward step moves every track the fair target can advance', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('A', [0, 33333, 66667, 100000, 133333]).source);
  await session.load('B', async () => media('B', [0, 41667, 83334, 125000, 166667]).source);
  await session.step(1);
  const state = session.getState();
  assert.equal(state.positionUs, 41667);
  assert.deepEqual(state.tracks.map(t => t.frame?.ptsUs), [33333, 41667]);
  await session.dispose();
});

test('mixed 60/30 fps stepping advances after seek and backward steps at millisecond-rounded PTS', async () => {
  const session = new ReviewSession(() => {});
  const fast = Array.from({length:120}, (_, i) => Math.floor(i * 1000 / 60) * 1000);
  const slow = Array.from({length:60}, (_, i) => Math.round(i * 1000 / 30) * 1000);
  try {
    await session.load('A', async () => media('A', fast, 2000000).source);
    await session.load('B', async () => media('B', slow, 2000000).source);
    await session.seek(1483000);
    await session.step(1);
    assert.equal(session.getState().positionUs, 1500000);
    await session.step(-1);
    const back = session.getState().positionUs;
    await session.step(1); assert.ok(session.getState().positionUs > back);
    while (session.getState().positionUs < fast.at(-1)!) {
      const before = session.getState();
      await session.step(1);
      const after = session.getState();
      assert.ok(after.positionUs > before.positionUs, `forward step stalled at ${before.positionUs}`);
      for (const [i, starts] of [fast, slow].entries()) {
        const oldIndex = starts.indexOf(before.tracks[i].frame!.ptsUs);
        const newIndex = starts.indexOf(after.tracks[i].frame!.ptsUs);
        assert.ok(newIndex === oldIndex || newIndex === oldIndex + 1, 'no intermediate frame skipped');
      }
    }
    const last = session.getState().positionUs;
    await session.step(1); assert.equal(session.getState().positionUs, last);
  } finally { await session.dispose(); }
});

test('forward step keeps a track whose next frame lies across a gap', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('A', [0, 1000000], 2000000).source);
  await session.load('B', async () => media('B', [0, 33333, 66667, 100000], 2000000).source);
  await session.step(1);
  const state = session.getState();
  assert.equal(state.positionUs, 33333);
  assert.deepEqual(state.tracks.map(t => t.frame?.ptsUs), [0, 33333]);
  await session.dispose();
});

test('stepping past the last frame is a no-op, not an error', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('A', [0, 40000], 80000).source);
  await session.step(1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 40000);
  await session.step(1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 40000);
  assert.equal(session.getState().positionUs, 40000);
  await session.step(-1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 0);
  await session.step(-1); assert.equal(session.getState().tracks[0].frame?.ptsUs, 0);
  await session.dispose();
});

test('backward step picks the target that steps the most tracks and keeps the rest', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('A').source);
  await session.load('B', async () => media('B', [0, 30000, 60000, 90000, 120000, 150000]).source);
  await session.seek(120000); await session.step(-1);
  let state = session.getState();
  assert.equal(state.positionUs, 90000);
  assert.deepEqual(state.tracks.map(t => t.frame?.ptsUs), [40000, 90000]);
  await session.step(-1);
  state = session.getState();
  assert.equal(state.positionUs, 60000);
  assert.deepEqual(state.tracks.map(t => t.frame?.ptsUs), [40000, 60000]);
  await session.dispose();
});

test('playback draws sequential frames in order and closes every one', async () => {
  const drawn: number[] = [];
  const session = new ReviewSession((_, frame) => drawn.push(frame.ptsUs));
  const m = media('A', [0, 40000, 80000], 120000);
  await session.load('A', async () => m.source);
  await session.play();
  for (let i = 0; i < 100 && session.getState().playing; i++) await new Promise(r => setTimeout(r, 25));
  const state = session.getState();
  assert.equal(state.playing, false);
  assert.equal(state.positionUs, 119999);
  // Consecutive duplicates are the current frame re-anchored at playback start.
  assert.deepEqual(drawn.filter((v, i) => i === 0 || v !== drawn[i - 1]), [0, 40000, 80000]);
  assert.ok(m.closed >= 4, 'every decoded frame is closed');
  await session.dispose();
});

test('pause during playback stops drawing and keeps the last frame', async () => {
  const drawn: number[] = [];
  const session = new ReviewSession((_, frame) => drawn.push(frame.ptsUs));
  const m = media('A', [0, 40000, 80000, 120000, 160000], 400000);
  await session.load('A', async () => m.source);
  await session.play();
  await new Promise(r => setTimeout(r, 70));
  session.pause();
  const count = drawn.length;
  await new Promise(r => setTimeout(r, 70));
  assert.equal(drawn.length, count);
  assert.equal(session.getState().playing, false);
  await session.dispose();
});

test('automatic decode pressure warnings follow the limiting track and each fire once per session', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousMode = wasmThreadMode();
  const notices: string[] = [];
  let session = new ReviewSession(() => {});
  session.onDecoderPressure = kind => notices.push(kind);
  const track = (name: string, stepUs: number): MediaSource => {
    const source = media(name, [0], 60_000_000).source;
    source.framesFollowing = async function* (pts) {
      while (pts < this.info.durationUs) {
        pts += stepUs;
        yield { ...await this.frameAt(0), ptsUs: pts };
      }
    };
    return source;
  };
  const play = async () => {
    await session.play();
    for (let i = 0; i < 90; i++) {
      now += 50;
      t.mock.timers.tick(50);
      await new Promise(resolve => setImmediate(resolve));
    }
    session.pause();
  };
  try {
    setWasmThreadMode('auto');
    let inputBound = true, inputWait = 0;
    const software = { ...track('vvc', 1000), wasmThreadMode: 'auto' as const, get inputWaitMs() { return inputBound ? now : inputWait; } };
    Object.assign(software.info, { codec: 'vvc', decoder: 'ffmpeg-wasm', indexState: 'building' });
    const hardware = track('hardware', 50_000);
    hardware.info.hardwareAcceleration = 'prefer-hardware';
    await session.load('A', async () => software);
    await session.load('B', async () => hardware);
    await play();
    assert.deepEqual([...notices], [], 'indexing and a faster peer waiting on the common clock are not decoder pressure');
    software.info.indexState = 'complete';
    await play();
    assert.deepEqual([...notices], [], 'persistent input waits do not recommend more decoder threads');
    inputWait = now; inputBound = false;
    await play();
    await play();
    assert.deepEqual([...notices], ['vvc-software']);
    await session.removeTrack('A');
    await session.removeTrack('B');
    const slowHardware = track('replacement', 1000);
    slowHardware.info.hardwareAcceleration = 'prefer-hardware';
    await session.load('B', async () => slowHardware);
    setWasmThreadMode('manual');
    await play();
    assert.deepEqual([...notices], ['vvc-software']);
    setWasmThreadMode('auto');
    await play();
    await play();
    assert.deepEqual([...notices], ['vvc-software', 'hardware-preferred']);
    await session.dispose();
    session = new ReviewSession(() => {});
    session.onDecoderPressure = kind => notices.push(kind);
    const fresh = track('new-page', 1000);
    fresh.info.hardwareAcceleration = 'no-preference';
    await session.load('A', async () => fresh);
    await play();
    assert.equal(notices.length, 2, 'browser default does not establish a hardware preference');
    fresh.info.hardwareAcceleration = 'prefer-hardware';
    await play();
    assert.deepEqual([...notices], ['vvc-software', 'hardware-preferred', 'hardware-preferred']);
  } finally {
    await session.dispose();
    setWasmThreadMode(previousMode);
  }
});

test('slow decode cannot finish playback before the final frame is drawn', async () => {
  const starts = Array.from({ length: 10 }, (_, i) => i * 20000);
  const m = media('A', starts, 200000);
  m.source.framesFrom = async function* () {
    for (const pts of starts) {
      await new Promise(r => setTimeout(r, 55));
      yield await m.source.frameAt(pts);
    }
  };
  const session = new ReviewSession(() => {});
  await session.load('A', async () => m.source);
  await session.play();
  for (let i = 0; i < 100 && session.getState().playing; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(session.getState().playing, false);
  assert.equal(session.getState().tracks[0].frame?.ptsUs, 180000);
  await session.dispose();
});

test('pause retains a pending decode without late presentation; dispose releases it', async () => {
  const m = media(); const started = deferred<void>(); const release = deferred<void>();
  let returned = false; let draws = 0;
  m.source.framesFrom = async function* () {
    try {
      yield await m.source.frameAt(0);
      started.resolve(); await release.promise;
      yield await m.source.frameAt(40000);
    } finally { returned = true; }
  };
  const session = new ReviewSession(() => draws++);
  await session.load('A', async () => m.source); await session.play();
  await started.promise; session.pause(); const count = draws; release.resolve();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(draws, count);
  assert.equal(returned, false);
  await session.dispose();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(returned, true);
});

test('dispose releases media synchronously before awaiting cancelled session work', async () => {
  const m = media(), started = deferred<void>(), release = deferred<void>();
  let draws = 0;
  const session = new ReviewSession(() => draws++);
  await session.load('A', async () => m.source);
  const frameAt = m.source.frameAt, dispose = m.source.dispose;
  m.source.frameAt = async time => { started.resolve(); await release.promise; return frameAt(time); };
  m.source.dispose = () => { dispose(); release.resolve(); };
  const seeking = session.seek(40000);
  const cancelled = assert.rejects(seeking, { name: 'AbortError' });
  await started.promise;
  const before = draws, closing = session.dispose();
  assert.equal(m.disposed, 1, 'pagehide must release media before its handler returns');
  assert.equal(session.getState().tracks.length, 0);
  await Promise.all([closing, cancelled]);
  assert.equal(draws, before, 'cancelled work cannot present after disposal');
  await session.dispose(); assert.equal(m.disposed, 1, 'cleanup remains idempotent');
});

test('both track producers start independently and paused sleep releases their queues', async () => {
  const a = media('A'), b = media('B');
  const release = deferred<void>(); let bStarted = false;
  a.source.framesFrom = async function* () { await release.promise; yield await a.source.frameAt(0); };
  const original = b.source.framesFrom;
  b.source.framesFrom = async function* (pts) { bStarted = true; yield* original(pts); };
  const session = new ReviewSession(() => {});
  await session.load('A', async () => a.source); await session.load('B', async () => b.source);
  await session.play(); await new Promise(r => setTimeout(r, 10));
  assert.equal(bStarted, true, 'B is not blocked by an unresolved A decode');
  session.pause(); release.resolve(); await session.dispose();
});

test('visual reordering retains source identity, frame anchors and playback position', async () => {
  const draws: string[] = [];
  const session = new ReviewSession(slot => draws.push(slot));
  const a = media('alpha'), b = media('beta');
  await session.load('A', async () => a.source); await session.load('B', async () => b.source);
  await session.seek(120000);
  const mark = session.addMark({ slot: 'A', text: 'anchor' });
  const before = session.getState(), count = draws.length;
  session.reorderTracks(['B', 'A']);
  const after = session.getState();
  assert.deepEqual(after.tracks.map(t => t.id), ['beta', 'alpha']);
  assert.equal(after.positionUs, before.positionUs);
  assert.deepEqual(after.marks[0], mark);
  assert.equal(draws.length, count);
  assert.equal(a.disposed + b.disposed, 0);
  assert.throws(() => session.reorderTracks(['A', 'A']), /排序/);
  assert.throws(() => session.reorderTracks(['B']), /排序/);
  await session.step(1);
  assert.deepEqual(session.getState().tracks.map(t => t.frame?.ptsUs), [160000, 160000]);
  await session.dispose();
});

test('new annotations snapshot the current actor without rewriting earlier authors', async () => {
  const session = new ReviewSession(() => {}); await session.load('A', async () => media().source);
  const actor = { id: 'tester.one', name: 'tester.one' };
  session.setActor(actor); const first = session.addMark({ slot: 'A', text: 'first' });
  actor.name = 'changed'; session.setActor({ id: 'tester.two', name: 'tester.two' });
  const second = session.addMark({ slot: 'A', text: 'second', origin: 'agent' });
  assert.equal(first.author?.id, 'tester.one'); assert.equal(second.author?.id, 'tester.two');
  assert.equal(session.exportReview().marks[0].author?.name, 'tester.one');
  session.setActor(null); assert.equal(session.addMark({ slot: 'A', text: 'local' }).author, undefined);
  await session.dispose();
});

test('closing a track releases only its decoder, retains annotation lineage and resets an empty session', async () => {
  const session = new ReviewSession(() => {}), a = media('close-a'), b = media('close-b');
  await session.load('A', async () => a.source); await session.load('B', async () => b.source);
  await session.seek(40000); session.addMark({ slot: 'A', text: 'retain this note' });
  const before = session.getState().tracks.find(t => t.slot === 'B')!.frame;
  await session.removeTrack('A');
  assert.equal(a.disposed, 1); assert.equal(b.disposed, 0);
  assert.deepEqual(session.getState().tracks.map(t => t.slot), ['B']);
  assert.deepEqual(session.getState().tracks[0].frame, before);
  assert.equal(session.getState().positionUs, 40000);
  assert.equal(session.exportReview().marks[0].mediaId, 'close-a');
  await session.removeTrack('A'); assert.equal(a.disposed, 1);
  await reviewTools(session).find(t => t.name === 'remove_review_track')!.execute({ slot: 'B' });
  assert.equal(b.disposed, 1); assert.equal(session.getState().durationUs, 0); assert.equal(session.getState().positionUs, 0);
  await session.dispose(); assert.equal(b.disposed, 1);
});

test('closing cancels an incoming addition before disposing the current track', async () => {
  const session = new ReviewSession(() => {}), original = media('original'), incoming = media('incoming');
  await session.load('A', async () => original.source);
  const started = deferred<void>(), opened = deferred<MediaSource>();
  const loading = session.load('B', () => { started.resolve(); return opened.promise; });
  const rejected = assert.rejects(loading, { name: 'AbortError' });
  await started.promise;
  const closing = session.removeTrack('A'); opened.resolve(incoming.source);
  await rejected; await closing;
  assert.equal(original.disposed, 1); assert.equal(incoming.disposed, 1);
  assert.equal(session.getState().tracks.length, 0);
  await session.dispose();
});


test('stored annotation sync replaces marks in place, appends new and removes deleted', async () => {
  const session = new ReviewSession(() => {});
  const m = media('sync-source');
  await session.load('A', async () => m.source);
  const doc = (id: string, pts: number): AnnotationDocument => ({ media: [{ ...m.source.info }], mark: { id, text: '', severity: 3, origin: 'human', createdAt: '2026-01-01', slot: 'A', mediaId: 'sync-source', frame: { ptsUs: pts, sourcePtsUs: pts, durationUs: 1 }, comparison: [], region: null } });
  session.applyStoredAnnotations([doc('m1', 0), doc('m2', 40000), doc('m3', 80000)], []);
  assert.deepEqual(session.getState().marks.map(mark => mark.id), ['m1', 'm2', 'm3']);
  // An echo for an existing mark must not move it to the end of the strip.
  session.applyStoredAnnotations([doc('m2', 40000)], []);
  assert.deepEqual(session.getState().marks.map(mark => mark.id), ['m1', 'm2', 'm3']);
  session.applyStoredAnnotations([doc('m4', 120000)], ['m1']);
  assert.deepEqual(session.getState().marks.map(mark => mark.id), ['m2', 'm3', 'm4']);
  const retained = session.getState().marks;
  await session.removeTrack('A');
  session.applyStoredAnnotations([doc('m2', 40000), doc('m3', 80000), doc('m4', 120000), doc('unloaded', 160000)],
    ['m2', 'm3', 'm4', 'unloaded']);
  assert.deepEqual(session.getState().marks, retained, 'unavailable sources retain existing history without exposing unrelated stored marks');
  session.applyStoredAnnotations([doc('m3', 80000), doc('m4', 120000)], ['m2', 'm3', 'm4']);
  assert.deepEqual(session.getState().marks.map(mark => mark.id), ['m3', 'm4'], 'an explicit stored deletion still removes historical marks');
  await session.dispose();
});


test('eight tracks share seeks, frame stepping and annotations across reorder and removal', async () => {
  const drawn: string[] = [];
  const session = new ReviewSession(slot => { drawn.push(slot); });
  const sources = SLOTS.map(name => media(name));
  for (const [i, slot] of SLOTS.entries()) await session.load(slot, async () => sources[i].source);
  await session.seek(40000);
  assert.equal(session.getState().tracks.length, 8);
  assert.ok(session.getState().tracks.every(t => t.frame?.ptsUs === 40000));
  const mark = session.addMark({ slot: 'C', text: 'eight-way comparison' });
  assert.equal(mark.comparison.length, 8);
  session.reorderTracks(['H','G','F','E','D','C','B','A']);
  assert.deepEqual(session.getState().tracks.map(t => t.slot), ['H','G','F','E','D','C','B','A']);
  assert.equal(session.getState().marks[0].slot, 'C');
  await session.step(1);
  assert.ok(session.getState().tracks.every(t => t.frame?.ptsUs === 120000));
  await session.step(-1);
  assert.ok(session.getState().tracks.every(t => t.frame?.ptsUs === 40000));
  await session.removeTrack('C');
  assert.equal(sources[2].disposed, 1);
  assert.equal(session.exportReview().marks[0].mediaId, 'C');
  assert.deepEqual(session.getState().tracks.map(t => t.slot), ['H','G','F','E','D','B','A']);
  assert.ok(drawn.includes('H'));
  await assert.rejects(session.load('I' as never, async () => media().source), /轨道/);
  await session.dispose();
  assert.ok(sources.every(s => s.disposed === 1));
});


test('duplicate library sources are rejected centrally and release the uncommitted decoder', async () => {
  const session = new ReviewSession(() => {});
  const a = media('first'), b = media('other'), duplicate = media('duplicate');
  a.source.info.source = duplicate.source.info.source = {kind:'library',id:'same-library-id',url:'/api/media/same-library-id'};
  b.source.info.source = {kind:'library',id:'other-library-id',url:'/api/media/other-library-id'};
  await session.load('A', async () => a.source);
  await session.load('B', async () => b.source);
  await session.seek(40000);
  await assert.rejects(session.load('C', async () => duplicate.source), /重复添加/);
  assert.equal(duplicate.disposed, 1);
  assert.equal(b.disposed, 0);
  assert.equal(session.getState().tracks[1].id, 'other');
  assert.equal(session.getState().positionUs, 40000);
  await session.dispose();
});


test('manual alignment maps normalized frames without double-applying nonzero source PTS', async () => {
  const session=new ReviewSession(()=>{}); const starts=[0,40000,80000,120000,160000];
  await session.load('A',async()=>media('A',starts,200000).source);
  await session.load('B',async()=>media('B',starts,200000).source);
  const offsetTool=reviewTools(session).find(t=>t.name==='set_review_track_offset')!;
  await offsetTool.execute({slot:'B',offsetUs:40000}); await session.seek(80000);
  let state=session.getState(); assert.deepEqual(state.tracks.map(t=>t.frame?.ptsUs),[80000,40000]);
  assert.equal(state.tracks[1].frame?.sourcePtsUs,340000);
  await session.step(1);assert.equal(session.getState().positionUs,120000);assert.deepEqual(session.getState().tracks.map(t=>t.frame?.ptsUs),[120000,80000]);
  await session.step(-1);assert.equal(session.getState().positionUs,80000);
  await session.seek(40000);await session.step(-1);assert.equal(session.getState().positionUs,0);
  await session.setTrackOffset('B',-40000);await session.seek(80000);
  const mark=session.addMark({slot:'B',text:'aligned'});
  assert.equal(mark.frame.ptsUs,120000);assert.equal(mark.frame.sourcePtsUs,420000);assert.equal(mark.offsetUs,-40000);assert.equal(mark.sessionPtsUs,80000);
  assert.equal(session.getState().durationUs,200000);
  assert.equal(session.exportReview().alignment.find(t=>t.slot==='B')?.offsetUs,-40000);
  await session.seek(0);assert.deepEqual(session.getState().tracks.map(t=>t.frame?.ptsUs),[0,40000]);
  const before=session.getState();await assert.rejects(session.setTrackOffset('B',-200000));
  assert.deepEqual(session.getState().tracks,before.tracks);
  await session.removeTrack('B');
  await session.load('B',async()=>media('next-source',starts,200000).source);assert.equal(session.getState().tracks[1].offsetUs,0);
  await session.dispose();
});

test('offset playback queues use local timestamps and finish at the adjusted shared end', async () => {
  const session=new ReviewSession(()=>{}); const starts=[0,20000,40000,60000,80000,100000,120000,140000];
  await session.load('A',async()=>media('A',starts,160000).source);
  await session.load('B',async()=>media('B',starts,160000).source);
  await session.setTrackOffset('B',-40000);await session.play();
  for(let i=0;i<60&&session.getState().playing;i++)await new Promise(r=>setTimeout(r,10));
  const state=session.getState();assert.equal(state.playing,false);assert.equal(state.error,null);assert.equal(state.positionUs,159999);
  assert.deepEqual(state.tracks.map(t=>t.frame?.ptsUs),[140000,140000]);
  assert.ok(state.playback!.maxFrameSkewUs<=20000);
  await session.dispose();
});

test('editing saved annotations preserves anchors and rejects another frame through the shared Agent API', async () => {
  const session = new ReviewSession(() => {});
  await session.load('A', async () => media('editable').source);
  const original = session.addMark({ slot: 'A', text: 'before', drawings: [{ tool: 'text', id: 'text', text: 'before', points: [{ x: .2, y: .3 }] }] });
  const update = reviewTools(session).find(t => t.name === 'update_review_mark')!;
  const drawings = [{ tool: 'text', id: 'text', text: 'after', color: '#abcdef', points: [{ x: .4, y: .5 }] }];
  await update.execute({ id: original.id, text: 'after', drawings });
  drawings[0].points[0].x = .9;
  const changed = session.getState().marks[0];
  assert.equal(changed.id, original.id); assert.deepEqual(changed.frame, original.frame);
  assert.equal(changed.createdAt, original.createdAt); assert.equal(changed.drawings![0].points[0].x, .4);
  await session.seek(40000);
  assert.throws(() => session.updateMark(original.id, { text: 'wrong frame' }), /对应的画面/);
  assert.equal(session.getState().marks[0].text, 'after');
  await session.dispose();
});

test('shared timeline reaches the longest end and short tracks hold their last frame through seek and steps', async () => {
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => media('long', [0,40000,80000,120000,160000,200000,240000], 280000).source);
    await session.load('B', async () => media('short', [0,40000,80000], 120000).source);
    assert.equal(session.getState().durationUs, 280000);
    await session.seek(160000);
    assert.deepEqual(session.getState().tracks.map(t => t.frame?.ptsUs), [160000,80000]);
    await session.step(1); assert.equal(session.getState().positionUs, 200000);
    await session.step(-1); assert.equal(session.getState().positionUs, 160000);
    assert.deepEqual(session.getState().tracks.map(t => t.frame?.ptsUs), [160000,80000]);
    await session.seek(999999);
    assert.equal(session.getState().positionUs, 279999);
    assert.deepEqual(session.getState().tracks.map(t => t.frame?.ptsUs), [240000,80000]);
    await session.removeTrack('A');
    assert.equal(session.getState().durationUs, 120000);
    assert.equal(session.getState().positionUs, 119999);
    assert.equal(session.getState().tracks[0].frame?.ptsUs, 80000);
    await session.setTrackOffset('B', 40000);
    assert.equal(session.getState().durationUs, 160000);
  } finally { await session.dispose(); }
});

test('playback continues after a short track ends and publishes actual progress between full snapshots', async () => {
  const drawn = new Map<string, number[]>();
  const session = new ReviewSession((slot, f) => { const pts = drawn.get(slot) ?? []; pts.push(f.ptsUs); drawn.set(slot, pts); });
  try {
    await session.load('A', async () => media('long', Array.from({length:20}, (_, i) => i * 20000), 400000).source);
    await session.load('B', async () => media('short', [0,20000,40000,60000], 80000).source);
    let snapshots = 0; const positions: number[] = [];
    session.subscribe(() => { snapshots++; });
    const unsubscribe = session.subscribeProgress((pts, duration) => {
      assert.equal(duration, 400000);
      assert.equal(pts, session.getState().positionUs);
      positions.push(pts);
    });
    await session.play();
    for (let i = 0; i < 100 && session.getState().playing; i++) await new Promise(r => setTimeout(r, 10));
    const state = session.getState();
    assert.equal(state.playing, false); assert.equal(state.error, null);
    assert.equal(state.positionUs, 399999);
    assert.deepEqual(state.tracks.map(t => t.frame?.ptsUs), [380000,60000]);
    assert.equal(drawn.get('B')!.at(-1), 60000);
    assert.ok(new Set(positions).size > snapshots * 2, 'progress is not limited by the 100ms full snapshot throttle');
    assert.ok(positions.every((p, i) => i === 0 || p >= positions[i - 1]));
    assert.ok(state.playback!.maxFrameLagUs < 40000, 'intentional last-frame hold is not measured as decoder lag');
    session.pause(); const count = positions.length;
    await new Promise(r => setTimeout(r, 30)); assert.equal(positions.length, count);
    unsubscribe();
  } finally { await session.dispose(); }
});

test('workspace round trip retains track order, offsets, media anchors and mark identities', async () => {
  const session = new ReviewSession(() => {}); const a = media('workspace-A'), b = media('workspace-B');
  await session.load('A', async () => a.source); await session.load('B', async () => b.source);
  await session.setTrackOffset('B', 40000); await session.seek(120000);
  const mark = session.addMark({ slot: 'A', text: 'retain me' }); session.reorderTracks(['B','A']);
  const document = session.exportWorkspace('http://localhost:5180/');
  const reopened = [] as ReturnType<typeof media>[];
  await session.restoreWorkspace(document, async info => { const m = media('new-decoder-id'); reopened.push(m); return m.source; });
  const state = session.getState();
  assert.deepEqual(state.tracks.map(t => [t.slot,t.id,t.offsetUs]), [['B','workspace-B',40000],['A','workspace-A',0]]);
  assert.equal(state.positionUs,120000); assert.equal(state.playing,false); assert.deepEqual(state.marks,[mark]);
  assert.equal(a.disposed,1); assert.equal(b.disposed,1); assert.ok(reopened.every(m=>m.closed===1));
  await session.dispose(); assert.ok(reopened.every(m=>m.disposed===1));
});

test('workspace decode failure and cancellation preserve the prior session and release prepared sources', async () => {
  const session = new ReviewSession(() => {}); const original = media('original');
  await session.load('A',async()=>original.source); await session.seek(40000); const mark=session.addMark({slot:'A',text:'keep'});
  const document=session.exportWorkspace('http://localhost/');
  document.media.push({...document.media[0],id:'second'}); document.tracks.push({slot:'B',mediaId:'second',offsetUs:0});
  const good=media('new'), bad=media('bad');bad.source.frameAt=async()=>{throw new Error('decode failed');};
  await assert.rejects(session.restoreWorkspace(document,async info=>info.id==='second'?bad.source:good.source),/decode failed/);
  assert.equal(good.disposed,1);assert.equal(bad.disposed,1);assert.equal(good.closed,1);assert.equal(original.disposed,0);
  assert.equal(session.getState().positionUs,40000);assert.deepEqual(session.getState().marks,[mark]);
  const pending=deferred<MediaSource>(), cancelled=media('cancelled');
  const operation=session.restoreWorkspace(document,()=>pending.promise);await new Promise(r=>setTimeout(r,0));session.pause();pending.resolve(cancelled.source);
  await assert.rejects(operation,{name:'AbortError'});assert.equal(cancelled.disposed,1);assert.equal(original.disposed,0);
  await session.dispose();
});

test('replacing a hung load immediately frees the queue and disposes its late source', { timeout: 2000 }, async () => {
  const session = new ReviewSession(() => {}), late = media('late'), next = media('next');
  const started = deferred<void>(), pending = deferred<MediaSource>();
  let signal!: AbortSignal;
  const loading = session.load('A', value => { signal = value; started.resolve(); return pending.promise; });
  const rejected = assert.rejects(loading, { name: 'AbortError' });
  await started.promise;
  await session.load('A', async () => next.source);
  await rejected;
  assert.equal(signal.aborted, true);
  assert.equal(session.getState().tracks[0].id, 'next');
  assert.equal(session.getState().error, null);
  pending.resolve(late.source);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.disposed, 1);
  session.pause();
  assert.equal(next.disposed, 0, 'pause must not dispose a committed track');
  await session.dispose();
});

test('cancelling while showing the first frame releases the incoming decoder exactly once', { timeout: 2000 }, async () => {
  const session = new ReviewSession(() => {}), incoming = media('incoming');
  const started = deferred<void>(), released = deferred<void>();
  const dispose = incoming.source.dispose;
  incoming.source.dispose = () => { dispose(); released.resolve(); };
  incoming.source.frameAt = async () => { started.resolve(); await released.promise; throw new Error('decoder stopped'); };
  const loading = session.load('A', async () => incoming.source);
  const rejected = assert.rejects(loading, { name: 'AbortError' });
  await started.promise;
  session.cancelLoad();
  await rejected;
  assert.equal(incoming.disposed, 1);
  assert.equal(session.getState().error, null);
  await session.load('A', async () => media('recovered').source);
  await session.dispose();
});

test('shared load status reports stages and terminal results, ignoring progress from a cancelled load', { timeout: 2000 }, async () => {
  const session = new ReviewSession(() => {}), pending = deferred<MediaSource>(), started = deferred<void>();
  let report!: import('../../src/media/progress.ts').MediaOpenProgress;
  const loading = session.load('A', async (_, progress) => { report = progress; progress('index'); started.resolve(); return pending.promise; }, 'capture.ts');
  const rejected = assert.rejects(loading, { name: 'AbortError' });
  assert.equal(session.getState().mediaLoad?.stage, 'queued');
  assert.equal(session.getState().mediaLoad?.state, 'loading');
  await started.promise;
  assert.equal(session.getState().mediaLoad?.name, 'capture.ts');
  assert.equal(session.getState().mediaLoad?.stage, 'index');
  assert.equal(session.getState().mediaLoad?.state, 'loading');
  session.cancelLoad();
  await rejected;
  assert.equal(session.getState().mediaLoad?.state, 'cancelled');
  assert.ok(session.getState().mediaLoad?.finishedAt);
  await session.load('A', async () => media('next').source, 'next');
  report('decoder');
  assert.equal(session.getState().mediaLoad?.name, 'next');
  assert.equal(session.getState().mediaLoad?.state, 'complete');
  await assert.rejects(session.load('B', async (_, progress) => { progress('decoder'); throw new Error('broken core'); }, 'bad.ts'));
  assert.equal(session.getState().mediaLoad?.stage, 'decoder');
  assert.equal(session.getState().mediaLoad?.state, 'error');
  assert.equal(session.getState().mediaLoad?.error, 'broken core');
  assert.equal(session.getState().tracks[0].name, 'next');
  pending.resolve(media('late').source);
  await session.dispose();
});

test('removing a track cancels a seek waiting on background indexing immediately', { timeout: 2000 }, async () => {
  const session = new ReviewSession(() => {}), sample = media();
  sample.source.info.indexState = 'building';
  let started!: () => void;
  const ready = new Promise<void>(r => { started = r; });
  sample.source.ensureIndexed = async pts => { if (pts! > 0) { started(); await new Promise<void>(() => {}); } };
  await session.load('A', async () => sample.source);
  const seeking = session.seek(1000000), rejected = assert.rejects(seeking, { name: 'AbortError' });
  await ready;
  await session.removeTrack('A'); await rejected;
  assert.equal(session.getState().tracks.length, 0);
  await session.dispose();
});

test('pause/resume reuses both decoders with no random seek, while seek invalidates them', async () => {
  const session = new ReviewSession(() => {});
  let seeks = 0, iterators = 0, returned = 0;
  for (const slot of ['A', 'B'] as const) {
    const m = media(slot, Array.from({ length: 100 }, (_, i) => i * 40000), 4000000);
    const at = m.source.frameAt, from = m.source.framesFrom;
    m.source.frameAt = async pts => { seeks++; return at(pts); };
    m.source.framesFrom = async function* (pts) { iterators++; try { yield* from(pts); } finally { returned++; } };
    await session.load(slot, async () => m.source);
  }
  const initialSeeks = seeks;
  await session.play(); await new Promise(r => setTimeout(r, 30));
  for (let i = 0; i < 5; i++) { session.pause(); await session.play(); }
  await new Promise(r => setTimeout(r, 30));
  session.pause();
  assert.equal(seeks, initialSeeks); assert.equal(iterators, 2); assert.equal(returned, 0);
  await session.seek(400000); await new Promise(r => setTimeout(r, 0));
  assert.equal(returned, 2);
  await session.play(); await new Promise(r => setTimeout(r, 0));
  assert.equal(iterators, 4);
  await session.dispose(); await new Promise(r => setTimeout(r, 0));
  assert.equal(returned, 4);
});

test('adding/reopening another track does not seek an existing frame already at session zero', async () => {
  const first = media('first'), session = new ReviewSession(() => {});
  await session.load('A', async () => first.source);
  first.source.frameAt = async () => { throw new Error('random access cannot reproduce the pre-roll first frame'); };
  await session.load('B', async () => media('second').source);
  await session.removeTrack('B');
  await session.load('B', async () => media('second-again').source);
  assert.equal(session.getState().tracks.length,2);assert.equal(session.getState().tracks[0].frame?.ptsUs,0);
  await session.dispose();
});

for (const paused of [false, true]) test(`removing A ${paused ? 'while paused' : 'while playing'} keeps B's producer and buffered frames`, async () => {
  const session = new ReviewSession(() => {});
  const stats = { A: { started: 0, returned: 0, seeks: 0 }, B: { started: 0, returned: 0, seeks: 0 } };
  for (const slot of ['A', 'B'] as const) {
    const m = media(slot, Array.from({ length: 100 }, (_, i) => i * 40000), 4000000);
    const from = m.source.framesFrom, at = m.source.frameAt;
    m.source.frameAt = async pts => { stats[slot].seeks++; return at(pts); };
    m.source.framesFrom = async function* (pts) { stats[slot].started++; try { yield* from(pts); } finally { stats[slot].returned++; } };
    await session.load(slot, async () => m.source);
  }
  try {
    await session.play(); await new Promise(r => setTimeout(r, 90));
    if (paused) session.pause();
    const before = session.getState().tracks.find(t => t.slot === 'B')!.frame!.ptsUs;
    const seeks = stats.B.seeks;
    await session.removeTrack('A'); await new Promise(r => setTimeout(r, 0));
    assert.equal(stats.A.returned, 1); assert.equal(stats.B.returned, 0);
    await session.play(); await new Promise(r => setTimeout(r, 90)); session.pause();
    assert.equal(stats.B.started, 1); assert.equal(stats.B.seeks, seeks);
    assert.ok(session.getState().tracks[0].frame!.ptsUs > before);
  } finally { await session.dispose(); }
  await new Promise(r => setTimeout(r, 0)); assert.equal(stats.B.returned, 1);
});

test('removal that clamps the clock invalidates surviving producers before repositioning', async () => {
  const session = new ReviewSession(() => {}), a = media('long', [0, 40000, 120000], 200000), b = media('short', [0, 40000], 80000);
  let seeks = 0; const at = b.source.frameAt;
  b.source.frameAt = async pts => { seeks++; return at(pts); };
  try {
    await session.load('A', async () => a.source); await session.load('B', async () => b.source);
    await session.seek(120000); const before = seeks;
    await session.removeTrack('A');
    assert.equal(session.getState().positionUs, 79999); assert.equal(seeks, before + 1);
    await session.play(); await new Promise(r => setTimeout(r, 0)); session.pause();
    assert.equal(session.getState().tracks[0].frame!.ptsUs, 0, 'replay starts at zero after reaching the shorter end');
  } finally { await session.dispose(); }
});

test('a synchronous pause from the play notification never starts a stale reader', async () => {
  const fixture = media('pause-before-start');
  let reads = 0;
  fixture.source.framesFrom = async function* () { reads++; yield await fixture.source.frameAt(0); };
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => fixture.source);
    session.subscribe(() => { if (session.getViewState().playing) session.pause(); });
    await session.play();
    assert.equal(session.getState().playing, false);
    assert.equal(reads, 0);
    assert.equal(session.resources.totalBytes, 0);
  } finally { await session.dispose(); }
});

test('a reader that throws on creation is isolated before the first playback tick', { timeout: 2000 }, async () => {
  const a = media('healthy-reader'), b = media('invalid-reader');
  b.source.framesFrom = () => { throw new Error('cannot create reader'); };
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => a.source);
    await session.load('B', async () => b.source);
    const advanced = new Promise<void>(resolve => session.subscribeProgress(time => { if (time > 0) resolve(); }));
    await session.play();
    await advanced;
    const state = session.getState();
    assert.equal(state.tracks[0].failure, undefined);
    assert.match(state.tracks[1].failure!.message, /cannot create reader/);
    assert.equal(b.disposed, 1);
  } finally { await session.dispose(); }
});

test('playback failure records queue and track snapshots before releasing readers', async () => {
  const { getLogEvents } = await import('../../src/logging/log.ts');
  const fixture = media('failure-snapshot');
  fixture.source.framesFrom = async function* () {
    yield await fixture.source.frameAt(0);
    throw new Error('synthetic queue failure');
  };
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => fixture.source);
    const cursor = getLogEvents({ limit: 2000 }).lastSeq;
    await session.play();
    for (let i = 0; i < 100 && !session.getState().error; i++) await new Promise(r => setTimeout(r, 5));
    assert.match(session.getState().error!, /所有轨道/);
    assert.match(session.getState().tracks[0].failure!.message, /synthetic queue failure/);
    const events = getLogEvents({ sinceSeq: cursor, limit: 2000 }).events;
    const snapshot = events.find(e => e.msg === '故障现场：播放队列');
    assert.ok(snapshot);
    assert.ok((snapshot.data as any).queue, 'reader still exists at capture time');
    assert.ok(events.some(e => e.msg === '故障现场：轨道' && (e.data as any).mediaId === 'failure-snapshot'));
    assert.ok(events.findIndex(e => e.msg === '故障现场：会话') < events.findIndex(e => e.msg === '播放中断'));
  } finally { await session.dispose(); }
});

test('a failed playback track no longer blocks healthy playback, seek, stepping or removal', async () => {
  const a = media('healthy', Array.from({ length: 50 }, (_, i) => i * 40000), 2000000), b = media('broken');
  b.source.framesFrom = async function* () { yield await b.source.frameAt(0); throw new Error('broken source'); };
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => a.source); await session.load('B', async () => b.source);
    await session.play(); await new Promise(r => setTimeout(r, 100));
    const state = session.getState(); assert.equal(state.playing, true); assert.ok(state.positionUs > 40000);
    assert.equal(state.error, null); assert.match(state.tracks[1].failure!.message, /broken source/);
    session.pause(); await session.seek(80000); await session.step(1);
    assert.ok(session.getState().positionUs > 80000);
    assert.throws(() => session.addMark({ slot: 'B', text: 'stale' }), /有效画面/);
    assert.equal(session.addMark({ slot: 'A', text: 'valid' }).comparison.length, 1);
    await session.removeTrack('B');
    const replacement = media('next-source'); await session.load('B', async () => replacement.source);
    assert.equal(session.getState().tracks[1].failure, undefined);
  } finally { await session.dispose(); }
});

test('background index rejection is isolated before seek without poisoning other sources', async () => {
  const session = new ReviewSession(() => {}), a = media('indexed'), b = media('bad-index');
  b.source.ensureIndexed = async () => { throw new Error('index broken'); };
  try {
    await session.load('A', async () => a.source); await session.load('B', async () => b.source);
    await session.seek(80000);
    assert.equal(session.getState().positionUs, 80000);
    assert.match(session.getState().tracks[1].failure!.message, /index broken/);
  } finally { await session.dispose(); }
});


test('a track waiting for an index lets healthy clocks advance and rejoins after catching up', async () => {
  const session = new ReviewSession(() => {}), gate = deferred<void>();
  const starts = Array.from({ length: 50 }, (_, i) => i * 20000);
  const a = media('ready', starts, 1000000), b = media('indexing', starts, 1000000);
  b.source.info.indexState = 'building'; b.source.info.indexWaiting = true;
  const frames = b.source.framesFrom.bind(b.source);
  b.source.framesFrom = async function* (pts) { await gate.promise; yield* frames(pts); };
  try {
    await session.load('A', async () => a.source); await session.load('B', async () => b.source);
    await session.play(); await new Promise(resolve => setTimeout(resolve, 120));
    assert.ok(session.getState().positionUs > 40000, 'healthy A advances while B has no index data');
    assert.equal(session.getState().tracks[1].syncState, 'index-wait');
    session.pause(); assert.throws(() => session.addMark({ slot: 'B', text: 'stale image' }), /尚未同步/);
    b.source.info.indexWaiting = false; b.source.info.indexState = 'complete'; gate.resolve();
    await session.play(); await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(session.getState().tracks[1].syncState, undefined);
    assert.ok(session.getState().tracks[1].frame!.ptsUs > 40000);
    assert.equal(session.getState().error, null);
  } finally { gate.resolve(); await session.dispose(); }
});

test('forward stepping, playback and pause reuse one sequential reader until a seek', async () => {
  const session = new ReviewSession(() => {});
  const { source } = media('A', Array.from({ length: 50 }, (_, i) => i * 40000), 2000000);
  const original = source.framesFrom.bind(source);
  let readers = 0, decoded = 0;
  source.framesAfter = async () => { throw Error('step must use the playback reader'); };
  source.framesFollowing = async function* (pts) {
    readers++;
    for await (const frame of original(pts)) {
      if (frame.ptsUs <= pts) { frame.close(); continue; }
      decoded++;
      yield frame;
    }
  };
  try {
    await session.load('A', async () => source);
    await session.step(1);
    assert.equal(decoded, 1, 'one track needs only its immediate successor');
    await session.step(1);
    assert.equal(session.getState().positionUs, 80000);
    await session.play();
    session.pause();
    const before = session.getState().tracks[0].frame!.ptsUs;
    await session.step(1);
    assert.equal(session.getState().tracks[0].frame?.ptsUs, before + 40000);
    assert.equal(readers, 1);
    await session.seek(400000);
    await session.step(1);
    assert.equal(session.getState().positionUs, 440000);
    assert.equal(readers, 2);
  } finally { await session.dispose(); }
});

test('forward stepping requests the current prefix, never the entire unfinished index', async () => {
  const session = new ReviewSession(() => {}), fixture = media();
  const requested: (number | undefined)[] = [];
  fixture.source.info.indexState = 'building';
  fixture.source.ensureIndexed = async pts => { requested.push(pts); if (pts === undefined || pts === Infinity) throw new Error('full index requested'); };
  const from = fixture.source.framesFrom.bind(fixture.source);
  fixture.source.framesFollowing = async function* (pts) {
    await fixture.source.ensureIndexed!(pts);
    yield* from(pts);
  };
  try { await session.load('A', async () => fixture.source); await session.step(1); assert.deepEqual(requested, [0]); assert.equal(session.getState().positionUs, 40000); }
  finally { await session.dispose(); }
});


test('adding at a VFR observation time seeks only the incoming track and keeps existing frame and offsets', async () => {
  const draws: string[] = [], session = new ReviewSession((slot, frame) => draws.push(`${slot}:${frame.ptsUs}`));
  const a = media('A'), b = media('B'); let aSeeks = 0;
  const original = a.source.frameAt; a.source.frameAt = async pts => { aSeeks++; return original(pts); };
  try {
    await session.load('A', async () => a.source); await session.setTrackOffset('A', 20000); await session.seek(65000);
    const before = session.getState(), count = aSeeks, drawCount = draws.length;
    const bTargets: number[] = [], bFrame = b.source.frameAt;
    b.source.frameAt = async pts => { bTargets.push(pts); return bFrame(pts); };
    await session.load('B', async () => b.source);
    const after = session.getState();
    assert.equal(after.positionUs, 65000); assert.equal(aSeeks, count);
    assert.deepEqual(after.tracks[0].frame, before.tracks[0].frame); assert.equal(after.tracks[0].offsetUs, 20000);
    assert.equal(draws.length, drawCount + 1); assert.deepEqual(bTargets, [65000]);
    assert.equal(after.tracks[1].frame!.ptsUs, 40000, 'seek returns the display frame covering the VFR target');
  } finally { await session.dispose(); }
});

test('incoming short tracks hold their last frame without shortening the observation time', async () => {
  const session = new ReviewSession(() => {}), short = media('short', [0, 20000, 40000], 60000);
  try {
    await session.load('A', async () => media('long').source); await session.seek(160000);
    await session.load('B', async () => short.source);
    assert.equal(session.getState().positionUs, 160000);
    assert.equal(session.getState().tracks[1].frame!.ptsUs, 40000);
    assert.equal(session.getState().tracks[0].frame!.ptsUs, 160000);
  } finally { await session.dispose(); }
});

test('waiting for an incoming index keeps existing tracks and clock usable, and cancel is local', async () => {
  const session = new ReviewSession(() => {}), gate = deferred<void>(), entered = deferred<void>();
  const starts = Array.from({ length: 100 }, (_, i) => i * 20000);
  const old = media('old', starts, 2000000), incoming = media('incoming', starts, 2000000);
  incoming.source.info.durationUs = 40000; incoming.source.info.indexState = 'building';
  incoming.source.ensureIndexed = async target => { assert.ok(target! > 40000); entered.resolve(); await gate.promise; incoming.source.info.durationUs = 2000000; };
  try {
    await session.load('A', async () => old.source); await session.seek(100000); await session.play();
    const load = session.load('B', async () => incoming.source); const rejected = assert.rejects(load, { name: 'AbortError' });
    await entered.promise; const at = session.getState().positionUs;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(session.getState().positionUs > at); assert.equal(session.getState().busy, false);
    assert.equal(session.getState().tracks[0].id, 'old'); assert.equal(old.disposed, 0);
    assert.equal(session.getState().mediaLoad!.stage, 'index');
    await reviewTools(session).find(t => t.name === 'cancel_review_load')!.execute({}); await rejected;
    assert.equal(session.getState().playing, true); assert.equal(incoming.disposed, 1); assert.equal(old.disposed, 0);
  } finally { gate.resolve(); await session.dispose(); }
});

test('pausing transport during index preparation retains the load and joins exactly at the paused target', async () => {
  const session = new ReviewSession(() => {}), gate = deferred<void>(), entered = deferred<void>();
  const starts = Array.from({ length: 100 }, (_, i) => i * 20000);
  const a = media('A', starts, 2000000), b = media('B', starts, 2000000);
  b.source.info.durationUs = 40000; b.source.info.indexState = 'building';
  b.source.ensureIndexed = async () => { entered.resolve(); await gate.promise; b.source.info.durationUs = 2000000; };
  try {
    await session.load('A', async () => a.source); await session.seek(100000); await session.play();
    const load = session.load('B', async () => b.source); await entered.promise;
    await new Promise(resolve => setTimeout(resolve, 60)); session.pause(); const target = session.getState().positionUs;
    assert.equal(session.getState().mediaLoad!.state, 'loading'); gate.resolve(); await load;
    assert.equal(session.getState().positionUs, target); assert.equal(session.getState().playing, false);
    const f = session.getState().tracks[1].frame!; assert.ok(f.ptsUs <= target && f.ptsUs + f.durationUs > target);
    assert.equal(session.getState().tracks[1].indexState, 'building', 'joining does not require a finished index');
  } finally { gate.resolve(); await session.dispose(); }
});

test('joining during playback retains the surviving decoder iterator and advancing clock', async () => {
  const session = new ReviewSession(() => {}), starts = Array.from({ length: 100 }, (_, i) => i * 20000);
  const a = media('A', starts, 2000000), b = media('B', starts, 2000000);
  let seeks = 0, generators = 0; const originalFrame = a.source.frameAt, originalFrames = a.source.framesFrom;
  a.source.frameAt = async pts => { seeks++; return originalFrame(pts); };
  a.source.framesFrom = pts => { generators++; return originalFrames(pts); };
  try {
    await session.load('A', async () => a.source); await session.seek(100000); await session.play();
    await new Promise(resolve => setTimeout(resolve, 80)); const before = session.getState().positionUs, count = seeks;
    await session.load('B', async () => b.source);
    assert.ok(session.getState().positionUs >= before); assert.equal(session.getState().playing, true);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.ok(session.getState().positionUs > before); assert.equal(seeks, count); assert.equal(generators, 1);
    assert.ok(session.getState().tracks[1].frame!.ptsUs >= before - 20000);
    assert.equal(session.getState().error, null);
  } finally { await session.dispose(); }
});

test('failed synchronization preserves the old nonzero frame and releases a late cancelled seek result', async () => {
  const session = new ReviewSession(() => {}), old = media('old'), bad = media('bad'), late = media('late');
  const gate = deferred<Awaited<ReturnType<MediaSource['frameAt']>>>(), entered = deferred<void>();
  try {
    await session.load('A', async () => old.source); await session.seek(120000);
    bad.source.frameAt = async () => { throw new Error('target decode failed'); };
    await assert.rejects(session.load('B', async () => bad.source), /target decode failed/);
    assert.equal(session.getState().positionUs, 120000); assert.equal(session.getState().tracks[0].frame!.ptsUs, 120000); assert.equal(old.disposed, 0);
    late.source.frameAt = async () => { entered.resolve(); return gate.promise; };
    const pending = session.load('B', async () => late.source), rejected = assert.rejects(pending, { name: 'AbortError' });
    await entered.promise; session.cancelLoad(); await rejected;
    let closed = 0; const frame = await old.source.frameAt(120000); gate.resolve({ ...frame, close() { closed++; frame.close(); } });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, 1); assert.equal(late.disposed, 1);
    assert.equal(session.getState().tracks[0].id, 'old');
  } finally { await session.dispose(); }
});

test('analysis results are stamped with the source instance generation (F4)', async () => {
  const session = new ReviewSession(() => {});
  const mk = () => {
    const m = media('same-id');
    m.source.queryAnalysis = async q => ({
      requestId: q.requestId, sourceVersion: 'same-id@3', indexRevision: 3, axis: q.axis,
      origin: { firstPtsUs: 0, offsetUs: 0 }, samples: [], truncated: false,
      buckets: [], bitrate: [],
      capability: { hasSize: true, hasDts: true, keySource: 'container', pictureType: 'key-only', qp: 'unsupported', indexState: 'complete' },
      coverageUs: { start: 0, end: 200000 },
    });
    return m;
  };
  try {
    await session.load('A', async () => mk().source);
    const gen1 = session.getState().tracks[0].sourceGen;
    const r1 = await session.queryAnalysis('A', { startUs: 0, endUs: 1000, axis: 'pts', pixelWidth: 32, bitrateWindowUs: 1_000_000 });
    assert.ok(r1.sourceVersion.startsWith(`${gen1}#same-id@`), `stamped: ${r1.sourceVersion}`);
    // 关闭后以同 mediaId 重新打开，旧实例的查询结果必须失效。
    await session.removeTrack('A');
    await session.load('A', async () => mk().source);
    const gen2 = session.getState().tracks[0].sourceGen;
    assert.notEqual(gen2, gen1);
    const r2 = await session.queryAnalysis('A', { startUs: 0, endUs: 1000, axis: 'pts', pixelWidth: 32, bitrateWindowUs: 1_000_000 });
    assert.ok(r2.sourceVersion.startsWith(`${gen2}#`), `stamped: ${r2.sourceVersion}`);
    // 偏移调整复用同一实例：generation 不变。
    await session.setTrackOffset('A', 10000);
    assert.equal(session.getState().tracks[0].sourceGen, gen2);
  } finally { await session.dispose(); }
});

test('locateAnalysisSample projects to session time and reports honestly (F2)', async () => {
  const session = new ReviewSession(() => {});
  const m = media('m1');
  m.source.locateAnalysisSample = async id => id === 'm1:v:1' ? {
    sampleId: id, decodeOrdinal: 1, containerPtsUs: 340000, effectivePtsUs: 40000, dtsUs: 40000,
    sizeBytes: 400, randomAccess: 'no', pictureType: null, pictureTypeSource: 'unavailable', qp: null,
  } : null;
  try {
    await session.load('A', async () => m.source);
    await session.setTrackOffset('A', 10000);
    const found = await session.locateAnalysisSample('A', 'm1:v:1');
    assert.ok('sample' in found);
    assert.equal(found.sample.effectivePtsUs, 50000); // 片内 40000 + offset 10000
    const missing = await session.locateAnalysisSample('A', 'm1:v:999');
    assert.ok('reason' in missing);
    // 无 locate 能力的片源如实播报，不回退猜时间。
    const plain = media('plain');
    await session.load('B', async () => plain.source);
    const unsupported = await session.locateAnalysisSample('B', 'plain:v:0');
    assert.ok('reason' in unsupported);
  } finally { await session.dispose(); }
});

test('restored sources reopen with cancellation and preserve workspace anchors', async () => {
  const session = colorSession('reference', 'software');
  try {
    await session.load('A', async () => media('saved').source);
    await session.seek(40000); session.addMark({ slot: 'A', text: 'keep' });
    const document = session.exportWorkspace('http://localhost/');
    let opens = 0;
    await session.restoreWorkspace(document, async (info, signal, progress) => {
      assert.ok(signal instanceof AbortSignal); assert.equal(typeof progress, 'function');
      opens++; return media('decoder-' + opens).source;
    });
    const before = session.getState();
    await session.setReferenceDecode({ decoder: 'hardware', depth: 4 });
    assert.equal(opens, 2);
    assert.deepEqual(session.getState().marks, before.marks);
    assert.equal(session.getState().tracks[0].id, 'saved');
    assert.equal(session.getState().positionUs, 40000);
  } finally { await session.dispose(); }
});

test('cancelled hung workspace opener frees the queue before its late source arrives', { timeout: 2000 }, async () => {
  const session = new ReviewSession(() => {}), late = media('late-restore');
  await session.load('A', async () => media('saved').source);
  const document = session.exportWorkspace('http://localhost/');
  const started = deferred<void>(), pending = deferred<MediaSource>();
  let signal!: AbortSignal;
  const restoring = session.restoreWorkspace(document, (_info, value) => {
    signal = value; started.resolve(); return pending.promise;
  });
  const rejected = assert.rejects(restoring, { name: 'AbortError' });
  await started.promise;
  session.pause();
  await rejected;
  await session.load('B', async () => media('new-operation').source);
  assert.ok(signal.aborted);
  pending.resolve(late.source);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(late.disposed, 1);
  assert.equal(session.getState().tracks.length, 2);
  await session.dispose();
});

test('cancelled color reopen frees the queue and disposes a late decoder once', { timeout: 2000 }, async () => {
  const session = colorSession('browser'), late = media('late-color');
  const started = deferred<void>(), pending = deferred<MediaSource>();
  let opens = 0;
  try {
    await session.load('A', async () => {
      if (++opens === 1) return media('active').source;
      started.resolve(); return pending.promise;
    });
    const switching = session.setColorMode('reference');
    const rejected = assert.rejects(switching, { name: 'AbortError' });
    await started.promise; session.pause(); await rejected;
    assert.equal(session.getState().colorMode, 'browser');
    await session.load('B', async () => media('following').source);
    pending.resolve(late.source);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(late.disposed, 1);
  } finally { await session.dispose(); }
});

test('workspace comparison conditions apply before opening; partial recovery skips unavailable sources and preserves annotations', async () => {
  const source = new ReviewSession(() => {}), restored = colorSession('browser', 'software');
  try {
    await source.load('A', async () => media('missing').source);
    await source.load('B', async () => media('available').source);
    await source.setTrackOffset('A', 10000); await source.seek(50000);
    source.addMark({ slot: 'A', text: 'keep missing source annotation' });
    const document = source.exportWorkspace('http://localhost/');
    document.comparison = { version: 1, colorMode: 'reference', referenceDecode: { decoder: 'hardware', depth: 4 }, presentation: 'voidplayer-sdr-v1', outputColorSpace: 'srgb' };
    await restored.restoreWorkspace(document, async (info, _signal, _progress, configuration) => {
      assert.equal(configuration.colorMode, 'reference'); assert.deepEqual(configuration.referenceDecode, { decoder: 'hardware', depth: 4 });
      if (info.id === 'missing') throw new Error('offline'); return media(info.name).source;
    }, { skipUnavailable: true });
    const state = restored.getState();
    assert.deepEqual(state.tracks.map(track => track.slot), ['B']);
    assert.equal(state.positionUs, 50000); assert.deepEqual(state.marks, document.marks);
    assert.equal(state.error, null); assert.equal(state.resources.totalBytes, 0);
    assert.equal('relinkTrack' in restored, false);

  } finally { await source.dispose(); await restored.dispose(); }
});
test('failed comparison restore rolls back color and decoder conditions', async () => {
  const session = new ReviewSession(() => {}), { colorMode: mode, referenceDecode: decode } = session.getState();
  try {
    await session.load('A', async () => media('retained').source);
    const document = session.exportWorkspace('http://localhost/');
    document.comparison!.colorMode = 'reference'; document.comparison!.referenceDecode = { decoder: 'hardware', depth: 8 };
    await assert.rejects(session.restoreWorkspace(document, async () => { throw Error('offline'); }), /offline/);
    assert.equal(session.getState().colorMode, mode); assert.deepEqual(session.getState().referenceDecode, decode);
    assert.equal(session.getState().tracks[0].id, 'retained');
  } finally { await session.dispose(); }
});

test('all-unavailable recovery contains no tracks or placeholder duration', async () => {
  const source = new ReviewSession(() => {}), restored = new ReviewSession(() => {});
  try {
    await source.load('A', async () => media('offline').source); await source.seek(120000);
    const document = source.exportWorkspace('http://localhost/');
    await restored.restoreWorkspace(document, async () => { throw Error('offline'); }, { skipUnavailable: true });
    assert.equal(restored.getState().positionUs, 0); assert.equal(restored.getState().durationUs, 0);
    await assert.rejects(restored.play(), /载入视频/);
    assert.deepEqual(restored.exportWorkspace('http://localhost/').tracks, []);
  } finally { await source.dispose(); await restored.dispose(); }
});

 test('hiding a track preserves timing and marks, and showing it uses the current frame', async () => {
   const session = new ReviewSession(() => {});
   const source = media('visibility');
   await session.load('A', async () => source.source);
   await session.seek(120000);
   const mark = session.addMark({ slot: 'A', text: 'retained' });
   const before = session.getState();
   const tool = reviewTools(session).find(t => t.name === 'set_review_track_visibility')!;
   await tool.execute({ slot: 'A', visible: false });
   const hidden = session.getState();
   assert.equal(hidden.tracks[0].visible, false);
   assert.equal(hidden.positionUs, before.positionUs);
   assert.equal(hidden.durationUs, before.durationUs);
   assert.deepEqual(hidden.tracks[0].frame, before.tracks[0].frame);
   assert.deepEqual(hidden.marks, [mark]);
   await session.step(1);
   session.setTrackVisibility('A', true);
   assert.equal(session.getState().tracks[0].frame?.ptsUs, 160000);
   assert.equal(session.getState().tracks[0].visible, true);
   assert.equal(source.disposed, 0);
   await session.dispose();
 });

test('metadata inspection follows source instances, stays muted and does not seek or decode', async () => {
  const session = new ReviewSession(() => {}), a = media('same-id'), b = media('same-id');
  const enabled: string[] = [], queries: string[] = [];
  for (const [name, item] of [['old',a],['new',b]] as const) {
    item.source.setMetadataInspectionEnabled = value => enabled.push(`${name}:${value}`);
    item.source.requestCachedMetadata = async () => { queries.push(name); };
  }
  try {
    await session.load('A', async () => a.source);
    const before = session.getState(); session.inspectTrackMetadata('A'); session.inspectTrackMetadata('A');
    assert.deepEqual(enabled,['old:true']); assert.deepEqual(queries,['old','old']);
    assert.equal(session.getState().audioSlot,null); assert.equal(session.getState().positionUs,before.positionUs);
    await session.removeTrack('A');
    await session.load('A',async()=>b.source); session.inspectTrackMetadata('A');
    assert.deepEqual(enabled,['old:true','old:false','new:true']);
    assert.notEqual(session.getState().tracks[0].sourceGen,before.tracks[0].sourceGen);
    session.inspectTrackMetadata(null); assert.equal(enabled.at(-1),'new:false');
  } finally { await session.dispose(); }
});


test('HDR output changes share the session transaction, export conditions and rollback',async()=>{
  const session = colorSession('reference');let fail=false,opens=0;
  try{
    await session.load('A',async()=>{opens++;if(fail)throw Error('HDR replacement failed');return media('hdr').source;});
    await session.seek(40000);session.addMark({slot:'A',text:'preserve'});const before=session.getState();
    await reviewTools(session).find(t=>t.name==='set_review_color_output')!.execute({target:'hdr',peakNits:4000});
    const after=session.getState();assert.equal(opens,2);assert.deepEqual(after.marks,before.marks);assert.equal(after.positionUs,before.positionUs);assert.equal(after.tracks[0].id,before.tracks[0].id);
    const exported=session.exportReview().comparison;assert.equal(exported.version,2);assert.equal(exported.outputColorSpace,'display-p3');assert.equal(exported.version===2&&exported.colorOutput.preview.sourcePeakNits,4000);
    const detached=session.getState().colorOutput;detached.preview.sourcePeakNits=10000;assert.equal(session.getState().colorOutput.preview.sourcePeakNits,4000);
    fail=true;await assert.rejects(session.setColorOutput({...session.getState().colorOutput,target:'sdr'}),/HDR replacement failed/);assert.deepEqual(session.getState().colorOutput,after.colorOutput);assert.deepEqual(session.getState().tracks,after.tracks);
    await assert.rejects(session.setColorOutput({...session.getState().colorOutput,hdrWhiteNits:Infinity}));assert.equal(opens,3);
  }finally{await session.dispose();}
});

test('closing and reopening a streaming source terminates its independent worker without changing playback', async () => {
  const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'fixture'}));
  try {
    for (const action of ['remove', 'reopen']) {
      const started = deferred<{ terminated: number }>();
      class FakeWorker {
        terminated = 0;
        constructor() { started.resolve(this); }
        postMessage() {}
        terminate() { this.terminated++; }
      }
      Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
      Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'http://localhost/' } });
      const session = new ReviewSession(() => {}), initial = media('stream-source');
      initial.source.bitstreamFile = new Blob(['test']);
      try {
        await session.load('A', async () => initial.source);
        const pending = session.requestBitstreamStream('A');
        const rejected = assert.rejects(pending, (error: any) => error.code === 'source-changed');
        const worker = await started.promise;
        assert.equal(session.getBitstreamAnalysisState().state, 'pending');
        await session.removeTrack('A');
        if (action === 'reopen') await session.load('A', async () => media('next-source').source);
        await rejected;
        assert.equal(worker.terminated, 1);
        assert.equal(session.getBitstreamAnalysisState().reason?.code, 'source-changed');
        assert.equal(session.getState().error, null); assert.equal(session.getState().playing, false);
        assert.ok(session.getState().tracks.every(t => !t.failure));
      } finally { await session.dispose(); }
    }
  } finally {
    globalThis.fetch=previousFetch;
    if (workerDescriptor) Object.defineProperty(globalThis, 'Worker', workerDescriptor); else Reflect.deleteProperty(globalThis, 'Worker');
    if (locationDescriptor) Object.defineProperty(globalThis, 'location', locationDescriptor); else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('analysis admission defaults to two tracks; limits drain, queued cancellation and source removal remain isolated', async () => {
  const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'fixture'}));
  const workers: { terminated: number }[] = [];
  class FakeWorker {
    terminated = 0;
    constructor() { workers.push(this); }
    postMessage() {}
    terminate() { this.terminated++; }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'http://localhost/' } });
  const session = new ReviewSession(() => {});
  const started = async (count: number) => {
    for (let n = 0; workers.length < count; n++) {
      assert.ok(n < 500, `expected ${count} independent workers`);
      await new Promise(r => setTimeout(r, 2));
    }
  };
  const request = (slot: 'A'|'B'|'C'|'D') => assert.rejects(session.requestBitstreamStream(slot));
  try {
    for (const slot of ['A','B','C','D'] as const) {
      const item = media(`stream-${slot}`); item.source.bitstreamFile = new Blob(['test']);
      await session.load(slot, async () => item.source);
    }
    assert.equal(session.getBitstreamAnalysisConcurrency(), 2);
    assert.throws(() => session.setBitstreamAnalysisConcurrency(0));
    assert.throws(() => session.setBitstreamAnalysisConcurrency(9));
    session.setBitstreamAnalysisConcurrency(8);
    assert.equal(session.getBitstreamAnalysisConcurrency(), 8);
    session.setBitstreamAnalysisConcurrency(2);
    const a = request('A'), b = request('B'), c = request('C');
    await started(2);
    assert.equal(session.getBitstreamAnalysisState('A').state, 'pending');
    assert.equal(session.getBitstreamAnalysisState('B').state, 'pending');
    assert.equal(session.getBitstreamAnalysisState('C').queued, true);
    session.cancelBitstreamAnalysis('C'); await c;
    assert.equal(workers.length, 2, 'cancelled queued task never constructs a worker');
    const nextC = request('C');
    session.cancelBitstreamAnalysis('B'); await b; await started(3);
    assert.equal(workers[0].terminated, 0, 'cancelling B leaves A alive');
    assert.equal(session.getBitstreamAnalysisState('A').state, 'pending');
    assert.equal(session.getBitstreamAnalysisState('C').queued, undefined);
    session.setBitstreamAnalysisConcurrency(1);
    const d = request('D');
    session.cancelBitstreamAnalysis('C'); await nextC;
    assert.equal(session.getBitstreamAnalysisState('D').queued, true);
    assert.equal(workers.length, 3, 'lower limit waits for existing A to finish');
    session.setBitstreamAnalysisConcurrency(2); await started(4);
    await session.removeTrack('A'); await a;
    assert.equal(workers[0].terminated, 1);
    assert.equal(workers[3].terminated, 0, 'removing A leaves D alive');
    assert.equal(session.getBitstreamAnalysisState('D').state, 'pending');
    session.cancelBitstreamAnalysis('D'); await d;
    assert.equal(workers[3].terminated, 1);
  } finally {
    await session.dispose();
    globalThis.fetch=previousFetch;
    if (workerDescriptor) Object.defineProperty(globalThis, 'Worker', workerDescriptor); else Reflect.deleteProperty(globalThis, 'Worker');
    if (locationDescriptor) Object.defineProperty(globalThis, 'location', locationDescriptor); else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('workspace open intent cancellation fences session commit and disposes a late source without replacing the active scene', async () => {
  const session = new ReviewSession(() => {}), original = media('active'), late = media('stale-workspace');
  try {
    await session.load('A', async () => original.source);
    const mark = session.addMark({slot:'A',text:'current work'}), document = session.exportWorkspace('http://localhost/');
    document.marks = []; document.name = 'stale';
    const pending = deferred<MediaSource>(), started = deferred<void>(), intent = new AbortController();
    const restoring = session.restoreWorkspace(document, async () => { started.resolve(); return pending.promise; }, {skipUnavailable:true,signal:intent.signal});
    const rejected = assert.rejects(restoring, {name:'AbortError'});
    await started.promise; intent.abort(new DOMException('new workspace intent','AbortError')); pending.resolve(late.source);
    await rejected; await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(session.getState().marks, [mark]); assert.equal(original.disposed, 0); assert.equal(late.disposed, 1);
  } finally { await session.dispose(); }
});

for (const cancel of ['external', 'pause', 'load']) {
  test(`progressive workspace cancellation (${cancel}) releases only its own load hook`, { timeout: 2000 }, async () => {
    const original = new ReviewSession(() => {}), session = new ReviewSession(() => {});
    const late = media('late'), preserved = media('preserved');
    const intent = new AbortController(), started = deferred<void>(), pending = deferred<MediaSource>();
    try {
      await original.load('A', async () => media('a').source);
      await original.load('B', async () => media('b').source);
      const doc = original.exportWorkspace('http://localhost/');
      let count = 0;
      const restoring = session.restoreWorkspace(doc, async () => {
        if (!count++) return preserved.source;
        started.resolve(); return pending.promise;
      }, { signal: intent.signal, progressive: true, skipUnavailable: true });
      const stopped = assert.rejects(restoring, { name: 'AbortError' });
      await started.promise;
      if (cancel === 'external') intent.abort();
      else if (cancel === 'load') session.cancelLoad();
      else session.pause();
      await stopped;
      pending.resolve(late.source);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(late.disposed, 1);
      assert.equal(preserved.disposed, 0);
      assert.equal(session.getState().tracks.length, 1);
      assert.equal(session.getState().mediaLoad?.state, 'cancelled');
      assert.equal(session.getState().error, null);
      // A stale hook would abort the unrelated seek's decode controller.
      const seeking = session.seek(40_000);
      session.cancelLoad();
      await seeking;
      assert.equal(session.getState().positionUs, 40_000);
    } finally {
      await session.dispose();
      await original.dispose();
    }
  });
}

test('a progressive draw interrupted after frame selection releases the candidate once', async () => {
  const original = new ReviewSession(() => {}), candidate = media('candidate'), intent = new AbortController();
  const session = new ReviewSession(() => { intent.abort(); throw intent.signal.reason; });
  try {
    await original.load('A', async () => media('a').source);
    await assert.rejects(session.restoreWorkspace(original.exportWorkspace('http://localhost/'), async () => candidate.source,
      { signal: intent.signal, progressive: true, skipUnavailable: true }), { name: 'AbortError' });
    assert.equal(candidate.disposed, 1);
    assert.equal(session.getState().tracks.length, 0);
  } finally { await session.dispose(); await original.dispose(); }
});

test('opening waits for presentation readiness and superseded requests never start', { timeout: 2000 }, async () => {
  const gate = deferred<void>(), opened: string[] = [];
  const session = new ReviewSession(() => {}, gate.promise);
  try {
    const load = (id: string) => session.load('A', async () => { opened.push(id); return media(id).source; });
    const cancelled = assert.rejects(load('cancelled'), { name: 'AbortError' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, []);
    const current = load('current');
    await cancelled;
    assert.equal(session.getState().mediaLoad?.state, 'loading');
    assert.deepEqual(opened, []);
    gate.resolve();
    await current;
    assert.deepEqual(opened, ['current']);
    assert.equal(session.getState().tracks.length, 1);
  } finally { gate.resolve(); await session.dispose(); }
});

test('read-only session views reuse stable media details without cloning per reader or exposing mutable internals', async t => {
  const session = new ReviewSession((_slot, frame) => { frame.presentedCommit = 1; });
  const { source } = media('stable');
  try {
    await session.load('A', async () => source);
    const first = session.getViewState().tracks[0], original = first.output!;
    const clone = t.mock.method(globalThis, 'structuredClone');
    const parse = t.mock.method(JSON, 'parse');
    for (let i = 0; i < 20; i++) {
      session.getViewState();
      session.getPresentedFrame('A')!.geometry.visibleRect.width = 2;
    }
    source.onInfoChange?.();
    const calls = [clone.mock.callCount(), parse.mock.callCount()];
    t.mock.restoreAll();
    assert.deepEqual(calls, [0, 0]);
    assert.equal(session.getPresentedFrame('A')?.geometry.visibleRect.width, 10);
    assert.equal(session.getViewState().tracks[0].output, original);
    assert.throws(() => { original.visibleRect.width++; }, TypeError);
    const publicState = session.getState();
    publicState.tracks[0].output!.color.fullRange = false;
    publicState.tracks[0].frame!.ptsUs++;
    assert.equal(session.getViewState().tracks[0].output!.color.fullRange, null);
    assert.equal(session.getViewState().tracks[0].frame!.ptsUs, 0);
    source.info.output!.visibleRect.width = 8;
    source.onInfoChange?.();
    assert.equal(original.visibleRect.width, 10);
    assert.equal(session.getViewState().tracks[0].output!.visibleRect.width, 8);
  } finally { await session.dispose(); }
});

test('UI snapshots share immutable marks without changing public state or leaking across updates', async () => {
  const session = new ReviewSession(() => {});
  try {
    await session.load('A', async () => media('annotated').source);
    const first = session.addMark({ slot: 'A', text: 'old' });
    const initial = session.getViewState(), revision = session.marksRevision;
    assert.ok(Object.isFrozen(initial.marks));
    assert.ok(Object.isFrozen(initial.marks[0].frame));
    assert.throws(() => { initial.marks[0].text = 'pollute'; }, TypeError);
    const publicState = session.getState();
    publicState.marks[0].text = 'external';
    publicState.marks.splice(0);
    assert.equal(session.getState().marks[0].text, 'old');
    await session.seek(0);
    assert.equal(session.getViewState().marks, initial.marks);
    assert.equal(session.marksRevision, revision);
    session.updateMark(first.id, { text: 'new' });
    assert.equal(initial.marks[0].text, 'old');
    assert.equal(session.getViewState().marks[0].text, 'new');
    assert.ok(session.marksRevision > revision);
    const next = session.getViewState(), second = session.addMark({ slot: 'A', text: 'peer' });
    assert.equal(session.getViewState().marks[0], next.marks[0]);
    session.deleteMark(second.id);
    assert.deepEqual(session.getState().marks, next.marks);
    assert.equal(session.getViewState().marks[0], next.marks[0]);
    const original = session.exportWorkspace('http://localhost/');
    session.deleteMark(first.id);
    await session.restoreWorkspace(original, async () => media('annotated').source);
    assert.equal(session.getViewState().marks[0].text, 'new');
    assert.ok(Object.isFrozen(session.getViewState().marks[0]));
  } finally { await session.dispose(); }
});

test('offset arrows align real VFR neighbours with the stationary playhead and keep the peer frame', async () => {
  const draws: string[] = [], session = new ReviewSession((slot, frame) => draws.push(slot + '/' + frame.ptsUs));
  const a = media('peer'), b = media('vfr', [0, 33_367, 50_050, 130_777, 165_321]);
  try {
    await session.load('A', async () => a.source);
    await session.load('B', async () => b.source);
    await session.seek(55_000);
    draws.length = 0;
    const peerCloses = a.closed;
    assert.equal(await session.stepTrackOffset('B', 1), -75_777);
    assert.equal(await session.stepTrackOffset('B', 1), -110_321);
    assert.equal(await session.stepTrackOffset('B', 1), -110_321, 'last frame is a no-op');
    assert.equal(await session.stepTrackOffset('B', -1), -75_777);
    assert.equal(await session.stepTrackOffset('B', -1, 20_000), 55_000, 'typed time resolves to frame at 33367 before stepping');
    assert.equal(await session.stepTrackOffset('B', -1), 55_000, 'first frame is a no-op');
    assert.equal(session.getState().positionUs, 55_000);
    assert.equal(a.closed, peerCloses);
    assert.deepEqual(draws, ['B/130777', 'B/165321', 'B/130777', 'B/0']);
    assert.deepEqual(session.getState().tracks.map(track => [track.offsetUs, track.frame?.ptsUs]), [[0, 40_000], [55_000, 0]]);
    assert.equal(session.getState().resources.totalBytes, 0);
  } finally { await session.dispose(); }
});

test('cancelling a pending offset step discards a late frame and does not change alignment', async () => {
  const s = new ReviewSession(() => {}), b = media('late');
  const pending = deferred<void>(), started = deferred<void>(), edit = new AbortController();
  const after = b.source.framesAfter.bind(b.source);
  b.source.framesAfter = async (...args) => { started.resolve(); await pending.promise; return after(...args); };
  try {
    await s.load('A', async () => b.source);
    const closed = b.closed;
    const step = s.stepTrackOffset('A', 1, 0, edit.signal);
    await started.promise;
    edit.abort();
    await assert.rejects(step, { name: 'AbortError' });
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(b.closed, closed + 1);
    assert.equal(s.getState().tracks[0].offsetUs, 0);
    assert.equal(s.getState().positionUs, 0);
    assert.equal(s.getState().error, null);
  } finally { pending.resolve(); await s.dispose(); }
});

test('independent sessions isolate decoder, output policy and review evidence while one changes color', async () => {
  const a = new ReviewSession(() => {}), b = new ReviewSession(() => {});
  const prior = b.getState();
  try {
    const target = structuredClone(prior.colorOutput);
    target.preview.sourcePeakNits = 4000;
    target.target = 'hdr';
    const applying = a.setColorMode('reference', { decoder: 'software', depth: 8 }, target);
    target.preview.sourcePeakNits = 2000;
    await applying;
    assert.equal(a.getState().colorOutput.preview.sourcePeakNits, 4000);
    assert.equal(b.getState().colorMode, prior.colorMode);
    assert.deepEqual(b.getState().colorOutput, prior.colorOutput);
    assert.deepEqual(b.getState().referenceDecode, prior.referenceDecode);
    assert.equal(b.exportReview().color, prior.color);
    await b.setColorMode('browser');
    assert.equal(a.getState().colorMode, 'reference');
    assert.equal(a.exportReview().color, 'reference-hdr-requested');
  } finally { await a.dispose(); await b.dispose(); }
});
