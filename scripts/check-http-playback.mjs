import { verifyPlaybackPresentation } from './testing/playback-presentation.mjs';
// Trusted HTTPS playback, repeated file-row clicks and decoder cleanup.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { chromium } from './testing/browser-engines.mjs';
import { createMediaServer } from '../server/app.ts';
import { MediaLibraryIndex } from '../server/library.ts';
import { prepareTls } from '../server/tls.ts';
import { trustTestCertificate } from './test-certificate-trust.mjs';

const root = path.resolve(import.meta.dirname, '..');
const mode = process.argv[2];
if (process.argv.length > 3 || (mode && !['--functional-only', '--benchmark-only'].includes(mode))) {
  throw new Error('Usage: node scripts/check-http-playback.mjs [--functional-only|--benchmark-only]');
}
const functional = mode !== '--benchmark-only';
const benchmark = mode !== '--functional-only';
const secure = process.env.VOIDPLAYER_HTTPS_TEST === '1';
if (!secure) throw new Error('远程 HTTP 已改为连接引导页；播放回归请设置 VOIDPLAYER_HTTPS_TEST=1，本机基准使用 localhost 媒体服务。');
const protocol = secure ? 'https' : 'http';
const temporary = await mkdtemp(path.join(tmpdir(), 'vp-network-playback-'));
const tls = secure ? await prepareTls({ hosts: ['voidplayer.test'] }, temporary) : undefined;
const library = new MediaLibraryIndex([path.join(root, '.run/playback-media')]);
const listing = await library.list(true);
listing.entries.sort((a, b) => a.name.localeCompare(b.name));
assert.equal(listing.entries.length, 2, 'run make-playback-fixtures.mjs first');
assert.ok(listing.entries.every(e => e.size > 90000000), 'use real ~100 MB files');
const server = createMediaServer({ roots: library.roots, library, tls, allowedHosts: tls.hosts, staticDir: path.join(root, 'dist'), onLog() {} });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `${protocol}://voidplayer.test:${server.address().port}`;
const reports = [];
let browser, untrust;
await mkdir(path.join(root, '.run/playback-reports'), { recursive: true });
try {
  if (tls) untrust = await trustTestCertificate(tls.caFile);
  if (functional) {
    browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP voidplayer.test 127.0.0.1', '--no-proxy-server', '--enable-precise-memory-info'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    page.setDefaultTimeout(90000);
    await page.addInitScript(() => {
      window.decoderConfigurations = 0;
      const configure = VideoDecoder.prototype.configure;
      VideoDecoder.prototype.configure = function(config) {
        window.decoderConfigurations++;
        return configure.call(this, config);
      };
    });
    const errors = [];
    let ffmpegWorkerStarts = 0;
    const ffmpegWorkers = new Set(), packetWorkers = new Set();
    page.on('pageerror', error => errors.push(error.message));
    page.on('worker', worker => {
      // Packet demux and WebCodecs run in packet-worker; only this worker
      // indicates a software FFmpeg fallback.
      if (/ffmpeg-worker/i.test(worker.url())) {
        ffmpegWorkerStarts++;
        ffmpegWorkers.add(worker);
        worker.on('close', () => ffmpegWorkers.delete(worker));
      } else if (/packet-worker/i.test(worker.url())) {
        packetWorkers.add(worker);
        worker.on('close', () => packetWorkers.delete(worker));
      }
    });
    const requests = [];
    page.on('request', request => { if (/\/api\/media\/[^/]+(?:\?|$)/.test(new URL(request.url()).pathname)) requests.push(request.url()); });
    await page.goto(base); await page.waitForFunction(() => window.voidPlayer);
    assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation')[0].nextHopProtocol), 'h2');
    assert.deepEqual(await page.evaluate(() => [isSecureContext, typeof VideoDecoder, crossOriginIsolated]), secure ? [true, 'function', true] : [false, 'undefined', false]);
    // This probe covers the WebCodecs lifecycle; the default reference SDR
    // (WASM) mode is covered by the identity playback probe.
    await page.evaluate(() => window.voidPlayer.tools.find(t => t.name === 'set_review_color_mode').execute({ mode: 'browser' }));
    await page.locator('#start-library-more').click();
    const entry = listing.entries.find(e => e.name === 'http-1080p-a.mp4');
    await page.getByRole('button', { name: `打开媒体库：${entry.root}`, exact: true }).click();
    const row = page.locator('#source-list .source-row').filter({ hasText: entry.name });
    const add = row;
    let releaseDownload;
    const blocked = new Promise(resolve => { releaseDownload = resolve; });
    await page.route('**/api/media/**', async route => { await blocked; await route.continue(); });
    const clickedButton = await add.elementHandle();
    await add.click();
    await page.waitForFunction(() => document.querySelector('#source-list [aria-busy="true"]'));
    assert.equal(await row.locator('.source-open').getAttribute('aria-disabled'), 'true', 'pending row rejects duplicate additions');
    assert.equal(await page.locator('#source-activity').getAttribute('data-state'), 'loading');
    // Already queued clicks on the old element cannot start duplicate loads.
    await clickedButton.evaluate(button => { for (let i = 0; i < 30; i++) button.click(); });
    await clickedButton.dispose();
    releaseDownload();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 1 && !window.voidPlayer.getState().busy);
    await page.unroute('**/api/media/**');
    if (!secure) assert.equal(requests.length, 1, 'repeated row clicks must start exactly one file download');
    assert.equal(ffmpegWorkerStarts, 0, 'WebCodecs must not open FFmpeg workers');
    assert.equal(await row.getAttribute('aria-busy'), 'false');
    assert.deepEqual(await row.locator('.source-meta .source-track-badges .slot').allTextContents(), ['A']);
    console.log(`PASS ${protocol} file row: immediate pending state, repeated clicks, first frame, correct decoder`);

    // Observe the real WebCodecs lifecycle: warm resume must neither seek nor
    // configure another decoder, including rapid pause/play in one JS turn.
    await page.evaluate(() => window.voidPlayer.play());
    await page.waitForFunction(() => window.voidPlayer.getState().positionUs > 500000);
    const paused = await page.evaluate(() => {
      window.voidPlayer.pause();
      return { pts: window.voidPlayer.getState().positionUs, configurations: window.decoderConfigurations };
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().positionUs), paused.pts);
    const resumedAt = performance.now();
    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) { await window.voidPlayer.play(); window.voidPlayer.pause(); }
      await window.voidPlayer.play();
    });
    await page.waitForFunction(pts => window.voidPlayer.getState().positionUs > pts + 100000, paused.pts);
    assert.equal(await page.evaluate(() => window.decoderConfigurations), paused.configurations, 'warm resume retains the decoder');
    await page.evaluate(() => window.voidPlayer.pause());
    console.log(`PASS warm MP4 resume: no decoder reconfiguration, +100ms media in ${Math.round(performance.now() - resumedAt)}ms`);

    const cdp = await browser.newBrowserCDPSession();
    async function residentBytes() {
      if (process.platform !== 'linux') return null;
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      // Sum private resident pages (USS), including workers in renderer
      // processes and GPU allocations resident in the browser process tree.
      let bytes = 0;
      for (const p of processInfo) {
        try {
          const smaps = await readFile(`/proc/${p.id}/smaps_rollup`, 'utf8');
          for (const match of smaps.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+) kB$/gm)) bytes += Number(match[1]) * 1024;
        } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
      }
      return bytes;
    }
    for (let round = 1; round <= 3; round++) {
      for (const [i, item] of listing.entries.entries()) {
        if (round === 1 && item.id === entry.id) continue;
        await page.evaluate(({ id, slot }) => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ id, slot }), { id: item.id, slot: i ? 'B' : 'A' });
      }
      assert.equal(ffmpegWorkers.size, secure ? 0 : 2);
      if (secure) assert.equal(packetWorkers.size, 2, 'each packet MP4 source owns one packet worker');
      await page.evaluate(() => window.voidPlayer.seek(0));
      const presentation = await verifyPlaybackPresentation(page, { minPlayingMs: 12000 });
      const state = await page.evaluate(() => window.voidPlayer.getState());
      assert.equal(state.error, null);
      assert.equal(state.tracks.length, 2);
      for (const track of state.tracks) {
        assert.equal(track.decoder, secure ? 'webcodecs' : 'ffmpeg-wasm');
        if (secure) assert.ok(['prefer-hardware', 'no-preference'].includes(track.hardwareAcceleration));
        else assert.equal(track.coreVariant, 'single-thread');
      }
      const buffers = state.playback?.buffers;
      assert.equal(Object.keys(buffers ?? {}).length, 2, 'both track queues were observed');
      for (const queue of Object.values(buffers)) {
        assert.ok(queue.peakFrames <= 4, 'queue frame cap');
        assert.ok(queue.peakBytes <= 4 * 1920 * 1080 * 4, 'queue byte cap');
      }
      const loadedBytes = await residentBytes();
      await page.evaluate(async () => { for (const t of window.voidPlayer.getState().tracks) await window.voidPlayer.removeTrack(t.slot); });
      for (let i = 0; i < 100 && (ffmpegWorkers.size || packetWorkers.size); i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(ffmpegWorkers.size, 0, 'removing both tracks must release FFmpeg workers');
      assert.equal(packetWorkers.size, 0, 'removing both tracks must release packet workers');
      const unloadedBytes = await residentBytes();
      reports.push({ round, loadedBytes, unloadedBytes, presentation, buffers });
      console.log(JSON.stringify({ round, loadedBytes, unloadedBytes, presentation, buffers }));
    }
    if (reports.every(r => r.loadedBytes !== null)) {
      assert.ok(Math.max(...reports.map(r => r.loadedBytes)) < 1536 * 1024 * 1024, '1080p dual-track browser private resident memory stays below 1.5 GiB');
      assert.ok(reports[2].unloadedBytes - reports[0].unloadedBytes < 256 * 1024 * 1024, 'repeated close/reopen does not accumulate hundreds of MiB');
    }
    assert.deepEqual(errors, []);
    console.log(`PASS ${protocol} repeated dual-track playback: bounded buffers, decoder cleanup, stable resident memory`);
    await browser.close(); browser = null;
  }

  // Run the repository's benchmark unchanged at the session/tool boundary.
  if (benchmark) {
    const child = spawn(process.execPath, ['scripts/bench-playback.mjs', 'chromium', '--headless'], { cwd: root, stdio: 'inherit', env: {
      ...process.env, BASE_URL: base, BENCH_HTTP: '1', BENCH_REPEATS: '2', BENCH_DURATION_MS: '12000',
      BENCH_SCENARIOS: JSON.stringify({ [`${protocol}-1080p-solo`]: ['http-1080p-a.mp4'], [`${protocol}-1080p-dual`]: ['http-1080p-a.mp4', 'http-1080p-b.mp4'] }),
      BENCH_REPORT: path.join(root, '.run/playback-reports/benchmark.json'),
    } });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0, 'HTTP playback benchmark thresholds');
  }
} finally {
  if (functional) await writeFile(path.join(root, '.run/playback-reports/repeated-playback.json'), JSON.stringify(reports, null, 2));
  await browser?.close();
  untrust?.();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await library.close();
  await rm(temporary, { recursive: true, force: true });
}
