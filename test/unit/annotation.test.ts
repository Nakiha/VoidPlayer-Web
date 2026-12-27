import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installMarkPreviewBackfill } from '../../src/ui/mark-preview-backfill.ts';
import { createAnnotationRanks } from '../../src/ui/annotation-ranks.ts';
import { deferred } from '../helpers/deferred.ts';
import { drawingsValue, drawingStrokeWidth } from '../../shared/review/annotation.ts';

test('annotation workspace geometry is finite and copied before entering the session', () => {
  const source = [{ tool: 'pen', points: [{ x: 0, y: 1 }, { x: .5, y: .5 }] }, { tool: 'text', points: [{ x: .1, y: .2 }], text: '边缘' }];
  const result = drawingsValue(source);
  source[0].points[0].x = 1;
  assert.equal(result[0].points[0].x, 0);
  assert.equal(result[1].text, '边缘');
  for (const color of [['#ff0000'], { toString: () => '#ff0000' }, null]) {
    assert.throws(() => drawingsValue([{ ...source[0], color }]), /画笔样式无效/);
  }
  assert.equal(drawingsValue([{ ...source[0], color: '#a1B2c3' }])[0].color, '#a1B2c3');
  assert.throws(() => drawingsValue([Object.assign([], source[0])]), /画笔内容无效/);
  assert.throws(() => drawingsValue([{ ...source[0], points: [Object.assign([], { x: 1, y: 2 })] }]), /画笔内容无效/);
  for (const bad of [NaN, Infinity, -10001, 10001, '0']) assert.throws(() => drawingsValue([{ tool: 'pen', points: [{ x: bad, y: 0 }] }]));
  assert.throws(() => drawingsValue([{ tool: 'line', points: [{ x: 0, y: 0 }] }]));
  assert.throws(() => drawingsValue([{ tool: 'text', points: [{ x: 0, y: 0 }], text: ' ' }]));
  assert.throws(() => drawingsValue(Array(201).fill(source[0])));
  assert.throws(() => drawingsValue([{ tool: 'pen', points: Array(4001).fill({ x: 0, y: 0 }) }]));
});


test('multi-view drafts require every media identity and frame anchor to match', async () => {
  const { annotationAnchorsCurrent } = await import('../../shared/review/annotation.ts');
  const anchors = [{ slot:'A', mediaId:'first', ptsUs:100 }, { slot:'D', mediaId:'last', ptsUs:99 }];
  const tracks = [{slot:'A', id:'first', frame:{ptsUs:100}}, {slot:'D', id:'last', frame:{ptsUs:99}}];
  assert.equal(annotationAnchorsCurrent(anchors, tracks), true);
  assert.equal(annotationAnchorsCurrent(anchors, [...tracks].reverse()), true);
  assert.equal(annotationAnchorsCurrent(anchors, [tracks[0], {...tracks[1], frame:{ptsUs:100}}]), false);
  assert.equal(annotationAnchorsCurrent(anchors, [tracks[0], {...tracks[1], id:'replacement'}]), false);
  assert.equal(annotationAnchorsCurrent(anchors, [tracks[0]]), false);
});

test('object movement/resizing extends beyond the video and erasing splits vector ink', async () => {
  const { moveDrawing, resizeDrawing, eraseAt } = await import('../../shared/review/annotation-geometry.ts');
  const pen = { tool: 'pen' as const, id: 'stroke', color: '#112233', width: .004, strokeWidth: 4, points: [{ x: .1, y: .5 }, { x: .9, y: .5 }] };
  const moved = moveDrawing(pen, .9, -.9);
  assert.deepEqual(moved.points, [{ x: 1, y: -.4 }, { x: 1.8, y: -.4 }]);
  assert.equal(moved.strokeWidth, 4);
  assert.deepEqual(drawingsValue([moved])[0], moved);
  const pieces = eraseAt([pen], { x: .5, y: .5 }, 10, 100, 100);
  assert.equal(pieces.length, 2);
  assert.ok(Math.abs(pieces[0].points.at(-1)!.x - .4) < 1e-8);
  assert.ok(Math.abs(pieces[1].points[0].x - .6) < 1e-8);
  assert.equal(pieces[0].color, '#112233');
  assert.notEqual(pieces[0].id, pieces[1].id);
  const rect = resizeDrawing({ tool: 'rect', points: [{ x: .2, y: .2 }, { x: .4, y: .4 }] }, { x: -.1, y: -.1, width: 1.6, height: 1.6 });
  assert.ok(Math.abs(rect.points[1].x - 1.5) < 1e-8);
  assert.deepEqual(drawingsValue([pen])[0], pen);
  assert.throws(() => drawingsValue([{ ...pen, width: Infinity }]));
  assert.throws(() => drawingsValue([{ ...pen, color: 'url(example)' }]));
});

