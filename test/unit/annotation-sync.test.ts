import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installLibraryAnnotationCounts } from '../../src/ui/library-annotation-counts.ts';
import type { ReviewSession } from '../../src/session.ts';
import type { AnnotationDocument } from '../../shared/review/annotation-record.ts';

// Exercise the real sync client and IndexedDB adapter without presentation DOM.
const hooks = registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/ui/annotation-activity.ts')) return { format: 'module',
    source: 'export const installAnnotationActivity = () => ({ update() {} });', shortCircuit: true };
  return next(url, context);
} });
const { installAnnotationSync } = await import('../../src/ui/annotation-sync.ts');
hooks.deregister();

test('shared annotation polling backs off, caps idle delay, and wakes for edits, visibility, identity and reconnect', async t => {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const window = new EventTarget(), document = Object.assign(new EventTarget(), { hidden: false, querySelectorAll: () => [] });
  const local = new Map<string, string>(), session = new Map<string, string>();
  const store = (values: Map<string, string>) => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  const requests: { url: string; at: number }[] = [];
  let now = 0, actor = 'alice', failEvents = false, remoteCursor = 0;
  const fetch = async (input: string | URL | Request) => {
    const url = String(input); requests.push({ url, at: now });
    if (url === '/api/health') return Response.json({ service: 'voidplayer-media', actor: { id: actor, name: actor }, capabilities: { annotations: true } });
    if (url.startsWith('/api/annotations/events/')) return Response.json({ schema: 'voidplayer-annotation-events', version: 1, space: 'shared', events: [], cursor: remoteCursor,
      head: remoteCursor, more: false, resetRequired: false, snapshotUrl: '/api/annotations/spaces/shared' }, { status: failEvents ? 503 : 200 });
    return Response.json({ entries: [], cursor: remoteCursor, more: false, previewEpoch: 0 });
  };
  for (const [key, value] of Object.entries({ window, document, localStorage: store(local), sessionStorage: store(session),
    location: { origin: 'http://localhost', href: 'http://localhost/' }, fetch, indexedDB: new IDBFactory() })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.mock.method(performance, 'now', () => now);
  t.mock.method(performance, 'getEntriesByType', () => []);
  // Hashing has its own contract tests. Keep the polling clock independent
  // of native WebCrypto thread-pool scheduling under loaded CI runners.
  t.mock.method(crypto.subtle, 'digest', async () => new Uint8Array(32).buffer);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let change!: (id: string, document: AnnotationDocument | null) => void;
  const controller = installAnnotationSync({ subscribe: () => () => {}, subscribeMarkChanges: (callback: typeof change) => { change = callback; return () => {}; },
    getViewState: () => ({ tracks: [{id:'track',source:{id:'a'.repeat(24),url:'http://localhost/api/media/'+ 'a'.repeat(24)+'/content?v='+ 'b'.repeat(24)}}], marks: [], playing: false }), applyStoredAnnotations() {} } as unknown as ReviewSession, () => false);
  const settle = async () => { for (let i = 0; i < 60; i++) await setImmediate(); };
  t.after(async () => {
    await settle(); await controller.dispose();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  const advance = async (ms: number) => { now += ms; t.mock.timers.tick(ms); await settle(); };
  const reads = () => requests.filter(request => request.url.startsWith('/api/annotations/'));
  await settle();
  requests.length = 0;
  for (const delay of [3000, 6000, 12000, 15000, 15000]) {
    const count = reads().length;
    await advance(delay - 1); assert.equal(reads().length, count, 'no request before the idle deadline');
    await advance(1); assert.equal(reads().length, count + 2, 'events and state are read once at the deadline');
  }
  assert.deepEqual(reads().filter(request => request.url.includes('/events/')).map(request => request.at), [3000, 9000, 21000, 36000, 51000]);

  change('unsent-deletion', null); await settle();
  let count = reads().length;
  await advance(1000); assert.equal(reads().length, count + 2, 'a local edit wakes the idle observer on its next tick');
  document.hidden = true; document.dispatchEvent(new Event('visibilitychange'));
  count = reads().length; await advance(30000); assert.equal(reads().length, count, 'hidden pages do not poll');
  document.hidden = false; document.dispatchEvent(new Event('visibilitychange')); await settle();
  assert.equal(reads().length, count + 2, 'visibility resumes immediately');
  count = reads().length; window.dispatchEvent(new Event('focus')); await settle();
  assert.equal(reads().length, count + 2, 'focus refreshes immediately');

  failEvents = true;
  count = reads().length; await advance(3000); assert.equal(reads().length, count + 2, 'event failure does not block state reads');
  count = reads().length; await advance(3000); assert.equal(reads().length, count + 2, 'failures retain the fast retry cadence');
  failEvents = false; remoteCursor++;
  await advance(3000);
  count = reads().length; await advance(3000); assert.equal(reads().length, count + 2, 'remote changes reset the idle delay');

  actor = 'bob';
  window.dispatchEvent(new Event('online')); await settle();
  assert.equal(requests.at(-3)?.url, '/api/health', 'reconnect confirms identity before syncing');
  count = reads().length; await advance(3000); assert.equal(reads().length, count + 2, 'identity changes resume fast polling');
  controller.dispose(); count = requests.length; await advance(30000);
  assert.equal(requests.length, count, 'disposal stops polling');
});

function countList(t: import('node:test').TestContext) {
  class Row {
    dataset: Record<string, string> = {};
    isConnected = true;
    lastElementChild = { textContent: '' };
    children: Row[] = [];
    constructor(key?: string) { if (key) this.dataset.annotationSource = key; }
    closest() { return null; }
    matches() { return !!this.dataset.annotationSource; }
    querySelectorAll() { return this.children; }
  }
  const list = new Row(), a = new Row('a'), b = new Row('b'), observed = new Set<Row>();
  list.children.push(a, b);
  type Entries = { target: Row; isIntersecting: boolean }[];
  type Records = { addedNodes: Row[]; removedNodes: Row[] }[];
  let intersect!: (entries: Entries) => void, mutate!: (records: Records) => void;
  class IntersectionObserver {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe(row: Row) { observed.add(row); }
    unobserve(row: Row) { observed.delete(row); }
    disconnect() { observed.clear(); }
  }
  class MutationObserver {
    constructor(callback: typeof mutate) { mutate = callback; }
    observe() {}
    disconnect() {}
  }
  const window = new EventTarget(), document = Object.assign(new EventTarget(), { hidden: false });
  const requests: { sources: string[]; signal: AbortSignal; finish: (response: Response) => void }[] = [];
  const fetch = (url: string, init: { signal: AbortSignal }) => new Promise<Response>(finish => {
    requests.push({ sources: new URL(url, 'http://localhost').searchParams.getAll('source'), signal: init.signal, finish });
  });
  const life = new AbortController();
  for (const [key, value] of Object.entries({ window, document, HTMLElement: Row, fetch, IntersectionObserver, MutationObserver })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      life.abort();
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installLibraryAnnotationCounts([list as unknown as HTMLElement], life.signal);
  const tick = async (ms: number) => { now += ms; t.mock.timers.tick(ms); await setImmediate(); };
  const show = (target: Row, isIntersecting = true) => intersect([{ target, isIntersecting }]);
  const reply = async (counts: Record<string, number>, status = 200, index = requests.length - 1) => {
    requests[index].finish(Response.json({ counts }, { status }));
    await setImmediate();
  };
  return { window, document, a, b, requests, show, tick, reply, mutate, observed, Row, life };
}

test('detail rows share fresh counts across scrolls, observe a matching root and only fetch new versions', async t => {
  const { a, b, show, tick, reply, requests, mutate, observed, Row } = countList(t);
  show(a); show(b); await tick(50);
  assert.deepEqual(requests[0].sources, ['a', 'b']);
  await reply({ a: 4, b: 0 });
  show(a, false);
  assert.equal(a.dataset.count, '4', 'cached count stays visible instead of flashing hidden while leaving view');
  await tick(100);
  show(a); await tick(100);
  assert.equal(requests.length, 1);
  assert.equal(a.dataset.count, '4');
  const c = new Row('c'), another = new Row('a');
  a.isConnected = false;
  mutate([{ addedNodes: [c, another], removedNodes: [a] }]);
  assert.ok(observed.has(c) && !observed.has(a));
  assert.equal(another.dataset.count, '4', 'recreated row receives cached count before IntersectionObserver fires');
  assert.equal(another.lastElementChild.textContent, '4');
  show(c); show(another); await tick(50);
  assert.equal(another.dataset.count, '4');
  assert.deepEqual(requests[1].sources, ['c']);
  await reply({ c: 3 });
  assert.equal(c.dataset.count, '3');
  mutate([{ addedNodes: [c], removedNodes: [c] }]);
  assert.ok(observed.has(c), 'reordering a connected row keeps observing it');
});

test('detail counts slow down while idle, keep prior values on failure and recover', async t => {
  const { a, show, tick, reply, requests } = countList(t);
  show(a); await tick(50); await reply({ a: 0 });
  await tick(10_000); await reply({ a: 0 });
  await tick(10_000); assert.equal(requests.length, 2);
  await tick(10_000); await reply({}, 503);
  assert.equal(a.dataset.count, '0');
  await tick(10_000); assert.equal(requests.length, 3);
  await tick(10_000); assert.equal(requests.length, 4);
  await reply({}, 503);
  await tick(39_999); assert.equal(requests.length, 4);
  await tick(1); assert.equal(requests.length, 5);
  await reply({}, 503);
  await tick(60_000); assert.equal(requests.length, 6);
  await reply({ a: 2 });
  assert.equal(a.dataset.count, '2');
  await tick(10_000); assert.equal(requests.length, 7);
});

test('a local commit and hiding the page abort stale count reads even if fetch ignores cancellation', async t => {
  const { window, document, a, show, tick, reply, requests, life } = countList(t);
  show(a); await tick(50);
  window.dispatchEvent(new Event('voidplayer:annotation-committed'));
  assert.equal(requests[0].signal.aborted, true);
  await tick(50); await reply({ a: 6 });
  await reply({ a: 1 }, 200, 0);
  assert.equal(a.dataset.count, '6');
  await tick(10_000);
  document.hidden = true; document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests[2].signal.aborted, true);
  await tick(120_000); assert.equal(requests.length, 3);
  document.hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  await tick(50); assert.equal(requests.length, 4);
  life.abort(); assert.equal(requests[3].signal.aborted, true);
  await reply({ a: 10 });
  assert.equal(a.dataset.count, '6');
});

test('a commit to one source only refreshes that version and large visible sets use bounded batches', async t => {
  const { window, Row, show, tick, reply, requests } = countList(t);
  const rows = Array.from({ length: 105 }, (_, i) => new Row('key' + i));
  for (const row of rows) show(row);
  await tick(50);
  assert.equal(requests[0].sources.length, 100);
  await reply(Object.fromEntries(requests[0].sources.map(key => [key, 1])));
  assert.equal(requests[1].sources.length, 5);
  await reply(Object.fromEntries(requests[1].sources.map(key => [key, 1])));
  window.dispatchEvent(new CustomEvent('voidplayer:annotation-committed', { detail: 'key2' }));
  await tick(50);
  assert.deepEqual(requests[2].sources, ['key2']);
  await reply({ key2: 7 });
  assert.equal(rows[2].dataset.count, '7');
  assert.equal(rows[3].dataset.count, '1');
});
