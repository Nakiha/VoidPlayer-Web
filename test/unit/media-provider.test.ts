import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMediaServer } from '../../server/app.ts';
import { MediaLibraryIndex } from '../../server/library.ts';
import { listProvider, PROVIDER_BLOCK, ProviderScanBudget, readProvider, verifyProvider } from '../../server/media-provider.ts';
import { ProviderCatalog } from '../../server/provider-catalog.ts';
import { LibraryStore, normalizeRoots } from '../../server/library-store.ts';

const source = { provider: { endpoint: 'https://provider.invalid' }, objectId: 'object/key', revision: 'R1',
  size: 2 * PROVIDER_BLOCK, lastModified: 0 };
const protocolError = { status: 502, code: 'provider-invalid-response' };

test('provider listings reject corrupt UTF-8, duplicates and cursor loops before publishing the offending page', async t => {
  const page = (name: string) => ({ entries: [{ kind: 'directory', name }], nextCursor: 'same' });
  const malformed = Buffer.from(JSON.stringify(page('X')));
  malformed[malformed.indexOf('X')] = 255;
  const responses = [new Response(malformed), Response.json(page('one')), Response.json(page('one')),
    Response.json(page('two')), Response.json(page('three'))];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const list = () => listProvider(source.provider, '', new AbortController().signal);
  await assert.rejects(list().next(), protocolError);
  for (const name of ['one', 'two']) {
    const items = list();
    assert.deepEqual((await items.next()).value, page(name).entries);
    await assert.rejects(items.next(), protocolError);
  }
  assert.equal(responses.length, 0);
});

test('a provider directory cannot keep a listing alive with unique cursors and names', async t => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++reads > 1024) throw new Error('the scanner requested page 1025');
    return Response.json({ entries: [{ kind: 'directory', name: String(reads) }], nextCursor: String(reads) });
  });
  const pages = listProvider(source.provider, '', new AbortController().signal);
  await assert.rejects(async () => {
    for await (const page of pages) assert.equal(page.length, 1);
  }, { code: 'provider-scan-limit' });
  assert.equal(reads, 1024);
});

test('provider trees stop at the depth limit without reconciling missing media or blocking the next root', async t => {
  const cloud = { id: 'cloud', provider: source.provider };
  const other = { id: 'other', provider: { endpoint: 'https://other.invalid' } };
  const file = (name: string) => ({ kind: 'file', name, objectId: name, revision: '1', size: 1, lastModified: 1 });
  let cycle = false, reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'other.invalid') return Response.json({ entries: [file(cycle ? 'updated.mp4' : 'other.mp4')], nextCursor: null });
    if (cycle && ++reads > 65) throw new Error('the scanner descended past 64 directories');
    return Response.json({ entries: [cycle ? { kind: 'directory', name: 'child' } : file('keep.mp4')], nextCursor: null });
  });
  const library = new MediaLibraryIndex([cloud, other], { watch: false });
  t.after(() => library.close());
  await library.refresh();
  const original = library.browse({ search: 'keep' }).entries[0].id;
  cycle = true;
  await library.refresh();
  assert.equal(library.status().job?.state, 'partial');
  assert.equal(library.errors()[0]?.code, 'provider-scan-limit');
  assert.equal(reads, 65);
  assert.equal(library.browse({ search: 'keep' }).entries[0].id, original);
  assert.equal(library.browse({ search: 'updated' }).entries.length, 1);
  await library.refreshDirectories([{ rootId: 'cloud', directory: Array(65).fill('child').join('/') }]);
  assert.equal(reads, 65, 'the initial scope is checked before a request');
  assert.equal(library.errors()[0]?.code, 'provider-scan-limit');
});

test('a shared provider budget accounts for the paths of siblings and rejects excessively long paths before I/O', async t => {
  const budget = new ProviderScanBudget();
  for (let i = 0; i < 16384; i++) budget.entry(4096, false);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ entries: [{ kind: 'directory', name: 'a' }], nextCursor: null }));
  const signal = new AbortController().signal;
  await assert.rejects(listProvider(source.provider, 'sibling', signal, budget).next(), { code: 'provider-scan-limit' });
  await assert.rejects(listProvider(source.provider, 'x'.repeat(4097), signal).next(), { code: 'provider-scan-limit' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal((await listProvider(source.provider, 'ordinary', signal).next()).value?.length, 1);
});

