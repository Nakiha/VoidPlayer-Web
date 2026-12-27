// 顶部码流分析面板回归：只读查询口径、双轨配对、悬停/定位、DTS 切换、
// 播放共存。Usage: npm run test:analysis:browser -- [webkit|chromium]
// 诊断与临时输入分离：截图/状态写入 .run/analysis-reports/<engine>/（CI 上传），
// 临时目录仅放可删除的中间文件；失败时尽力保留现场后重抛。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import path from 'node:path';
import { waitForAsyncCondition, settleAppearance } from './testing/browser-contracts.mjs';
import { snapshotBuild } from './testing/build.mjs';
import { chromium, webkit } from './testing/browser-engines.mjs';
import { createMediaServer } from '../server/app.ts';


async function toggleSize(page) {
  await page.locator('#analysis-diagrams [data-value="size"]').click();
}
async function fullRange(page) {
  if (await page.locator('#toggle-analysis').getAttribute('aria-expanded') !== 'true') await page.locator('#toggle-analysis').click();
  await page.locator('[data-seg="full"]').click();
}

// Read the view and its rendered query result together. A slow query must
// not cause a gesture to sample bars left over from the preceding scale.
async function waitForChart(page, previous) {
  await page.waitForFunction(before => {
    const result = window.__vpAnalysis;
    return result?.glyphs.length && !result.queryPending.length
      && (!before || result.view.start !== before.start || result.view.end !== before.end);
  }, previous, { timeout: 15000 });
}

