import { httpFetch as fetch } from '../http-request.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IncomingMessage, request } from 'node:http';
import { Socket } from 'node:net';
import { loadConfig } from '../../server/config.ts';
import { MediaLibraryIndex } from '../../server/library.ts';
import { AdminController, readAdminJson } from '../../server/admin.ts';
import { readRequestBody } from '../../server/request-body.ts';
import { createMediaServer } from '../../server/app.ts';
import { RuntimeLog } from '../../server/logging/runtime.ts';
import { attachRuntimeLog } from '../../server/logging/logger.ts';
import { logPolicy } from '../../shared/service/logging.ts';
import { gunzipSync } from 'node:zlib';

test('an unfinished log upload is torn down at the body deadline', async () => {
  const req = new IncomingMessage(new Socket());
  req.headers['content-type'] = 'application/json';
  req.push(Buffer.from('{'));
  try {
    await assert.rejects(readAdminJson(req, 1024, 20), { status: 408 });
    assert.ok(req.destroyed);
  } finally { req.destroy(); }
});

test('all JSON writes enforce the body deadline without an explicit timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const req = new IncomingMessage(new Socket());
  req.headers['content-type'] = 'application/json';
  req.push(Buffer.from('{'));
  const pending = readAdminJson(req);
  try {
    t.mock.timers.tick(29999);
    assert.equal(req.destroyed, false);
    t.mock.timers.tick(1);
    assert.equal(req.destroyed, true);
    await assert.rejects(pending, { status: 408 });
  } finally { req.destroy(); await pending.catch(() => {}); }
});

test('body length uses decimal digits, distinguishing malformed declarations from a valid oversize', async () => {
  const read = (value: string) => {
    const req = new IncomingMessage(new Socket());
    req.headers['content-length'] = value;
    req.push(Buffer.from('a'));
    req.complete = true;
    req.push(null);
    return readRequestBody(req, 2).finally(() => req.destroy());
  };
  for (const invalid of ['', 'abc', '1e0', '+1', '-1', '0x1', '1.0', '1, 1']) {
    await assert.rejects(read(invalid), { status: 400 }, invalid);
  }
  for (const oversized of ['3', '99999999999999999999999']) await assert.rejects(read(oversized), { status: 413 });
  await assert.rejects(read('2'), { status: 400 });
  assert.equal((await read('001')).toString(), 'a');
});

test('binary uploads reject excessive or stalled streams and return only the owned payload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = (body: string, done = true) => {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(body));
    if (done) { req.complete = true; req.push(null); }
    return req;
  };
  const pending = readRequestBody(stream('a', false), 3);
  t.mock.timers.tick(30000);
  await assert.rejects(pending, { status: 408 });
  await assert.rejects(readRequestBody(stream('abcd'), 3), { status: 413 });
  const bytes = await readRequestBody(stream('abc'), 3);
  assert.equal(bytes.toString(), 'abc');
  assert.equal(bytes.buffer.byteLength, 3);
});

type Fixture = { root: string; media: string; base: string; library: MediaLibraryIndex; admin: AdminController; config: Awaited<ReturnType<typeof loadConfig>>; logs: Record<string,unknown>[] };
async function fixture(run: (f: Fixture) => Promise<void>, clientAddress?: () => string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-admin-'));
  const media = path.join(root, 'media'); await fs.mkdir(media); await fs.writeFile(path.join(media, 'one.mp4'), 'video');
  await fs.writeFile(path.join(root, 'voidplayer.config.json'), JSON.stringify({ mediaRoots: [{ id: 'archive', path: 'media', name: '媒体库' }], dataDir: 'data', logsDir: 'logs', indexWatch: false }));
  const config = await loadConfig([], 'production', root); await fs.mkdir(config.dataDir);
  const library = new MediaLibraryIndex(config.mediaRoots, { database: path.join(config.dataDir, 'library.sqlite'), watch: false });
  library.start(); await library.refresh();
  const runtime = new RuntimeLog(path.join(config.dataDir, 'runtime-logs'), logPolicy(config.logging).runtime);
  await runtime.start();
  const admin = new AdminController(config, library, { version: 'test-version', revision: 'test-revision' }, runtime);
  const logs: Record<string,unknown>[] = [];
  const server = createMediaServer({ roots: library.roots, library, admin, logsDir: config.logsDir!, clientAddress, allowedHosts: ['intranet.test'],
    onLog: entry => { logs.push(entry); runtime.write({ ...entry, event: 'http-request' }); } });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try { await run({ root, media, base, library, admin, config, logs }); }
  finally { await new Promise<void>(r => server.close(() => r())); await admin.close(); await library.close(); await runtime.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}
const mutation = (base: string, method: string, value?: unknown, extra = {}) => ({ method, headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'admin', ...extra }, body: value === undefined ? undefined : JSON.stringify(value) });