test('provider catalog limits include retained missing media but permit revisiting old paths and reclaiming directories', t => {
  const store = new LibraryStore();
  t.after(() => store.close());
  store.configure(normalizeRoots([{ id: 'cloud', provider: source.provider }]));
  const catalog = new ProviderCatalog(store.db, 'cloud', 2);
  assert.ok(catalog.reserveDirectory('child'));
  store.db.prepare("INSERT INTO directories(root_id,path,parent,name,generation) VALUES('cloud','child','','child',1)").run();
  assert.ok(catalog.reserveDirectory('child'));
  assert.ok(catalog.reserve());
  store.db.prepare(`INSERT INTO media(id,root_id,path,parent,size,modified,version,state,generation,observed_at)
    VALUES('id','cloud','keep.mp4','',1,1,'v','missing',1,1)`).run();
  assert.equal(catalog.reserveDirectory('new'), false);
  const resumed = new ProviderCatalog(store.db, 'cloud', 2);
  assert.equal(resumed.reserve(), false);
  store.db.prepare("DELETE FROM directories WHERE root_id='cloud'").run();
  resumed.invalidate();
  assert.ok(resumed.reserve());
  assert.equal(resumed.reserve(), false);
});

test('provider range blocks require exact strong validators, bounds and body lengths, including split streams', { timeout: 5000 }, async t => {
  const ranges: string[] = [];
  let wrong = '', cancelled = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('if-match'), '"R1"');
    assert.equal(headers.get('accept-encoding'), 'identity');
    assert.equal(url.searchParams.get('objectId'), source.objectId);
    assert.equal(init.redirect, 'error');
    const range = headers.get('range')!;
    ranges.push(range);
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range)!;
    const size = Number(end) - Number(start) + 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([17]));
        controller.enqueue(new Uint8Array(size - 1 + Number(wrong === 'overflow')).fill(42));
        if (!wrong) controller.close();
      },
      pull(controller) { if (wrong === 'length') controller.close(); },
      cancel() { cancelled++; },
    });
    return new Response(body, { status: 206, headers: {
      etag: wrong === 'weak' ? 'W/"R1"' : '"R1"',
      'content-range': 'bytes ' + start + '-' + end + '/' + source.size,
      ...(wrong === 'length' ? { 'content-length': String(size - 1) } : {}),
    } });
  });
  const bytes = await readProvider(source, 5, PROVIDER_BLOCK + 2);
  assert.deepEqual(ranges, ['bytes=5-1048580', 'bytes=1048581-1048582']);
  assert.equal(bytes[0], 17);
  assert.deepEqual([...bytes.slice(-3)], [42, 17, 42]);
  for (wrong of ['weak', 'overflow', 'length']) await assert.rejects(readProvider(source, 0, 4), protocolError);
  assert.ok(cancelled >= 2, 'unread and oversized streams are cancelled');
  await assert.rejects(readProvider(source, source.size, 1), RangeError);
});

test('a cancelled provider read never issues another request or reports a valid snapshot', async t => {
  const controller = new AbortController();
  controller.abort();
  const call = t.mock.method(globalThis, 'fetch', async () => Response.json(source));
  await assert.rejects(verifyProvider(source, controller.signal), { name: 'AbortError' });
  await assert.rejects(readProvider(source, 0, 0, controller.signal), { name: 'AbortError' });
  assert.equal(call.mock.callCount(), 0);
});

