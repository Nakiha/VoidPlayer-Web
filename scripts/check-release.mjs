import { verifyReleaseArchivePermissions, verifyReleaseExecutablePermissions } from './tools/release/permissions.mjs';
import { verifyFrontendIdentity } from './release-version.mjs';
import { httpFetch } from '../test/http-request.ts';
import { syntheticFlv } from '../test/flv-fixture.ts';
import { FLV_INDEX_SCHEMA } from '../shared/media/indexing/flv-index-cache.ts';
import { verifyUriSharing, verifyUriRestore } from './uri-state-acceptance.mjs';
import { verifyMeasurements } from './measurement-acceptance.mjs';
import { openIndexDatabase } from '../server/sqlite.ts';
// Test the extracted release itself. Its server gets an empty PATH and an unrelated cwd.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, rm, cp, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
const root = path.resolve(import.meta.dirname, '..');
const archive = path.resolve(process.argv[2] ?? JSON.parse(await readFile(path.join(root, 'artifacts/latest-release.json'), 'utf8')).archive);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(digest(await readFile(archive)), (await readFile(archive + '.sha256', 'utf8')).split(/\s+/)[0]);
const temp = await mkdtemp(path.join(os.tmpdir(), 'voidplayer-release-'));
let child, output = '', successMessage = '';
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
env.PATH = path.join(temp, 'empty-path');
for (const key of ['VOIDPLAYER_CONFIG', 'VOIDPLAYER_DATA_DIR', 'VOIDPLAYER_ADMIN_USERS', 'BUN_OPTIONS', 'BUN_INSPECT']) delete env[key];
const cwd = path.join(temp, 'unrelated cwd'), data = path.join(temp, 'persistent data'), media = path.join(temp, 'nested media');
const freePort = async () => { const socket = createServer(); await new Promise(r => socket.listen(0, '127.0.0.1', r)); const port = socket.address().port; await new Promise(r => socket.close(r)); return port; };
let executable;
async function verifyAgentEntry(base,transport=fetch,analysisAvailable=true){
  const entry=await transport(base+'/llms.txt');assert.equal(entry.status,200);assert.match(await entry.text(),/\/api\/agent\/tasks/);
  const manifest=await (await transport(base+'/api/agent')).json(),catalog=await (await transport(base+manifest.links.taskCatalog)).json();assert.equal(catalog.schema,'voidplayer-agent-tasks');assert.equal(catalog.version,1);
  for(const id of ['identity.users','identity.select','library.browse']){
    const route='/api/agent/operations/'+id,response=await transport(base+route),text=await response.text();assert.equal(response.status,200);const op=JSON.parse(text);assert.equal(op.id,id);assert.equal(op.execution.requiresBrowser,false);
    const head=await transport(base+route,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(Number(head.headers.get('content-length')),Buffer.byteLength(text));
    assert.equal((await transport(base+op.links.guide)).status,200);
  }
  assert.equal(manifest.capabilities.some(item => /quality|tasks|preparations/.test(item.id)), false);

}
const run = (args, overrides = {}) => execFileSync(executable, args, { cwd, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
async function renameReleased(source, destination) {
  // Windows can keep a just-exited image mapped briefly. Retry only sharing /
  // permission errors, with a bound; a still-running service is never ignored.
  for (let attempt = 0; ; attempt++) {
    try { await rename(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || attempt === 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await new Promise(r => setTimeout(r, (attempt + 1) * 100));
    }
  }
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const done = once(child, 'close'); child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 7500);
  try { const [code, signal] = await done; if (process.platform === 'win32') assert.ok(code === 0 || signal === 'SIGTERM', 'Windows process termination'); else assert.equal(code, 0, `${signal}\n${output}`); } finally { clearTimeout(timer); child = null; }
}
async function start(port, extraEnv = {}, args = [], dataDirectory = data) {
  output = '';
  child = spawn(executable, [...(dataDirectory ? ['--data-dir', dataDirectory] : []), '--port', String(port), ...args], { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
  const secure = args.includes('--https');
  const base = `${secure ? 'https' : 'http'}://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(output);
    const ready = async () => secure
      ? httpFetch(base + '/api/ready', { ca: await readFile(path.join(dataDirectory ?? path.join(path.dirname(executable), 'data'), 'tls/voidplayer-ca.crt'), 'utf8') })
      : fetch(base + '/api/ready');
    if (await ready().then(r => r.ok).catch(() => false)) return base;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Startup timed out: ' + output);
}
try {
  await mkdir(cwd); await mkdir(env.PATH); await mkdir(path.join(media, '子目录'), { recursive: true });
  await writeFile(path.join(cwd, 'voidplayer.config.json'), '{"wrong-directory":true}');
  await writeFile(path.join(cwd, '.env'), 'VOIDPLAYER_CONFIG=must-not-autoload.json\n');
  const bytes = Buffer.alloc(4 * 1024 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  await writeFile(path.join(media, '子目录', 'sample.mp4'), bytes);
  await utimes(path.join(media, '子目录', 'sample.mp4'), 1, 1);
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xzf', archive, '-C', temp]);
  let folder = path.join(temp, path.basename(archive, '.tar.gz'));
  const manifest = JSON.parse(await readFile(path.join(folder, 'release.json'), 'utf8'));
  assert.equal(manifest.target, `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, 'Test on the target OS/architecture');
  assert.equal(manifest.runtime.name, 'bun');
  verifyFrontendIdentity(JSON.parse(await readFile(path.join(folder, 'dist/build-info.json'), 'utf8')), { version: manifest.appVersion, revision: manifest.revision, dirty: manifest.dirty, tag: manifest.tag });
  for (const [file, hash] of Object.entries(manifest.files)) assert.equal(digest(await readFile(path.join(folder, file))), hash, file);
  assert.ok(!(await readdir(folder)).some(n => ['server', 'node_modules', 'package.json', 'logs'].includes(n)));
  const snapshotFiles = execFileSync(tar, ['-tzf', path.join(folder, 'source.tar.gz')], { encoding: 'utf8' }).replaceAll('\\', '/');
  assert.match(snapshotFiles, /locales\/scope\.json/); assert.match(snapshotFiles, /locales\/en\.json/); assert.match(snapshotFiles, /locales\/messages\.json/);
  assert.match(snapshotFiles, /shared\/analysis\/bitstream\/runner\.ts/); assert.match(snapshotFiles, /tsconfig\.shared\.json/);
  assert.match(snapshotFiles, /admin\/index\.html/); assert.match(snapshotFiles, /public\/theme-init\.js/);
  executable = path.join(folder, manifest.executable);
  verifyReleaseArchivePermissions(archive, path.basename(folder), manifest.target, manifest.executable);
  await verifyReleaseExecutablePermissions(executable, manifest.target);
  assert.equal(run(['--version']).trim(), `VoidPlayer ${manifest.appVersion} (${manifest.revision}${manifest.dirty ? '-dirty' : ''})`); assert.match(run(['--help']), /--init/);
  const cwdBefore = await readdir(cwd);
  const portablePort = await freePort();
  let portableBase = await start(portablePort, {}, [], null);
  const portableData = path.join(folder, 'data');
  const portableConfig = JSON.parse(await readFile(path.join(portableData, 'voidplayer.config.json'), 'utf8'));
  assert.deepEqual(portableConfig.mediaRoots, []);
  assert.equal((await (await fetch(portableBase + '/api/library/browse?recursive=1&limit=200')).json()).entries.length, 0);
  const health = await fetch(portableBase + '/api/health');
  assert.equal((await health.json()).actor, null); assert.equal(health.headers.get('set-cookie'), null);
  assert.deepEqual((await (await fetch(portableBase + '/api/users')).json()).users, []);
  await verifyAgentEntry(portableBase);
  const portableIdentityResponse = await fetch(portableBase + '/api/identity', { method: 'POST', headers: { origin: portableBase, 'content-type': 'application/json', 'x-voidplayer-action': 'identity' }, body: JSON.stringify({ guest: true }) });
  assert.equal(portableIdentityResponse.status, 200);
  assert.deepEqual((await (await fetch(portableBase + '/api/users')).json()).users, []);
  const portableActor = (await portableIdentityResponse.json()).actor;
  const portableCookie = portableIdentityResponse.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await fetch(portableBase + '/api/admin/roots')).json()).writable, true);
  const analysisSettings = await (await fetch(portableBase + '/api/admin/analysis')).json();
  assert.equal(analysisSettings.concurrency, 8);
  const savedAnalysis = await fetch(portableBase + '/api/admin/analysis', { method: 'PUT', headers: { origin: portableBase, 'x-voidplayer-action': 'admin', 'content-type': 'application/json' }, body: JSON.stringify({ revision: analysisSettings.revision, concurrency: 8 }) });
  assert.equal(savedAnalysis.status, 200);
  assert.equal((await (await fetch(portableBase + '/api/admin/status')).json()).analysis.concurrency, 8);
  await stop();
  // Embedded progressive guides and JSON need no frontend, even in the compiled
  // executable with an empty PATH and unrelated cwd. Use a fresh data directory
  // so retained frontend publications cannot satisfy the missing-assets check.
  const hiddenDist=path.join(folder,'dist-offline');await renameReleased(path.join(folder,'dist'),hiddenDist);
  try{portableBase=await start(portablePort,{},[],path.join(temp,'backend-only data'));assert.equal((await fetch(portableBase)).status,404);await verifyAgentEntry(portableBase,fetch,false);}
  finally{await stop();await renameReleased(hiddenDist,path.join(folder,'dist'));}
  assert.deepEqual(await readdir(cwd), cwdBefore, 'bare startup must not write into the invoking directory');
  const relocated = path.join(temp, 'portable moved');
  await renameReleased(folder, relocated); folder = relocated; executable = path.join(folder, manifest.executable);
  portableBase = await start(portablePort, {}, [], null);
  assert.deepEqual((await (await fetch(portableBase + '/api/health', { headers: { cookie: portableCookie } })).json()).actor, portableActor);
  assert.equal((await (await fetch(portableBase + '/api/admin/analysis')).json()).concurrency, 8, 'resource settings survive relocation and restart');
  await stop();
  const securePort = await freePort();
  const guidePort = await freePort();
  const secureBase = await start(securePort, {}, ['--https', 'voidplayer.test', '--http-port', String(guidePort)], null);
  const ca = await readFile(path.join(folder, 'data/tls/voidplayer-ca.crt'), 'utf8');
  const guideBase = `http://127.0.0.1:${guidePort}`;
  assert.equal((await fetch(guideBase)).status, 200);
  assert.equal(await (await fetch(guideBase + '/api/connection/certificate')).text(), ca);
  assert.equal((await fetch(guideBase + '/api/library/browse?recursive=1&limit=200')).status, 200);
  await verifyAgentEntry(guideBase);await verifyAgentEntry(`http://127.0.0.1:${securePort}`);
  await verifyAgentEntry(secureBase,(url,options={})=>httpFetch(url,{...options,ca,servername:'voidplayer.test',headers:{...options.headers,host:`voidplayer.test:${securePort}`}}));
  assert.equal((await fetch(`http://127.0.0.1:${securePort}/llms.txt`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${securePort}/admin`)).status, 200);
  const secureResponse = await httpFetch(secureBase + '/api/health', { ca, servername: 'voidplayer.test', headers: { host: `voidplayer.test:${securePort}`, cookie: portableCookie } });
  assert.equal(secureResponse.status, 200);
  assert.deepEqual((await secureResponse.json()).actor, portableActor, 'HTTP to HTTPS retains server identity');
  assert.equal(secureResponse.headers.get('cross-origin-opener-policy'), 'same-origin');
  run(['--healthcheck', '--https', 'voidplayer.test', '--port', String(securePort)]);
  await stop();
  assert.deepEqual(await readdir(cwd), cwdBefore, 'TLS startup with an empty PATH stays inside the application folder');
  run(['--init', '--data-dir', data, '--folder', media]);
  const configPath = path.join(data, 'voidplayer.config.json');
  const initializedConfig = JSON.parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, JSON.stringify({ ...initializedConfig, indexTtlMs: 1000 }, null, 2) + '\n');
  const original = await readFile(configPath, 'utf8');
  assert.equal(JSON.parse(original).staticDir, undefined, 'configuration must not pin old program assets');
  assert.equal(JSON.parse(original).logsDir, 'logs', 'backup can relocate the data directory');
  assert.equal(JSON.parse(original).mediaRoots[0].path, media);
  assert.match(JSON.parse(original).mediaRoots[0].id, /^[0-9a-f]{24}$/, 'init writes a stable root identity');
  assert.throws(() => run(['--init', '--data-dir', data, '--folder', media]), /EEXIST/);
  assert.equal(await readFile(configPath, 'utf8'), original);
  run(['--check', '--data-dir', data]);
  assert.throws(() => run(['--check', '--data-dir', data, '--folder', path.join(temp, 'missing')]), /媒体目录不存在/);
  run(['--check', '--data-dir', data, '--host', '0.0.0.0']);
  const port = await freePort(); let base = await start(port);
  const waitForEntries = async predicate => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const page = await (await fetch(base + '/api/library/browse?recursive=1')).json();
      if (predicate(page.entries)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('Packaged directory watcher did not reconcile changes: ' + output);
  };
  run(['--healthcheck', '--data-dir', data, '--port', String(port)]);
  const homepage = await fetch(base); assert.equal(homepage.status, 200); assert.match(await homepage.text(), /VoidPlayer/);
  assert.equal(homepage.headers.get('cross-origin-opener-policy'), 'same-origin'); assert.equal(homepage.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(await (await fetch(base + '/admin')).text(), /服务管理/);
  assert.equal((await fetch(base + '/theme-init.js')).status, 200);
  const adminStatus = await (await fetch(base + '/api/admin/status')).json();
  assert.equal(adminStatus.version, manifest.appVersion); assert.equal(adminStatus.identity.id, 'local');
  const wasm = await fetch(base + '/vendor/voidplayer-core/voidplayer-core.wasm', { method: 'HEAD' }); assert.equal(wasm.status, 200); assert.match(wasm.headers.get('content-type'), /application\/wasm/);
  await waitForEntries(entries => entries.some(entry => entry.name === '子目录/sample.mp4' && entry.state === 'ready'));
  const listing = await (await fetch(base + '/api/library/browse?recursive=1&limit=200')).json(); assert.equal(listing.entries.length, 1);
  assert.match(listing.entries[0].version, /^[0-9a-f]{24}$/);
  assert.equal((await readFile(path.join(data, 'library.sqlite'))).subarray(0, 16).toString(), 'SQLite format 3\0');
  assert.throws(() => run(['--data-dir', data, '--port', String(port)]), /另一个实例/, 'second process cannot write the same index');
  await verifyMeasurements(async (url, options) => {
    const response = await fetch(base + url, { ...options, headers: { ...options.headers, origin: base } });
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  }, listing.entries[0]);
  const identityResponse = await fetch(base + '/api/identity', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'identity' }, body: JSON.stringify({ name: '工作区发布测试' }) });
  assert.equal(identityResponse.status, 200);
  const workspaceActor = (await identityResponse.json()).actor;
  const workspaceCookie = identityResponse.headers.get('set-cookie').split(';')[0];
  const stateTransport = async (url, options) => { const response = await fetch(base + url, { ...options, headers: { ...options.headers, origin: base, cookie: workspaceCookie } }); return { status: response.status, body: Buffer.from(await response.arrayBuffer()) }; };
  const sharedState = await verifyUriSharing(stateTransport, listing.entries[0], base + '/', workspaceActor.id);
  const url = base + '/api/media/' + listing.entries[0].id + '/content?v=' + listing.entries[0].version;
  const head = await fetch(url, { method: 'HEAD' }); assert.equal(head.headers.get('content-length'), String(bytes.length)); assert.equal((await head.arrayBuffer()).byteLength, 0);
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const start = i * 10007, end = start + 1023;
    const r = await fetch(url, { headers: { range: `bytes=${start}-${end}` } }); assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`); assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes.subarray(start, end + 1));
  }));
  // A compiled worker must be embedded: this runs with empty PATH and an
  // unrelated cwd, so it cannot accidentally load checkout TypeScript.
  const indexUrl = base + '/api/media/' + listing.entries[0].id + '/frame-index?v=' + listing.entries[0].version;
  const emptyIndex = await (await fetch(indexUrl)).json();
  const frameIndex = { schema: FLV_INDEX_SCHEMA, size: bytes.length, codec: 'h264', description: [1, 100, 0, 31, 255, 224, 0], packets: [[13, 10, 0, 0, 1], [40, 10, 40000, 40000, 0]] };
  const savedIndex = await fetch(indexUrl, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'frame-index' }, body: JSON.stringify({ epoch: emptyIndex.epoch, index: frameIndex }) });
  assert.equal(savedIndex.status, 201, await savedIndex.text());
  assert.deepEqual((await (await fetch(indexUrl)).json()).index, frameIndex);
  // Exercise the compiled runtime's real watcher before the 30 s full scan.
  // Querying browse must not itself trigger a refresh.
  const watchState = await (await fetch(base + '/api/library/scan')).json();
  assert.ok(watchState.watch?.active >= 2, 'packaged runtime registered directory watchers');
  // Cold FLV builds must use the embedded build worker too, with no checkout or runtime on PATH.
  const coldFlv = path.join(media, 'cold-index.flv');
  await writeFile(coldFlv, syntheticFlv());
  let flvEntry;
  await waitForEntries(entries => !!(flvEntry = entries.find(e => e.name.endsWith('cold-index.flv') && e.state === 'ready')));
  const coldIndexUrl = `${base}/api/media/${flvEntry.id}/frame-index?v=${flvEntry.version}&kind=flv`;
  const startedIndex=await fetch(coldIndexUrl.replace('/frame-index?','/frame-index/build?'),{method:'POST',headers:{origin:base,'x-voidplayer-action':'frame-index','content-type':'application/json'},body:'{}'});
  assert.equal(startedIndex.status,202);
  const coldResponse = await fetch(coldIndexUrl);
  assert.equal(coldResponse.status, 200, 'packaged cold FLV build succeeds');
  const coldIndex = await coldResponse.json();
  assert.equal(coldIndex.index.codec, 'h264');
  assert.equal(coldIndex.index.packets.length, 4);
  assert.deepEqual((await (await fetch(coldIndexUrl)).json()).index, coldIndex.index, 'packaged cold index persists');
  await rm(coldFlv);
  await waitForEntries(entries => entries.length === 1);
  const added = path.join(media, '子目录', 'added.mp4');
  await writeFile(added, 'watch-test'); await utimes(added, 1, 1);
  await waitForEntries(entries => entries.some(e => e.name.endsWith('/added.mp4') && e.state === 'ready'));
  assert.equal((await fetch(url, { headers: { range: 'bytes=0-31' } })).status, 206, 'existing media remains readable during incremental updates');
  await rm(added);
  await waitForEntries(entries => entries.length === 1);
  const adminRoots = await (await fetch(base + '/api/admin/roots')).json();
  const saveRoots = (revision, roots) => fetch(base + '/api/admin/roots', { method: 'PUT', headers: { origin: base, 'x-voidplayer-action': 'admin', 'content-type': 'application/json' }, body: JSON.stringify({ revision, roots }) });
  const renamedRoots = await saveRoots(adminRoots.revision, adminRoots.roots.map(r => ({ ...r, name: 'Released media' })));
  assert.equal(renamedRoots.status, 200); const updatedRoots = await renamedRoots.json();
  assert.equal((await fetch(url, { headers: { range: 'bytes=0-31' } })).status, 206, 'root name edits preserve existing media references');
  assert.equal((await saveRoots(adminRoots.revision, adminRoots.roots)).status, 409, 'stale configuration revisions are refused');
  assert.equal((await saveRoots(updatedRoots.revision, adminRoots.roots)).status, 200);
  assert.equal(await readFile(configPath, 'utf8'), original, 'root edits preserve the rest of the release configuration');
  const suffix = await fetch(url, { headers: { range: 'bytes=-32' } }); assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-32));
  assert.equal((await fetch(url, { headers: { range: `bytes=${bytes.length}-` } })).status, 416);
  const controller = new AbortController(); const streaming = await fetch(url, { signal: controller.signal }); await streaming.body.getReader().read(); controller.abort();
  assert.equal((await fetch(base + '/api/ready')).status, 200);
  const uploaded = await fetch(base + '/api/logs', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'log' }, body: JSON.stringify({ schema: 'voidplayer-web-log', sessionId: 'release-test' }) }); assert.equal(uploaded.status, 201);
  const uploadedName = (await uploaded.json()).name;
  assert.match(uploadedName, /^voidplayer-log-.*\.json$/);
  const reportFiles = async () => (await readdir(path.join(data, 'logs'))).filter(name => /^voidplayer-log-.*\.json$/.test(name));
  assert.deepEqual(await reportFiles(), [uploadedName]);
  const uploadedBytes = await readFile(path.join(data, 'logs', uploadedName));
  const receivedLogs = await (await fetch(base + '/api/admin/logs')).json();
  assert.equal(receivedLogs.entries.length, 1);
  const received = await (await fetch(base + '/api/admin/logs/' + receivedLogs.entries[0].name)).json();
  assert.equal(received.document.serverReceipt.actorId, 'local');
  await stop();
  // Exercise the compiled runtime's actual schema 1 -> 9 migration. The old
  // mount now exposes an empty directory instead of returning ENOENT.
  const legacyIndex = openIndexDatabase(path.join(data, 'library.sqlite'));
  legacyIndex.exec('DROP TABLE root_storage; DROP TABLE library_directory_checks; PRAGMA user_version=1;'); legacyIndex.close();
  const migrationOffline = media + '-migration-offline';
  await renameReleased(media, migrationOffline); await mkdir(media);
  const upgraded = path.join(temp, 'upgraded program'); await renameReleased(folder, upgraded); executable = path.join(upgraded, manifest.executable);
  base = await start(port); assert.equal((await fetch(base)).status, 200); assert.equal(await readFile(configPath, 'utf8'), original);
  assert.deepEqual(await reportFiles(), [uploadedName]); assert.deepEqual(await readFile(path.join(data, 'logs', uploadedName)), uploadedBytes);
  async function waitForStorage(state, errorCode) {
    const states = Array.isArray(state) ? state : [state];
    for (let i = 0; i < 100; i++) {
      const scan = await (await fetch(base + '/api/library/scan')).json();
      if (!scan.scanning && scan.roots.every(root => states.includes(root.state))
        && (!errorCode || scan.errors.some(error => error.code === errorCode))) return scan;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('Storage state did not settle to ' + state);
  }
  const unverified = await waitForStorage(['partial', 'offline'], 'ESTORAGEUNVERIFIED');
  assert.ok(unverified.errors.some(error => error.code === 'ESTORAGEUNVERIFIED'));
  assert.equal((await (await fetch(base + '/api/library/browse?recursive=1&limit=200')).json()).entries[0].id, listing.entries[0].id);
  assert.equal((await fetch(url)).status, 404);
  await verifyUriRestore(stateTransport, sharedState);
  await stop();
  await rm(media, { recursive: true }); await renameReleased(migrationOffline, media);
  base = await start(port); await waitForStorage('ready');
  assert.equal((await fetch(url, { headers: { range: 'bytes=0-31' } })).status, 206);
  await stop();
  const migratedIndex = openIndexDatabase(path.join(data, 'library.sqlite'));
  assert.equal(migratedIndex.prepare('PRAGMA user_version').get()?.user_version, 9);
  assert.ok(migratedIndex.prepare('SELECT fs_type FROM root_storage').get()?.fs_type);
  migratedIndex.close();
  // A stopped full-data backup must restore into a fresh directory, not only
  // survive a program-directory rename. Keep the original for comparison.
  const backup = path.join(temp, 'data backup');
  await cp(data, backup, { recursive: true });
  await renameReleased(data, path.join(temp, 'original data'));
  await cp(backup, data, { recursive: true });
  assert.throws(() => run(['--check', '--data-dir', data, '--static', path.join(temp, 'broken upgrade')]), /缺少构建后的网页/);
  run(['--check', '--data-dir', data]);
  const offlineMedia = media + '-offline'; await renameReleased(media, offlineMedia);
  base = await start(port);
  assert.equal(await readFile(configPath, 'utf8'), original);
  assert.deepEqual(await reportFiles(), [uploadedName]); assert.deepEqual(await readFile(path.join(data, 'logs', uploadedName)), uploadedBytes);
  await verifyUriRestore(stateTransport, sharedState);
  const restored = await (await fetch(base + '/api/library/browse?recursive=1&limit=200')).json();
  assert.equal(restored.entries.length, 1, 'restored index stays queryable while storage is offline');
  assert.equal(restored.entries[0].id, listing.entries[0].id);
  assert.equal(restored.entries[0].version, listing.entries[0].version);
  assert.equal((await fetch(url)).status, 404, 'offline index cannot grant stale file access');
  await stop();
  await renameReleased(offlineMedia, media);
  await writeFile(configPath, JSON.stringify({ ...JSON.parse(original), adminUsers: ['release.test'], allowedHosts: ['intranet.test'] }, null, 2) + '\n');
  base = await start(port, {}, ['--host', '0.0.0.0']);
  assert.equal((await fetch(base + '/api/library/browse?recursive=1&limit=200')).status, 200);
  const selected = await fetch(base + '/api/identity', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-voidplayer-action': 'identity' }, body: JSON.stringify({ name: 'release.test' }) });
  const selectedActor = (await selected.json()).actor;
  const selectedCookie = selected.headers.get('set-cookie').split(';')[0];
  // Legacy adminUsers configuration must not gate the trusted-user service.
  assert.equal((await httpFetch(base + '/api/admin/status', { headers: { host: 'intranet.test' } })).status, 200);
  const remoteAdmin = await httpFetch(base + '/api/admin/status', { headers: { host: 'intranet.test', cookie: selectedCookie } });
  assert.equal(remoteAdmin.status, 200); assert.equal((await remoteAdmin.json()).identity.id, selectedActor.id);
  await stop();
  if (process.env.RELEASE_BENCH === '1') {
    base = await start(port, {}, ['--folder', path.join(root, 'fixtures/video')]);
    // The test harness uses Node/Playwright; the service still runs with empty PATH.
    const bench = spawn(process.execPath, [path.join(root, 'scripts/bench-playback.mjs'), 'webkit', '--headless'], { cwd: root, env: { ...process.env, BASE_URL: base, BENCH_REPEATS: '1', BENCH_DURATION_MS: '4000' }, stdio: 'inherit' });
    const [code] = await once(bench, 'exit'); assert.equal(code, 0); await stop();
  }
  successMessage = `PASS standalone ${manifest.target}: archive hashes, empty PATH, unrelated cwd, init/check, HTTP/HEAD/Range/concurrency/abort, explicit log upload, portable HTTP identity, ${process.platform === 'win32' ? 'process termination (Ctrl+C verified by the separate console check)' : 'graceful stop'}, trusted-user admin page/identity/config/logs and four bounded measurements, native directory watchers, SQLite process lock and schema 1-to-9 migration with empty mount underlay, reconnect and upgrade/backup/restore preserving offline index, stateless URI shares and versioned annotations`;
} finally { if (child && child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done.catch(() => {}); } await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
console.log(successMessage);