test('sampling threshold uses actual source-to-device pixel scale', async () => {
  const { presentationSampling } = await import('../../src/presentation/presentation-surface.ts');
  const geometry = { width: 1000, height: 600, imageWidth: 500, imageHeight: 300, zoom: 2, offsetX: 0, offsetY: 0, dpr: 1 };
  assert.equal(presentationSampling(1920, geometry), 'bilinear');
  assert.equal(presentationSampling(1920, { ...geometry, dpr: 2 }), 'nearest');
});

test('stroke widths are CSS pixels and legacy widths have a stable fallback', () => {
  const rect = { tool: 'rect' as const, points: [{ x: -.1, y: .1 }, { x: 1.1, y: 1.2 }] };
  for (const width of [.001, .01, .1]) assert.equal(drawingStrokeWidth({ ...rect, width }), 4);
  for (const strokeWidth of [2, 4, 8]) assert.equal(drawingStrokeWidth(drawingsValue([{ ...rect, strokeWidth }])[0]), strokeWidth);
  for (const strokeWidth of [0, -1, 65, Infinity, '4']) assert.throws(() => drawingsValue([{ ...rect, strokeWidth }]));
});

test('empty and playing scenes leave no preview timer, state reads or idle log writes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const state = { playing: false, busy: false, tracks: [{ visible: true, frame: { ptsUs: 0 } }], marks: [] as object[] };
  const session = { getViewState() { calls++; return state; } };
  const backfill = installMarkPreviewBackfill(session as never, {} as never, () => false);
  try {
    for (let i = 0; i < 20; i++) {
      state.playing = i % 2 === 0;
      state.marks = state.playing ? [{}] : [];
      backfill.schedule(state as never);
      t.mock.timers.tick(1000);
    }
    assert.equal(calls, 0);
  } finally { backfill.dispose(); }
});

test('frame labels query only visible frames, deduplicate preview and bound outstanding decoder work', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'IntersectionObserver', old);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });
  let notify!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {
    constructor(cb: typeof notify) { notify = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  } });
  const calls: number[] = [], gate = deferred<void>();
  const ranks = createAnnotationRanks({ getAnalysisCapabilities: () => [], async rankAnalysisFrame(_slot, ptsUs) {
    calls.push(ptsUs);
    await gate.promise;
    return { rank: ptsUs, ordinal: ptsUs, total: 5, complete: true, sourceDtsUs: null };
  } });
  const labels = [1, 1, 2, 3, 4, 5].map(pts => {
    const element = { textContent: '', isConnected: true } as unknown as Element;
    ranks.attach(element, 'A', pts, '1');
    return element;
  });
  notify(labels.slice(0, -1).map(target => ({ target, isIntersecting: true })));
  assert.deepEqual(calls, [1, 2]);
  ranks.release({ querySelectorAll: () => [labels[2], labels[3]] } as unknown as Element);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [1, 2, 4]);
  assert.deepEqual(labels.map(label => label.textContent), ['· #1', '· #1', '', '', '· #4', '']);
  ranks.dispose();

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let complete = false, attempts = 0;
  const retry = createAnnotationRanks({
    getAnalysisCapabilities: () => [{ slot: 'A', mediaId: 'a', capability: {
      indexState: complete ? 'complete' : 'building', hasSize: true, hasDts: false, keySource: 'container',
      pictureType: 'key-only', qp: 'unsupported',
    } }],
    async rankAnalysisFrame(_slot, ptsUs) {
      attempts++;
      if (ptsUs === 2 && attempts <= 2) return { reason: 'index worker unavailable' };
      return { rank: complete ? 12 : 7, ordinal: 1, total: 15, complete, sourceDtsUs: null };
    },
  });
  const [preview, strip, failed] = labels;
  retry.attach(preview, 'A', 1, '2');
  retry.attach(strip, 'A', 1, '2');
  retry.attach(failed, 'A', 2, '2');
  notify([preview, strip, failed].map(target => ({ target, isIntersecting: true })));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([preview.textContent, strip.textContent, failed.textContent], ['· #7~', '· #7~', '· —']);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed.textContent, '· #7~', 'transient failures recover while visible');
  for (let i = 0; i < 10; i++) retry.refresh();
  assert.equal(attempts, 3, 'ordinary renders never replay provisional queries');
  notify([{ target: failed, isIntersecting: false }]);
  complete = true;
  retry.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 4);
  assert.deepEqual([preview.textContent, strip.textContent, failed.textContent], ['· #12', '· #12', '· #7~']);
  notify([{ target: failed, isIntersecting: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed.textContent, '· #12');
  retry.dispose();
  t.mock.timers.tick(60000);
  assert.equal(attempts, 5);
});