test('provider pages, version witnesses, exact ranges and downstream cancellation cross the HTTP boundary', {timeout:20000}, async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(),'vp-provider-'));
  let mode = 'normal', revision = 'v1', denyListing = false;
  let started!: () => void, stopped!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; }), cancelled = new Promise<void>(resolve => { stopped = resolve; });
  let statStarted!: () => void, statStopped!: () => void;
  const probing = new Promise<void>(resolve => { statStarted = resolve; }), drained = new Promise<void>(resolve => { statStopped = resolve; });
  let contentReads = 0;
  const meta = () => ({objectId:'opaque/+?',revision,size:5,lastModified:1});
  const upstream = createServer((req,res) => {
    const url = new URL(req.url!,'http://localhost');
    const route = url.pathname.replace(/^\/(prefix|rebound)\//,'/');
    const json = (body:unknown) => {res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify(body));};
    if (route === '/v1/list') {
      if (url.searchParams.get('cursor')) {
        if (denyListing) {res.writeHead(503); res.end(); return;}
        json({entries:[{kind:'file',name:'源.mp4',...meta()}],nextCursor:null});
      } else json({entries:[{kind:'file',name:'a.mp4',...meta(),objectId:'other'}],nextCursor:'page + /2'});
      return;
    }
    if (url.searchParams.get('objectId') !== meta().objectId) {res.writeHead(404); res.end(); return;}
    if (route === '/v1/stat') {
      if (mode === 'hold-stat') {res.once('close',statStopped); statStarted(); return;}
      json(meta());
      return;
    }
    assert.equal(route,'/v1/content');
    contentReads++;
    if (mode === 'hold') {res.once('close',stopped); started(); return;}
    if (mode === 'changed' || req.headers['if-match'] !== '"' + revision + '"') {res.writeHead(412); res.end(); return;}
    assert.equal(req.headers.range,'bytes=2-4');
    res.writeHead(mode === 'whole' ? 200 : 206,{etag:mode === 'wrong-tag' ? '"v0"' : '"' + revision + '"',
      'content-range':mode === 'wrong-range' ? 'bytes 0-2/5' : 'bytes 2-4/5'});
    res.end(mode === 'short' ? 'de' : 'cde');
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const endpoint = 'http://127.0.0.1:' + (upstream.address() as {port:number}).port + '/prefix';
  const roots = [{id:'cloud',provider:{endpoint}}], database = path.join(temp,'index.sqlite');
  let library = new MediaLibraryIndex(roots,{database,watch:false});
  let server;
  try {
    await library.refresh();
    const entry = library.browse({search:'源'}).entries[0];
    assert.equal(entry.storage,'provider');
    assert.ok(!JSON.stringify(library.browse()).includes(endpoint));
    denyListing = true;
    await library.refresh();
    assert.equal(library.browse({search:'源'}).entries[0].id,entry.id,'page two failure retains unseen media');
    assert.equal(library.status().job?.state,'partial');
    denyListing = false;
    await library.close();
    library = new MediaLibraryIndex(roots,{database,watch:false});
    server = createMediaServer({roots,library,onLog(){}});
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
    const content = base + '/api/media/' + entry.id + '/content?v=' + entry.version;
    const headers = {range:'bytes=-3'};
    assert.equal((await fetch(content,{method:'HEAD',headers})).status,206);
    assert.equal(contentReads,0,'metadata-only requests never read object content');
    const part = await fetch(content,{headers});
    assert.equal(part.status,206);
    assert.equal(part.headers.get('content-range'),'bytes 2-4/5');
    assert.equal(await part.text(),'cde');
    for (mode of ['short','whole','wrong-range','wrong-tag','changed']) {
      const bad = await fetch(content,{headers});
      assert.equal(bad.status,mode === 'changed' ? 409 : 502,mode);
      assert.ok((await bad.json()).code);
    }
    mode = 'hold';
    const controller = new AbortController();
    const blocked = fetch(content,{headers,signal:controller.signal});
    await pending;
    controller.abort();
    await assert.rejects(blocked);
    await cancelled;
    revision = 'v2';
    assert.equal((await fetch(content,{headers})).status,409);
    await library.refresh();
    const replaced = library.browse({search:'源'}).entries[0];
    assert.equal(replaced.id,entry.id);
    assert.notEqual(replaced.version,entry.version);
    assert.equal(await library.resolve(entry.id,replaced.version),null,'provider never resolves to a filesystem path');
    await assert.rejects(library.mutateFiles({operation:'delete',sources:[{rootId:'cloud',path:'源.mp4',kind:'file',version:replaced.version}]}),
      {code:'provider-read-only'});
    const reboundEndpoint = endpoint.replace(/\/prefix$/,'/rebound');
    await library.reconfigure([{id:'cloud',provider:{endpoint:reboundEndpoint}}],async () => async () => {});
    assert.equal(await library.source(entry.id,replaced.version!),null);
    await library.refresh();
    const rebound = library.browse({search:'源'}).entries[0];
    assert.equal(rebound.id,entry.id);
    assert.notEqual(rebound.version,replaced.version,'another adapter can reuse the same object ID and revision');
    assert.ok(await library.source(entry.id,rebound.version!));
    assert.throws(() => normalizeRoots([{id:'cloud',provider:{endpoint:'https://user:secret@example.invalid'}}]));
    mode = 'hold-stat';
    const probe = library.source(entry.id,rebound.version!);
    await probing;
    await Promise.all([assert.rejects(probe,{name:'AbortError'}),library.close(),drained]);
  } finally {
    if (server) {server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve()));}
    await library.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(temp,{recursive:true,force:true});
  }
});
