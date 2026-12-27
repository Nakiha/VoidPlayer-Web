// Bounded Sites acceptance: real static files and decoders, no media API or Node service.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { firstFrameReady } from '../../browser-contracts.mjs';
import { chromium, webkit } from '../../browser-engines.mjs';

const root = path.resolve(import.meta.dirname, '../../../..');
const engine = process.argv[2] ?? 'webkit';
assert.ok(['webkit', 'chromium'].includes(engine));
execFileSync(process.execPath, ['scripts/build-sites.mjs'], { cwd: root, stdio: 'pipe' });
const dist = path.join(root, 'artifacts/sites/dist');
const evidence = path.join(root, '.run/sites-browser', engine);
await mkdir(evidence, { recursive: true });
const video = path.join(evidence, 'ci_h264_smoke.mp4');
const software = path.join(evidence, 'local-ffv1.mkv');
const raw = path.join(evidence, 'local-avc.h264');
const avi = path.join(evidence, 'local-mjpeg.avi');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=10', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10', '-bf', '0', video]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-c:v', 'copy', '-f', 'h264', raw]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10', '-t', '1', '-c:v', 'mjpeg', avi]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10', '-t', '1', '-c:v', 'ffv1', software]);
await assert.rejects(access(path.join(dist, 'admin/index.html')));
await access(path.join(dist, 'sw.js'));
const indexHtml = await readFile(path.join(dist, 'index.html'), 'utf8');
assert.match(indexHtml, /rel="manifest" href="\/manifest\.webmanifest"/);
assert.equal(await readFile(path.join(dist, 'offline-shell.txt'), 'utf8'), indexHtml);
const manifest = JSON.parse(await readFile(path.join(dist, 'manifest.webmanifest'), 'utf8'));
assert.equal(manifest.display, 'standalone');
assert.equal(manifest.file_handlers[0].action, '/?open=files');
const extensions = Object.values(manifest.file_handlers[0].accept).flat();
for (const extension of ['.h264', '.h265', '.h266']) assert.ok(extensions.includes(extension));
assert.deepEqual(JSON.parse(await readFile(path.join(dist, '../.openai/hosting.json'), 'utf8')), { static: { directory: 'dist' } });
let isolated = false;
const apiRequests = [], failures = [];
const mimes = { '.html': 'text/html', '.txt': 'text/plain', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) { apiRequests.push(url.pathname); response.writeHead(404).end(); return; }
    if (url.pathname === '/index.html') { response.writeHead(307, {location: '/' + url.search}).end(); return; }
    const file = path.resolve(dist, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(dist + path.sep)) { response.writeHead(403).end(); return; }
    if (isolated) {
      response.setHeader('cross-origin-opener-policy', 'same-origin');
      response.setHeader('cross-origin-embedder-policy', 'require-corp');
    }
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', mimes[path.extname(file)] ?? 'application/octet-stream');
    // Model hosted HTML rewriting without modifying the offline data asset.
    response.end(url.pathname === '/' ? indexHtml + '\n<!-- hosted HTML transform -->' : await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
const rows = [];
try {
  browser = await (engine === 'webkit' ? webkit : chromium).launch({ headless: true });
  for (isolated of [false, true]) {
    const context = await browser.newContext({ locale: isolated ? 'zh-CN' : 'en-US', reducedMotion: 'reduce' });
    context.on('page', page => {
      page.on('pageerror', error => failures.push(error.message));
      page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url()); });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const inputUrl = base + '/?workspace=00000000-0000-4000-8000-000000000000&annotation=unavailable&library=invalid';
    await page.goto(inputUrl);
    await page.waitForFunction(() => window.voidPlayer && !document.querySelector('#app').hasAttribute('data-initializing'));
    assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
    assert.equal(await page.evaluate(() => crossOriginIsolated), isolated);
    assert.equal(await page.locator('#identity-welcome').count(), 0);
    for (const selector of ['#workspace-share', '.connection-control', '#start-identity', '#copy-path-A', '#source-action-A'])
      assert.equal(await page.locator(selector).isVisible(), false, selector + ' is absent from the local flow');
    const tools = await page.evaluate(() => window.voidPlayer.tools.map(tool => tool.name));
    for (const name of ['share_state', 'list_library', 'load_library_item', 'list_frame_indexes', 'clear_frame_indexes'])
      assert.ok(!tools.includes(name), name + ' is not exposed');
    await page.locator('#settings-open').click();
    assert.equal(await page.locator('#settings-tab-identity').count(), 0);
    for (const tab of ['caches', 'logs', 'performance', 'about', 'appearance']) {
      await page.locator('#settings-tab-' + tab).click();
      if (tab === 'logs') assert.equal(await page.locator('[data-action="upload"]').isVisible(), false);
      if (tab === 'about') assert.equal(await page.locator('#web-app').isVisible(), true);
    }
    await page.locator('#settings-close').click();
    await page.locator('#file-A').setInputFiles(video);
    await page.waitForFunction(firstFrameReady);
    const first = await page.evaluate(() => window.voidPlayer.getState().tracks[0]);
    assert.ok(first.width > 0 && first.height > 0);
    await page.evaluate(async () => { await window.voidPlayer.step(1); await window.voidPlayer.seek(0); });
    {
      const analysis = await page.evaluate(async () => {
        const api = window.voidPlayer, position = api.getState().positionUs;
        const result = await api.tools.find(tool => tool.name === 'request_bitstream_analysis').execute({ slot: 'A' });
        return { buildId: result.buildId, threadsAvailable: navigator.hardwareConcurrency >= 2, schema: result.schema, codec: result.codec, blocks: result.blocks.length, before: position, after: api.getState().positionUs };
      });
      assert.match(analysis.buildId, isolated && analysis.threadsAvailable ? /:mt-[0-9a-f]{16}$/ : /:refs-[0-9a-f]{16}$/);
      assert.equal(analysis.schema, 1); assert.equal(analysis.codec, 'h264');
      assert.ok(analysis.blocks > 0); assert.equal(analysis.after, analysis.before, 'local analysis leaves playback in place');
    }
    const markId = await page.evaluate(() => window.voidPlayer.addMark({ slot: 'A', text: 'Sites local mark' }).id);
    await page.locator('#toggle-sources').click();
    await page.locator('#local-source-search').fill('ci ');
    assert.equal(await page.locator('#local-source-search').inputValue(), 'ci ', 'typing a multiword query preserves spaces');
    await page.locator('#local-source-search').fill('no-match');
    assert.equal(await page.locator('#source-list .source-row').count(), 0);
    await page.locator('#local-source-search-form .list-search-clear').click();
    assert.equal(await page.locator('#local-source-search').inputValue(), '');
    assert.ok(await page.locator('#source-list .source-row').count() > 0);
    await page.locator('#local-source-search').fill('ci_h264');
    assert.equal(await page.locator('#source-list .source-row').count(), 1);
    assert.equal(await page.locator('#library-manage, #library-mounts, #library-file-menu').count(), 0);
    await page.locator('#source-list .source-row').click({ button: 'right' });
    await page.locator('#local-file-menu [data-action=copy-name]').waitFor({ state: 'visible' });
    assert.deepEqual(await page.locator('#local-file-menu button').evaluateAll(items => items.map(item => item.dataset.action)),
      ['remove-from-view', 'copy-name', 'copy-path', 'remove-file']);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#local-add').isVisible(), true);
    await page.locator('#settings-open').click();
    await page.locator('#settings-tab-caches').click();
    assert.equal(await page.locator('#local-workspace-export, #checkpoint-history-list, #saved-workspace-save').count(), 0);
    const state = await page.evaluate(() => window.voidPlayer.exportState());
    assert.equal(state.abi, 1); assert.equal(state.tracks[0].local.name, first.name);
    assert.equal(state.layout.sources.search, 'ci_h264');
    await page.locator('#settings-close').click();
    await page.evaluate(() => window.voidPlayer.setViewport({ channel: 'y', zoom: 2 }));
    await page.evaluate(state => window.voidPlayer.applyState(state), state);
    assert.equal(await page.evaluate(() => window.voidPlayer.getViewport().channel), state.viewport.channel);
    assert.ok(await page.evaluate(id => window.voidPlayer.getState().marks.some(mark => mark.id === id), markId));
    await page.waitForTimeout(650);
    assert.equal(page.url(), inputUrl, 'local playback and snapshot restoration leave the address unchanged');
    await page.screenshot({ path: path.join(evidence, isolated ? 'isolated.png' : 'static.png') });
    const remote = await page.evaluate(async state => {
      try {
        await window.voidPlayer.applyState({ ...state, tracks: [{ slot: 'A', id: 'a'.repeat(24), version: 'b'.repeat(24), offsetUs: 0, visible: true }] });
        return { rejected: false };
      } catch { return { rejected: true, marks: window.voidPlayer.getState().marks.map(mark => mark.id) }; }
    }, state);
    assert.equal(remote.rejected, true, 'the build profile rejects remote URI sources before any request');
    assert.ok(remote.marks.includes(markId));
    // Real packet WASM and the FFmpeg container/FileReaderSync path both work without isolation.
    const decoders = [];
    for (const file of [software, avi, raw]) {
      console.log('RUN Sites ' + engine + ' isolated=' + isolated + ' ' + path.basename(file));
      await page.evaluate(() => window.voidPlayer.removeTrack('A'));
      await page.locator('#file-A').setInputFiles(file);
      await page.waitForFunction(firstFrameReady);
      const track = await page.evaluate(() => window.voidPlayer.getState().tracks[0]);
      if (file === raw) {
        assert.equal(track.container, 'annexb');
        assert.equal(track.annexBFrameRate.fps, 10);
      } else assert.equal(track.decoder, 'ffmpeg-wasm');
      if (!isolated && track.decoder === 'ffmpeg-wasm') assert.equal(track.coreVariant, 'single-thread');
      await page.evaluate(() => window.voidPlayer.step(1));
      if (file === raw) assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks[0].frame.ptsUs), 100000);
      decoders.push({ name: track.name, decoder: track.decoder, coreVariant: track.coreVariant });
    }
    await page.waitForTimeout(1200); // One local sync tick must also stay off the network.
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    await page.locator('#web-app[data-offline="ready"]').waitFor({ state: 'attached', timeout: 45000 });
    const precache = await page.evaluate(async () => {
      const names = (await caches.keys()).filter(name => name.startsWith('voidplayer-offline-'));
      const keys = await (await caches.open(names[0])).keys();
      return keys.map(request => new URL(request.url).pathname).filter(key => key.startsWith('/vendor/'));
    });
    assert.equal(precache.filter(url => url.endsWith('.wasm')).length, isolated ? 4 : 2);
    assert.equal(precache.filter(url => /-mt\.(?:js|wasm)$/.test(url)).length, isolated ? 4 : 0);
    await context.setOffline(true);
    const offline = await context.newPage();
    if (engine === 'chromium') await offline.addInitScript(encoded => {
      // Provide a launch payload during bootstrap, as desktop Chromium does for installed handlers.
      Object.defineProperty(window, 'launchQueue', { value: { setConsumer(consume) {
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
        const file = new File([bytes], 'offline-launch.h264');
        consume({ files: [{ kind: 'file', name: file.name, getFile: async () => file }] });
      } } });
    }, (await readFile(raw)).toString('base64'));
    const navigation = await offline.goto(base + (engine === 'chromium' ? manifest.file_handlers[0].action : '/'));
    assert.ok(navigation.fromServiceWorker(), 'offline launch comes from the versioned player cache');
    assert.match(navigation.headers()['content-type'], /^text\/html\b/);
    await offline.locator('#settings-open').waitFor({ state: 'visible' });
    if (engine === 'webkit') await offline.locator('#file-A').setInputFiles(raw);
    await offline.waitForFunction(() => window.voidPlayer?.getState().tracks[0]?.frame, null, { timeout: 45000 });
    const offlineTrack = await offline.evaluate(() => window.voidPlayer.getState().tracks[0]);
    assert.equal(offlineTrack.name, engine === 'chromium' ? 'offline-launch.h264' : path.basename(raw));
    assert.equal(await offline.evaluate(() => crossOriginIsolated), isolated, 'offline shell retains host isolation headers');
    assert.equal(offlineTrack.container, 'annexb');
    assert.equal(offlineTrack.frame.ptsUs, 0);
    await offline.evaluate(() => window.voidPlayer.step(1));
    assert.equal(await offline.evaluate(() => window.voidPlayer.getState().tracks[0].frame.ptsUs), 100000);
    assert.deepEqual(apiRequests, [], 'no startup, UI, restore or background task calls /api/');
    assert.deepEqual(failures, [], 'no browser exceptions');
    rows.push({ isolated, decoders, uriState: true, annotation: true, offlineFirstFrame: true, apiRequests: 0 });
    await context.close();
    console.log('PASS Sites ' + engine + ' isolated=' + isolated);
  }
} catch (error) {
  for (const context of browser?.contexts() ?? []) for (const page of context.pages()) {
    await page.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {});
    const failure = await page.evaluate(async () => ({ state: window.voidPlayer?.getState(), log: await window.voidPlayer?.exportLog() })).catch(() => null);
    await writeFile(path.join(evidence, 'failure.json'), JSON.stringify(failure, null, 2));
  }
  throw error;
} finally {
  await writeFile(path.join(evidence, 'result.json'), JSON.stringify({ engine, rows, apiRequests, failures }, null, 2) + '\n');
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
