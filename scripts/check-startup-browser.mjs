import { browserArtifact } from './testing/browser-fixture.mjs';
import { verifyOfflinePlayer } from './testing/browser/ui/offline-player.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium, webkit } from './testing/browser-engines.mjs';
import { loadConfig } from '../server/config.ts';
import { startService } from '../server/runtime.ts';

const engines = new Map([['webkit', webkit], ['chromium', chromium]]);
const selected = process.argv.slice(2);
if (selected.some(name => !engines.has(name))) throw new Error('Usage: check-startup-browser.mjs [webkit] [chromium]');

const temp = await mkdtemp(join(tmpdir(), 'vp-startup-'));
let service, web, browser;
try {
  await mkdir(join(temp, 'media'));
  const config = await loadConfig(['--folder', join(temp, 'media'), '--data-dir', temp], 'production');
  config.port = 0; config.logsDir = null;
  service = await startService(config);
  web = await createServer({
    cacheDir: join(temp, 'vite-cache'), logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, watch: null, proxy: { '/api': { target: `http://127.0.0.1:${service.server.address().port}`, changeOrigin: false } } },
  });
  await web.listen();
  const base = `http://127.0.0.1:${web.httpServer.address().port}`;
  const builtBase = `http://127.0.0.1:${service.server.address().port}`;
  for (const [name, engine] of engines) {
    if (selected.length && !selected.includes(name)) continue;
    browser = await engine.launch({ headless: true });
    for (const theme of ['dark', 'light']) {
      const page = await browser.newPage({locale:'zh-CN',  colorScheme: theme });
      const errors = []; page.on('pageerror', error => errors.push(error.message));
      const qualityRequests = [], parserRequests = [], panelRequests = [];
      page.on('request', request => {
        const panel = new URL(request.url()).pathname.match(/\/src\/ui\/(settings|drawing-editor|logging\/panel)\.ts$/);
        if (panel) panelRequests.push(panel[1]);
        if (/\/src\/ui\/quality-(?:roi|evidence)\.ts/.test(request.url())) qualityRequests.push(request.url());
        if (/\/node_modules\/mediabunny\/|\/mediabunny\.js(?:\?|$)|\/src\/analysis\/metadata\/native-adapter\.ts/.test(request.url())) parserRequests.push(request.url());
      });
      let healthRequests = 0, releaseHealth;
      const healthGate = new Promise(resolve => { releaseHealth = resolve; });
      await page.route('**/api/health', async route => {
        healthRequests++;
        await healthGate;
        await route.continue();
      });
      await page.addInitScript(() => {
        // A suspended adapter must not block the shell or admit a media source.
        window.releaseStartupGpu = null;
        const gate = new Promise(resolve => { window.releaseStartupGpu = resolve; });
        Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => { await gate; return null; } } });
        window.startupFrames = [];
        function frame() {
          const app = document.getElementById('app');
          if (app?.childElementCount && app.getClientRects().length && getComputedStyle(app).visibility !== 'hidden') {
            window.startupFrames.push({ ready: !!window.voidPlayer, single: !!document.querySelector('.screens.single'), inert: app.inert });
          }
          if (!window.stopStartupFrames) requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
      await page.goto(base);
      await page.waitForFunction(() => !!document.querySelector('#settings-open'));
      assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).backgroundColor), theme === 'dark' ? 'rgb(33, 33, 33)' : 'rgb(245, 245, 247)');
      await page.waitForFunction(() => {
        const app=document.querySelector('#app');
        return !!window.voidPlayer&&!app.hidden&&!app.inert&&!app.hasAttribute('data-initializing');
      });
      assert.notEqual(await page.locator('#app').evaluate(el => getComputedStyle(el).visibility), 'hidden');
      assert.equal(await page.locator('#app').evaluate(el => el.inert), false);
      assert.equal(await page.locator('#startup-fallback').isVisible(), false);
      const zoomWidth = await page.locator('#zoom-select-control').evaluate(el => el.getBoundingClientRect().width);
      const buttonSize = await page.locator('html').evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--button-size')));
      assert.equal(zoomWidth, buttonSize, 'disabled zoom reserves only an icon button');
      await page.waitForFunction(() => window.startupFrames.length > 2);
      await page.evaluate(()=>{window.stopStartupFrames=true;});
      assert.ok((await page.evaluate(() => window.startupFrames)).every(frame => frame.ready && frame.single && !frame.inert));
      assert.deepEqual(errors, []);
      assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean)), false, 'development uses live modules');
      assert.equal(await page.locator('#settings-open').isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks), []);
      await page.evaluate(() => window.releaseStartupGpu());
      releaseHealth();
      await page.locator('#identity-welcome').waitFor();
      assert.equal(qualityRequests.length, 0, 'unused measurement and evidence dialogs do not load at startup');
      assert.deepEqual(panelRequests, [], 'inactive panels stay outside the initial graph');
      assert.equal(parserRequests.length, 0, `media parsing is loaded only when a media source is opened: ${parserRequests.join(', ')}`);
      assert.equal(healthRequests, 1, 'welcome reuses the initial identity confirmation');
      await page.locator('#identity-welcome').evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)); });
      await page.screenshot({ path: browserArtifact(`voidplayer-startup-${name}-${theme}.png`) });
      if (theme === 'dark') {
        await page.locator('#identity-welcome [data-guest]').click();
        await page.locator('#identity-welcome').waitFor({state:'detached'});
        let releaseSettings;
        const settingsGate = new Promise(resolve => { releaseSettings = resolve; });
        await page.route('**/src/ui/settings.ts*', async route => {
          const response = await route.fetch();
          await settingsGate;
          const body = (await response.text()) + '\nrequestAnimationFrame(() => { window.settingsEvaluated = true; });';
          await route.fulfill({ response, body });
        });
        const settingsRequest = page.waitForRequest('**/src/ui/settings.ts*');
        await page.locator('#settings-open').click();
        await settingsRequest;
        assert.equal(await page.locator('#settings-open').getAttribute('aria-busy'), 'true');
        await page.keyboard.press('Escape');
        releaseSettings();
        await page.waitForFunction(() => window.settingsEvaluated);
        assert.equal(await page.locator('#settings').isVisible(), false, 'a cancelled open cannot steal focus after a late import');
        assert.equal(await page.locator('#settings-open').getAttribute('aria-busy'), null);
        await page.locator('#settings-open').click();
        await page.locator('#settings-tab-experimental').click();
        assert.deepEqual(panelRequests, ['settings']);
        await page.locator('#settings-tab-logs').click();
        await page.locator('#log-session').waitFor();
        await page.locator('#settings-tab-experimental').click();
        assert.deepEqual(panelRequests, ['settings', 'logging/panel']);
        // Startup already reported adapter failure. With the API unavailable, an
        // empty session can still save preferences for the next launch.
        await page.evaluate(() => { Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined }); });
        await page.locator('#settings-tab-performance').click();
        await page.locator('[data-color-mode=reference]').click();
        await page.waitForFunction(() => !window.voidPlayer.getState().busy);
        const preference = await page.evaluate(() => ({
          mode: window.voidPlayer.getState().colorMode, saved: localStorage.getItem('voidplayer.color-mode'),
          tracks: window.voidPlayer.getState().tracks.length,
        }));
        assert.deepEqual(preference, { mode: 'reference', saved: 'reference', tracks: 0 });
        const lifecycle = await page.evaluate(() => {
          const api = window.voidPlayer;
          const close = IDBDatabase.prototype.close, closed = [];
          IDBDatabase.prototype.close = function () { closed.push(this.name); return close.call(this); };
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
          const retained = api === window.voidPlayer && !closed.includes('voidplayer-diagnostics');
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
          IDBDatabase.prototype.close = close;
          const space = new KeyboardEvent('keydown', { code: 'Space', key: ' ', cancelable: true, bubbles: true });
          document.dispatchEvent(space);
          return { retained, disposed: !window.voidPlayer, prevented: space.defaultPrevented, closedLog: closed.includes('voidplayer-diagnostics') };
        });
        assert.deepEqual(lifecycle, { retained: true, disposed: true, prevented: false, closedLog: true });
        assert.deepEqual(errors, []);
      }
      await page.close();
    }
    // Static bootstrap dependencies fail before bootstrap's try/catch runs.
    // Also cover the entry itself and main's dynamic import, with a real retry
    // through the browser's own reload (the card states the failure only).
    for (const target of ['**/src/bootstrap.ts*', '**/src/i18n/generated/zh-CN.js*', '**/src/main.ts*', '**/@messageformat_runtime.js*']) {
      const failed = await browser.newPage({locale:'zh-CN'});
      let blocked = 0;
      await failed.route(target, route => { blocked++; return route.fulfill({ status: 504, body: 'Outdated Optimize Dep' }); });
      await failed.goto(base);
      await failed.locator('#startup-fallback').waitFor({state:'visible',timeout:5000});
      // Dynamic imports can begin after the document's load event.
      assert.ok(blocked > 0, `failure injection must reach ${target}`);
      assert.equal(await failed.locator('#app').evaluate(el => el.inert), false);
      assert.equal(await failed.locator('#app').isVisible(), false);
      assert.equal(await failed.locator('#startup-reload').count(), 0, 'the failure card offers no retry button');
      await failed.unroute(target);
      await failed.reload();
      await failed.locator('#settings-open').waitFor({state:'visible'});
      assert.equal(await failed.locator('#startup-fallback').isVisible(), false);
      await failed.close();
    }
    // Built HTML has a hoisted module entry without the development marker.
    const built = await browser.newPage({locale:'zh-CN'});
    const builtErrors = [];
    built.on('pageerror', error => builtErrors.push(error.message));
    await built.route('**/assets/player-*.js', route => route.fulfill({status:504, headers:{'cache-control':'no-store'}, body:'Unavailable module'}));
    await built.goto(builtBase, {waitUntil:'commit'});
    await built.locator('#startup-fallback').waitFor({state:'visible', timeout:5000});
    assert.equal(await built.locator('head meta[name="darkreader-lock"]').count(), 1, 'native palette protection is present before player startup');
    assert.equal(await built.locator('#app').isVisible(), false);
    for (const theme of ['dark', 'light']) {
      await built.emulateMedia({ colorScheme: theme });
      await built.reload({waitUntil:'commit'});
      await built.locator('#startup-fallback').waitFor({state:'visible'});
      assert.equal(await built.locator('html').getAttribute('data-theme'), theme);
      for (const width of [320, 1280]) {
        await built.setViewportSize({width, height:720});
        const card = await built.locator('.startup-card').boundingBox();
        assert.ok(card.x >= 0 && card.x + card.width <= width, 'failure card fits narrow and desktop widths');
        assert.equal(await built.locator('#startup-title').textContent(), '启动未完成');
        assert.equal(await built.locator('#startup-description').textContent(), '页面未能加载');
        assert.equal(await built.locator('#startup-reload').count(), 0, 'the failure card offers no retry button');
        await built.screenshot({path:browserArtifact(`voidplayer-startup-failure-${name}-${theme}-${width}.png`)});
      }
    }
    await built.unroute('**/assets/player-*.js');
    await built.reload({waitUntil:'commit'});
    await built.locator('#settings-open').waitFor({state:'visible'});
    assert.equal(await built.locator('#startup-fallback').isVisible(), false);
    assert.deepEqual(builtErrors, []);
    await built.close();
    const guide = await browser.newPage({locale:'zh-CN'}), guidePlayerRequests = [];
    guide.on('request', request => { if (/\/assets\/main-[^/]+\.js/.test(request.url())) guidePlayerRequests.push(request.url()); });
    await guide.goto(builtBase + '/connection');
    await guide.locator('#connection-unavailable').waitFor({state:'visible'});
    assert.equal(await guide.locator('link[rel=manifest]').count(), 0);
    assert.equal(await guide.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean)), false);
    assert.equal(guidePlayerRequests.length, 0, 'connection guide does not preload the player graph');
    await guide.close();
    // A hanging request has no error event. The deadline exposes the fallback, while
    // a late successful load must be able to replace the fallback with the UI.
    const slow = await browser.newPage({locale:'zh-CN'});
    await slow.clock.install();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await slow.route('**/src/main.ts*', async route => { await gate; await route.continue(); });
    await slow.goto(base, {waitUntil:'commit'});
    await slow.locator('#startup-fallback').waitFor({state:'attached'});
    await slow.clock.fastForward(15001);
    await slow.locator('#startup-fallback').waitFor({state:'visible'});
    assert.equal(await slow.locator('#app').isVisible(), false);
    release();
    await slow.clock.resume();
    await slow.locator('#settings-open').waitFor({state:'visible'});
    assert.equal(await slow.locator('#startup-fallback').isVisible(), false);
    // Successful startup disarms the deadline and ignores unrelated script errors.
    await slow.evaluate(() => {
      const script = document.createElement('script');
      document.body.append(script); script.dispatchEvent(new Event('error'));
    });
    await slow.clock.fastForward(20000);
    assert.equal(await slow.locator('#startup-fallback').isVisible(), false);
    await slow.close();
    await verifyOfflinePlayer(browser, engine, config.staticDir);
    await browser.close(); browser = undefined;
    console.log(`PASS ${name}: early theme, GPU admission, complete first interactive UI frame, development/built entry/static/dynamic module failures, optimized dependency 504, fallback without retry, timeout/late recovery and disarmed guard`);
  }
} finally {
  await browser?.close(); await web?.close(); await service?.close();
  await rm(temp, { recursive: true, force: true });
}