const engineName = process.argv[2] ?? 'webkit';
assert.ok(['webkit', 'chromium'].includes(engineName), 'Expected webkit or chromium');
const root = path.resolve(import.meta.dirname, '..');
// B4：诊断目录固定、可上传；与临时输入分离，finally 不得删除。
const reportDir = join(root, '.run', 'analysis-reports', engineName);
await mkdir(reportDir, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'vp-analysis-'));
let browser, server, page;
// 失败现场暂存：catch/finally 中尽力落盘，保留原始异常。
let failure = null;
async function saveDiagnostics(activePage, name, extra = {}) {
  try {
    if (activePage) {
      await activePage.screenshot({ path: join(reportDir, `${name}.png`) }).catch(() => {});
    }
    let state = null;
    if (activePage) {
      try {
        state = await activePage.evaluate(() => ({
          url: location.href,
          view: window.__vpAnalysis?.view ?? null,
          inspection: window.__vpAnalysis?.inspection ?? null,
          float: window.__vpAnalysis?.float ?? null,
          glyphs: window.__vpAnalysis?.glyphs?.length ?? null,
          queries: document.getElementById('analysis-canvas')?.dataset?.analysisQueries ?? null,
        }));
      } catch (error) { state = { collectError: String(error) }; }
    }
    await writeFile(
      join(reportDir, `${name}.json`),
      JSON.stringify({ engine: engineName, name, time: new Date().toISOString(), state, ...extra }, null, 2),
    ).catch(() => {});
  } catch { /* 诊断落盘本身不得掩盖原始失败 */ }
}
try {
  const staticDir = await snapshotBuild(join(root, 'dist'), join(temp, 'static'));
  server = createMediaServer({
    roots: [join(root, 'fixtures/video')], staticDir, onLog() {},
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await (engineName === 'webkit' ? webkit : chromium).launch({ headless: true });
  page = await browser.newPage({locale:'zh-CN',  viewport: { width: 1280, height: 800 } });
  // 测试快照钩子只在 QA 显式启用时构建，生产 hover 不为测试付费。
  await page.addInitScript(() => { window.__vpAnalysisQA = true; localStorage.setItem('voidplayer.chart-hover-style', 'combined'); });
  page.setDefaultTimeout(30000);
  const errors = [];
  const decoderNotices = [];
  const browseResponses=[], revisionConflicts=[];
  page.on('response',response=>{
    if(new URL(response.url()).pathname!=='/api/library/browse')return;
    browseResponses.push({response,url:response.url(),status:response.status(),
      body:response.status()===200?response.json().then(value=>({value}),error=>({readError:error.message})):undefined});
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // FFmpeg writes this AV1 size-limit notice to stderr; preserve it as
    // evidence while still rejecting every actual error and unexpected line.
    if (/^\[libdav1d @ 0x[0-9a-f]+\] Frame size limit reduced from 2147483647 to 67108864\.$/.test(text)) decoderNotices.push(text);
    else {
      const location=message.location().url;
      let url;try{url=new URL(location);}catch{}
      if(/^Failed to load resource: the server responded with a status of 409 \(Conflict\)$/.test(text)
        &&url?.origin===new URL(base).origin&&url.pathname==='/api/library/browse'&&url.searchParams.has('revision')){
        revisionConflicts.push(location);
      }
      else errors.push(`${text} (${location})`);
    }
  });
  const panelRequests = [];
  page.on('request', request => { if (/\/panel-[^/]+\.js/.test(request.url())) panelRequests.push(request.url()); });
  await page.goto(base);
  await page.waitForFunction(() => window.voidPlayer);
  if (await page.locator('#identity-welcome').isVisible().catch(() => false)) {
    await page.locator('#identity-welcome [data-guest]').click();
    await page.locator('#identity-welcome').waitFor({ state: 'hidden' });
  }
  // 面板默认折叠；空会话下展开开关禁用（与子轨道面板同契约）。
  await page.locator('#analysis-panel').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#toggle-analysis').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#toggle-analysis').isDisabled(), true);

  assert.equal(panelRequests.length, 0, 'closed analysis panel does not load its optional implementation');
  // Exercise the actual bundled metadata worker even when these containers use
  // the shared MP4/FFmpeg packet path instead of Mediabunny's fallback adapter.
  const workerAsset = (await readdir(join(root, 'dist/assets'))).find(name => /^native-worker-.*\.js$/.test(name));
  assert.ok(workerAsset, 'native metadata worker is bundled');
  const workerResult = await page.evaluate(async url => {
    const worker = new Worker(url, { type: 'module' });
    try {
      const call = (id, type, input, transfer = []) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error('metadata Worker timed out')); }, 10000);
        const receive = event => { if (event.data.id === id && !event.data.event) { cleanup(); event.data.ok ? resolve(event.data.data) : reject(new Error(event.data.error)); } };
        const error = event => { cleanup(); reject(new Error(event.message)); };
        const cleanup = () => { clearTimeout(timer); worker.removeEventListener('message', receive); worker.removeEventListener('error', error); };
        worker.addEventListener('message', receive); worker.addEventListener('error', error); worker.postMessage({ id, type, input }, transfer);
      });
      const records = new Float64Array([80000,300,0,0,100,1,40000,200,0]);
      const count = await call(1, 'append', { records }, [records.buffer]);
      const rank = await call(2, 'rank', { firstPtsUs: 0, axis: 'pts', tUs: 40000 });
      const sample = await call(3, 'locate', { mediaId: 'native', firstPtsUs: 0, sampleId: 'native:v:0' });
      return { count, detached: records.byteLength === 0, rank, sample };
    } finally { worker.terminate(); }
  }, base + '/assets/' + workerAsset);
  assert.equal(workerResult.count, 3); assert.equal(workerResult.detached, true);
  assert.deepEqual(workerResult.rank, { rank: 1, total: 3, ordinal: 2, sourceDtsUs: null });
  assert.equal(workerResult.sample.effectivePtsUs, 80000);


  // 经由 Agent 同一入口载入两轨（与 UI 共用会话行为）。
  const ids = await page.evaluate(async () => {
    const tools = window.voidPlayer.tools;
    const list = tools.find(t => t.name === 'list_library');
    const found = {};
    for (const name of ['ci_h264_smoke.mp4', 'h264_9s_1920x1080.mp4', 'av1_10s_1920x1080.webm', 'mpeg2_10s_1280x720.ts', 'ffv1_yuv422p_8bit.mkv']) {
      const page1 = await list.execute({ search: name, limit: 10 });
      const entry = (page1.entries ?? []).find(e => e.name === name);
      found[name] = entry?.id;
    }
    return found;
  });
  assert.ok(ids['ci_h264_smoke.mp4'], 'Missing fixture: ci_h264_smoke.mp4');
  assert.ok(ids['h264_9s_1920x1080.mp4'], 'Missing fixture: h264_9s_1920x1080.mp4');
  assert.ok(ids['av1_10s_1920x1080.webm'], 'Missing fixture: av1_10s_1920x1080.webm');
  // Container playback and analysis share the exact same cached packet index.
  for (const name of ['av1_10s_1920x1080.webm', 'mpeg2_10s_1280x720.ts', 'ffv1_yuv422p_8bit.mkv']) {
    assert.ok(ids[name], `Missing fixture: ${name}`);
    let baseline;
    for (const mode of ['cold', 'warm', 'local']) {
    await page.evaluate(async () => { const tools = window.voidPlayer.tools; if (window.voidPlayer.getState().tracks.some(t => t.slot === 'A')) await tools.find(t => t.name === 'remove_review_track').execute({ slot: 'A' }); });
    if (mode === 'local') {
      const previousGen = await page.evaluate(() => window.voidPlayer.getState().tracks.find(track => track.slot === 'A')?.sourceGen);
      await page.locator('#file-A').setInputFiles(join(root, 'fixtures/video', name));
      // File-input dispatch does not await session.load. A fixed 300 ms can
      // query the previous Worker while replacement is terminating it.
      await page.waitForFunction(({name,previousGen}) => {
        const state = window.voidPlayer.getState(), load = state.mediaLoad;
        if (load?.name === name && load.state === 'error') throw new Error(load.error);
        const track = state.tracks.find(track => track.slot === 'A');
        return load?.state === 'complete' && load.slot === 'A' && track?.name === name && track.sourceGen !== previousGen && track.frame != null;
      }, {name,previousGen});
    } else {
      await page.evaluate(async id => {
        await window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ id, slot: 'A' });
      }, ids[name]);
    }
    if (await page.locator('#toggle-analysis').getAttribute('aria-expanded') === 'false') await page.locator('#toggle-analysis').click();
    await page.waitForFunction(() => document.querySelector('#analysis-canvas')?.dataset.analysisQueries != null);
    assert.equal(panelRequests.length, 1, 'analysis implementation is loaded once on first open');
    const packets = await page.evaluate(async () => {
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        const r = await window.voidPlayer.tools.find(t => t.name === 'query_analysis').execute({ slot: 'A', axis: 'pts', startUs: 0, endUs: 20_000_000, pixelWidth: 2000 });
        if (r.capability.indexState === 'complete' && r.samples.length) return r;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('shared packet index did not complete');
    });
    assert.ok(packets.samples.length > 0, `compressed packet samples are available: ${JSON.stringify({name, cap:packets.capability, sampleCount:packets.samples.length, buckets:packets.buckets?.length, revision:packets.indexRevision,version:packets.sourceVersion, range:packets.coverageUs,truncated:packets.truncated})}`);
    assert.ok(packets.samples.every(p => p.sizeBytes >= 0 && p.decodeOrdinal >= 0));
    // The direct query completing does not complete the panel's independent
    // query/render cycle. Require the same ready UI state before asserting it.
    await page.locator('.analysis-empty').waitFor({ state: 'hidden' });
    await page.locator('.analysis-notice').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.analysis-empty').isVisible(), false);
    assert.equal(await page.locator('.analysis-notice').isVisible(), false);
    const identity = packets.samples.map(p => [p.decodeOrdinal, p.containerPtsUs, p.dtsUs, p.sizeBytes]);
    if (baseline) assert.deepEqual(identity, baseline, 'warm cache and local files reuse the same packet semantics');
    else baseline = identity;
    await saveDiagnostics(page, `shared-index-${mode}-${name}`);
    }
  }
  // Smooth wheel zoom with the exact mixed-container pair from the reported issue.
  await page.evaluate(async ids => {
    const remove = window.voidPlayer.tools.find(t => t.name === 'remove_review_track');
    for (const track of window.voidPlayer.getState().tracks) await remove.execute({ slot: track.slot });
    const load = window.voidPlayer.tools.find(t => t.name === 'load_library_item');
    await load.execute({ id: ids['mpeg2_10s_1280x720.ts'], slot: 'A' });
    await load.execute({ id: ids['av1_10s_1920x1080.webm'], slot: 'B' });
  }, ids);
  await page.evaluate(async () => {
    const q = window.voidPlayer.tools.find(t => t.name === 'query_analysis'), deadline = performance.now() + 30000;
    while (performance.now() < deadline) {
      const results = await Promise.all(['A', 'B'].map(slot => q.execute({ slot, startUs: 0, endUs: 10_000_000, pixelWidth: 2000 })));
      if (results.every(r => r.capability.indexState === 'complete' && r.samples.length)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('mixed-format indexes did not complete');
  });
  await fullRange(page);
  await waitForChart(page);
  const smoothWidths = [];
  // Use small deltas throughout so this checks the bucket/raw seam during
  // continuous zoom. A first -400 jump changes scale fourfold; a slow query
  // could leave its first snapshot at the previous scale and falsely compare
  // that deliberate jump with the subsequent small gestures.
  for (let step = 0; step < 80; step++) {
    const previous = await page.evaluate(delta => {
      const view = { ...window.__vpAnalysis.view };
      const canvas = document.getElementById('analysis-canvas'), rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: delta,
        clientX: rect.x + rect.width * 0.3, clientY: rect.y + rect.height * 0.7, bubbles: true, cancelable: true }));
      return view;
    }, -8);
    await waitForChart(page, previous);
    const snapshot = await page.evaluate(() => {
      const glyphs = window.__vpAnalysis?.glyphs ?? [];
      const widths = glyphs.filter(g => !g.stacked && g.width > 0).map(g => g.width).sort((a,b) => a-b);
      return { width: widths[Math.floor(widths.length / 2)] ?? null, raw: glyphs.some(g => g.kind === 'sample') };
    });
    if (snapshot.width != null) smoothWidths.push(snapshot);
  }
  assert.ok(smoothWidths.length > 60 && smoothWidths.some(s => !s.raw) && smoothWidths.some(s => s.raw), 'mixed-format smooth zoom crosses from shared buckets to single-frame bars');
  for (let i = 1; i < smoothWidths.length; i++) assert.ok(Math.abs(smoothWidths[i].width - smoothWidths[i - 1].width) < 0.5,
    `smooth zoom width jumped: ${JSON.stringify(smoothWidths)}`);
  await saveDiagnostics(page, 'smooth-width', { smoothWidths });
  await fullRange(page);
  // Wait for the full-range render before using its span as the pinch baseline.
  await page.waitForFunction(() => { const v = window.__vpAnalysis?.view; return v?.start < 0 && v?.end === window.voidPlayer.getState().durationUs; });
  // Safari trackpad pinch uses native gesture events rather than Ctrl+wheel.
  const pinchBefore = await page.evaluate(() => ({ view: window.__vpAnalysis.view, positionUs: window.voidPlayer.getState().positionUs }));
  await page.evaluate(() => {
    const c = document.getElementById('analysis-canvas'), rect = c.getBoundingClientRect();
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 2], ['gestureend', 2]]) {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { scale, clientX: rect.x + rect.width * .5 }); c.dispatchEvent(e);
      if (!e.defaultPrevented) throw new Error('native chart pinch was not handled');
    }
  });
  await page.waitForFunction(before => {
    const v = window.__vpAnalysis.view;
    return Math.abs((v.end - v.start) / (before.end - before.start) - .5) < .001;
  }, pinchBefore.view);
  assert.equal(await page.evaluate(() => window.voidPlayer.getState().positionUs), pinchBefore.positionUs, 'native pinch does not seek');
  await fullRange(page);

  await page.evaluate(async () => {
    const remove = window.voidPlayer.tools.find(t => t.name === 'remove_review_track');
    await remove.execute({ slot: 'A' }); await remove.execute({ slot: 'B' });
  });
  await page.waitForFunction(() => document.getElementById('analysis-panel').hidden);
  await page.evaluate(async ids => {
    const tools = window.voidPlayer.tools;
    const load = tools.find(t => t.name === 'load_library_item');
    await load.execute({ id: ids['ci_h264_smoke.mp4'], slot: 'A' });
    await load.execute({ id: ids['h264_9s_1920x1080.mp4'], slot: 'B' });
  }, ids);
  // Inject a query-only RPC failure; playback and the real index remain healthy.
  await page.evaluate(() => {
    window.analysisOriginalPost = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (message.type === 'analysis') {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, ok: false, error: 'analysis regression failure' } })));
        return;
      }
      return window.analysisOriginalPost.call(this, message, ...args);
    };
  });
  // 有轨道后开关可用，展开面板，并等打开动画落定再量坐标。
  await page.waitForFunction(() => !document.getElementById('toggle-analysis').disabled, undefined, { timeout: 30000 });
  await page.locator('#toggle-analysis').click();
  await page.waitForFunction(() => document.querySelector('.analysis-empty')?.textContent.includes('analysis regression failure'));
  assert.equal(await page.locator('.analysis-empty').isVisible(), true, 'query failure must be visible, not only announced to screen readers');
  assert.match(await page.locator('.analysis-empty').textContent(), /轨道 A 查询失败/);
  assert.doesNotMatch(await page.locator('.analysis-empty').textContent(), /正在查询统计/);
  await settleAppearance(page);
  await saveDiagnostics(page, 'query-failure');
  await page.evaluate(() => { Worker.prototype.postMessage = window.analysisOriginalPost; delete window.analysisOriginalPost; });
  await page.locator('#toggle-analysis').click();
  await page.waitForFunction(() => document.getElementById('analysis-panel').hidden);
  await page.locator('#toggle-analysis').click();
  await page.waitForFunction(() => !document.getElementById('analysis-canvas').hidden);
  await page.waitForFunction(() => document.querySelector('.analysis-notice').hidden);
  assert.equal(await page.locator('.analysis-empty').isVisible(), false, 'successful retry clears the failed empty state');
  await page.waitForFunction(() => !document.getElementById('analysis-panel').hidden);
  await page.waitForFunction(() => {
    const r1 = document.getElementById('analysis-canvas').getBoundingClientRect();
    return r1.y > 0 && r1.height > 0;
  }, undefined, { timeout: 15000 });
  // 等两轨分析就绪（原生路径懒枚举 + 会话投影 + 双方结果落定）。
  await waitForAsyncCondition(page, async () => {
    const q = window.voidPlayer.tools.find(t => t.name === 'query_analysis');
    try {
      const [a, b] = await Promise.all([
        q.execute({ slot: 'A', startUs: 0, endUs: 10000000, pixelWidth: 60, bitrateWindowUs: 250000 }),
        q.execute({ slot: 'B', startUs: 0, endUs: 10000000, pixelWidth: 60, bitrateWindowUs: 250000 }),
      ]);
      return a.samples.length > 0 && b.samples.length > 0
        && a.capability.indexState === 'complete' && b.capability.indexState === 'complete';
    } catch { return false; }
  }, undefined, { timeout: 180000 });

  // Direct page/Agent calls cannot rely on a WebMCP host to validate the schema.
  const toolContract = await page.evaluate(async () => {
    const tools = window.voidPlayer.tools;
    const query = tools.find(tool => tool.name === 'query_analysis');
    const state = tools.find(tool => tool.name === 'get_review_session');
    const logs = tools.find(tool => tool.name === 'get_review_logs');
    const custom = await query.execute({ slot: 'A', axis: 'dts', startUs: -1, endUs: 1000000, pixelWidth: 32, bitrateWindowUs: 123 });
    const defaults = await query.execute({ slot: 'A', startUs: 0, endUs: 1000000 });
    const before = JSON.stringify(state.execute({})), logSeq = (await logs.execute({ limit: 1 })).lastSeq;
    const invalid = [{ axis: 'other' }, { pixelWidth: 31 }, { pixelWidth: 4097 },
      { bitrateWindowUs: 0 }, { bitrateWindowUs: 1.5 }, { bitrateWindowUs: '123' }, { extra: true }];
    const rejected = invalid.map(extra => {
      try { query.execute({ slot: 'A', startUs: 0, endUs: 1, ...extra }); return false; }
      catch (error) { return /工具参数约定/.test(error.message); }
    });
    return { schema: query.inputSchema.properties.bitrateWindowUs, customAxis: custom.axis, defaultAxis: defaults.axis,
      rejected, unchanged: before === JSON.stringify(state.execute({})), quiet: logSeq === (await logs.execute({ limit: 1 })).lastSeq };
  });
  assert.deepEqual(toolContract.schema, { type: 'integer', minimum: 1 });
  assert.equal(toolContract.customAxis, 'dts'); assert.equal(toolContract.defaultAxis, 'pts');
  assert.ok(toolContract.rejected.every(Boolean), 'Invalid direct tool calls must fail at the tool boundary');
  assert.ok(toolContract.unchanged, 'Invalid queries must retain the review state');
  assert.ok(toolContract.quiet, 'Read-only queries must not manufacture log events');
  await saveDiagnostics(page, 'agent-tool-contract', { toolContract });

  const frameNumber = page.locator('#analysis-status-items .st-item').filter({ has: page.locator('.st-slot', { hasText: 'B' }) }).locator('.st-num');
  await frameNumber.waitFor();
  await page.waitForFunction(() => {
    const item = [...document.querySelectorAll('#analysis-status-items .st-item')].find(el => el.querySelector('.st-slot')?.textContent === 'B');
    return item?.querySelector('.st-num:not(:disabled)');
  });
  await page.setViewportSize({ width: 825, height: 800 });
  await settleAppearance(page);
  const statusBefore = await frameNumber.evaluate(button => ({
    number: button.getBoundingClientRect().width,
    item: button.closest('.st-item').getBoundingClientRect().width,
    header: document.querySelector('.analysis-head').getBoundingClientRect().height,
  }));
  await frameNumber.click();
  const frameInput = page.getByRole('textbox', { name: '轨道 B PTS序帧号' });
  const statusEditing = await frameInput.evaluate(input => ({
    number: input.getBoundingClientRect().width,
    item: input.closest('.st-item').getBoundingClientRect().width,
    header: document.querySelector('.analysis-head').getBoundingClientRect().height,
  }));
  assert.ok(Math.abs(statusBefore.number - statusEditing.number) < 1, 'frame number keeps its width while editing');
  assert.ok(Math.abs(statusBefore.item - statusEditing.item) < 1, 'status item does not push the toolbar while editing');
  assert.ok(Math.abs(statusBefore.header - statusEditing.header) < 1, 'editing does not change header height');
  await frameInput.fill('12'); await frameInput.press('Enter');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForFunction(() => {
    const item = [...document.querySelectorAll('#analysis-status-items .st-item')].find(el => el.querySelector('.st-slot')?.textContent === 'B');
    return item?.querySelector('.st-num')?.textContent === '#12';
  });

  // A single left-hand time basis drives chart queries, numbering and frame-number seeks.
  assert.equal(await page.locator('#analysis-axis').count(), 1);
  assert.equal(await page.locator('.analysis-tools #analysis-axis').count(), 1);
  assert.equal(await page.locator('#analysis-status [data-axis], #analysis-num-axis, #analysis-axis-menu').count(), 0);
  const beforeAxisChange = await page.evaluate(() => window.voidPlayer.getState().positionUs);
  await page.locator('#analysis-axis [data-axis="dts"]').click();
  await page.waitForFunction(() => window.__vpAnalysis?.axis === 'dts');
  assert.equal(await page.locator('#analysis-axis [data-axis="dts"]').getAttribute('aria-pressed'), 'true');
  assert.match(await frameNumber.getAttribute('aria-label'), /DTS序帧号/);
  assert.equal(await page.evaluate(() => window.voidPlayer.getState().positionUs), beforeAxisChange, 'changing basis does not seek');
  const decodeTarget = await page.evaluate(async () => {
    const result = await window.voidPlayer.tools.find(tool => tool.name === 'query_analysis').execute({ slot:'B', axis:'dts', startUs:-1000000, endUs:10000000, pixelWidth:2000 });
    const sample = result.samples.find(sample => sample.decodeOrdinal >= 12 && sample.effectivePtsUs != null);
    return sample ? { target:sample.effectivePtsUs, number:sample.decodeOrdinal } : null;
  });
  assert.ok(decodeTarget && Number.isFinite(decodeTarget.target), 'fixture has a presentable decode-order target');
  await frameNumber.click();
  const decodeInput = page.getByRole('textbox', { name:'轨道 B DTS序帧号' });
  await decodeInput.fill(String(decodeTarget.number)); await decodeInput.press('Enter');
  await page.waitForFunction(expected => window.voidPlayer.getState().tracks.find(track => track.slot === 'B')?.frame?.ptsUs === expected, decodeTarget.target);
  await page.waitForFunction(number => [...document.querySelectorAll('#analysis-status-items .st-item')].find(item => item.querySelector('.st-slot')?.textContent === 'B')?.querySelector('.st-num')?.textContent === '#' + number, decodeTarget.number);
  const unifiedSnapshot = await page.evaluate(() => window.voidPlayer.tools.find(tool => tool.name === 'get_uri_state').execute({}));
  assert.equal(unifiedSnapshot.layout.analysisView.axis, 'dts');
  assert.equal(unifiedSnapshot.layout.analysisView.numAxis, 'dts');
  await page.locator('#analysis-axis [data-axis="pts"]').click();
  await page.waitForFunction(() => window.__vpAnalysis?.axis === 'pts');
  assert.match(await frameNumber.getAttribute('aria-label'), /PTS序帧号/);

  // Agent 查询口径：压缩字节总数与文件大小一致（1752B 级小文件除外，按总和校验大文件）。
  const stats = await page.evaluate(async () => {
    const q = window.voidPlayer.tools.find(t => t.name === 'query_analysis');
    const r = await q.execute({ slot: 'B', startUs: 0, endUs: 10000000, pixelWidth: 600, bitrateWindowUs: 1000000 });
    const sizes = r.samples.map(s => s.sizeBytes);
    return {
      samples: r.samples.length, truncated: r.truncated,
      hasDts: r.capability.hasDts,
      total: sizes.reduce((a, b) => a + b, 0),
      max: Math.max(...sizes),
      peak: Math.max(...r.bitrate.map(p => p.mbps ?? -1)),
      dts: r.samples.filter(s => s.dtsUs == null).length,
    };
  });
  assert.equal(stats.truncated, false);
  assert.ok(stats.samples > 100, `samples=${stats.samples}`);
  assert.ok(stats.total > 10_000_000, `total=${stats.total}`);
  assert.ok(stats.peak > 5 && stats.peak < 60, `peak=${stats.peak}`);
  assert.equal(stats.hasDts, true, 'packet MP4 exposes its sample-table DTS');
  assert.equal(stats.dts, 0, 'packet MP4 DTS values must be present, not synthesized as null');

  // DTS 查询使用同一份 MP4 sample-table index，且返回实际解码时间。
  const dtsQuery = await page.evaluate(async () => {
    const q = window.voidPlayer.tools.find(t => t.name === 'query_analysis');
    return q.execute({ slot: 'B', startUs: 0, endUs: 1000000, axis: 'dts', pixelWidth: 100, bitrateWindowUs: 1000000 });
  });
  assert.equal(dtsQuery.capability.hasDts, true);
  assert.ok(dtsQuery.samples.length > 0, 'DTS query returns samples');
  assert.ok(dtsQuery.samples.every(sample => Number.isFinite(sample.dtsUs)), 'DTS query returns finite decode times');

  // 悬停只读：横轴带区悬浮条，不触发 seek；只开码率图也能读两轨码率。
  const box = await page.locator('#analysis-canvas').boundingBox();
  let posBefore = await page.locator('#position').inputValue();
  // 图表占满面板宽度（无右侧固定表）。
  const bodyBox = await page.locator('#analysis-body').boundingBox();
  assert.ok(Math.abs(bodyBox.width - box.width) <= 2, `图表应占满面板宽：body=${bodyBox.width} canvas=${box.width}`);
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.waitForFunction(() => window.__vpAnalysis?.inspection, undefined, { timeout: 10000 });
  const tip0 = await page.locator('.analysis-linked-card').textContent();
  assert.match(tip0, /展示负载率/);
  assert.match(tip0, /帧率|样本率/);
  assert.match(tip0, /帧大小/);
  // 单位常驻；无邻近说明、无直击摘要、无近似后缀。
  assert.match(tip0, /Mbps/);
  assert.match(tip0, /fps|\/s/);
  assert.match(tip0, /KiB/);
  assert.doesNotMatch(tip0, /邻近/);
  assert.doesNotMatch(tip0, /直击/);
  assert.doesNotMatch(tip0, /≈/);
  assert.doesNotMatch(tip0, /该区间无覆盖/);
  assert.equal(await page.locator('#position').inputValue(), posBefore);
  // 横轴下方卡片：竖排三行带单位，X 以鼠标为中心（限位），不盖数据区与轴数字。
  const mx = box.x + box.width * 0.45, my = box.y + box.height * 0.5;
  await page.mouse.move(mx, my);
  await page.waitForFunction(() => window.__vpAnalysis?.float?.width > 0);
  await settleAppearance(page);
  const fl = await page.evaluate(() => window.__vpAnalysis.float);
  assert.ok(fl, '悬停时卡片应可见');
  assert.match(await page.locator('.analysis-linked-card .analysis-card-track-time:not([data-hit-time=""])').first().textContent(), /\d\d:\d\d\.\d\d\d/);
  await page.waitForFunction(() => [...document.querySelectorAll('.analysis-linked-card .analysis-card-track-time:not([data-hit-time=""])')]
    .every(el => /\d\d:\d\d\.\d\d\d #\d+ PTS$/.test(el.textContent)));
  const headings = await page.evaluate(async () => {
    const card = document.querySelector('.analysis-linked-card'), originalWidth = card.style.getPropertyValue('--combined-card-width');
    const query = window.voidPlayer.tools.find(tool => tool.name === 'query_analysis');
    const indexed = await Promise.all([...card.querySelectorAll('.analysis-track-details')].filter(row => row.querySelector('.analysis-card-track-time').dataset.hitTime).map(async row => {
      const el = row.querySelector('.analysis-card-track-time'), time = +el.dataset.hitTime;
      const result = await query.execute({slot:row.dataset.slot, axis:'pts', startUs:0, endUs:10000000, pixelWidth:2000});
      return {text:el.textContent, rank:result.samples.filter(sample => sample.effectivePtsUs < time).length};
    }));
    const sizes = [];
    for (const width of [300, 600]) {
      card.style.setProperty('--combined-card-width', `${width}px`);
      const time = card.querySelector('.analysis-card-track-time'), section = card.querySelector('.analysis-card-section');
      const style = getComputedStyle(time);
      sizes.push({font:style.fontSize, weight:style.fontWeight, color:style.color, textColor:getComputedStyle(card).color,
        left:time.getBoundingClientRect().left, contentLeft:section.getBoundingClientRect().left + parseFloat(getComputedStyle(section).paddingLeft),
        top:time.getBoundingClientRect().top, nameTop:card.querySelector('.analysis-card-track-name').getBoundingClientRect().top});
    }
    card.style.setProperty('--combined-card-width', originalWidth);
    return {indexed, sizes};
  });
  for (const heading of headings.indexed) assert.match(heading.text, new RegExp(` #${heading.rank} PTS$`), 'frame number follows the indexed PTS order');
  const [narrowHeading, wideHeading] = headings.sizes;
  assert.ok(narrowHeading.top > narrowHeading.nameTop + 10, 'narrow card wraps time onto its own line');
  assert.ok(Math.abs(narrowHeading.left - narrowHeading.contentLeft) < 1, 'wrapped time aligns with the detail content');
  assert.equal(narrowHeading.font, wideHeading.font, 'both layouts keep the same timestamp size');
  assert.equal(narrowHeading.font, '13px');
  assert.equal(narrowHeading.weight, wideHeading.weight);
  assert.equal(narrowHeading.color, wideHeading.color);
  assert.equal(narrowHeading.color, narrowHeading.textColor, 'narrow timestamps retain the highlighted text color');
  assert.ok(fl.x >= box.x - 1 && fl.x + fl.width <= box.x + box.width + 1, `卡片横向不出绘图区：${JSON.stringify(fl)}`);
  assert.ok(fl.y >= box.y + box.height - 4, `卡片应在横轴下方、不盖图表与轴数字：${JSON.stringify(fl)}`);
  assert.ok(Math.abs((fl.x + fl.width / 2) - mx) <= fl.width / 2 + 8, '卡片水平以鼠标为中心');
  // 图表顶部的间隔仍属于悬停区，移出整个分析面板才关闭卡片。
  const panelBounds = await page.locator('#analysis-panel').boundingBox();
  assert.ok(panelBounds && panelBounds.y > 4);
  await page.mouse.move(panelBounds.x + panelBounds.width * 0.5, panelBounds.y - 4);
  await page.waitForFunction(() => window.__vpAnalysis?.float === null);
  // 等待测试快照：布局 glyph 就绪。
  await page.waitForFunction(() => window.__vpAnalysis?.glyphs?.length > 0, undefined, { timeout: 30000 });
  // 只开码率图：隐藏帧大小行，鼠标在曲线上仍能读两轨码率。
  const sizePressed = await page.locator('#analysis-diagrams [data-value="size"]').getAttribute('aria-pressed');
  if (sizePressed === 'true') await toggleSize(page);
  // 取两轨重叠区（A 约 4s、B 约 10s，选 25% 宽度 ≈2.5s，两轨都在覆盖内）。
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
  await page.waitForFunction(() => {
    const tracks = window.__vpAnalysis?.inspection?.tracks;
    return tracks?.length === 2 && tracks.every(track => track.bitrate != null);
  });
  const bitrateOnly = await page.evaluate(() => window.__vpAnalysis.inspection);
  assert.ok(bitrateOnly && bitrateOnly.tracks.length === 2, '两轨检查状态');
  assert.ok(bitrateOnly.tracks.every(t => t.bitrate != null), `只开码率图两轨码率可用：${JSON.stringify(bitrateOnly.tracks)}`);
  if (sizePressed === 'true') await toggleSize(page);
  // 同一 x 在码率行内上下移动（均不命中单样本柱）：公共时间与各轨码率不变。
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.15);
  await settleAppearance(page);
  const top = await page.evaluate(() => window.__vpAnalysis.inspection);
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await settleAppearance(page);
  const bottom = await page.evaluate(() => window.__vpAnalysis.inspection);
  assert.ok(top && bottom, '上下均有检查状态');
  assert.equal(bottom.t, top.t);
  assert.deepEqual(bottom.tracks.map(t => t.bitrate), top.tracks.map(t => t.bitrate));

  // 缩窄绘图区使全览低于 1px 柱 + 间隔容量，验证聚合桶仍按峰值定位。
  await fullRange(page);
  await page.setViewportSize({ width: 640, height: 800 });
  await settleAppearance(page);
  // Buckets may already exist at 1280px. Wait for the resized drawing, whose
  // full-domain padding depends on width, before capturing the click baseline.
  await page.waitForFunction(() => {
    const canvas = document.getElementById('analysis-canvas'), qa = window.__vpAnalysis;
    return qa?.queryPending.length===0&&qa.glyphs.some(g => g.kind === 'bucket')
      && Math.abs(canvas.width / Math.min(2, devicePixelRatio || 1) - canvas.getBoundingClientRect().width) <= 1
      && Math.abs(canvas.height / Math.min(2, devicePixelRatio || 1) - canvas.getBoundingClientRect().height) <= 1
      && +canvas.dataset.axisStart === qa.view.start && +canvas.dataset.axisEnd === qa.view.end;
  });
  const bucketBox = await page.locator('#analysis-canvas').boundingBox();
  const bucket = await page.evaluate(() => {
    const bs = window.__vpAnalysis.glyphs.filter(g => g.kind === 'bucket');
    return bs[Math.floor(bs.length / 2)];
  });
  assert.ok(bucket, '全览应有区间桶 glyph');
  const peak=await page.evaluate(async bucket=>{
    const query=window.voidPlayer.tools.find(tool=>tool.name==='query_analysis');
    const result=await query.execute({slot:bucket.slot,axis:'pts',startUs:bucket.startUs,endUs:bucket.endUs,pixelWidth:4096});
    const samples=result.samples.filter(sample=>sample.effectivePtsUs>=bucket.startUs
      &&sample.effectivePtsUs<bucket.endUs&&sample.sizeBytes!=null);
    return samples.reduce((peak,sample)=>!peak||sample.sizeBytes>peak.sizeBytes?sample:peak,null);
  },bucket);
  assert.ok(peak&&Number.isSafeInteger(peak.effectivePtsUs),'桶的独立包查询须含可定位峰值');
  const viewB0 = await page.evaluate(() => window.__vpAnalysis.view);
  await saveDiagnostics(page,'bucket-click-target',{bucket,bucketBox,peak,view:viewB0});
  // The responsive header can move the canvas after its glyphs are ready.
  // Locator-relative trusted input waits for the actual canvas to settle.
  await page.locator('#analysis-canvas').click({position:{x:bucket.cx,y:bucket.cy}});
  await page.waitForFunction(expected=>window.voidPlayer.getState().positionUs===expected
    &&!window.voidPlayer.getState().busy,peak.effectivePtsUs,{timeout:8000});
  await page.waitForFunction(bucket=>{
    const direct=window.__vpAnalysis.inspection?.direct;
    return direct?.kind==='bucket'&&direct.slot===bucket.slot&&direct.bucketStartUs===bucket.startUs&&direct.bucketEndUs===bucket.endUs;
  },bucket,{timeout:8000});
  const viewB1 = await page.evaluate(() => window.__vpAnalysis.view);
  assert.deepEqual(viewB1, viewB0, '桶点击只定位，不缩放视图');
  posBefore = await page.locator('#position').inputValue();
  await page.setViewportSize({ width: 1280, height: 800 });
  await settleAppearance(page);
  await waitForChart(page);

  // 框选放大后跟随关闭（区间桶按峰值样本定位，放大只走框选/滚轮）。
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();
  await waitForAsyncCondition(page, async () => (await window.voidPlayer.tools.find(t => t.name === 'get_uri_state').execute({})).layout.analysisView.view !== null, undefined, { timeout: 15000 });

  // 放大到逐样本后，单击指定 B 柱：必须命中 B 的 sampleId 与可信展示 PTS。
  // 固定夹具、固定目标、固定操作；失败保留现场并直接断言，不换目标重试。
  await waitForChart(page);
  const hasSample = () => page.evaluate(() => window.__vpAnalysis.glyphs.some(g => g.kind === 'sample'));
  for (let attempt = 0; attempt < 6 && !await hasSample(); attempt++) {
    const previous = await page.evaluate(() => window.__vpAnalysis.view);
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.7);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.7, { steps: 8 });
    await page.mouse.up();
    await waitForChart(page, previous);
  }
  assert.ok(await hasSample(), '连续放大后应出现逐样本 glyph');
  const clicked = await page.evaluate(() => window.__vpAnalysis.glyphs.find(g => g.kind === 'sample' && g.slot === 'B' && !g.stacked));
  assert.ok(clicked, '应有 B 逐样本 glyph');
  const viewBefore = await page.evaluate(() => window.__vpAnalysis.view);
  await page.locator('#analysis-canvas').click({position:{x:clicked.cx,y:clicked.cy}});
  try {
    await page.waitForFunction(expected=>window.voidPlayer.getState().positionUs===expected
      &&!window.voidPlayer.getState().busy,clicked.axisUs,{timeout:8000});
  } catch {
    // 失败保留现场：目标 glyph、检查快照与视图一起带出，不改测试快照换目标。
    const scene = await page.evaluate(() => ({ inspection: window.__vpAnalysis.inspection, view: window.__vpAnalysis.view }));
    assert.fail(`指定 B 柱未定位：${JSON.stringify({ clicked, scene })}`);
  }
  // 单击单帧只定位，不缩放视图。
  const viewAfter = await page.evaluate(() => window.__vpAnalysis.view);
  assert.deepEqual(viewAfter, viewBefore, '单击不得改变视图范围');
  assert.equal(clicked.slot, 'B');
  // 直接命中一致性：表格、高亮、点击须为同一 sampleId，不得表里一个、定位另一个。
  const hitState = await page.evaluate(() => window.__vpAnalysis.inspection);
  assert.equal(hitState.direct?.kind, 'sample');
  assert.equal(hitState.direct?.sampleId, clicked.id);
  assert.equal(hitState.tracks.find(t => t.slot === 'B')?.refId, clicked.id);
  assert.equal(hitState.t, clicked.axisUs);
  // 点击样本柱按该样本的展示 PTS 精确定位（整数微秒），不用宽松容差。
  const statePos = await page.evaluate(() => window.voidPlayer.getState().positionUs);
  assert.equal(statePos, clicked.axisUs, `position=${statePos} axis=${clicked.axisUs}`);

  await page.locator('#analysis-canvas').dblclick();
  await waitForAsyncCondition(page, async () => (await window.voidPlayer.tools.find(t => t.name === 'get_uri_state').execute({})).layout.analysisView.view === null, undefined, { timeout: 15000 });

  // 滚轮平移：先框选放大，再滚轮，同一像素下的时间变化，且跟随关闭。
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();
  await waitForAsyncCondition(page, async () => (await window.voidPlayer.tools.find(t => t.name === 'get_uri_state').execute({})).layout.analysisView.view !== null, undefined, { timeout: 15000 });
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.waitForFunction(() => window.__vpAnalysis?.inspection, undefined, { timeout: 15000 });
  const t0 = await page.locator('.analysis-linked-card .analysis-card-track-time:not([data-hit-time=""])').first().textContent();
  // Horizontal wheel pans time even when the chart stack can scroll vertically.
  await page.mouse.wheel(400, 0);
  await page.waitForFunction(prev => document.querySelector('.analysis-linked-card .analysis-card-track-time:not([data-hit-time=""])')?.textContent !== prev, t0, { timeout: 10000 });
  assert.equal(await page.locator('[data-seg="follow"]').count(), 0, 'removed follow control stays absent');
  // Ctrl+滚轮（触摸板捏合）：以 hover 为中心缩放，不报错且悬停可用。
  const beforeWheel = await page.evaluate(() => window.__vpAnalysis.view);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -400);
  await page.keyboard.up('Control');
  await waitForChart(page, beforeWheel);
  assert.match(await page.locator('.analysis-linked-card .analysis-card-track-time:not([data-hit-time=""])').first().textContent(), /\d\d:\d\d\.\d\d\d/);
  await page.locator('#analysis-canvas').dblclick();
  await waitForAsyncCondition(page, async () => (await window.voidPlayer.tools.find(t => t.name === 'get_uri_state')
    .execute({})).layout.analysisView.view === null, undefined, { timeout: 15000 });

  // 帧号查询的占位与结果不得在临界宽度下反复触发表头换行。
  await page.evaluate(() => window.voidPlayer.tools.find(t => t.name === 'seek_review').execute({ptsUs:800000}));
  await page.waitForFunction(() => [...document.querySelectorAll('#analysis-status-items .st-num')].every(button => !button.disabled));
  const headingAppearance = () => page.locator('#pts-A, #pts-B').evaluateAll(buttons => buttons.map(button => {
    const style = getComputedStyle(button); return {color:style.color, background:style.backgroundColor};
  }));
  await page.mouse.move(0, 0); await settleAppearance(page);
  const timeAppearance = await headingAppearance();
  await page.locator('#pts-A').click();
  await page.waitForFunction(() => ['A', 'B'].every(slot => /^PTS#\d+$/.test(document.getElementById(`pts-${slot}`).textContent)
    && document.getElementById(`pts-${slot}`).getAttribute('aria-busy') === 'false'));
  await page.mouse.move(0, 0); await settleAppearance(page);
  assert.deepEqual(await headingAppearance(), timeAppearance, 'PTS mode keeps the same neutral text and background as time mode');
  let wrapWidth = 600, inlineWidth = 1280;
  while (inlineWidth - wrapWidth > 1) {
    const width = Math.floor((wrapWidth + inlineWidth) / 2);
    await page.setViewportSize({width, height:800});
    const wrapped = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.querySelector('#analysis-status').getBoundingClientRect().top
        > document.querySelector('.analysis-tools').getBoundingClientRect().bottom + 2;
    });
    if (wrapped) wrapWidth = width; else inlineWidth = width;
  }
  await page.setViewportSize({width:wrapWidth, height:800});
  // The final resize must settle before measuring playback invariance. The
  // first synchronous sample otherwise includes the previous header row count.
  await settleAppearance(page);
  await page.evaluate(() => {
    window.frameNumberLayouts = [];
    window.frameNumberButtons = [...document.querySelectorAll('#analysis-status-items .st-num')];
    const sample = () => window.frameNumberLayouts.push({
      header:document.querySelector('.analysis-head').getBoundingClientRect().height,
      headings:['A', 'B'].map(slot => { const button = document.getElementById(`pts-${slot}`); return {
        text:button.textContent, width:button.getBoundingClientRect().width, pending:button.getAttribute('aria-busy') === 'true',
      }; }),
      items:[...document.querySelectorAll('#analysis-status-items .st-num')].map((button, i) => ({text:button.textContent, width:button.getBoundingClientRect().width,
        pending:button.getAttribute('aria-busy') === 'true', disabled:button.disabled, retained:button === window.frameNumberButtons[i]})),
    });
    window.frameNumberObserver = new MutationObserver(sample);
    window.frameNumberObserver.observe(document.querySelector('#analysis-status-items'), {childList:true, subtree:true, characterData:true, attributes:true, attributeFilter:['aria-busy']});
    for (const slot of ['A', 'B']) window.frameNumberObserver.observe(document.getElementById(`pts-${slot}`), {childList:true, characterData:true, subtree:true, attributes:true, attributeFilter:['aria-busy']});
    sample();
  });
  // 播放共存：面板打开时播放推进且无错误。
  await page.evaluate(() => window.voidPlayer.play());
  await page.waitForFunction(() => new Set(window.frameNumberLayouts.map(layout => layout.items.map(item => item.text).join('|'))).size > 20, undefined, {timeout:30000});
  await page.evaluate(() => window.voidPlayer.pause());
  const frameNumberLayouts = await page.evaluate(() => {
    window.frameNumberObserver.disconnect();
    return window.frameNumberLayouts;
  });
  await saveDiagnostics(page, 'frame-number-playback-layout', {wrapWidth, inlineWidth, frameNumberLayouts});
  const spread = values => Math.max(...values) - Math.min(...values);
  assert.ok(frameNumberLayouts.some(layout => layout.items.some(item => item.pending)), 'observe ranks while asynchronous lookup is pending');
  assert.ok(frameNumberLayouts.every(layout => layout.items.every(item => /^#\d+$/.test(item.text) && !item.disabled)), 'playback retains confirmed numbers while waiting for ranks');
  assert.ok(frameNumberLayouts.every(layout => layout.items.every(item => item.retained)), 'frame updates retain number buttons and their focus/hover state');
  assert.ok(frameNumberLayouts.some(layout => layout.headings.some(item => item.pending)), 'header ranks are observed while pending');
  assert.ok(frameNumberLayouts.every(layout => layout.headings.every(item => /^PTS#\d+$/.test(item.text))), 'headers retain valid ranks during playback');
  await page.waitForFunction(() => [...document.querySelectorAll('#analysis-status-items .st-num')].every(button => button.getAttribute('aria-busy') === 'false'));
  await page.waitForFunction(() => ['A', 'B'].every(slot => document.getElementById(`pts-${slot}`).getAttribute('aria-busy') === 'false'));
  const pausedNumbers = await page.locator('#analysis-status-items .st-num').allTextContents();
  const pausedRanks = await page.evaluate(async () => {
    const api = window.voidPlayer;
    const query = api.tools.find(t => t.name === 'query_analysis');
    const state = api.tools.find(t => t.name === 'get_review_session').execute({});
    return Promise.all(state.tracks.map(async track => {
      const result = await query.execute({slot:track.slot, startUs:0, endUs:10000000, pixelWidth:2000});
      return '#' + result.samples.filter(sample => sample.effectivePtsUs < track.frame.ptsUs + track.offsetUs).length;
    }));
  });
  assert.deepEqual(pausedNumbers, pausedRanks, 'paused frame numbers converge to the currently presented frames');
  assert.deepEqual(await page.locator('#pts-A, #pts-B').allTextContents(), pausedRanks.map(rank => 'PTS' + rank), 'header ranks match the presented PTS order');
  for (const index of [0, 1]) {
    assert.ok(new Set(frameNumberLayouts.map(layout => layout.headings[index].text)).size > 1, `track ${index} header advances during playback`);
    assert.ok(spread(frameNumberLayouts.map(layout => layout.headings[index].width)) < 1, `track ${index} header width stays stable`);
  }
  await page.locator('#pts-B').click();
  for (const text of await page.locator('#pts-A, #pts-B').allTextContents()) assert.match(text, /^\d\d:\d\d\.\d\d\d$/);
  await page.locator('#pts-A').press('Enter');
  await page.waitForFunction(ranks => ['A', 'B'].every((slot, i) => document.getElementById(`pts-${slot}`).textContent === 'PTS' + ranks[i]), pausedRanks);
  for (const index of [0, 1]) assert.ok(spread(frameNumberLayouts.map(layout => layout.items[index].width)) < 1, `track ${index} frame-number width stays stable during playback`);
  assert.ok(spread(frameNumberLayouts.map(layout => layout.header)) < 1, 'frame-number updates do not change the number of header rows');

  // 窄屏下面板保持单行横滚，不撑出横向滚动条、不挤塌视频。
  await page.setViewportSize({ width: 600, height: 800 });
  for (const id of ['toggle-inspector', 'toggle-sources', 'toggle-subtracks']) {
    if (await page.locator(`#${id}`).getAttribute('aria-expanded') !== 'true') await page.locator(`#${id}`).click();
  }
  await settleAppearance(page);
  const narrow = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth,
    headH: document.querySelector('.analysis-head').getBoundingClientRect().height,
    images: [...document.querySelectorAll('.video-card:not([hidden]) .image-wrap')].map(el => [el.offsetWidth, el.offsetHeight]),
  }));
  assert.equal(narrow.overflow, false);
  assert.ok(narrow.headH < 80, `headH=${narrow.headH}`);
  assert.ok(narrow.images.every(([w, h]) => w > 0 && h > 0));
  await page.setViewportSize({ width: 1280, height: 800 });

  // 移除最后一条轨道 → 面板直接缩起，开关禁用（与子轨道面板同契约）。
  await page.evaluate(async () => {
    const remove = window.voidPlayer.tools.find(t => t.name === 'remove_review_track');
    await remove.execute({ slot: 'A' });
    await remove.execute({ slot: 'B' });
  });
  await page.waitForFunction(() => document.getElementById('analysis-panel').hidden, undefined, { timeout: 15000 });
  assert.equal(await page.locator('#toggle-analysis').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#toggle-analysis').isDisabled(), true);

  // 分享工作区包含分析面板状态：导出 → 改动 → 导入 → 还原。
  await page.evaluate(async ids => {
    const tools = window.voidPlayer.tools;
    const load = tools.find(t => t.name === 'load_library_item');
    await load.execute({ id: ids['ci_h264_smoke.mp4'], slot: 'A' });
    await load.execute({ id: ids['h264_9s_1920x1080.mp4'], slot: 'B' });
  }, ids);
  await page.waitForFunction(() => !document.getElementById('toggle-analysis').disabled, undefined, { timeout: 30000 });
  await page.waitForFunction(() => ['A', 'B'].every(slot => /^PTS#\d+$/.test(document.getElementById(`pts-${slot}`).textContent)), undefined, { timeout: 15000 });
  await page.locator('#toggle-analysis').click();
  await page.waitForFunction(() => !document.getElementById('analysis-panel').hidden);
  await page.waitForFunction(() => {
    const r1 = document.getElementById('analysis-canvas').getBoundingClientRect();
    return r1.y > 0 && r1.height > 0;
  }, undefined, { timeout: 15000 });
  // 先悬停一次让检查快照（含 glyph）发布，再框选。
  const box2 = await page.locator('#analysis-canvas').boundingBox();
  await page.mouse.move(box2.x + box2.width * 0.4, box2.y + box2.height * 0.5);
  await page.waitForFunction(() => window.__vpAnalysis?.glyphs?.length > 0, undefined, { timeout: 60000 });
  // 框选定一个区间并关掉帧大小行，形成非默认快照。
  await page.mouse.move(box2.x + box2.width * 0.3, box2.y + box2.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box2.x + box2.width * 0.55, box2.y + box2.height * 0.5, { steps: 8 });
  await page.mouse.up();
  await waitForAsyncCondition(page, async () => (await window.voidPlayer.tools.find(t => t.name === 'get_uri_state').execute({})).layout.analysisView.view !== null, undefined, { timeout: 15000 });
  await toggleSize(page);
  const exported = await page.evaluate(async () => {
    const t = window.voidPlayer.tools.find(t => t.name === 'get_uri_state');
    return await t.execute({});
  });
  assert.ok(exported.layout.analysisView, '导出应含分析面板状态');
  assert.ok(exported.layout.analysisView.view, '应记录放大的区间');
  assert.equal(exported.layout.analysisView.showSize, false);
  const savedView = exported.layout.analysisView.view;
  // Old workspaces may have a separate number order; the chart axis now wins.
  exported.layout.analysisView.numAxis = 'dts';
  // 改动面板后再导入：视图与开关状态应还原。
  await page.locator('#analysis-canvas').dblclick();
  await toggleSize(page);
  await page.evaluate(async (doc) => {
    await window.voidPlayer.tools.find(t => t.name === 'apply_uri_state').execute({ state: doc });
  }, exported);
  await page.waitForFunction(() => !document.getElementById('analysis-panel').hidden, undefined, { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('analysis-canvas').hidden, undefined, { timeout: 60000 }).catch(async () => {
    console.error('DIAG', JSON.stringify(await page.evaluate(async () => {
      const q = window.voidPlayer.tools.find(t => t.name === 'query_analysis');
      let probe = null;
      try {
        const r = await q.execute({ slot: 'A', startUs: 2739047, endUs: 5332229, axis: 'pts', pixelWidth: 100, bitrateWindowUs: 1000000 });
        probe = { sourceVersion: r.sourceVersion ?? null, keys: Object.keys(r).slice(0, 8) };
      } catch (e) { probe = { error: String(e) }; }
      return {
        queries: document.getElementById('analysis-canvas').dataset.analysisQueries ?? null,
        live: document.querySelector('#analysis-panel output')?.textContent ?? null,
        vp: window.__vpAnalysis ? { glyphs: window.__vpAnalysis.glyphs?.length ?? null } : null,
        tracks: window.voidPlayer.getState().tracks.map(t => ({ slot: t.slot, id: t.id, gen: t.sourceGen })),
        probe,
      };
    })));
    console.error('DIAG_ERRORS', JSON.stringify(errors));
    throw new Error('分析画布在导入后 60s 内未显示');
  });
  const box3 = await page.locator('#analysis-canvas').boundingBox();
  await page.mouse.move(box3.x + box3.width * 0.4, box3.y + box3.height * 0.5);
  await page.waitForFunction(() => window.__vpAnalysis?.inspection, undefined, { timeout: 60000 });
  const restoredView = await page.evaluate(() => window.__vpAnalysis.view);
  assert.deepEqual(restoredView, savedView, '导入后分析视图区间应还原');
  assert.equal(await page.locator('#analysis-diagrams [data-value="size"]').getAttribute('aria-pressed'), 'false', '导入后帧大小开关应还原');
  assert.match(await page.locator('#analysis-status').getAttribute('aria-label'), /PTS序/);
  assert.equal(await page.locator('#analysis-axis [data-axis="pts"]').getAttribute('aria-pressed'), 'true');

  // Library revision conflicts are an explicit restart protocol, not an
  // application error. Accept only a real conflict followed by a fresh first
  // page in the same scope, rather than ignoring HTTP console failures.
  const checkedConflicts=new Set();
  for(const location of revisionConflicts){
    const response=browseResponses.find(response=>!checkedConflicts.has(response)
      &&response.url===location&&response.status===409);
    assert.ok(response,'revision console notice must have a matching HTTP conflict');
    checkedConflicts.add(response);
    assert.equal(response.response.request().method(),'GET');
    assert.match(response.response.headers()['content-type'],/application\/json/);
    const stale=new URL(location),index=browseResponses.indexOf(response);
    const fresh=response=>{
      const url=new URL(response.url);
      return response.status===200&&!url.searchParams.has('revision')&&url.searchParams.get('offset')==='0'
        &&['root','directory','search','recursive','limit'].every(key=>url.searchParams.get(key)===stale.searchParams.get(key));
    };
    let recovery=browseResponses.slice(index+1).find(fresh);
    if(!recovery){
      const received=await page.waitForResponse(response=>fresh({url:response.url(),status:response.status()}),{timeout:10000});
      recovery=browseResponses.find(entry=>entry.response===received);
    }
    const recovered=await recovery.body;
    assert.ok(recovered.value,JSON.stringify(recovered));
    assert.ok(recovered.value.revision>Number(stale.searchParams.get('revision')),'library conflict must recover with a newer first page');
    console.log('LIBRARY_REVISION_RECOVERY_EVIDENCE',JSON.stringify({conflict:location,recovery:recovery.url,revision:recovered.value.revision}));
  }
  assert.deepEqual(errors, []);
  // 成功截图写入固定诊断目录（CI 按目录上传），同时校验落盘存在。
  await page.screenshot({ path: join(reportDir, 'analysis-panel.png') });
  const successState = await page.evaluate(() => ({
    view: window.__vpAnalysis?.view ?? null,
    inspection: window.__vpAnalysis?.inspection ?? null,
    glyphs: window.__vpAnalysis?.glyphs?.length ?? null,
  }));
  await writeFile(
    join(reportDir, 'analysis-panel.json'),
    JSON.stringify({ engine: engineName, time: new Date().toISOString(), state: successState, errors, decoderNotices }, null, 2),
  );
  await browser.close(); browser = undefined;
  console.log('PASS analysis panel: capabilities, merged layout, read-only hover, click seek, zoom, playback coexistence');
} catch (error) {
  failure = error;
  // 失败保留现场：截图 + 检查状态/视图/错误 + 原始异常信息；诊断失败不掩盖原错。
  await saveDiagnostics(page, 'failure', {
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  throw failure;
} finally {
  await browser?.close().catch(() => {}); server?.close();
  // 只删临时输入，诊断目录保留供 CI 上传与本地排查。
  await rm(temp, { recursive: true, force: true }).catch(() => {});
}