test('access logs and request snapshots record the actual socket IP without trusting forwarded headers', async () => fixture(async ({ base, logs }) => {
  const response = await fetch(base + '/api/library/browse?query=private-search', {
    headers: { 'x-forwarded-for': '203.0.113.99', forwarded: 'for="[2001:db8::99]"' },
  });
  await response.text();
  assert.equal(logs.length, 1, 'finish and close must not log the request twice');
  const entry = logs[0];
  assert.equal(entry.clientIp, '127.0.0.1'); assert.equal(entry.requestId, response.headers.get('x-request-id'));
  assert.equal(entry.url, '/api/library/browse', 'query contents stay out of access logs'); assert.equal(entry.completed, true);
  const snapshot = await (await fetch(base + '/api/admin/requests')).json();
  assert.deepEqual(snapshot.recentRequests, [entry]);
}));

test('access logs preserve mapped gateway peers, normalize IPv4 and report unavailable IPs explicitly', async () => {
  let address = '';
  await fixture(async ({ base, logs }) => {
    for (const [peer, expected] of [['::ffff:203.0.113.7', '203.0.113.7'], ['2001:db8::7', '2001:db8::7'], ['', null], ['localhost', null]] as const) {
      address = peer;
      const response = await fetch(base + '/api/library/browse', { headers: { 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1' } });
      await response.text();
      const entry = logs.find(log => log.requestId === response.headers.get('x-request-id'));
      assert.equal(entry?.clientIp, expected, `mapped peer ${peer} is authoritative`);
    }
  }, () => address);
});

test('overview omits request history and the independent request snapshot supports conditional reads', async () => fixture(async ({ base, admin }) => {
  await fetch(base + '/api/library/browse');
  const legacy = await (await fetch(base + '/api/admin/status')).json();
  assert.ok(legacy.recentRequests.length > 0, 'the existing status wire remains compatible');
  const overview = await (await fetch(base + '/api/admin/status?view=overview')).json();
  assert.equal('recentRequests' in overview, false);
  assert.ok(overview.memory.rss > 0);
  const first = await fetch(base + '/api/admin/requests'), etag = first.headers.get('etag')!;
  const snapshot = await first.json(); assert.ok(snapshot.recentRequests.length > 0);
  const unchanged = await fetch(base + '/api/admin/requests', { headers: { 'if-none-match': `W/${etag}` } });
  assert.equal(unchanged.status, 304); assert.equal(await unchanged.text(), '');
  const actor = admin.users.identify(undefined, 'snapshot-other');
  const foreign = await fetch(base + '/api/admin/requests', { headers: { cookie: `voidplayer-user=${actor.id}`, 'if-none-match': etag } });
  assert.equal(foreign.status, 200); assert.notEqual(foreign.headers.get('etag'), etag, 'a new actor cannot validate the previous actor snapshot');
  assert.deepEqual(await foreign.json(), snapshot, 'the scope check is independent of a body change');
  await fetch(base + '/api/library/browse');
  const changed = await fetch(base + '/api/admin/requests', { headers: { 'if-none-match': etag } });
  assert.equal(changed.status, 200); assert.notEqual(changed.headers.get('etag'), etag);
}));

test('request pages include more than 200 records, validate page numbers and isolate validators by page', async () => fixture(async ({ base }) => {
  const ids = [];
  for (let i = 0; i < 205; i++) {
    const response = await fetch(base + '/api/library/browse?private=' + i);
    await response.text(); ids.push(response.headers.get('x-request-id'));
  }
  const first = await fetch(base + '/api/admin/requests?page=1'), etag = first.headers.get('etag')!;
  const value = await first.json();
  assert.equal(value.total, 205); assert.equal(value.pages, 6); assert.equal(value.pageSize, 40);
  assert.deepEqual(value.recentRequests.map((entry: any) => entry.requestId), ids.slice(-40));
  const last = await fetch(base + '/api/admin/requests?page=6', { headers: { 'if-none-match': etag } });
  assert.equal(last.status, 200);
  const oldest = await last.json();
  assert.equal(oldest.page, 6); assert.deepEqual(oldest.recentRequests.map((entry: any) => entry.requestId), ids.slice(0, 5));
  assert.ok(oldest.recentRequests.every((entry: any) => !entry.url.includes('?')));
  assert.equal((await (await fetch(base + '/api/admin/requests?page=999')).json()).page, 6);
  for (const pageSize of [20, 100]) {
    const resized = await (await fetch(base + '/api/admin/requests?page=2&pageSize=' + pageSize)).json();
    assert.equal(resized.pageSize, pageSize); assert.equal(resized.pages, Math.ceil(205 / pageSize));
    assert.deepEqual(resized.recentRequests.map((entry: any) => entry.requestId), ids.slice(-2 * pageSize, -pageSize));
  }
  for (const pageSize of ['0', '-1', '101', '1.5', 'NaN']) for (const endpoint of ['requests', 'logs']) {
    assert.equal((await fetch(base + '/api/admin/' + endpoint + '?pageSize=' + pageSize)).status, 400);
  }
  for (const page of ['0', '-1', 'NaN', '1.5', 'Infinity']) {
    assert.equal((await fetch(base + '/api/admin/requests?page=' + page)).status, 400);
    assert.equal((await fetch(base + '/api/admin/logs?page=' + page)).status, 400);
  }
}));

test('admin trusts all users while requiring same-origin mutations', async () => {
  await fixture(async ({ base }) => {
    const status = await (await fetch(base + '/api/admin/status')).json();
    assert.equal(status.identity.id, 'local'); assert.equal(status.version, 'test-version'); assert.ok(status.memory.rss > 0); assert.ok(status.http.connections > 0);
    const rebound = await new Promise<number>(resolve => { const req = request(base + '/api/admin/status', { headers: { host: 'attacker.example' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }); req.end(); });
    assert.equal(rebound, 403);
    for (const host of ['127.example', 'localhost.example', 'other.intranet.test', 'attacker.example:5180']) {
      const headers = { host, 'x-voidplayer-action': 'scan', 'sec-fetch-site': 'same-origin', 'x-forwarded-host': 'localhost' };
      assert.equal((await fetch(base + '/api/library/scan', mutation('http://' + host, 'POST', { action: 'cancel' }, headers))).status, 403);
    }
    for (const site of ['cross-site', 'same-site']) {
      const headers = { 'sec-fetch-site': site, 'x-voidplayer-action': 'scan' };
      assert.equal((await fetch(base + '/api/library/scan', mutation(base, 'POST', { action: 'cancel' }, headers))).status, 403);
    }
    assert.equal((await fetch(base + '/api/library/scan', mutation('https://attacker.example', 'POST', { action: 'cancel' }))).status, 403);
    assert.equal((await fetch(base + '/api/library/scan', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  });
  await fixture(async ({ base, admin }) => {
    const actor = admin.users.identify(undefined, 'not-allowlisted');
    const headers = { host: 'intranet.test', cookie: `voidplayer-user=${actor.id}` };
    assert.equal((await fetch(base + '/api/admin/status', { headers: { host: 'intranet.test' } })).status, 200);
    const response = await fetch(base + '/api/admin/status', { headers });
    assert.equal(response.status, 200); assert.equal((await response.json()).identity.id, actor.id);
    assert.equal((await fetch(base + '/api/library/scan', mutation('https://intranet.test', 'POST', { action: 'cancel' }, headers))).status, 403);
    assert.equal((await fetch(base + '/api/library/scan', mutation('http://intranet.test', 'POST', { action: 'cancel' }, {...headers,'x-voidplayer-action':'scan'}))).status, 202);
  });
});

test('root scan requests validate the selected root and dispatch only its scoped command', async () => fixture(async ({base,library}) => {
  const requested:string[]=[];
  library.refreshRoot=rootId => {requested.push(rootId);return Promise.resolve();};
  const scan=await fetch(base+'/api/library/scan',{...mutation(base,'POST',{action:'refresh',rootId:'archive'}),headers:{origin:base,'x-voidplayer-action':'scan','content-type':'application/json'}});
  assert.equal(scan.status,202);assert.deepEqual(requested,['archive']);
  for (const rootId of ['unknown','../archive',42,null]) {
    const response=await fetch(base+'/api/library/scan',{...mutation(base,'POST',{action:'refresh',rootId}),headers:{origin:base,'x-voidplayer-action':'scan','content-type':'application/json'}});
    assert.equal(response.status,400);
  }
  assert.deepEqual(requested,['archive'],'invalid roots cannot dispatch or fall back to a full scan');
}));

test('root edits persist stable identities, preserve unrelated config and reject stale or external edits', async () => fixture(async ({ root, media, base, library, config }) => {
  const original = library.browse().entries[0];
  const before = await (await fetch(base + '/api/admin/roots')).json();
  const moved = path.join(root, 'moved'); await fs.rename(media, moved);
  const roots = [{ ...before.roots[0], name: '移动后的媒体', path: moved }];
  const saved = await fetch(base + '/api/admin/roots', mutation(base, 'PUT', { revision: before.revision, roots }));
  assert.equal(saved.status, 200); const after = await saved.json(); assert.notEqual(after.revision, before.revision);
  await library.refresh(); assert.equal(library.browse().entries[0].id, original.id); assert.ok(await library.resolve(original.id));
  const loaded = await loadConfig([], 'production', root); assert.deepEqual(loaded.mediaRoots, roots); assert.equal(loaded.logsDir, path.join(root, 'logs')); assert.equal(loaded.indexWatch, false);
  const stale = await fetch(base + '/api/admin/roots', mutation(base, 'PUT', { revision: before.revision, roots })); assert.equal(stale.status, 409);
  await fs.writeFile(config.origin!.file, JSON.stringify({ mediaRoots: roots, indexTtlMs: 45000 }));
  const externalRoots = await (await fetch(base + '/api/admin/roots')).json();
  assert.equal(externalRoots.writable, false); assert.equal(externalRoots.reasonCode, 'external-change');
  assert.equal(externalRoots.reason, '配置文件已被外部修改，请重启服务以重新载入。');
  const external = await fetch(base + '/api/admin/roots', mutation(base, 'PUT', { revision: after.revision, roots })); assert.equal(external.status, 409);
  assert.equal(JSON.parse(await fs.readFile(config.origin!.file, 'utf8')).indexTtlMs, 45000);
}));

test('invalid roots and failed persistence leave the active index intact', async () => fixture(async ({ base, library, config }) => {
  const before = await (await fetch(base + '/api/admin/roots')).json();
  const file = await fs.readFile(config.origin!.file, 'utf8');
  for (const roots of [[], [{ id: '../bad', name: 'bad', path: '/media' }], [before.roots[0], before.roots[0]], [{ ...before.roots[0], path: 'relative' }]]) {
    assert.equal((await fetch(base + '/api/admin/roots', mutation(base, 'PUT', { revision: before.revision, roots }))).status, 400);
  }
  await assert.rejects(library.reconfigure([{ id: 'other', path: '/other' }], async () => { throw new Error('write failure'); }), /write failure/);
  await library.refresh(); assert.equal(library.browse().total, 1); assert.equal(library.definitions[0].id, 'archive');
  assert.equal(await fs.readFile(config.origin!.file, 'utf8'), file);
  const oversized = await fetch(base + '/api/admin/roots', mutation(base, 'PUT', { padding: 'x'.repeat(70000) })); assert.equal(oversized.status, 413);
}));

test('uploaded logs get server-authored receipts and version-checked read/delete operations', async () => fixture(async ({ base, config }) => {
  const doc = { schema: 'voidplayer-web-log', sessionId: 'test-session', events: [], serverReceipt: { id: 'forged', actorId: 'fake-admin' } };
  const upload = await fetch(base + '/api/logs', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'log' }, body: JSON.stringify(doc) });
  assert.equal(upload.status, 201); const { name } = await upload.json();
  const listing = await (await fetch(base + '/api/admin/logs')).json(); assert.equal(listing.entries.length, 1);
  const entry = listing.entries[0];
  const detail = await (await fetch(`${base}/api/admin/logs/${name}?v=${entry.version}`)).json();
  assert.equal(detail.document.serverReceipt.actorId, 'local'); assert.notEqual(detail.document.serverReceipt.id, 'forged'); assert.ok(name.includes(detail.document.serverReceipt.id));
  assert.equal((await fetch(`${base}/api/admin/logs/${name}`, mutation(base, 'DELETE'))).status, 428);
  await fs.writeFile(path.join(config.logsDir!, name), JSON.stringify({ ...detail.document, changed: true }));
  assert.equal((await fetch(`${base}/api/admin/logs/${name}?v=${entry.version}`)).status, 409);
  assert.equal((await fetch(`${base}/api/admin/logs/${name}`, mutation(base, 'DELETE', undefined, { 'if-match': `"${entry.version}"` }))).status, 409);
  const current = (await (await fetch(base + '/api/admin/logs')).json()).entries[0];
  assert.equal((await fetch(`${base}/api/admin/logs/${name}`, mutation(base, 'DELETE', undefined, { 'if-match': `"${current.version}"` }))).status, 200);
  assert.equal((await (await fetch(base + '/api/admin/logs')).json()).entries.length, 0);
}));

test('log pagination stays bounded and symlinks never grant access outside the log directory', async () => fixture(async ({ root, base, config }) => {
  await fs.mkdir(config.logsDir!, { recursive: true });
  for (let i = 0; i < 85; i++) await fs.writeFile(path.join(config.logsDir!, `voidplayer-log-${String(i).padStart(4, '0')}.json`), '{}');
  let cursor = ''; const names = new Set<string>();
  do {
    const page = await (await fetch(base + '/api/admin/logs?before=' + cursor)).json(); assert.ok(page.entries.length <= 40);
    for (const entry of page.entries) { assert.ok(!names.has(entry.name)); names.add(entry.name); } cursor = page.next;
  } while (cursor);
  assert.equal(names.size, 85);
  const outside = path.join(root, 'outside.json'); await fs.writeFile(outside, '{"private":true}');
  if (process.platform !== 'win32') {
    await fs.symlink(outside, path.join(config.logsDir!, 'voidplayer-log-link.json'));
    assert.equal((await fetch(base + '/api/admin/logs/voidplayer-log-link.json')).status, 404);
  }
  assert.equal((await fetch(base + '/api/admin/logs/..%2Foutside.json')).status, 404);
}));

test('concurrent HTTP report uploads return 507 at capacity and expose policy without deleting existing reports', async () => fixture(async ({ base, admin }) => {
  admin.reports.policy.maxFiles = 1;
  const upload = () => fetch(base + '/api/logs', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'log' },
    body: JSON.stringify({ schema: 'voidplayer-web-log', sessionId: 'quota-test', events: [] }) });
  const responses = await Promise.all([upload(), upload()]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 507]);
  const rejected = responses.find(response => response.status === 507)!;
  assert.equal((await rejected.json()).code, 'log-storage-full');
  const page = await (await fetch(base + '/api/admin/logs')).json();
  assert.equal(page.entries.length, 1); assert.equal(page.storage.reports.maxFiles, 1);
  assert.equal(page.storage.reports.days, 0); assert.equal(page.storage.reports.files, 1);
}));

test('unexpected admin failures persist stack and request correlation while omitting query contents', async t => fixture(async ({ base, admin, root }) => {
  const directory = path.join(root, 'runtime-logs');
  const logs = new RuntimeLog(directory, { segmentBytes: 65536, maxBytes: 196608, days: 14 }); await logs.start();
  const detach = attachRuntimeLog(logs);
  try {
    t.mock.method(admin, 'logs', async () => { throw Error('injected storage failure'); });
    const response = await fetch(base + '/api/admin/logs?private=secret-query');
    assert.equal(response.status, 500); const requestId = response.headers.get('x-request-id');
    await response.text(); await logs.close();
    const name = (await fs.readdir(directory)).find(name => name.endsWith('.gz'))!;
    const text = gunzipSync(await fs.readFile(path.join(directory, name))).toString();
    const entry = JSON.parse(text.trim());
    assert.equal(entry.requestId, requestId); assert.equal(entry.url, '/api/admin/logs');
    assert.equal(entry.error.message, 'injected storage failure'); assert.match(entry.error.stack, /admin.test/);
    assert.equal(text.includes('secret-query'), false);
  } finally { detach(); await logs.close(); }
}));

test('analysis workers reserve usable threads for the codec within the admitted budget', async () => {
  const { decoderForCodec } = await import('../../shared/analysis/bitstream/threading.ts');
  assert.deepEqual(decoderForCodec('vvc', 4), { threads: 2, contexts: 2 });
  const hd = 1920 * 1080;
  assert.deepEqual(decoderForCodec('vvc1', 4, undefined, hd), { threads: 4, contexts: 4 });
  assert.deepEqual(decoderForCodec('vvc', 4, undefined, hd - 1), { threads: 2, contexts: 2 });
  assert.deepEqual(decoderForCodec('vvc', 3, undefined, hd * 4), { threads: 2, contexts: 2 });
  assert.deepEqual(decoderForCodec('hevc', 4, undefined, hd * 4), { threads: 2, contexts: 1 });
  assert.deepEqual(decoderForCodec('vvc', 1), { threads: 1, contexts: 1 });
  assert.deepEqual(decoderForCodec('h264', 4), { threads: 4, contexts: 4 });
  const manual = { threads: 4, contexts: 2 };
  assert.deepEqual(decoderForCodec('vvc', 4, manual, hd * 4), manual);
  assert.deepEqual(decoderForCodec('h264', 4, manual), { threads: 2, contexts: 2 });
  assert.deepEqual(decoderForCodec('hevc', 4, manual), { threads: 4, contexts: 1 });
  assert.deepEqual(decoderForCodec('hevc', 4), { threads: 2, contexts: 1 });
});

test('analysis settings persist, hot-apply across listeners and reject stale or invalid writes', async () => fixture(async ({ root, base, library, admin, config }) => {
  const second = createMediaServer({ roots: library.roots, library, admin, onLog: () => {} });
  await new Promise<void>(r => second.listen(0, '127.0.0.1', r));
  const other = `http://127.0.0.1:${(second.address() as { port: number }).port}`;
  try {
    const before = await (await fetch(base + '/api/admin/analysis')).json();
    assert.equal(before.concurrency, 8); assert.equal(before.writable, true);
    assert.equal(before.automatic, true);
    assert.deepEqual(before.decoder, { threads: 1, contexts: 1 });
    for (const concurrency of [0, 33, 1.5, '8', null]) {
      assert.equal((await fetch(base + '/api/admin/analysis', mutation(base, 'PUT', { revision: before.revision, concurrency }))).status, 400);
    }
    assert.equal((await fetch(base + '/api/admin/analysis', mutation('http://elsewhere.test', 'PUT', { revision: before.revision, concurrency: 12 }))).status, 403);
    for (const decoder of [null, { threads: 1, contexts: 2 }, { threads: 5, contexts: 1 }, { threads: 2.5, contexts: 1 }]) {
      const response = await fetch(base + '/api/admin/analysis', mutation(base, 'PUT', { revision: before.revision, concurrency: 12, decoder }));
      assert.equal(response.status, 400);
    }
    const decoder = { threads: 3, contexts: 2 };
    const saved = await fetch(base + '/api/admin/analysis', mutation(base, 'PUT', { revision: before.revision, concurrency: 12, decoder }));
    assert.equal(saved.status, 200); const after = await saved.json();
    assert.equal(after.automatic, false);
    assert.deepEqual(after.decoder, decoder);
    assert.equal(after.concurrency, 12); assert.notEqual(after.revision, before.revision);
    assert.equal(admin.analysis.resources().concurrency, 12);
    assert.equal((await (await fetch(other + '/api/admin/status')).json()).analysis.concurrency, 12);
    const loaded = await loadConfig([], 'production', root);
    assert.deepEqual(loaded.analysisDecoder, decoder);
    assert.equal(loaded.analysisConcurrency, 12); assert.deepEqual(loaded.mediaRoots, config.mediaRoots);
    assert.equal((await fetch(other + '/api/admin/analysis', mutation(other, 'PUT', { revision: before.revision, concurrency: 2 }))).status, 409);
    // A --folder override only restricts editing roots, not independent resource settings.
    config.origin!.rootsFromCli = true;
    assert.equal((await (await fetch(base + '/api/admin/analysis')).json()).writable, true);
    assert.equal((await fetch(base + '/api/admin/analysis', mutation(base, 'PUT', { revision: after.revision, concurrency: 32 }))).status, 200);
    assert.equal(admin.analysis.resources().concurrency, 32);
    const current = await (await fetch(base + '/api/admin/analysis')).json();
    assert.deepEqual(current.decoder, decoder);
    const auto = await fetch(other + '/api/admin/analysis', mutation(other, 'PUT', { revision: current.revision, concurrency: current.concurrency, decoder: 'auto' }));
    assert.equal(auto.status, 200);
    assert.equal((await auto.json()).automatic, true);
    assert.equal((await loadConfig([], 'production', root)).analysisDecoder, undefined);
    await fs.writeFile(config.origin!.file, JSON.stringify({ mediaRoots: config.mediaRoots, analysisConcurrency: 12 }));
    assert.equal((await (await fetch(base + '/api/admin/analysis')).json()).reasonCode, 'external-change');
    assert.equal((await fetch(base + '/api/admin/analysis', mutation(base, 'PUT', { revision: current.revision, concurrency: 2 }))).status, 409);
    assert.equal(admin.analysis.resources().concurrency, 32);
  } finally { await new Promise<void>(r => second.close(() => r())); }
  assert.equal(admin.analysis.resources().concurrency, 32, 'closing one listener leaves the shared scheduler alive');
}));


test('request history retains bounded library and media context without credentials',async()=>fixture(async({base,library,logs})=>{
  const entry=library.browse().entries[0];
  const response=await fetch(`${base}/api/media/${entry.id}/content?v=${entry.version}`,{headers:{range:'bytes=0-2'}});
  assert.equal(response.status,206);await response.text();
  const record=logs.at(-1)!;
  assert.deepEqual(record.media,{id:entry.id,rootId:entry.rootId,root:entry.root,path:entry.name,version:entry.version,requestedVersion:entry.version});
  assert.equal(record.range,'bytes=0-2');assert.deepEqual(record.query,{v:entry.version});
  const browse=await fetch(base+'/api/library/browse?root=archive&directory=&search=one&token=secret');await browse.text();
  assert.deepEqual(logs.at(-1)!.query,{root:'archive',directory:'',search:'one'});
  const history=await (await fetch(base+'/api/admin/requests')).json();
  const retained=history.recentRequests.find((item:{requestId:string})=>item.requestId===record.requestId);
  assert.deepEqual(retained.media,record.media);assert.equal(retained.range,record.range);
  assert.equal(JSON.stringify(history).includes('secret'),false);
}));
