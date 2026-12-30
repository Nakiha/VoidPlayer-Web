// UI regressions against a fresh build, with an isolated local server and browser.
// Usage: npm run test:browser -- [webkit|chromium]
import assert from 'node:assert/strict';
import { firstFrameReady, settleAppearance } from './testing/browser-contracts.mjs';
import { mkdtemp, mkdir, copyFile, utimes, rm, access, realpath, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit } from './testing/browser-engines.mjs';
import { createMediaServer } from '../server/app.ts';
import { MediaLibraryIndex } from '../server/library.ts';
import { sourceKey } from '../shared/media/io/source-identity.ts';
import { checkScrollBoundary } from './testing/scroll-boundary.mjs';
import { build as buildFixture } from 'vite';
import { withinBrowserPhase, recordBrowserEvidence, saveBrowserFailure } from './browser-failure-evidence.mjs';

const root = path.resolve(import.meta.dirname, '..');
const browserName = process.argv[2] ?? 'webkit';
assert.ok(['webkit', 'chromium'].includes(browserName), 'Expected webkit or chromium');
const fixtures = path.join(root, 'fixtures/video');
const screenshots = path.join(root, 'artifacts', 'source-activity');
await mkdir(screenshots, { recursive: true });
await access(path.join(root, 'dist/index.html'));
const temporary = await mkdtemp(path.join(tmpdir(), 'voidplayer-browser-'));
let browser, server, library;
try {
  // Different library roots, identical names, bytes and modification times.
  const roots = ['camera-a', 'camera-b'].map(name => path.join(temporary, name));
  for (const folder of roots) {
    await mkdir(folder);
    const file = path.join(folder, 'same.mp4');
    await copyFile(path.join(fixtures, 'ci_h264_smoke.mp4'), file);
    await utimes(file, 1000, 1000);
  }
  const nested = path.join(roots[0], 'review', 'shots');
  await mkdir(nested, { recursive: true });
  await copyFile(path.join(fixtures, 'ci_h264_smoke.mp4'), path.join(nested, 'path-tooltip.mp4'));
  library = new MediaLibraryIndex([fixtures, ...roots]);
  const listing = await library.list(true);
  server = createMediaServer({ roots: library.roots, library, staticDir: path.join(root, 'dist'), onLog() {} });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await (browserName === 'webkit' ? webkit : chromium).launch({ headless: true,...(browserName==='chromium'&&process.env.CHROME_EXECUTABLE_PATH?{executablePath:process.env.CHROME_EXECUTABLE_PATH}:{}) });

  let completedChecks = 0;
  async function check(name, run, {checkTimeoutMs = 60000, ...options} = {}) {
    const filter = process.argv.find(arg => arg.startsWith('--filter='))?.slice(9);
    if (filter && !name.includes(filter)) return;
    const page = await browser.newPage({locale:'zh-CN',  viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', ...options });
    // These geometry cases exercise detailed rows; the compact default is covered separately.
    await page.addInitScript(() => { if (localStorage.getItem('voidplayer.library-compact') == null) localStorage.setItem('voidplayer.library-compact', 'false'); });
    page.setDefaultTimeout(15000);
    const errors = [];
    const evidence = recordBrowserEvidence(page), checkpoints = [], started = Date.now();
    const checkpoint = (phase, details) => {
      checkpoints.push({phase, details, elapsedMs:Date.now()-started});
      if (process.env.VOIDPLAYER_UI_TRACE) console.log(`STEP ${name}: ${phase}`, JSON.stringify(details ?? {}));
    };
    // ResizeObserver errors are failures too; never mask the regression being tested.
    page.on('pageerror', error => errors.push(error.message));
    try {
      console.log(`RUN ${name}`);
      await withinBrowserPhase(async () => {
        await page.goto(base);
        await page.waitForFunction(() => window.voidPlayer);
        await run(page, checkpoint);
        await settle(page);
        assert.deepEqual(errors, [], `${name}: unexpected browser errors`);
      }, checkTimeoutMs, {engine:browserName,caseName:name,phase:'UI check'});
      completedChecks++; console.log(`PASS ${name}`);
    } catch (error) {
      await saveBrowserFailure({page, directory:path.join(root,'.run/browser-fixtures',`ui-${browserName}`),
        name:name.replace(/[^a-z0-9]+/gi,'-'), context:{engine:browserName,caseName:name,phase:checkpoints.at(-1)?.phase ?? 'UI check'}, error,evidence,extra:{checkpoints}});
      throw error;
    } finally { await page.close(); }
  }
  async function settle(page) {
    await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }));
  }
  async function releasePress(page, control) {
    // Release in place without invoking the control. Dragging a held anchor
    // outside starts native link drag-and-drop and can leave WebKit suspended.
    await control.evaluate(el => el.addEventListener('click', event => {
      event.preventDefault(); event.stopImmediatePropagation();
    }, {once:true,capture:true}));
    await page.mouse.up(); await page.mouse.move(0, 0);
  }
  async function panels(page, open) {
    for (const panel of ['inspector', 'sources', 'subtracks']) {
      const button = page.locator(`#toggle-${panel}`);
      if (await button.getAttribute('aria-expanded') !== String(open)) await button.click();
    }
  }

  async function browseLibrary(page, rootId = '', directory = '') {
    await page.locator('#library-location').fill(rootId ? `library:${rootId}${directory ? '/' + directory : ''}` : 'library:/');
    await page.locator('#library-location').press('Enter');
    await page.waitForFunction(() => document.querySelector('#source-list')?.getAttribute('aria-busy') === 'false');
  }

  await check('empty recent list and current identity', async page => {
    const empty = page.locator('#start-library-list .start-library-empty');
    await empty.waitFor();
    assert.equal(await empty.locator('svg').count(), 1);
    assert.match(await empty.textContent(), /还没有最近打开的视频/);
    const list = await page.locator('#start-library-list').boundingBox();
    const hint = await empty.boundingBox();
    assert.ok(Math.abs(hint.x + hint.width / 2 - (list.x + list.width / 2)) < 2);
    assert.ok(Math.abs(hint.y + hint.height / 2 - (list.y + list.height / 2)) < 2);
    await page.waitForFunction(() => document.querySelector('#start-identity')?.textContent?.startsWith('当前身份 · '));
    assert.equal(await page.locator('#start-identity').evaluate(el => {
      const value = el.querySelector('.start-identity-name');
      return !!value && getComputedStyle(value).color !== getComputedStyle(el).color;
    }), true, 'only the identity value uses the accent color');
    assert.equal(await page.locator('.start-version, #start-version-about').count(), 0, 'start screen has no permanent version footer');
    const bottom = await page.locator('.start-library-viewport').evaluate(el => ({ list: el.getBoundingClientRect().bottom, parent: document.getElementById('empty-A').getBoundingClientRect().bottom }));
    assert.ok(Math.abs(bottom.list - bottom.parent) < 1, 'recent list reaches the bottom without reserved padding');
    const brand = page.locator('#brand-about');
    await brand.hover();
    assert.equal(await brand.evaluate(el => getComputedStyle(el).color),
      await page.locator('#start-identity .start-identity-name').evaluate(el => getComputedStyle(el).color),
      'hovered brand uses the theme color');
    await brand.click();
    await page.locator('#settings-pane-about').waitFor();
    await page.locator('#settings-close').click();
    await page.waitForFunction(() => !document.getElementById('settings')?.open && document.activeElement === document.getElementById('brand-about'));
    assert.equal(await brand.evaluate(el => document.activeElement === el), true, 'closing About restores focus to the brand');
  });

  await check('start header and identity confirmation stay on one row at narrow widths', async page => {
    for (const width of [1280, 581, 390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const header = await page.locator('.start-header').boundingBox();
      const title = await page.locator('.start-header > h3').boundingBox();
      const identity = await page.locator('#start-identity').boundingBox();
      const library = await page.locator('#start-library-more').boundingBox();
      assert.ok(Math.abs(title.y + title.height / 2 - (library.y + library.height / 2)) < 1);
      assert.ok(Math.abs(identity.y + identity.height / 2 - (library.y + library.height / 2)) < 1);
      assert.ok(library.x + library.width <= header.x + header.width + 1);
      const prefix = await page.locator('.start-identity-prefix').isVisible();
      assert.equal(prefix, (await page.locator('#start-panel').boundingBox()).width > 420, 'prefix responds to the width available to the recent panel');
      await page.locator('#start-identity').click();
      await page.locator('#identity-save').waitFor();
      const combo = await page.locator('.identity-combo').boundingBox();
      const save = await page.locator('#identity-save').boundingBox();
      assert.ok(save.x >= combo.x + combo.width, 'confirmation stays to the right of the username field');
      assert.ok(Math.abs(save.y + save.height / 2 - (combo.y + combo.height / 2)) < 1);
      await page.locator('#settings-close').click();
      await page.waitForFunction(() => !document.querySelector('#settings').open);
    }
    await page.setViewportSize({ width: 581, height: 664 });
    await page.locator('#toggle-sources').click();
    const identity = await page.locator('#start-identity').boundingBox();
    const library = await page.locator('#start-library-more').boundingBox();
    assert.ok(Math.abs(identity.y + identity.height / 2 - (library.y + library.height / 2)) < 1);
    assert.equal(await page.locator('.start-identity-prefix').isVisible(), false);
    assert.equal(await page.locator('#start-library-more > span').isVisible(), true, '581px with sources retains the library action label');
    await page.screenshot({ path: path.join(screenshots, 'start-header-narrow.png') });
  });

  await check('non-video inputs explain the item and preserve the current review', async page => {
    await page.locator('#file-A').setInputFiles(path.join(fixtures,'ci_h264_smoke.mp4'));
    await page.waitForFunction(firstFrameReady);
    const before = await page.evaluate(() => {
      const {tracks, positionUs, mediaLoad} = window.voidPlayer.getState();
      return {id:tracks[0].id, positionUs, mediaLoad};
    });
    for (const [name, mime, reason] of [
      ['installer.dmg','','磁盘映像'], ['screenshot.png','image/png','图片'], ['photo.heic','','图片'], ['sound.flac','audio/flac','音频文件'],
      ['notes.txt','text/plain','作为视频打开'], ['legacy.wmv','video/x-ms-wmv','作为视频打开'], ['settings.json','application/json','作为视频打开'],
    ]) {
      if (name.endsWith('.json')) {
        await page.evaluate(name => {
          const transfer = new DataTransfer(); transfer.items.add(new File(['{invalid'],name));
          document.body.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
        },name);
      } else await page.locator('#file-A').setInputFiles({name,mimeType:mime,buffer:Buffer.from('not a video')});
      await page.locator('.toast-message').filter({hasText:name}).filter({hasText:reason}).waitFor();
    }
    for (const [name,reason] of [['Sample.app','应用程序'],['games','文件夹']]) {
      await page.evaluate(name => {
        const event = new Event('drop',{bubbles:true,cancelable:true});
        const entry = {isDirectory:true,name};
        Object.defineProperty(event,'dataTransfer',{value:{types:['Files'],files:[],items:[{kind:'file',webkitGetAsEntry:()=>entry}]}});
        document.body.dispatchEvent(event);
      },name);
      await page.locator('.toast-message').filter({hasText:name}).filter({hasText:reason}).waitFor();
    }
    await page.locator('#source-files').setInputFiles({name:'source.png',mimeType:'image/png',buffer:Buffer.from('image')});
    await page.locator('.toast-message').filter({hasText:'source.png'}).waitFor();
    const after = await page.evaluate(() => {
      const {tracks, positionUs, mediaLoad} = window.voidPlayer.getState();
      return {id:tracks[0].id, positionUs, mediaLoad, count:tracks.length};
    });
    assert.deepEqual(after,{...before,count:1},'rejected inputs never start or supersede a media load');
    assert.equal(await page.locator('.toast-warning, .frame-loading').count(),0);
  });

  await check('file drop feedback uses a centered theme bubble with borderless thirty-percent fill', async page => {
    const entry = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    const call = (name, args) => page.evaluate(({ name, args }) => window.voidPlayer.tools.find(tool => tool.name === name).execute(args), { name, args });
    await call('load_library_item', { id: entry.id, slot: 'A' });
    const heading = '.video-card.view-first .card-heading';
    const drag = (selector, type = 'dragover', count = 1, text = false) => page.evaluate(({ selector, type, count, text }) => {
      const target = document.querySelector(selector), box = target.getBoundingClientRect(), data = new DataTransfer();
      if (text) data.setData('text/plain', 'native text drag');
      else for (let i = 0; i < count; i++) data.items.add(new File(['preview'], `video-${i}.mp4`, { type: 'video/mp4' }));
      target.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }));
    }, { selector, type, count, text });
    const overlay = page.locator('#file-drop-feedback');
    await page.setViewportSize({ width: 1056, height: 786 });
    await page.evaluate(() => window.voidPlayer.setViewport({ zoom: 6.18 }));
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme }); await drag(heading);
      await overlay.waitFor({ state: 'visible' }); await settle(page);
      assert.equal(await overlay.locator('.file-drop-bubble').innerText(), '松开以添加视频');
      assert.equal(await overlay.locator('.file-drop-panel').count(), 0);
      const paint = await overlay.evaluate(el => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const alpha = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return ctx.getImageData(0, 0, 1, 1).data[3]; };
        const bubble = getComputedStyle(el.querySelector('.file-drop-bubble'));
        const reference = document.createElement('span'); reference.style.color = 'var(--accent)'; reference.style.background = 'var(--glass-control-selected-hover)'; el.append(reference);
        const expected = getComputedStyle(reference), matchesTheme = bubble.color === expected.color && getComputedStyle(el.querySelector('.file-drop-bubble'), '::before').backgroundColor === expected.backgroundColor;
        reference.remove();
        return { fillAlpha: alpha(getComputedStyle(el).backgroundColor), bubbleAlpha: alpha(bubble.backgroundColor), bubbleBorder: parseFloat(bubble.borderTopWidth),
          matchesTheme, outline: getComputedStyle(el, '::after').borderTopStyle, shadow: getComputedStyle(el).boxShadow };
      });
      assert.ok(Math.abs(paint.fillAlpha - 255 * .3) <= 1, 'the target fill has thirty-percent opacity');
      assert.equal(paint.bubbleAlpha, 255, 'button chrome prevents bright video from washing out the theme text'); assert.equal(paint.bubbleBorder, 0);
      assert.equal(paint.matchesTheme, true, 'bubble text and fill match the Add local video button highlight');
      assert.equal(await overlay.locator('.file-drop-bubble .icon[data-icon=filePlus]').count(), 1);
      assert.equal(paint.outline, 'none'); assert.equal(paint.shadow, 'none', 'there is no outline or solid frame');
      assert.equal(await page.evaluate(() => {
        const overlay = document.getElementById('file-drop-feedback'), header = document.querySelector('.view-first .card-heading').getBoundingClientRect();
        overlay.style.pointerEvents = 'auto';
        try { return document.elementFromPoint(header.left + header.width / 2, header.top + header.height / 2) === overlay; }
        finally { overlay.style.removeProperty('pointer-events'); }
      }), true, 'the feedback paints above the track heading');
      assert.equal(await overlay.evaluate(el => getComputedStyle(el).pointerEvents), 'none', 'feedback never intercepts drop targeting');
      const bubble = await overlay.locator('.file-drop-bubble').boundingBox(), surface = await page.locator('.viewport-surface').boundingBox();
      const fill = await overlay.boundingBox();
      for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(fill[key] - surface[key]) <= 1, 'fill covers the entire viewport without an inset');
      assert.ok(Math.abs(bubble.x + bubble.width / 2 - surface.x - surface.width / 2) <= 1
        && Math.abs(bubble.y + bubble.height / 2 - surface.y - surface.height / 2) <= 1, 'the theme bubble stays centered independently of video zoom');
      await page.screenshot({ path: path.join(screenshots, `file-drop-${theme}-${browserName}.png`) });
      await overlay.locator('.file-drop-bubble').screenshot({ path: path.join(screenshots, `file-drop-bubble-${theme}-${browserName}.png`) });
    }
    await drag(heading, 'dragover', 8); await overlay.waitFor({ state: 'hidden' });
    await drag(heading, 'dragover', 7); await overlay.waitFor({ state: 'visible' }); await settle(page);
    assert.equal(await overlay.locator('.file-drop-bubble').count(), 1, 'multiple files share the same simple bubble');
    await page.setViewportSize({ width: 360, height: 640 }); await settle(page);
    const bubble = await overlay.locator('.file-drop-bubble').boundingBox();
    assert.ok(bubble.x >= 0 && bubble.x + bubble.width <= 360 && bubble.y >= 0 && bubble.y + bubble.height <= 640, 'the bubble fits on a narrow screen');
    await page.screenshot({ path: path.join(screenshots, `file-drop-multiple-${browserName}.png`) });
    await page.keyboard.press('Escape'); await overlay.waitFor({ state: 'hidden' });
    await drag(heading, 'dragover', 1, true); assert.equal(await overlay.isVisible(), false, 'text dragging stays native');
    await drag('#open'); await settle(page);
    assert.equal(await overlay.isVisible(), true, 'a hidden new track still has visible feedback');
    await drag('#open', 'dragend'); await overlay.waitFor({ state: 'hidden' });
    await call('load_library_item', { id: listing.entries.find(item => item.name === 'h264_9s_1920x1080.mp4').id, slot: 'B' });
    await page.setViewportSize({ width: 1056, height: 786 });
    await page.evaluate(() => window.voidPlayer.setViewport({ mode: 'split', splitPos: .37 }));
    await drag(heading); await settle(page);
    assert.equal(await overlay.evaluate(el => !el.closest('.video-card') && getComputedStyle(el).clipPath === 'none'), true, 'the bubble and target remain outside split clips');
    await page.screenshot({ path: path.join(screenshots, `file-drop-split-${browserName}.png`) });
    await page.evaluate(() => window.dispatchEvent(new Event('blur'))); await overlay.waitFor({ state: 'hidden' });
    const bytes = [...await readFile(path.join(fixtures, 'ci_h264_smoke.mp4'))];
    const existing = await page.evaluate(() => window.voidPlayer.getState().tracks.map(({ slot, id, sourceGen, offsetUs }) => ({ slot, id, sourceGen, offsetUs })));
    await drag(heading);
    await page.evaluate(({ bytes, heading }) => {
      const data = new DataTransfer(); data.items.add(new File([new Uint8Array(bytes)], 'dropped-video.mp4', { type: 'video/mp4' }));
      document.querySelector(heading).dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    }, { bytes, heading });
    await overlay.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !window.voidPlayer.getState().busy && !!window.voidPlayer.getState().tracks.find(track => track.slot === 'C')?.frame);
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 3, 'actual drop fills the next slot and preserves existing tracks');
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.filter(track => track.slot !== 'C')
      .map(({ slot, id, sourceGen, offsetUs }) => ({ slot, id, sourceGen, offsetUs }))), existing, 'dropping on an occupied heading keeps both library sources intact');
    await drag(heading, 'drop', 6);
    await page.locator('.toast-message').filter({ hasText: '当前有 5 条空轨道，无法添加 6 个视频' }).waitFor();
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 3, 'an oversized batch imports no files');
  }, { deviceScaleFactor: 2 });

  await check('keyboard focus uses a theme fill while path menus preserve pointer focus', async page => {
    await page.locator('#toggle-sources').click();
    const tabKey = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
    const target = page.locator('#library-pathbar .library-path-item').first();
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.locator('#library-location').click(); await page.keyboard.press(tabKey); await target.focus();
      assert.equal(await target.evaluate(el => document.activeElement === el && el.matches(':focus-visible')), true);
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-keyboard-navigation'));
      assert.equal(await page.locator('html').getAttribute('data-keyboard-navigation'), '');
      await target.press('Shift+F10'); await page.locator('#library-path-menu').waitFor({state:'visible'});
      assert.equal(await page.locator('#library-path-menu button:focus').evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      await page.keyboard.press('Escape'); assert.equal(await target.evaluate(el => document.activeElement === el), true);
      await target.click(); assert.equal(await page.locator('html').getAttribute('data-keyboard-navigation'), null);
      assert.equal(await page.locator('#library-navigation').evaluate(el => getComputedStyle(el).outlineStyle), 'none');
    }
    const nested = listing.entries.find(entry => entry.name === 'review/shots/path-tooltip.mp4');
    await browseLibrary(page, nested.rootId, 'review/shots');
    const pathbar = page.locator('#library-pathbar');
    await pathbar.evaluate(el => { el.style.maxWidth = '160px'; el.scrollLeft = 0; });
    assert.ok(await pathbar.evaluate(el => el.scrollWidth > el.clientWidth));
    const pathBox = await pathbar.boundingBox();
    await page.mouse.move(pathBox.x + pathBox.width / 2, pathBox.y + pathBox.height / 2);
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => document.querySelector('#library-pathbar').scrollLeft > 0);
    await pathbar.evaluate(el => { el.scrollLeft = 0; });
    await page.mouse.wheel(80, 0);
    await page.waitForFunction(() => document.querySelector('#library-pathbar').scrollLeft > 0);
    const preserved = await pathbar.evaluate(el => {
      el.scrollLeft = 0;
      const event = new WheelEvent('wheel', {deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true});
      el.dispatchEvent(event);
      return {prevented: event.defaultPrevented, scroll: el.scrollLeft};
    });
    assert.deepEqual(preserved, {prevented: false, scroll: 0}, 'Ctrl wheel retains browser zoom');
  });

  await check('press feedback respects links, tabs and close colors; one field searches the current folder', async page => {
    const insetButtons = await page.locator('button.icon-button').evaluateAll(buttons => buttons.filter(el => getComputedStyle(el).backgroundClip !== 'border-box').map(el => el.id || el.getAttribute('aria-label')));
    assert.deepEqual(insetButtons, [], 'all icon buttons paint their full background by default');
    const style = selector => page.locator(selector).evaluate(el => {
      const s = getComputedStyle(el);
      return { background: s.backgroundColor, color: s.color, transition: s.transitionDuration };
    });
    const press = async selector => {
      await page.locator(selector).hover(); await page.locator(selector).evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
      const hover = await style(selector);
      await page.mouse.down(); await page.locator(selector).evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
      const held = await style(selector);
      await releasePress(page, page.locator(selector));
      return { hover, held };
    };
    const idle = await style('#server-status');
    const status = await press('#server-status');
    assert.notEqual(status.hover.background, idle.background);
    assert.notEqual(status.held.background, status.hover.background);
    assert.equal(status.held.transition, '0.24s, 0.24s');
    await page.locator('#settings-open').click();
    const tab = await press('#settings-tab-performance');
    assert.equal(tab.held.transition, '0s');
    assert.deepEqual(tab.held, tab.hover, 'holding a tab does not add a press fill');
    const close = await press('#settings-close');
    assert.equal(close.held.color, close.hover.color, 'close keeps its danger color');
    assert.notEqual(close.held.background, close.hover.background);
    await page.locator('#settings-close').click();
    await page.waitForFunction(() => !document.querySelector('#settings').open);
    await page.locator('#toggle-sources').click();
    await settleAppearance(page);
    for (const theme of ['dark', 'light']) {
      await page.emulateMedia({colorScheme:theme});
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      for (const selector of ['#library-mounts > summary', '#library-recents > summary']) {
        const feedback = await press(selector);
        assert.notEqual(feedback.held.background, feedback.hover.background, `${theme}: summary press differs from hover`);
        assert.equal(feedback.held.transition, '0s', 'library group feedback reacts immediately');
      }
    }
    const materials = await page.locator('#source-tools').evaluate(tools =>
      ['.library-history', '.library-navigation', '#library-compact'].map(selector => {
        const s = getComputedStyle(tools.querySelector(selector));
        return { background: s.backgroundColor, filter: s.backdropFilter || s.webkitBackdropFilter };
      }));
    assert.ok(materials.every(material => material.background === materials[0].background && material.filter === 'none'), 'navigation controls share a light fill without a second blur layer');
    assert.equal(await page.locator('.crumbs-back').evaluate(el => getComputedStyle(el).opacity), '1', 'disabled back keeps the glass surface visible');
    assert.equal(await page.locator('.library-history button:disabled .icon').evaluateAll(icons => icons.every(icon => Number(getComputedStyle(icon).opacity) < Number(getComputedStyle(document.documentElement).getPropertyValue('--disabled-opacity')))), true, 'disabled navigation arrows are dimmer than ordinary disabled controls');
    for (const selector of ['.crumbs-back']) {
      assert.deepEqual(await page.locator(selector).evaluate(el => {
        const s = getComputedStyle(el);
        return { clip: s.backgroundClip, padding: s.padding };
      }), { clip: 'border-box', padding: '0px' }, `${selector} paints its entire surface, including nested navigation controls`);
    }
    assert.equal(await page.locator('#source-tools').evaluate(el => getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter), 'blur(6px)', 'the full toolbar retains its glass backplate');
    assert.notEqual(await page.locator('#source-tools').evaluate(el => getComputedStyle(el).backgroundColor), materials[0].background, 'the continuous glass backplate and light button fills remain distinct');
    const management = page.locator('#library-manage');
    await page.mouse.move(0,0);
    await page.locator('#library-location').evaluate(el => el.blur());
    await page.locator('#library-navigation').evaluate(el => {for(const animation of el.getAnimations())animation.finish();});
    const restingAddress=await page.locator('#library-navigation').evaluate(el => getComputedStyle(el).backgroundColor);
    await management.hover();
    await page.locator('#control-tooltip').filter({hasText:'在新标签页打开媒体库管理'}).waitFor();
    await page.locator('#library-navigation').evaluate(el => {for(const animation of el.getAnimations())animation.finish();});
    assert.equal(await page.locator('#library-navigation').evaluate(el => getComputedStyle(el).backgroundColor),restingAddress,'management hover leaves the address field at rest');
    const managementFeedback=await press('#library-manage');
    assert.notEqual(managementFeedback.held.background,managementFeedback.hover.background,'the standalone management control uses shared press feedback');
    await management.focus();
    assert.equal(await page.locator('#library-navigation').evaluate(el => el.matches(':focus-within')),false,'management focus does not activate the search field');
    const fieldBox=await page.locator('#library-navigation').boundingBox();
    const densityBox=await page.locator('#library-compact').boundingBox();
    assert.equal(Math.round(densityBox.x-fieldBox.x-fieldBox.width),4,'compact density follows the address with a four-pixel gap');
    assert.equal(await management.evaluate(el => el.parentElement.matches('#library-mounts > summary')),true,'management is in the mounts disclosure header');
    await page.locator('#source-tools').screenshot({path:path.join(screenshots,`${browserName}-library-management-control.png`)});
    const navigation = await page.locator('#library-navigation').boundingBox();
    const tools = await page.locator('#source-tools').boundingBox();
    const list = await page.locator('#source-list').boundingBox();
    await page.locator('#library-location').click();
    assert.equal(await page.locator('#library-location').inputValue(), '', 'focusing the folder name opens an empty search field');
    await page.locator('#library-location').fill('sample');
    await page.screenshot({ path: path.join(screenshots, 'source-location-field.png') });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#library-location').inputValue(), '媒体库');
    assert.deepEqual(await page.locator('#source-tools').boundingBox(), tools);
    assert.deepEqual(await page.locator('#source-list').boundingBox(), list);
    assert.equal(await page.locator('#sources-search-toggle, #source-search-field, #library-root').count(), 0);
  }, { viewport: { width: 581, height: 664 }, reducedMotion: 'no-preference' });

  await check('workspace panel buttons share hover with floating controls', async page => {
    await page.setViewportSize({width:1440,height:960});
    const media=listing.entries.find(entry=>entry.name==='ci_h264_smoke.mp4');
    await page.evaluate(id=>window.voidPlayer.tools.find(t=>t.name==='load_library_item').execute({id,slot:'A'}),media.id);
    await page.waitForFunction(()=>!window.voidPlayer.getState().busy && window.voidPlayer.getState().tracks[0]?.frame);
    for(const id of ['toggle-analysis','toggle-sources','toggle-subtracks']) if(await page.locator(`#${id}`).getAttribute('aria-expanded')!=='true') await page.locator(`#${id}`).click();
    await page.waitForFunction(()=>+document.querySelector('#analysis-canvas').dataset.plotRight>0);
    await page.locator('#analysis-zoom-in').click();
    await page.waitForFunction(()=>!document.querySelector('#analysis-zoom-out').disabled);
    await browseLibrary(page, listing.entries.find(entry => entry.name === 'review/shots/path-tooltip.mp4').rootId);
    const row=page.locator('#source-list .source-row').filter({has:page.locator('.filename',{hasText:'same.mp4'})});
    await row.waitFor();
    const add=row;
    const targets=[page.locator('#fullscreen'),page.locator('#server-status'),page.locator('#analysis-zoom-in'),page.locator('#analysis-zoom-out'),page.locator('#analysis-window'),page.locator('#analysis-range-trigger'),add,page.locator('#subtrack-add-mark')];
    const read=control=>control.evaluate(el=>{
      const s=getComputedStyle(el),c=document.createElement('canvas');c.width=c.height=1;
      const ctx=c.getContext('2d');ctx.fillStyle=s.backgroundColor;ctx.fillRect(0,0,1,1);
      return {background:s.backgroundColor,color:s.color,shadow:s.boxShadow,alpha:ctx.getImageData(0,0,1,1).data[3]/255};
    });
    const finish=control=>control.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    for(const theme of ['dark','light']) {
      await page.emulateMedia({colorScheme:theme});
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
      let reference;
      for(const control of targets) {
        const name=await control.getAttribute('id') ?? await control.getAttribute('aria-label');
        assert.ok(await control.isEnabled(),`${name} must be enabled before checking hover`);
        await control.hover();await finish(control);
        const hovered=await read(control);
        assert.ok(hovered.alpha>=.14 && hovered.alpha<.20,`${theme} ${name}: borderless hover stays visible and translucent ${JSON.stringify(hovered)}`);
        if(reference)assert.deepEqual(hovered,reference,`${name}: analysis, library, subtracks and viewport use identical ordinary hover`);else reference=hovered;
        await page.mouse.down();await finish(control);
        const held=await read(control);
        assert.ok(held.alpha>hovered.alpha && held.alpha<.3,'ordinary press strengthens the same translucent material');
        await releasePress(page, control);
      }
      for(const id of ['open','workspace-share']) {
        const action=page.locator(`#${id}`);await action.hover();await finish(action);
        const accentHover=await read(action);
        const colors=await action.evaluate(e=>{
          const s=getComputedStyle(e),ctx=document.createElement('canvas').getContext('2d');
          ctx.fillStyle=s.getPropertyValue('--accent');const expected=ctx.fillStyle;
          ctx.fillStyle=s.color;return {expected,actual:ctx.fillStyle};
        });
        assert.equal(colors.actual,colors.expected,`${id}: action hover retains the theme accent text`);
        assert.ok(accentHover.alpha>reference.alpha&&accentHover.alpha<.35,'accent action hover is stronger than neutral hover');
        assert.equal(accentHover.shadow,'none','accent hover also stays borderless');
        const box=await action.boundingBox();
        await page.screenshot({path:path.join(screenshots,`${browserName}-${id}-accent-hover-${theme}.png`),clip:{x:box.x-8,y:Math.max(0,box.y-4),width:box.width+16,height:box.height+8}});
        await page.mouse.down();await finish(action);
        assert.ok((await read(action)).alpha>accentHover.alpha,'press strengthens the accent layer');
        await releasePress(page,action);
      }
      await add.hover();await finish(add);
      const rowStyle=await read(row);
      assert.equal(rowStyle.background,reference.background,'library row hover no longer paints an opaque patch');
      const folder=page.locator('#source-list .library-folder').first();
      await folder.hover();await finish(folder);
      const folderStyle=await read(folder);
      assert.deepEqual(folderStyle,rowStyle,'folder and file rows share their hover fill and have no button outline');
      await page.screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-folder-${theme}.png`)});
      await add.hover();await finish(add);
      await page.screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-library-${theme}.png`)});
      const libraryRow=await row.boundingBox();
      await page.screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-library-detail-${theme}.png`),clip:{x:Math.floor(libraryRow.x),y:Math.max(0,Math.floor(libraryRow.y)-20),width:Math.floor(libraryRow.width),height:140}});
      await page.locator('#analysis-zoom-in').hover();await finish(page.locator('#analysis-zoom-in'));
      await page.screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-analysis-${theme}.png`)});
      await page.locator('#analysis-panel').screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-analysis-detail-${theme}.png`)});
      await page.locator('#subtrack-add-mark').hover();await finish(page.locator('#subtrack-add-mark'));
      await page.screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-subtracks-${theme}.png`)});
      await page.locator('.annotation-strip-tools').screenshot({path:path.join(screenshots,`${browserName}-workspace-hover-subtracks-detail-${theme}.png`)});
      const selected=page.locator('#analysis-diagrams [data-value="bitrate"]');
      await selected.hover();await finish(selected);
      const active=await read(selected);
      assert.ok(active.alpha>reference.alpha && active.alpha<.35,'selected analysis buttons keep their accent layer while hovered');
      assert.notEqual(active.color,reference.color,'selected state stays distinct from neutral hover');
      await page.locator('#settings-open').click();
      await page.locator('#settings-tab-appearance').click();
      await page.locator('#language-choice').hover();await finish(page.locator('#language-choice'));
      assert.equal((await read(page.locator('#language-choice'))).background,reference.background,'settings dropdowns use the same hover material');
      await page.locator('#settings-close').click();
    }
    await page.emulateMedia({contrast:'more'});await page.locator('#analysis-zoom-in').hover();
    assert.equal((await read(page.locator('#analysis-zoom-in'))).alpha,1,'panel controls keep the solid high-contrast fallback');
  });

  await check('recent list resizes symmetrically, preserves rows/scroll and remembers its width', async page => {
    const root = listing.entries[0];
    const history = Array.from({length:40}, (_, i) => ({name:`recent-${i}.mp4`, size:1000, lastModified:1000+i,
      libraryId:(i+100).toString(16).padStart(24,'0'), libraryRootId:root.rootId}));
    await page.route('**/api/media/*', route => {
      const id = new URL(route.request().url()).pathname.split('/')[3], item = history.find(item => item.libraryId === id);
      return item ? route.fulfill({status:200, json:{...item, id, root:root.root, rootId:root.rootId, state:'ready'}}) : route.continue();
    });
    await page.addInitScript(history => localStorage.setItem('voidplayer.sources.v1', JSON.stringify(history)), history);
    await page.reload(); await page.waitForFunction(() => window.voidPlayer);
    const panel = page.locator('#start-panel'), list = page.locator('#start-library-list');
    const left = page.locator('#start-resize-left'), right = page.locator('#start-resize-right');
    await page.waitForFunction(() => document.querySelectorAll('.start-recent-row').length === 40);
    await checkScrollBoundary(page, '#start-library-list');
    const rail = page.locator('#start-scrollbar'), thumb = page.locator('#start-scrollbar-thumb');
    await rail.waitFor({ state: 'visible' });
    const listBox = await list.boundingBox(), railBox = await rail.boundingBox();
    assert.ok(Math.abs(railBox.y - listBox.y) < 1 && Math.abs(railBox.height - listBox.height) < 1, 'recent scrollbar stays inside the list, below the header and above the footer');
    assert.equal(await list.evaluate(el => getComputedStyle(el).scrollbarWidth), 'none', 'recent list hides the native scrollbar');
    const arrow = await list.locator('.start-recent-go').first().boundingBox();
    assert.ok(arrow.x + arrow.width <= railBox.x - 8, 'recent arrows leave a clear gap before the custom scrollbar');
    await thumb.hover();
    let handle = await thumb.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, railBox.y + railBox.height, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(() => { const el = document.querySelector('#start-library-list'); return el.scrollTop >= el.scrollHeight - el.clientHeight - 1; });
    handle = await thumb.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, railBox.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('#start-library-list').scrollTop <= 1);
    await list.locator('.start-recent-row').first().evaluate(el => el.setAttribute('data-resize-proof', 'retained'));
    const scroll = await list.evaluate(el => { el.scrollTop = 240; return el.scrollTop; });
    const initial = await panel.boundingBox(), center = initial.x + initial.width / 2;
    assert.equal(await page.locator('#start-identity').evaluate(el => getComputedStyle(el).transitionDuration), '0.24s, 0.24s', 'identity button uses the shared color transition');
    for (const handle of [left, right]) {
      assert.equal(await handle.evaluate(el => getComputedStyle(el, '::after').opacity), '0', 'idle handles stay hidden');
      assert.deepEqual(await handle.evaluate(el => ['::before', '::after'].map(pseudo => getComputedStyle(el, pseudo).pointerEvents)), ['none', 'none'], 'decorative fades never capture pointer input');
      assert.equal(await handle.getAttribute('role'), 'separator');
      assert.equal(await handle.getAttribute('aria-disabled'), 'false');
    }
    async function drag(handle, delta) {
      const box = await handle.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 6 });
      await page.mouse.up(); await settle(page);
      const next = await panel.boundingBox();
      assert.ok(Math.abs(next.x + next.width / 2 - center) < 1, 'both sides retain the original center');
      return next;
    }
    await right.hover();
    assert.equal(await right.evaluate(el => el.matches(':hover')), true, 'the resize handle receives pointer input');
    assert.deepEqual(await right.evaluate(el => ['::before', '::after'].map(pseudo => {
      const style = getComputedStyle(el, pseudo); return [style.transitionProperty, style.transitionDuration];
    })), [['opacity', '0.16s'], ['opacity', '0.32s']], 'line fades in faster than the glow without interpolating pointer position');
    assert.equal(await left.evaluate(el => getComputedStyle(el, '::after').opacity), '0', 'only the hovered edge illuminates');
    assert.match(await right.evaluate(el => getComputedStyle(el, '::after').maskImage), /linear-gradient/, 'vertical ends fade out');
    assert.match(await right.evaluate(el => getComputedStyle(el, '::after').backgroundImage), /linear-gradient/, 'outer edge fades out');
    const hoverBox = await right.boundingBox();
    for (const y of [100, 300]) {
      await page.mouse.move(hoverBox.x + hoverBox.width / 2, hoverBox.y + y);
      assert.ok(Math.abs(await right.evaluate(el => parseFloat(getComputedStyle(el, '::after').top)) - y) < 1, 'glow follows the pointer height');
    }
    for (const y of [1, hoverBox.height - 1]) {
      await page.mouse.move(hoverBox.x + hoverBox.width / 2, hoverBox.y + y);
      const glow = await right.evaluate(el => {
        const style = getComputedStyle(el, '::after');
        return { center: parseFloat(style.top), height: parseFloat(style.height), inset: parseFloat(style.left) };
      });
      assert.ok(glow.center >= glow.height / 2 && glow.center <= hoverBox.height - glow.height / 2, 'the whole fade stays inside the gutter at the top and bottom');
      assert.equal(glow.inset, 6, 'glow keeps a gap from the list');
    }
    await page.emulateMedia({ colorScheme: 'dark' }); await settle(page);
    for (const [edge, y] of [['top', 1], ['bottom', hoverBox.height - 1]]) {
      await page.mouse.move(hoverBox.x + hoverBox.width / 2, hoverBox.y + y);
      await page.screenshot({ path: path.join(screenshots, `start-panel-resize-${edge}-${browserName}.png`) });
    }
    await page.mouse.move(center, initial.y + 10);
    assert.deepEqual(await right.evaluate(el => ['::before', '::after'].map(pseudo => getComputedStyle(el, pseudo).transitionDuration)), ['0.22s', '0.42s'], 'line fades out first and the glow lingers');
    // Animated decorative opacity is not an interaction endpoint. WebKit can
    // sample 0 and then 0.000001 across reads; verify input/focus/gesture state.
    assert.equal(await right.evaluate(el => el.matches(':hover')), false, 'leaving releases the resize hit target');
    await right.focus();
    assert.equal(await right.evaluate(el => el === document.activeElement), true, 'the resize handle remains keyboard focusable');
    await right.click(); await page.mouse.move(center, initial.y + 10);
    assert.equal(await panel.evaluate(el => el.classList.contains('resizing')), false, 'click without dragging clears the drag state');
    assert.ok(Math.abs((await drag(right, 50)).width - initial.width - 100) < 1);
    const resized = await drag(left, 30);
    assert.ok(Math.abs(resized.width - initial.width - 40) < 1, 'left edge moves in the mirrored direction');
    assert.equal(await list.evaluate(el => el.scrollTop), scroll);
    assert.equal(await list.locator('.start-recent-row').first().getAttribute('data-resize-proof'), 'retained', 'resizing does not rebuild recent rows');
    assert.equal(await left.getAttribute('aria-valuenow'), await right.getAttribute('aria-valuenow'));
    await page.mouse.move(center, initial.y + 10);
    assert.equal(await panel.evaluate(el => el.classList.contains('resizing')), false, 'finishing the drag releases resize state');
    const box = await right.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2);
    await right.press('Escape'); await page.mouse.up();
    assert.ok(Math.abs((await panel.boundingBox()).width - resized.width) < 1, 'Escape restores the pre-drag width');
    assert.equal(await panel.evaluate(el => el.classList.contains('resizing')), false);
    await left.dblclick(); assert.ok(Math.abs((await panel.boundingBox()).width - initial.width) < 1, 'double-click restores the default');
    await right.press('ArrowRight'); const preferred = (await panel.boundingBox()).width;
    await page.reload(); await page.waitForFunction(() => window.voidPlayer && !document.querySelector('#app').hasAttribute('data-workspace-opening'));
    assert.ok(Math.abs((await panel.boundingBox()).width - preferred) < 1, 'reload preserves the preference');
    await page.setViewportSize({ width: 390, height: 700 }); await settle(page);
    const small = await panel.boundingBox(), host = await page.locator('#empty-A').boundingBox();
    assert.ok(small.width <= host.width - 48 && Math.abs(small.x + small.width / 2 - host.x - host.width / 2) < 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'compact layout does not overflow');
    await page.setViewportSize({ width: 1280, height: 800 }); await settle(page);
    assert.ok(Math.abs((await panel.boundingBox()).width - preferred) < 1, 'expanding the window restores the preference');
    await page.locator('#toggle-sources').click();
    await page.waitForFunction(() => !document.querySelector('#workspace').classList.contains('panel-motion')); await settle(page);
    await page.waitForFunction(() => {
      const panel = document.querySelector('#start-panel').getBoundingClientRect(), host = document.querySelector('#empty-A').getBoundingClientRect();
      return panel.width <= host.width - 48 && Math.abs(panel.x + panel.width / 2 - host.x - host.width / 2) < 1;
    });
    const { shifted, remaining } = await page.evaluate(() => ({ shifted: document.querySelector('#start-panel').getBoundingClientRect().toJSON(), remaining: document.querySelector('#empty-A').getBoundingClientRect().toJSON() }));
    assert.ok(shifted.width <= remaining.width - 48 && Math.abs(shifted.x + shifted.width / 2 - remaining.x - remaining.width / 2) < 1, `sidebar layout keeps the list centered and bounded: ${JSON.stringify({ shifted, remaining })}`);
    await page.locator('#toggle-sources').click();
    await page.waitForFunction(() => !document.querySelector('#workspace').classList.contains('panel-motion'));
    await page.waitForFunction(width => Math.abs(document.querySelector('#start-panel').getBoundingClientRect().width - width) < 1, preferred);
    await settle(page); await right.hover();
    await page.screenshot({ path: path.join(screenshots, `start-panel-resize-${browserName}.png`) });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.deepEqual(await right.evaluate(el => ['::before', '::after'].map(pseudo => getComputedStyle(el, pseudo).transitionDuration)), ['0s', '0s'], 'reduced motion disables both fades');
    await page.mouse.move(center, initial.y + 10);
    assert.equal(await right.evaluate(el => getComputedStyle(el, '::after').opacity), '0', 'reduced motion hides the glow immediately');
  }, { reducedMotion: 'no-preference' });

  await check('empty recent panel stays centered during source panel collapse', async page => {
    await page.waitForFunction(() => !document.querySelector('#app').hasAttribute('data-workspace-opening'));
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.locator('#toggle-sources').click();
    await page.waitForFunction(() => document.querySelector('#toggle-sources').getAttribute('aria-expanded') === 'true'
      && document.querySelector('#empty-A').clientWidth < 600 && !document.querySelector('#workspace').classList.contains('panel-motion'));
    const samples = await page.evaluate(async () => {
      const panel = document.querySelector('#start-panel'), host = document.querySelector('#empty-A');
      const before = panel.getBoundingClientRect().left, offsets = [], start = performance.now();
      document.querySelector('#toggle-sources').click();
      do {
        await new Promise(requestAnimationFrame);
        offsets.push(panel.getBoundingClientRect().left - before);
      } while (performance.now() - start < 350);
      return {offsets,width:host.clientWidth};
    });
    assert.ok(samples.width >= 698, 'closing the source panel releases its space');
    // At this viewport the preferred 680px exceeds the space even after close.
    // The panel can grow every frame while both gutters remain stationary.
    assert.ok(samples.offsets.every(delta => Math.abs(delta) <= 1), JSON.stringify(samples));
  }, {viewport:{width:700,height:800},reducedMotion:'no-preference'});

  await check('brand cinema waits for a stationary hover and restores quickly', async page => {
    const brand = page.locator('#brand-about'), cinema = page.locator('body > .brand-cinema');
    const chunks = [], pictures = [];
    page.on('request', request => {
      if (/brand-cinema.*\.(js|css)/.test(request.url())) chunks.push(request.url());
      if (request.resourceType() === 'image' && new URL(request.url()).pathname.startsWith('/assets/')) pictures.push(request.url());
    });
    await page.waitForTimeout(1300);
    await brand.focus();
    assert.equal(await cinema.count(), 0, 'idle and keyboard focus must stay still');
    assert.equal(chunks.length, 0, 'cinematic JS and CSS stay off the startup path');
    await brand.hover();
    await page.waitForTimeout(450);
    await page.mouse.move(400, 90);
    await page.waitForTimeout(800);
    assert.equal(await cinema.count(), 0, 'a passing hover does not start an animation');
    assert.equal(chunks.length, 0, 'a passing hover does not download the chunk');
    const box = await brand.boundingBox();
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    await page.waitForTimeout(650);
    await page.mouse.move(box.x + box.width - 8, box.y + box.height / 2);
    await page.waitForTimeout(650);
    assert.equal(await cinema.count(), 0, 'movement inside the title resets the dwell');
    await cinema.waitFor();
    assert.equal(await cinema.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    assert.equal(await cinema.getAttribute('aria-hidden'), 'true');
    assert.equal(await brand.evaluate(el => getComputedStyle(el).opacity), '0');
    assert.ok(chunks.some(url => url.endsWith('.js')) && chunks.some(url => url.endsWith('.css')), 'both chunks load on demand');
    const scene = () => cinema.evaluate(el => el.classList.contains('brand-cinema--film') ? 'film'
      : el.classList.contains('brand-cinema--prism') ? 'prism' : 'unknown');
    const checkExposure = name => page.waitForFunction(name => {
      const canvas = document.querySelector('.brand-cinema > canvas');
      if (!canvas || Number(canvas.style.opacity) < .8) return false;
      const [r, , b] = canvas.getContext('2d').getImageData(canvas.width * .40, canvas.height * .08, 1, 1).data;
      return name === 'film' ? r > b : b > r;
    }, name);
    const checkHeldMotion = () => cinema.evaluate(async stage => {
      const view = stage.querySelector('canvas'), sample = document.createElement('canvas');
      sample.width = 48; sample.height = 32;
      const ctx = sample.getContext('2d');
      const read = () => {
        ctx.drawImage(view, 0, 0, sample.width, sample.height);
        return ctx.getImageData(0, 0, sample.width, sample.height).data;
      };
      // Stay on the very same element past the former end of the title, then compare two later exposures.
      await new Promise(resolve => setTimeout(resolve, 7200));
      const before = read();
      await new Promise(resolve => setTimeout(resolve, 650));
      const after = read();
      return stage.isConnected && after.some((value, i) => Math.abs(value - before[i]) > 3);
    });
    const first = await scene();
    await checkExposure(first);
    assert.ok(await checkHeldMotion(), 'the film continues to expose moving frames while the pointer stays put');
    await page.mouse.move(400, 90);
    await cinema.waitFor({ state: 'detached', timeout: 700 });
    assert.equal(await brand.evaluate(el => getComputedStyle(el).opacity), '1');
    await brand.hover(); await cinema.waitFor();
    const second = await scene();
    assert.deepEqual([first, second], ['film', 'prism'], 'consecutive stationary hovers show both opening titles in order');
    await checkExposure(second);
    assert.ok(await checkHeldMotion(), 'the prism continues to refract moving light while the pointer stays put');
    assert.deepEqual(pictures, [], 'both titles generate their imagery without fetching a packaged picture');
    await page.keyboard.press('Escape');
    await cinema.waitFor({ state: 'detached', timeout: 700 });
    await page.waitForTimeout(1300);
    assert.equal(await cinema.count(), 0, 'Escape does not immediately replay while still hovering');
    await page.mouse.move(400, 90);
    await brand.hover(); await cinema.waitFor();
    await brand.click();
    await page.locator('#settings-pane-about').waitFor();
    assert.equal(await cinema.count(), 0);
    assert.equal(await brand.evaluate(el => getComputedStyle(el).opacity), '1', 'clicking the active title restores the toolbar');
  }, { reducedMotion: 'no-preference' });

  await check('brand animation honors reduced motion and keeps About usable', async page => {
    await page.locator('#brand-about').hover();
    await page.waitForTimeout(1300);
    assert.equal(await page.locator('.brand-cinema').count(), 0);
    await page.locator('#brand-about').click();
    await page.locator('#settings-pane-about').waitFor();
  });

  await check('shortcut help and button tooltips use this platform', async page => {
    const modifier = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘' : 'Ctrl');
    assert.equal(await page.locator('#settings-open').getAttribute('data-tooltip'), `打开设置 (${modifier} + ,)`);
    assert.equal(await page.locator('#previous').getAttribute('data-tooltip'), '上一帧 (←)');
    await page.locator('#settings-open').click();
    await page.locator('#settings-tab-shortcuts').click();
    const settingsKeys = page.locator('#settings-pane-shortcuts .settings-section').first().locator('.shortcut-row').filter({ hasText: '打开设置' }).locator('kbd');
    assert.equal(await settingsKeys.count(), 1);
    assert.equal(await settingsKeys.textContent(), `${modifier} + ,`);
    for (const [id, label, key] of [['inspector', '轨道信息', '·'], ['analysis', '码流分析', '1'], ['subtracks', '子轨道', '2'], ['sources', '片源', '3']]) {
      const row = page.locator('#settings-pane-shortcuts .shortcut-row').filter({ has: page.locator(`span:text-is("${label}")`) });
      assert.equal(await row.count(), 1);
      assert.equal(await row.locator('kbd').textContent(), `Ctrl + ${key}`);
      assert.match(await page.locator(`#toggle-${id}`).getAttribute('data-tooltip'), new RegExp(` \\(Ctrl \\+ ${key}\\)$`));
    }
  });

  await check('left-hand panel shortcuts toggle four panels', async page => {
    const trackPanels = ['inspector', 'analysis', 'subtracks'];
    for (const panel of trackPanels) {
      assert.equal(await page.locator(`#toggle-${panel}`).isDisabled(), true);
      assert.equal(await page.locator(`#toggle-${panel}`).getAttribute('aria-expanded'), 'false');
    }
    const entry = listing.entries.find(item => item.name === 'ci_h264_smoke.mp4');
    await page.evaluate(async id => {
      await window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({ id, slot: 'A' });
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }, entry.id);
    for (const [id, key] of [['inspector', 'Control+Backquote'], ['analysis', 'Control+1'], ['subtracks', 'Control+2'], ['sources', 'Control+3']]) {
      const button = page.locator(`#toggle-${id}`);
      const before = await button.getAttribute('aria-expanded');
      await page.keyboard.press(key);
      assert.notEqual(await button.getAttribute('aria-expanded'), before, `${id} opens via ${key}`);
      await page.keyboard.press(key);
      assert.equal(await button.getAttribute('aria-expanded'), before, `${id} closes via ${key}`);
    }
    for (const panel of [...trackPanels, 'sources']) await page.locator(`#toggle-${panel}`).click();
    await page.evaluate(() => window.voidPlayer.removeTrack('A'));
    for (const panel of trackPanels) {
      const button = page.locator(`#toggle-${panel}`);
      assert.equal(await button.isDisabled(), true, `${panel} is disabled without tracks`);
      assert.equal(await button.getAttribute('aria-expanded'), 'false', `${panel} is inactive without tracks`);
      assert.equal(await page.locator(`#${panel}-panel`).isVisible(), false, `${panel} closes with the last track`);
      assert.equal(await page.locator('#workspace').evaluate((el, panel) => el.classList.contains(`has-${panel}`), panel), false);
    }
    assert.equal(await page.locator('#toggle-sources').isEnabled(), true);
    assert.equal(await page.locator('#toggle-sources').getAttribute('aria-expanded'), 'true', 'the library stays open');
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getWorkspace().panels),
      { inspector: false, analysis: false, subtracks: false, sources: true }, 'saved layout agrees with the disabled buttons');
  });

  await check('truncated filenames show full paths while fully visible filenames stay quiet', async page => {
    const fullName = 'review/shots/path-tooltip.mp4';
    const entry = listing.entries.find(item => item.name === fullName);
    assert.ok(entry, 'nested library fixture exists');
    await page.evaluate(async id => window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({ id, slot: 'A' }), entry.id);
    await panels(page, true);
    const controls = ['[data-inspect="A"]', '[data-track-drag="A"] .subtrack-name', '#track-selector .track-choice'];
    const header = page.locator(controls[0]);
    assert.equal(await header.locator('.filename').evaluate(el => el.scrollWidth <= el.clientWidth), true, 'short fixture fits the viewport header');
    await header.hover(); await page.waitForTimeout(500);
    assert.equal(await page.locator('#control-tooltip').isVisible(), false, 'fully displayed filename has no tooltip');
    await page.mouse.move(0, 0);
    for (const selector of controls) {
      const control = page.locator(selector);
      assert.equal(await control.locator('.filename').textContent(), 'path-tooltip.mp4');
      await control.locator('.filename').evaluate(el => {el.style.maxWidth='54px';});
      await page.waitForFunction(selector => /^p.*….*\.mp4$/.test(document.querySelector(selector + ' .filename')?.dataset.display), selector);
      assert.equal(await control.getAttribute('data-tooltip'), fullName);
      assert.equal(await control.getAttribute('title'), null, 'no native tooltip');
      await control.hover();
      await page.waitForFunction(name => !document.querySelector('#control-tooltip').hidden && document.querySelector('#control-tooltip').textContent === name, fullName);
      assert.equal(await page.locator('#control-tooltip').textContent(), fullName);
      await control.locator('.filename').evaluate(el => {el.style.maxWidth='';});
      if (selector === controls[0]) await page.waitForFunction(() => document.querySelector('#control-tooltip').hidden);
      await page.mouse.move(0, 0);
      await page.waitForFunction(() => document.querySelector('#control-tooltip').hidden);
    }
    await page.locator('#settings-open').click();
    await page.locator('#settings-tab-appearance').click();
    await page.locator('#language-choice').click();
    await page.locator('#language-choice-menu [data-value=en]').click();
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    await page.locator('#settings-close').click();
    for (const selector of controls) assert.equal(await page.locator(selector).getAttribute('data-tooltip'), fullName, 'language changes preserve path tooltip');
    assert.equal((await page.evaluate(() => window.voidPlayer.getState())).tracks[0].name, fullName, 'original source path is retained');
    await page.locator('[data-inspect="A"] .filename').evaluate(el => {el.style.maxWidth='40px';});
    await page.locator('[data-inspect="A"]').hover();
    await page.waitForFunction(() => !document.querySelector('#control-tooltip').hidden);
    await page.screenshot({ path: path.join(screenshots, `${browserName}-track-path-tooltip.png`) });
    await page.mouse.move(0, 0);
    await browseLibrary(page, entry.rootId, 'review/shots');
    const source = page.locator('#source-list .source-file');
    await source.locator('.source-size-value').hover(); await page.waitForTimeout(500);
    assert.equal(await page.locator('#control-tooltip').isVisible(), false, 'source row also suppresses a fully visible filename');
    const filename = source.locator('.filename');
    await filename.evaluate(el => {el.style.maxWidth='70px';});
    await page.waitForFunction(() => /^p.+….*\.mp4$/.test(document.querySelector('#source-list .source-file .filename')?.dataset.display));
    const widerLabel = await filename.getAttribute('data-display');
    await filename.evaluate(el => {el.style.maxWidth='52px';});
    await page.waitForFunction(wider => {
      const shown = document.querySelector('#source-list .source-file .filename')?.dataset.display;
      return /^p.*….*\.mp4$/.test(shown) && shown.length < wider.length;
    }, widerLabel);
    assert.equal(await filename.textContent(), 'path-tooltip.mp4', 'the original name stays available');
    // No pointer movement. A resize while the size label is hovered must
    // reveal the newly clipped name and hide the tooltip again when it fits.
    await page.waitForFunction(name => !document.querySelector('#control-tooltip').hidden && document.querySelector('#control-tooltip').textContent.includes(name), fullName);
    await filename.evaluate(el => {el.style.maxWidth='';});
    await page.waitForFunction(() => !document.querySelector('#source-list .source-file .filename').hasAttribute('data-display'));
    await page.waitForFunction(() => document.querySelector('#control-tooltip').hidden);
    assert.ok(await source.locator('.source-annotation-count').isHidden(), 'an unavailable annotation store does not imply zero marks');
  });

  await check('RGB control explains the required color pipeline before opening YUV choices', async page => {
    const entry = listing.entries.find(item => item.name === 'ci_h264_smoke.mp4');
    await page.evaluate(async id => window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({ id, slot: 'A' }), entry.id);
    const channel = page.locator('#channel-select');
    await page.waitForFunction(() => !document.getElementById('channel-select').disabled);
    await channel.click();
    assert.match(await page.locator('.toast-message').last().textContent(), /切换为“默认色彩”/);
    assert.equal(await page.locator('#channel-select-menu').evaluate(menu => menu.matches(':popover-open')), false);
    await page.locator('.toast-action').last().click();
    await page.locator('#settings[open] #settings-tab-performance[aria-selected=true]').waitFor();
    assert.equal(await page.locator('#settings-pane-performance').isVisible(), true);
    await page.locator('[data-color-mode=reference]').click();
    await page.waitForFunction(() => window.voidPlayer.getState().colorMode === 'reference');
    assert.equal(await page.locator('[data-color-mode=reference]').evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
    assert.equal(await page.locator('.color-flow-footnote').count(), 0, 'removed color-flow footnote stays absent');
    await page.locator('#settings-close').click();
    await page.locator('#settings').waitFor({ state: 'hidden' });
    await channel.click();
    assert.equal(await page.locator('#channel-select-menu').evaluate(menu => menu.matches(':popover-open')), true);
    assert.equal(await page.locator('#channel-select-menu [data-value=y]').count(), 1);
    await page.waitForFunction(() => !window.voidPlayer.getState().busy);
    const original = await page.evaluate(() => {
      const api = window.voidPlayer, state = api.getState();
      window.channelActivity = { busy: false, presented: 0 };
      window.stopChannelState = api.subscribeState(() => { window.channelActivity.busy ||= api.getState().busy; });
      window.stopChannelFrames = api.subscribePresentedFrames(() => { window.channelActivity.presented++; });
      return { positionUs: state.positionUs, frames: state.tracks.map(track => track.frame) };
    });
    await page.locator('#channel-select-menu [data-value=y]').click();
    const channelResult = await page.evaluate(async () => {
      const api = window.voidPlayer;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const y = api.captureFrame('A'), pixels = y.getContext('2d').getImageData(0, 0, y.width, y.height).data;
      const gray = pixels.every((value, i) => i % 4 === 3 || value === pixels[i - i % 4]);
      for (const channel of ['u', 'v', 'rgb']) await api.setViewport({ channel });
      window.stopChannelState(); window.stopChannelFrames();
      const state = api.getState();
      return { ...window.channelActivity, gray, positionUs: state.positionUs, frames: state.tracks.map(track => track.frame) };
    });
    assert.equal(channelResult.busy, false, 'channel switches never enter a seek/decode operation');
    assert.equal(channelResult.presented, 0, 'channel redraw does not publish a newly decoded frame');
    assert.equal(channelResult.gray, true, 'the retained frame immediately displays the selected channel');
    assert.equal(channelResult.positionUs, original.positionUs);
    assert.deepEqual(channelResult.frames, original.frames);
    await page.evaluate(() => window.voidPlayer.play());
    await page.waitForFunction(() => window.voidPlayer.getState().positionUs > 0);
    const playingResult = await page.evaluate(async () => {
      const api = window.voidPlayer, positionUs = api.getState().positionUs;
      let interrupted = false;
      const stop = api.subscribeState(() => { const state = api.getState(); interrupted ||= state.busy || !state.playing; });
      for (const channel of ['y', 'u', 'v', 'rgb']) await api.setViewport({ channel });
      stop();
      return { interrupted, positionUs, playing: api.getState().playing };
    });
    assert.equal(playingResult.interrupted, false, 'channel switching preserves the running playback queue');
    assert.equal(playingResult.playing, true);
    await page.waitForFunction(positionUs => window.voidPlayer.getState().positionUs > positionUs, playingResult.positionUs);
    await page.evaluate(() => window.voidPlayer.pause());
  });

  await check('topbar keeps every control visible across viewport widths', async page => {
    for (const width of [320, 375, 480, 600, 680, 681, 743, 793, 900, 1120, 1121, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await settle(page);
      const layout = await page.evaluate(() => {
        const bar = document.querySelector('.topbar');
        const header = bar.getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.topbar button')]
          .filter(button => getComputedStyle(button).display !== 'none' && button.getBoundingClientRect().width > 0)
          .map(button => ({ id: button.id || button.textContent.trim(), rect: button.getBoundingClientRect().toJSON() }));
        return { overflow: document.documentElement.scrollWidth > innerWidth, header: header.toJSON(), scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, buttons };
      });
      assert.equal(layout.overflow, false, `${width}px document overflow`);
      if (width === 743) {
        const brand = layout.buttons.find(button => button.id === 'brand-about');
        const arrangement = await page.locator('#layout-mode').boundingBox();
        assert.ok(brand && arrangement && Math.abs(arrangement.x - brand.rect.right - 4) < 0.1, 'brand and layout controls have a 4px gap');
      }
      for (const { id, rect } of layout.buttons) {
        assert.ok(rect.top >= layout.header.top - 1 && rect.bottom <= layout.header.bottom + 1, `${width}px wraps ${id}`);
        if (layout.scrollWidth === layout.clientWidth) assert.ok(rect.left >= -1 && rect.right <= width + 1, `${width}px clips ${id}`);
      }
      if (width >= 600) assert.equal(layout.scrollWidth, layout.clientWidth, `${width}px toolbar should fit on one line`);
      else if (layout.scrollWidth > layout.clientWidth) {
        await page.locator('.topbar').evaluate(bar => { bar.scrollLeft = bar.scrollWidth; });
        const settings = await page.locator('#settings-open').boundingBox();
        assert.ok(settings.x >= -1 && settings.x + settings.width <= width + 1, `${width}px settings is reachable by horizontal scroll`);
      }
      assert.ok(layout.buttons.some(button => button.id === 'settings-open'), `${width}px settings remains visible`);
    }
  });

  await check('topbar labels settle without oscillating after source load and breakpoint changes', async (page, checkpoint) => {
    const entry = listing.entries.find(item => item.name === 'ci_h264_smoke.mp4');
    const loadingFrames = page.evaluate(async () => {
      const rows = [], bar = document.querySelector('.topbar'), channel = document.querySelector('#channel-select');
      let readyFrames = 0;
      while (readyFrames < 4) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        rows.push({ enabled: !channel.disabled, open: document.querySelector('#open').getBoundingClientRect().width,
          overflow: bar.scrollWidth > bar.clientWidth + 1 });
        if (!channel.disabled) readyFrames++;
      }
      return rows;
    });
    await page.evaluate(async id => window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({ slot: 'A', id }), entry.id);
    const loadedFrames = (await loadingFrames).filter(row => row.enabled);
    assert.ok(loadedFrames.length > 0);
    assert.ok(loadedFrames.every(row => !row.overflow), 'enabling RGB and zoom must fit before the next paint');
    assert.equal(new Set(loadedFrames.map(row => row.open)).size, 1, 'the add button never flashes a different width after controls become enabled');
    await page.evaluate(() => document.fonts.ready);
    for (const width of [813, 812, 814, 625, 620, 621, 624, 626, 619, 686, 685, 684, 766, 765, 764, 793, 900, 1120, 600, 570, 571, 569, 480, 375, 320]) {
      checkpoint('Chinese toolbar frames', {width});
      await page.setViewportSize({ width, height: 780 }); await settle(page);
      const samples = await page.evaluate(async () => {
        const rows = [], bar = document.querySelector('.topbar'), open = document.querySelector('#open'), channel = document.querySelector('#channel-select');
        const start = performance.now();
        // Observe several complete render cycles and a real-time stability
        // window, without assuming headless WebKit runs at display refresh rate.
        while (rows.length < 4 || performance.now() - start < 240) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          rows.push({ width: open.getBoundingClientRect().width, channel: channel.getBoundingClientRect().width, classes: bar.className,
            scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth });
        }
        return rows;
      });
      assert.equal(new Set(samples.map(row => JSON.stringify(row))).size, 1, `${width}px loaded toolbar oscillates: ${JSON.stringify(samples)}`);
      if (width >= 600) assert.ok(samples[0].scrollWidth <= samples[0].clientWidth + 1, `${width}px loaded toolbar overflows: ${JSON.stringify(samples[0])}`);
    }
    await page.setViewportSize({ width: 625, height: 780 }); await settle(page);
    assert.equal(await page.locator('#page-bridge-open, #page-bridge-dialog').count(), 0, 'MCP uses the settings window');
    assert.equal(await page.locator('#brand-about').isVisible(), false);
    assert.equal(await page.locator('#open > span').isVisible(), false, 'right-side labels shrink before left-side view labels');
    assert.equal(await page.locator('#channel-select > span').isVisible(), true);
    await page.screenshot({ path: path.join(screenshots, `topbar-coordinated-${browserName}.png`) });
    await page.locator('#settings-open').click(); await page.locator('#settings-tab-appearance').click();
    checkpoint('switch to English');
    await page.locator('#language-choice').click(); await page.locator('#language-choice-menu [data-value=en]').click();
    await page.waitForFunction(() => document.documentElement.lang === 'en'); await page.locator('#settings-close').click();
    await page.waitForFunction(() => !document.querySelector('#settings').open);
    for (const width of [625, 620, 621, 765, 766, 900, 1280]) {
      checkpoint('English toolbar frames', {width});
      await page.setViewportSize({ width, height: 780 }); await settle(page);
      const widths = await page.evaluate(async () => {
        const values = [];
        const start = performance.now();
        while (values.length < 4 || performance.now() - start < 240) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const bar = document.querySelector('.topbar');
          values.push([document.querySelector('#open').getBoundingClientRect().width, bar.scrollWidth, bar.clientWidth]);
        }
        return values;
      });
      assert.equal(new Set(widths.map(value => JSON.stringify(value))).size, 1, `${width}px English toolbar changes width after settling`);
      assert.ok(widths[0][1] <= widths[0][2] + 1, `${width}px English toolbar clips its controls`);
    }
  }, { viewport: { width: 625, height: 780 }, reducedMotion: 'no-preference' });

  await check('topbar collapses brand then right actions then view labels without drag reversals', async page => {
    const entry = listing.entries.find(item => item.name === 'ci_h264_smoke.mp4');
    await page.evaluate(async id => window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({ slot: 'A', id }), entry.id);
    await page.evaluate(() => document.fonts.ready);
    const read = () => page.evaluate(() => {
      const visible = selector => { const element = document.querySelector(selector); return getComputedStyle(element).display !== 'none' && element.getBoundingClientRect().width > 0; };
      const bar = document.querySelector('.topbar');
      return { width: innerWidth, brand: visible('#brand-about'), share: visible('#workspace-share > span'), open: visible('#open > span'),
        pixel: visible('#pixel-size > span'), channel: visible('#channel-select > span'), zoom: visible('#zoom-select-value'),
        overflow: bar.scrollWidth > bar.clientWidth + 1 };
    });
    const shrink = [], grow = [];
    for (const direction of ['shrink', 'grow']) {
      const widths = Array.from({ length: 76 }, (_, index) => 1100 - index * 8);
      if (direction === 'grow') widths.reverse();
      const rows = direction === 'shrink' ? shrink : grow;
      await page.evaluate(() => {
        window.__topbarDragFrames = [];
        let handle;
        const sample = () => {
          const visible = selector => { const element = document.querySelector(selector); return getComputedStyle(element).display !== 'none' && element.getBoundingClientRect().width > 0; };
          window.__topbarDragFrames.push({ brand: visible('#brand-about'), share: visible('#workspace-share > span'), open: visible('#open > span'),
            pixel: visible('#pixel-size > span'), channel: visible('#channel-select > span'), zoom: visible('#zoom-select-value') });
          handle = requestAnimationFrame(sample);
        };
        handle = requestAnimationFrame(sample); window.__stopTopbarDrag = () => cancelAnimationFrame(handle);
      });
      for (const width of widths) {
        await page.setViewportSize({ width, height: 786 }); await settle(page);
        const state = await read(); rows.push(state);
        if (!state.share || !state.open) assert.equal(state.brand, false, `brand must shrink first: ${JSON.stringify(state)}`);
        if (!state.pixel || !state.channel || !state.zoom) assert.ok(!state.brand && !state.share && !state.open, `view labels must shrink last: ${JSON.stringify(state)}`);
        if (width >= 600) assert.equal(state.overflow, false, `${width}px toolbar overflows during ${direction}`);
        const previous = rows.at(-2);
        if (previous) for (const label of ['brand', 'share', 'open', 'pixel', 'channel', 'zoom']) {
          if (direction === 'shrink' && !previous[label]) assert.equal(state[label], false, `${label} reappeared while narrowing`);
          if (direction === 'grow' && previous[label]) assert.equal(state[label], true, `${label} disappeared while widening`);
        }
      }
      const frames = await page.evaluate(() => { window.__stopTopbarDrag(); return window.__topbarDragFrames; });
      for (let index = 1; index < frames.length; index++) for (const label of ['brand', 'share', 'open', 'pixel', 'channel', 'zoom']) {
        if (direction === 'shrink' && !frames[index - 1][label]) assert.equal(frames[index][label], false, `${label} flashed visible during narrowing frame ${index}`);
        if (direction === 'grow' && frames[index - 1][label]) assert.equal(frames[index][label], true, `${label} flashed hidden during widening frame ${index}`);
      }
    }
    assert.ok(shrink.some(state => !state.brand && state.share && state.open), 'brand disappears before either right action');
    const boundary = shrink.find(state => !state.share); assert.ok(boundary);
    let threshold = boundary.width;
    for (let width = boundary.width + 16; width >= boundary.width; width--) {
      await page.setViewportSize({ width, height: 786 }); await settle(page);
      if (!(await read()).share) { threshold = width; break; }
    }
    for (let index = 0; index < 16; index++) {
      await page.setViewportSize({ width: threshold + (index % 2 ? -1 : 1), height: 786 }); await settle(page);
      assert.equal((await read()).share, false, 'one-pixel drag jitter must not flash the share label');
    }
    await page.setViewportSize({ width: threshold + 16, height: 786 }); await settle(page);
    assert.equal((await read()).share, true, 'share text returns when there is clear room');
    await page.setViewportSize({ width: 813, height: 786 }); await settle(page);
    await page.locator('.topbar').screenshot({ path: path.join(screenshots, `topbar-drag-stable-${browserName}.png`) });
  }, { reducedMotion: 'no-preference', deviceScaleFactor: 2, checkTimeoutMs:120000 });

  await check('numeric controls keep hover across icon, gap, value and outer padding', async page => {
    await page.locator('#file-A').setInputFiles(path.join(fixtures,'ci_h264_smoke.mp4'));
    await page.waitForFunction(()=>!window.voidPlayer.getState().busy && !document.querySelector('#timeline').disabled);
    await panels(page,false); await page.locator('#toggle-analysis-overlay').click();
    await page.locator('#bitstream-boundaries').waitFor({ state: 'visible' });
    const heights = await page.locator('#analysis-overlay-panel').evaluate(panel =>
      ['#bitstream-mode [data-mode="sizes"]', '#bitstream-boundaries'].map(id => panel.querySelector(id).getBoundingClientRect().height));
    assert.equal(heights[0], heights[1], 'mode choices match the display controls in height');
    const read=control=>control.evaluate(e=>({fill:getComputedStyle(e).backgroundColor,edge:getComputedStyle(e).boxShadow}));
    const finish=control=>control.evaluate(e=>Promise.all(e.getAnimations().map(a=>a.finished)));
    for(const theme of ['dark','light']) {
      await page.emulateMedia({colorScheme:theme});
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);await settle(page);
      for(const id of ['zoom-select','bitstream-opacity']) {
        const control=page.locator(`#${id}-control`),trigger=page.locator(`#${id}`),value=page.locator(`#${id}-value`);
        assert.equal(await control.getAttribute('data-disabled'),'false');
        await page.mouse.move(0,0);await finish(control);const idle=await read(control);
        await trigger.hover();await finish(control);const hovered=await read(control);
        assert.notEqual(hovered.fill,idle.fill);assert.equal(hovered.edge,'none','hover uses fill without an extra border');
        const box=await control.boundingBox(),iconBox=await trigger.boundingBox(),valueBox=await value.boundingBox();
        const misses=await control.evaluate(e=>{
          const r=e.getBoundingClientRect(),misses=[];
          for(let x=r.left+1;x<r.right;x++) {
            const hit=document.elementFromPoint(x,r.top+r.height/2);
            if(!hit?.closest('button')||!e.contains(hit.closest('button'))||getComputedStyle(hit).cursor!=='pointer')misses.push(x-r.left);
          }
          return misses;
        });
        assert.deepEqual(misses,[],`${id}: every point across the control hits a button with a pointer cursor`);
        assert.ok(Math.abs(iconBox.x-box.x)<1&&Math.abs(iconBox.x+iconBox.width-valueBox.x)<1&&Math.abs(valueBox.x+valueBox.width-box.x-box.width)<1,'icon and value hit areas meet and fill the complete width');
        const gap=(iconBox.x+iconBox.width+valueBox.x)/2, y=box.y+box.height/2;
        for(const x of [box.x+2,iconBox.x+iconBox.width/2,gap,valueBox.x+valueBox.width/2,box.x+box.width-2]) {
          await page.mouse.move(x,y);await finish(control);
          assert.deepEqual(await read(control),hovered,`${theme} ${id}: the entire control keeps the same hover`);
        }
        await page.mouse.move(gap,y);await finish(control);
        await page.screenshot({path:path.join(screenshots,`${browserName}-${id}-hover-gap-${theme}.png`),clip:{x:Math.max(0,box.x-20),y:Math.max(0,box.y-10),width:box.width+40,height:box.height+20}});
        await trigger.click();await page.locator(`#${id}-menu`).waitFor({state:'visible'});await page.keyboard.press('Escape');
        const label=await value.textContent();await value.click();
        await page.locator(`#${id}-input`).waitFor({state:'visible'});await page.locator(`#${id}-input`).press('Escape');
        assert.equal(await value.textContent(),label,'direct editing remains available and Escape cancels');
      }
    }
    await page.locator('#bitstream-close').click();
    await page.setViewportSize({width:320,height:800});await settle(page);
    const compact=await page.locator('#zoom-select-control').boundingBox(),compactButton=await page.locator('#zoom-select').boundingBox();
    assert.ok(Math.abs(compact.width-compactButton.width)<1,'compact zoom icon fills its entire control');
  });

  await check('picture overlay opacity is linear from zero to full coverage', async page => {
    // Pixel inspection must not switch this 2D overlay from GPU to CPU midway
    // through the comparison: fractional clip edges differ between rasterizers.
    await page.evaluate(()=>{
      const original=HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext=function(type,options){
        return original.call(this,type,type==='2d'&&this.classList.contains('analysis-picture-overlay')?{...options,willReadFrequently:true}:options);
      };
    });
    let analysisRequests=0;
    page.on('request',request=>{if(request.url().includes('/api/bitstream-analysis/'))analysisRequests++;});
    const media=listing.entries.find(entry=>entry.name==='ci_h264_smoke.mp4');
    await page.evaluate(id=>window.voidPlayer.tools.find(t=>t.name==='load_library_item').execute({id,slot:'A'}),media.id);
    await page.waitForFunction(()=>!window.voidPlayer.getState().busy && !document.querySelector('#timeline').disabled);
    await panels(page,false);await page.locator('#toggle-analysis-overlay').click();
    await page.waitForFunction(()=>Number(document.querySelector('#bitstream-overlay-A')?.dataset.blocks)>0,undefined,{timeout:30000});
    if(await page.locator('#bitstream-boundaries').getAttribute('aria-pressed')==='true')await page.locator('#bitstream-boundaries').click();
    // Compare final browser pixels over two known underlays. Reading only the
    // CSS opacity would miss an additional alpha baked into the canvas colors.
    await page.addStyleTag({content:'#stage-A {background:var(--opacity-test-background,#fff)!important;} #image-A, #grid-A, #grid-label-A, #stage-A .frame-presentation {visibility:hidden!important;}'});
    const sampleScreenshot=async point=>{
      const png=await page.screenshot();
      return page.evaluate(async({png,point})=>{
        const bitmap=await createImageBitmap(new Blob([new Uint8Array(png)],{type:'image/png'}));
        const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
        const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);bitmap.close();
        return [...ctx.getImageData(Math.floor(point.x*canvas.width/innerWidth),Math.floor(point.y*canvas.height/innerHeight),1,1).data].slice(0,3);
      },{png:[...png],point});
    };
    for(const mode of ['qp','modes']) {
      await page.locator(`#bitstream-mode [data-mode="${mode}"]`).click();
      const point=await page.locator('#bitstream-overlay-A').evaluate(canvas=>{
        const ctx=canvas.getContext('2d'),pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data,r=canvas.getBoundingClientRect();
        for(let y=Math.floor(canvas.height*.25);y<canvas.height*.65;y++)for(let x=Math.floor(canvas.width*.25);x<canvas.width*.65;x++) {
          const offset=(y*canvas.width+x)*4;
          if(pixels[offset+3]!==255)continue;
          let solid=true;
          for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)for(let c=0;c<4;c++)if(pixels[((y+dy)*canvas.width+x+dx)*4+c]!==pixels[offset+c])solid=false;
          if(solid)return {x:r.left+(x+.5)*r.width/canvas.width,y:r.top+(y+.5)*r.height/canvas.height,color:[...pixels.slice(offset,offset+3)]};
        }
        return null;
      });
      assert.ok(point,`${mode}: fill interiors contain fully opaque pixels`);
      for(const opacity of [0,50,100]) {
        await page.locator('#bitstream-opacity').click();await page.locator(`#bitstream-opacity-menu [data-value="${opacity}"]`).click();
        await page.mouse.move(0,0);
        for(const underlay of [0,255]) {
          await page.locator('#stage-A').evaluate((e,value)=>e.style.setProperty('--opacity-test-background',`rgb(${value},${value},${value})`),underlay);
          await settle(page);
          const actual=await sampleScreenshot(point),expected=point.color.map(c=>c*opacity/100+underlay*(1-opacity/100));
          actual.forEach((c,index)=>assert.ok(Math.abs(c-expected[index])<=3,`${mode} ${opacity}% over ${underlay}: ${actual} vs ${expected}`));
          if(opacity===100&&underlay===0)await page.screenshot({path:path.join(screenshots,`${browserName}-${mode}-opaque.png`)});
        }
      }
    }
    const toggle=page.locator('#bitstream-labels');
    assert.equal(await toggle.getAttribute('aria-pressed'),'false','block labels start off');
    assert.deepEqual(await page.locator('#bitstream-display .bitstream-layer-buttons button').evaluateAll(items=>items.map(el=>el.id)),
      ['bitstream-size-fill', 'bitstream-boundaries', 'bitstream-labels'], 'display groups the three independent block controls');
    const requestsBeforeLabels=analysisRequests,positionBeforeLabels=await page.evaluate(()=>window.voidPlayer.getState().positionUs);
    for(const mode of ['qp','modes']) {
      await page.locator(`#bitstream-mode [data-mode="${mode}"]`).click();
      await page.waitForFunction(()=>!document.getAnimations().some(a=>a.playState==='running'&&a.effect?.getComputedTiming().iterations!==Infinity));
      const plain=await page.locator('#bitstream-overlay-A').evaluate(c=>{window.overlayPlain={width:c.width,height:c.height,bytes:c.getContext('2d').getImageData(0,0,c.width,c.height).data,viewport:window.voidPlayer.getViewport(),image:document.querySelector('#image-A').getBoundingClientRect().toJSON()};return c.toDataURL();});
      await toggle.click();
      await page.waitForFunction(()=>Number(document.querySelector('#bitstream-overlay-A').dataset.labels)>0);
      const labeled=await page.locator('#bitstream-overlay-A').evaluate(c=>c.toDataURL());
      assert.notEqual(labeled,plain,`${mode}: enabling labels paints real text pixels`);
      await page.mouse.move(0,0);
      await page.screenshot({path:path.join(screenshots,`${browserName}-${mode}-block-labels.png`)});
      await page.setViewportSize({width:220,height:800});
      await page.waitForFunction(()=>document.querySelector('#bitstream-overlay-A').dataset.labels==='0');
      await page.setViewportSize({width:1000,height:800});
      await page.waitForFunction(()=>Number(document.querySelector('#bitstream-overlay-A').dataset.labels)>0);
      await toggle.click();
      await page.waitForFunction(()=>!document.getAnimations().some(a=>a.playState==='running'&&a.effect?.getComputedTiming().iterations!==Infinity));
      await settle(page);
      const restored=await page.locator('#bitstream-overlay-A').evaluate(c=>{
        const p=window.overlayPlain,bytes=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        let count=0,max=0;const examples=[];for(let i=0;i<bytes.length;i++)if(bytes[i]!==p.bytes[i]){count++;max=Math.max(max,Math.abs(bytes[i]-p.bytes[i]));if(examples.length<8)examples.push([i,bytes[i],p.bytes[i]]);}
        return {count,max,examples,beforeImage:p.image,afterImage:document.querySelector('#image-A').getBoundingClientRect().toJSON(),beforeSize:[p.width,p.height],afterSize:[c.width,c.height],before:p.viewport,after:window.voidPlayer.getViewport()};
      });
      assert.equal(restored.count,0,`turning labels off restores every original pixel: ${JSON.stringify(restored)}`);
    }
    assert.equal(await page.evaluate(()=>window.voidPlayer.getState().positionUs),positionBeforeLabels,'text controls never seek');
    assert.equal(analysisRequests,requestsBeforeLabels,'text controls reuse the cached block analysis');
  },{viewport:{width:1000,height:800},deviceScaleFactor:2});

  await check('timeline preview floats above video without seeking and closes with settings', async page => {
    await page.locator('#file-A').setInputFiles(path.join(fixtures,'ci_h264_smoke.mp4'));
    await page.waitForFunction(()=>!window.voidPlayer.getState().busy && !document.querySelector('#timeline').disabled);
    await panels(page,false); await settle(page);
    const position=await page.evaluate(()=>window.voidPlayer.getState().positionUs);
    const preview=page.locator('#timeline-preview');
    for(const width of [1000,448,320,220]) {
      await page.setViewportSize({width,height:800}); await settle(page);
      const rail=await page.locator('#timeline').boundingBox();
      for(const fraction of [.01,.5,.99]) {
        await page.mouse.move(rail.x+rail.width*fraction,rail.y+rail.height/2);
        await preview.waitFor({state:'visible'});
        assert.equal(await preview.evaluate(e=>e.matches(':popover-open')),true,'preview escapes the transport backdrop root');
        assert.match(await preview.innerText(),/^\d{2}:\d{2}\.\d{3}$/);
        const rect=await preview.boundingBox();
        assert.ok(rect.x>=7 && rect.x+rect.width<=width-7,'time capsule remains inside the viewport');
        assert.ok(Math.abs(rect.y+rect.height-(rail.y+rail.height/2-9))<1,'glass pointer stays close to the visible rail');
        const tick=await page.locator('#timeline-hover').boundingBox();
        assert.ok(tick&&Math.abs(tick.y+tick.height/2-(rail.y+rail.height/2))<1,'hover tick is centered on the rail');
        assert.ok(tick.y>rect.y+rect.height+3,'hover tick stays separate from the glass pointer');
      }
      assert.equal(await page.evaluate(()=>window.voidPlayer.getState().positionUs),position,'hover never seeks');
    }
    await page.keyboard.press('Tab'); await page.locator('#timeline').focus();
    assert.equal(await page.locator('#timeline').evaluate(e=>document.activeElement===e),true);
    assert.deepEqual(await page.locator('#timeline').evaluate(e=>{
      const s=getComputedStyle(e);return [s.backgroundColor,s.boxShadow,s.outlineStyle];
    }),['rgba(0, 0, 0, 0)','none','none'],'keyboard focus does not paint the oversized timeline hit area');
    await page.locator('#settings-open').press('Enter');
    await preview.waitFor({state:'hidden'});
    assert.equal(await preview.evaluate(e=>e.matches(':popover-open')),false,'opening a modal clears the floating preview');
    await page.locator('#settings-close').click();
    await page.waitForFunction(()=>!document.querySelector('#settings').open);
    const rail=await page.locator('#timeline').boundingBox();
    await page.mouse.move(rail.x+rail.width/2,rail.y+rail.height/2);await preview.waitFor({state:'visible'});
    await page.mouse.move(0,0);await preview.waitFor({state:'hidden'});
    await page.locator('#timeline-hover').waitFor({state:'hidden'});
  });

  await check('timeline preview stays stable while indexing extends duration', async page => {
    await page.locator('#file-A').setInputFiles(path.join(fixtures,'ci_h264_smoke.mp4'));
    await page.waitForFunction(()=>!window.voidPlayer.getState().busy && !document.querySelector('#timeline').disabled);
    await panels(page,false); await settle(page);
    const rail=await page.locator('#timeline').boundingBox(), clientX=Math.round(rail.x+rail.width/2);
    await page.mouse.move(clientX,rail.y+rail.height/2);
    await page.locator('#timeline-preview').waitFor({state:'visible'});
    const result=await page.evaluate(async clientX=>{
      const input=document.querySelector('#timeline'), output=document.querySelector('#timeline-preview');
      const time=output.querySelector('time'), text=time.firstChild;
      const toggles=[],samples=[];
      const toggle=event=>toggles.push(event.newState);
      output.addEventListener('beforetoggle',toggle);
      const painted=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      for(const [max,label] of [[59000000,'00:59.000'],[119000000,'01:59.000'],[12000000000,'200:00.000']]) {
        input.max=String(max); document.querySelector('#duration').textContent=label;
        // A sibling list can scroll as newly indexed files arrive.
        document.querySelector('#source-list').dispatchEvent(new Event('scroll'));
        await painted();
        const r=input.getBoundingClientRect();
        const ms=Math.floor(Math.round(Math.max(0,Math.min(1,(clientX-r.left)/r.width))*max)/1000);
        const expected=`${Math.floor(ms/60000).toString().padStart(2,'0')}:${Math.floor(ms/1000%60).toString().padStart(2,'0')}.${(ms%1000).toString().padStart(3,'0')}`;
        samples.push({visible:!output.hidden&&output.matches(':popover-open'),text:output.textContent,expected,sameNodes:output.querySelector('time')===time&&time.firstChild===text});
      }
      input.disabled=true; await painted();
      const hiddenOnDisable=output.hidden&&!output.matches(':popover-open');
      input.disabled=false; input.max='15000000000'; await painted();
      const staysHidden=output.hidden&&!output.matches(':popover-open');
      // A move queued just before leave must not resurrect the bubble.
      input.dispatchEvent(new PointerEvent('pointermove',{clientX,bubbles:true}));
      input.dispatchEvent(new PointerEvent('pointerleave'));
      await painted();
      const cancelled=output.hidden&&!output.matches(':popover-open');
      output.removeEventListener('beforetoggle',toggle);
      return {samples,toggles,hiddenOnDisable,staysHidden,cancelled};
    },clientX);
    for(const sample of result.samples) {
      assert.equal(sample.visible,true,'index growth never closes/reopens the material');
      assert.equal(sample.text,sample.expected,'a stationary pointer follows the new indexed duration');
      assert.equal(sample.sameNodes,true,'the time label stays mounted across indexing updates');
    }
    assert.deepEqual(result.toggles,['closed'],'only disabling the source closes the preview');
    assert.ok(result.hiddenOnDisable&&result.staysHidden&&result.cancelled,'loading and queued work cannot resurrect a dismissed preview');
  });

  await check('toast entrance animates and respects reduced motion', async page => {
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(() => {
      window.toastMidpoint=null;
      const observe=new MutationObserver(records=>{
        const toast=records.flatMap(record=>[...record.addedNodes]).find(node=>node instanceof HTMLElement && node.classList.contains('toast-warning'));
        if(!toast)return;
        observe.disconnect();
        // A 120ms entrance can finish before the next frame on a throttled
        // headless browser. Hold its actual animation at the midpoint to test
        // the painted state, then resume and verify normal class cleanup.
        const animation=toast.getAnimations().find(a=>a.animationName==='toast-appear');
        if(!animation) { window.toastMidpoint={opacity:1,animations:[]}; return; }
        animation.pause(); animation.currentTime=Number(animation.effect.getTiming().duration)/2;
        requestAnimationFrame(()=>{
          window.toastMidpoint={opacity:+getComputedStyle(toast).opacity,animations:toast.getAnimations().map(a=>a.animationName)};
          animation.play();
        });
      });
      observe.observe(document.body,{subtree:true,childList:true});
      void window.voidPlayer.loadFile('B',new File(['invalid'],'animated-toast.flv')).catch(()=>{});
    });
    await page.waitForFunction(()=>window.toastMidpoint);
    const midpoint=await page.evaluate(()=>window.toastMidpoint);
    assert.ok(midpoint.animations.includes('toast-appear') && midpoint.opacity>0 && midpoint.opacity<1,'entrance paints intermediate opacity');
    const warning=page.locator('.toast-warning');
    await page.waitForFunction(()=>!document.querySelector('.toast-warning')?.classList.contains('toast-enter'));
    assert.equal(await warning.evaluate(el=>+getComputedStyle(el).opacity),1);
    assert.equal(await warning.evaluate(el=>el.classList.contains('toast-enter')),false,'finished entrance cleans its animation class');
    await warning.locator('.toast-close').click(); await warning.waitFor({state:'detached'});
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>window.voidPlayer.loadFile('B',new File(['invalid'],'reduced-toast.flv')).catch(()=>{}));
    await warning.waitFor({state:'visible'});
    assert.deepEqual(await warning.evaluate(el=>({opacity:getComputedStyle(el).opacity,animations:el.getAnimations().length,enter:el.classList.contains('toast-enter')})),{opacity:'1',animations:0,enter:false});
  });

  await check('analysis pause and repeated resume do not emit warning toasts', async page => {
    const media=listing.entries.find(entry=>entry.name==='ci_h264_smoke.mp4');
    await page.evaluate(id=>window.voidPlayer.tools.find(tool=>tool.name==='load_library_item').execute({id,slot:'A'}),media.id);
    let release; const gate=new Promise(resolve=>{release=resolve;});
    const pattern='**/api/bitstream-analysis/requests/*';
    await page.route(pattern,async route=>{
      if(route.request().method()==='GET')await gate;
      await route.continue().catch(()=>{});
    });
    try {
      await page.evaluate(()=>{
        window.pauseWarnings=[];
        new MutationObserver(records=>{
          for(const node of records.flatMap(record=>[...record.addedNodes]))if(node instanceof HTMLElement && node.classList.contains('toast-warning'))window.pauseWarnings.push(node.textContent);
        }).observe(document.body,{subtree:true,childList:true});
      });
      await page.locator('#toggle-analysis').click();
      await page.locator('#analysis-diagrams [data-value=nalu-size]').click();
      const action=page.locator('#analysis-status-items .analysis-progress-action[data-slot=A]');
      for(let cycle=0;cycle<3;cycle++) {
        await page.waitForFunction(()=>window.voidPlayer.tools.find(tool=>tool.name==='get_bitstream_analysis_state').execute({slot:'A'}).state==='pending');
        await action.click();
        await page.waitForFunction(()=>window.voidPlayer.tools.find(tool=>tool.name==='get_bitstream_analysis_state').execute({slot:'A'}).state==='paused');
        await settle(page);
        assert.deepEqual(await page.evaluate(()=>window.pauseWarnings),[],'intentional cancellation never flashes a warning');
        if(cycle<2)await action.click();
      }
      assert.equal(await page.locator('.toast-warning').count(),0);
      await page.screenshot({path:path.join(screenshots,`${browserName}-analysis-pause-without-warning.png`)});
    } finally {release(); await page.unroute(pattern);}
  });

  await check('warning toasts remain above settings and clickable before and after modal opens', async page => {
    const triggerWarning = () => page.evaluate(() => window.voidPlayer.loadFile('B', new File(['invalid'], 'broken.flv')).catch(() => {}));
    const warning = page.locator('.toast-warning');
    const assertTop = async () => {
      await warning.waitFor({ state: 'visible' });
      await settle(page);
      assert.equal(await warning.locator('.toast-close').evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), true, 'toast receives pointer events above modal backdrop');
    };
    await triggerWarning();
    await page.locator('#settings-open').click();
    await page.locator('#settings .toast-warning').waitFor();
    await warning.locator('.toast-message').evaluate(el => { el.textContent = 'Long playback warning. '.repeat(8); });
    const originalSize = page.viewportSize();
    for (const width of [1280, 620, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await assertTop();
      assert.equal(await warning.evaluate(toast => {
        const message = toast.getBoundingClientRect(), tabs = document.querySelector('.settings-navigation').getBoundingClientRect();
        return message.top >= tabs.bottom || message.bottom <= tabs.top || message.left >= tabs.right;
      }), true, `persistent warning leaves the settings tabs usable at ${width}px`);
    }
    await page.setViewportSize(originalSize);
    await warning.locator('.toast-close').click();
    await warning.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#settings').evaluate(el => el.open), true);
    await triggerWarning();
    await assertTop();
    await warning.locator('.toast-action').click();
    await page.locator('#settings[open] #settings-tab-logs[aria-selected=true]').waitFor();
    assert.equal(await page.locator('#settings-pane-logs').isVisible(), true);
    await warning.waitFor({ state: 'detached' });
    await triggerWarning();
    await page.locator('#settings-close').click();
    await page.waitForFunction(() => !document.querySelector('#settings').open);
    await assertTop();
    await warning.locator('.toast-close').click();
    await warning.waitFor({ state: 'detached' });
  });

  await check('HLG Dolby sample uses managed SDR preview and preserves browser compatibility', async page => {
    const id = listing.entries.find(item => item.name === 'dolby_hlg_1080p30.mp4').id;
    // Read the sample's mdhd clocks independently of the application parser.
    // CI generates a video-only sample; the locally synced original also has audio.
    const bytes = await readFile(path.join(fixtures, 'dolby_hlg_1080p30.mp4'));
    const boxes = (start, end) => {
      const rows = [];
      while (start < end) {
        assert.ok(start + 8 <= end);
        const length = bytes.readUInt32BE(start), header = length === 1 ? 16 : 8;
        const size = length === 1 ? Number(bytes.readBigUInt64BE(start + 8)) : length || end - start;
        assert.ok(Number.isSafeInteger(size) && size >= header && start + size <= end);
        rows.push({type:bytes.toString('ascii',start+4,start+8), data:start+header, end:start+size});
        start += size;
      }
      return rows;
    };
    const moov = boxes(0, bytes.length).find(box => box.type === 'moov'); assert.ok(moov);
    const clocks = boxes(moov.data, moov.end).filter(box => box.type === 'trak').map(track => {
      const mdia = boxes(track.data, track.end).find(box => box.type === 'mdia'); assert.ok(mdia);
      const children = boxes(mdia.data, mdia.end), mdhd = children.find(box => box.type === 'mdhd'), hdlr = children.find(box => box.type === 'hdlr');
      assert.ok(mdhd && hdlr);
      const scale = bytes.readUInt32BE(mdhd.data + (bytes[mdhd.data] === 1 ? 20 : 12)); assert.ok(scale > 0);
      return {type:bytes.toString('ascii',hdlr.data+8,hdlr.data+12), text:`1/${scale} s`};
    });
    const expectedClocks = ['vide', 'soun'].flatMap(type => clocks.filter(clock => clock.type === type).map(clock => clock.text));
    assert.ok(clocks.some(clock => clock.type === 'vide'));
    const managed = await page.evaluate(async id => {
      const tool = name => window.voidPlayer.tools.find(t => t.name === name);
      await tool('set_review_color_mode').execute({ mode: 'reference' });
      await tool('set_reference_decode').execute({decoder:'software',depth:2});
      await tool('load_library_item').execute({ id, slot: 'A' });
      return window.voidPlayer.getState();
    }, id);
    assert.equal(managed.error,null);assert.ok(!managed.tracks[0].failure);
    assert.equal(managed.tracks[0].output.color.transfer,'hlg');assert.ok(managed.tracks[0].output.yuv.bitDepth>=10);
    assert.equal(managed.tracks[0].presentation.actualTarget,'sdr');
    assert.equal(await page.locator('.toast-warning').count(),0);
    await page.locator('#toggle-inspector').click();
    await page.locator('#inspect-decoder-concurrency').waitFor({ state: 'visible' });
    const containerFacts = await page.locator('[data-metadata-group=container] dd').allTextContents();
    assert.deepEqual(containerFacts, ['MP4', ...expectedClocks], 'library playback retains the actual HLG sample stream clocks');
    await page.locator('#toggle-analysis').click();
    await page.locator('#analysis-diagrams [data-value="bitrate"]').waitFor({ state: 'visible' });
    for (const button of await page.locator('#analysis-diagrams [data-value]').all()) {
      const enabled = await button.getAttribute('aria-pressed') === 'true';
      if (enabled !== (await button.getAttribute('data-value') === 'bitrate')) await button.click();
    }
    await page.locator('#analysis-resize').press('Home');
    const canvas = page.locator('#analysis-canvas');
    await canvas.waitFor();
    await page.waitForFunction(() => {
      const charts = document.querySelector('.analysis-charts');
      return charts.scrollHeight > charts.clientHeight;
    });
    for (const multiple of [false, true]) {
      if (multiple) await page.locator('#analysis-diagrams [data-value="size"]').click();
      await page.locator('.analysis-charts').evaluate(el => {el.scrollTop = 0;});
      const plot = await canvas.boundingBox(), port = await page.locator('.analysis-charts').boundingBox();
      await page.mouse.move(plot.x + plot.width / 2, (plot.y + Math.min(port.y + port.height, plot.y + plot.height)) / 2);
      await page.mouse.wheel(0, 60);
      await page.waitForFunction(() => document.querySelector('.analysis-charts').scrollTop > 0);
    }
    await page.locator('#analysis-load-metrics [data-metric="qp"]').click();
    await page.waitForFunction(() => Number(document.querySelector('#analysis-canvas').dataset.qpPoints) > 0);
    await page.locator('#toggle-analysis').click();
    const inspectorResize = page.locator('#inspector-resize');
    await inspectorResize.press('Home');
    await settle(page);
    for (const value of ['1920 × 1080','FFmpeg WASM']) {
      const layout = await page.locator('[data-metadata-group=video] dd').filter({hasText:value}).evaluate(el => {
        const range = document.createRange(); range.selectNodeContents(el);
        return {lines:range.getClientRects().length, left:el.getBoundingClientRect().left, labelEnd:el.previousElementSibling.getBoundingClientRect().right};
      });
      assert.equal(layout.lines, 1, `${value} fits on one line beside its short label at minimum panel width`);
      assert.ok(layout.left >= layout.labelEnd, 'the value does not overlap its label');
    }

    assert.equal(await page.locator('#inspect-decoder-concurrency').isVisible(), true);
    assert.equal(await page.locator('#inspect-decoder-threads').textContent(), String(managed.tracks[0].decoderThreads));
    assert.equal(await page.locator('#inspect-decoder-contexts').textContent(), String(managed.tracks[0].decoderFrameContexts));
    assert.ok(managed.tracks[0].decoderThreads > 0 && managed.tracks[0].decoderFrameContexts > 0);
    await page.locator('#settings-open').click();await page.locator('#settings-tab-performance').click();
    await page.locator('[data-color-mode=browser]').click();
    await page.waitForFunction(() => { const state = window.voidPlayer.getState(); return state.colorMode === 'browser' && !state.busy; });
    await page.locator('#settings-close').click();

    await page.waitForFunction(() => window.voidPlayer.getState().tracks[0].trackMetadata !== undefined);
    const nativeState = await page.evaluate(() => window.voidPlayer.getState());
    assert.deepEqual(await page.locator('[data-metadata-group=container] dd').allTextContents(), containerFacts,
      'decoder changes preserve the same JS container clocks');
    assert.equal(await page.locator('#inspect-decoder-concurrency').isVisible(), nativeState.tracks[0].decoder === 'ffmpeg-wasm');
    const performanceRows = page.locator('#inspect-playback dd');
    assert.equal(await page.locator('[data-frame-timing] + section #inspect-playback-title').textContent(), '播放性能');
    assert.deepEqual(await performanceRows.allTextContents(), ['—', '—', '—', '—', '—']);
    await page.locator('#play').click();
    // A virtual runner uses software WebGPU; HDR display output is checked separately.
    // This checks eventual UI playback; the separate benchmarks check speed.
    try {
      await page.waitForFunction(() => {
        const state = window.voidPlayer.getState();
        return state.positionUs > 500000 || state.error !== null;
      }, undefined, { timeout: 60000 });
    } catch (error) {
      console.error('HLG browser playback stalled', await page.evaluate(() => ({
        state: window.voidPlayer.getState(),
        canvases: [...document.querySelectorAll('canvas[data-color-executor]')].map(c => ({ executor: c.dataset.colorExecutor, performance: c.dataset.colorPerformance })),
      })));
      throw error;
    }
    await page.locator('#play').click();
    const state = await page.evaluate(() => window.voidPlayer.getState());
    assert.ok(state.positionUs > 500000, 'HLG browser playback advances through real frames');
    assert.ok(state.tracks[0].frame && !state.tracks[0].failure);
    assert.equal(state.error, null);
    const values = await performanceRows.allTextContents();
    assert.match(values[0], /^\d+\.\d{2}×$/);
    assert.ok(parseFloat(values[1]) > 0, 'playing the track records presented frames');
    assert.match(values[2], /^\d+$/);
    assert.match(values[3], /^\d+\.\d{2} ms$/);
    assert.match(values[4], /^\d+ \/ \d+$/);
    await page.screenshot({ path: path.join(screenshots, `${browserName}-dolby-browser-color.png`) });
    await page.locator('#inspect-playback').scrollIntoViewIfNeeded();
    await page.locator('#inspector-panel').screenshot({ path: path.join(screenshots, `${browserName}-track-performance.png`) });
    const replacement = listing.entries.find(item => item.name === 'ci_h264_smoke.mp4').id;
    const previousStats = await page.locator('#inspect-playback').elementHandle();
    await page.locator('#remove-track-A').click();
    await page.evaluate(async id => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ id, slot: 'A' }), replacement);
    // Removing the last track closes the inspector. Reopen it to publish the replacement's metadata and statistics.
    if (await page.locator('#toggle-inspector').getAttribute('aria-expanded') !== 'true') await page.locator('#toggle-inspector').click();
    await page.waitForFunction(previous => !previous.isConnected, previousStats);
    await page.locator('#inspect-playback').waitFor({ state: 'attached' });
    await previousStats.dispose();
    assert.deepEqual(await performanceRows.allTextContents(), ['—', '—', '—', '—', '—'], 'replacement does not inherit playback metrics');
  });

  await check('paused AV1 frame retains its pixels and aspect ratio after hiding and showing', async page => {
    await page.setViewportSize({ width: 791, height: 797 });
    const id = listing.entries.find(item => item.name === 'av1_10s_1920x1080.webm').id;
    await page.evaluate(async id => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ id, slot: 'A' }), id);
    await panels(page, true);
    await settle(page);
    const executor = await page.locator('#canvas-A').getAttribute('data-color-executor');
    const surface = page.locator('#stage-A .frame-presentation[role="img"]');
    const geometry = () => surface.evaluate(c => ({ width: c.width, height: c.height, box: [c.clientWidth, c.clientHeight] }));
    // The transport overlays the canvas, so exclude its icons from the frame pixel comparison.
    const capture = () => surface.screenshot({ style: '.transport-dock { visibility: hidden !important; }' });
    const before = await geometry();
    const pixels = await capture();
    const eye = page.locator('[data-track-drag="A"] .track-visibility');
    for (const restoreAll of [false, true]) {
      await eye.click(); await settle(page);
      assert.equal(await page.locator('#tracks-hidden').isVisible(), true);
      if (restoreAll) await page.locator('#show-all-tracks').click();
      else await eye.click();
      await eye.focus(); await settle(page);
      assert.deepEqual(await geometry(), before, 'restored surface must retain its viewport-sized backing dimensions');
      assert.deepEqual(await capture(), pixels, 'paused frame pixels and letterboxing must survive hiding');
    }
    console.log(`  Retained frame verified at DPR 2 (${executor})`);
  }, { deviceScaleFactor: 2 });

  await check('track visibility toggles, reflows split view and survives workspace restore', async page => {
    const ids = ['ci_h264_smoke.mp4', 'h264_9s_1920x1080.mp4'].map(name => listing.entries.find(item => item.name === name).id);
    await page.evaluate(async ids => {
      const load = window.voidPlayer.tools.find(t => t.name === 'load_library_item');
      for (const [i, id] of ids.entries()) await load.execute({ id, slot: ['A', 'B'][i] });
      window.voidPlayer.setViewport({ mode: 'split' });
    }, ids);
    await panels(page, true);
    await page.setViewportSize({ width: 791, height: 797 });
    const placeholder = page.locator('#tracks-hidden');
    const activityA=page.locator('#source-activity-track-A'), activityB=page.locator('#source-activity-track-B');
    assert.equal(await activityB.getAttribute('aria-selected'),'true','new loads initially reveal their own details');
    assert.equal(await page.locator('#source-activity-details').isVisible(),false,'presentation details default to collapsed');
    await page.locator('#source-activity-toggle').click();
    await activityA.click();
    assert.equal(await page.locator('#source-activity-name').textContent(),'ci_h264_smoke.mp4');
    assert.equal(await page.locator('#source-activity-stage').textContent(),'已上屏');
    assert.match(await page.locator('#source-activity-size').textContent(),/320×180/);
    assert.equal(await page.locator('#source-activity-time').isVisible(),true,'earlier tracks retain their own load timing');
    await activityA.press('ArrowRight');
    assert.equal(await activityB.getAttribute('aria-selected'),'true');
    assert.equal(await page.locator('#source-activity-name').textContent(),'h264_9s_1920x1080.mp4');
    assert.match(await page.locator('#source-activity-size').textContent(),/1920×1080/);
    assert.equal(await placeholder.isVisible(), false);
    const eye = page.locator('[data-track-drag="A"] .track-visibility');
    const remove = page.locator('.subtrack-row[data-track-drag="A"] .track-remove');
    const eyeBox = await eye.boundingBox(), removeBox = await remove.boundingBox();
    const offsetBox = await page.locator('.subtrack-row[data-track-drag="A"] .track-offset').boundingBox();
    assert.ok(eyeBox.x + eyeBox.width <= removeBox.x && removeBox.x + removeBox.width <= offsetBox.x,
      'quick removal sits between visibility and the offset field');
    await eye.click(); await settle(page);
    assert.equal(await page.locator('.video-card[data-slot="A"]').isVisible(), false);
    assert.equal(await page.locator('.video-card[data-slot="B"]').isVisible(), true);
    assert.equal(await page.locator('.screens').evaluate(el => el.classList.contains('split')), false);
    assert.equal(await eye.getAttribute('aria-label'), '显示轨道 A');
    const saved = await page.evaluate(async () => window.voidPlayer.tools.find(t => t.name === 'get_uri_state').execute({}));
    assert.equal(saved.tracks[0].visible, false);
    await eye.click(); await settle(page);
    assert.equal(await page.locator('.video-card[data-slot="A"]').isVisible(), true);
    assert.equal(await page.locator('.screens').evaluate(el => el.classList.contains('split')), true);
    await page.evaluate(async document => window.voidPlayer.tools.find(t => t.name === 'apply_uri_state').execute({ state: document }), saved);
    await settle(page);
    assert.equal(await page.locator('.video-card[data-slot="A"]').isVisible(), false);
    await page.locator('[data-track-drag="B"] .track-visibility').click(); await settle(page);
    assert.equal(await page.locator('.video-card:visible').count(), 0);
    assert.equal(await placeholder.isVisible(), true);
    await page.screenshot({ path: path.join(screenshots, `${browserName}-all-tracks-hidden.png`) });
    await page.emulateMedia({ colorScheme: 'dark' });
    await settle(page);
    await page.screenshot({ path: path.join(screenshots, `${browserName}-all-tracks-hidden-dark.png`) });
    await eye.click(); await settle(page);
    assert.equal(await placeholder.isVisible(), false);
    await eye.click(); await settle(page);
    await page.locator('#show-all-tracks').click(); await settle(page);
    assert.equal(await placeholder.isVisible(), false);
    assert.equal(await page.locator('.video-card:visible').count(), 2);
    assert.equal(await page.locator('.video-card[data-slot="A"]').isVisible(), true);
    await page.screenshot({ path: path.join(screenshots, `${browserName}-track-visibility.png`) });
  });

  await check('resize, split/grid layout, focus mode and track-close focus', async (page, checkpoint) => {
    const names = ['h264_9s_1920x1080.mp4', 'mpeg2_10s_1280x720.ts', 'mhw_hevc_fullrange_bt709_3s.mp4', 'h265_10s_1920x1080.mp4', 'ci_h264_smoke.mp4', 'vp9_10s_1920x1080.webm', 'mhw_x265_aq_qg16_4s_1920x1080.mkv', 'av1_10s_1920x1080.webm'];
    const ids = names.map(name => {
      const entry = listing.entries.find(item => item.name === name);
      assert.ok(entry, `Missing fixture: ${name}`); return entry.id;
    });
    await page.evaluate(async ids => {
      const load = window.voidPlayer.tools.find(tool => tool.name === 'load_library_item');
      for (const [i, id] of ids.entries()) await load.execute({ id, slot: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'][i] });
      window.voidPlayer.setViewport({ arrangement: 'grid' });
    }, ids);
    checkpoint('eight tracks loaded');
    for (const width of [1280, 600]) {
      await page.setViewportSize({ width, height: 800 });
      for (const open of [false, true]) {
        await panels(page, open);
        for (const mode of ['side-by-side', 'split']) {
          await page.evaluate(mode => window.voidPlayer.setViewport({ mode }), mode);
          await settle(page);
          const geometry = await page.evaluate(() => {
            const transport = document.querySelector('.transport');
            return {
              overflow: document.documentElement.scrollWidth > innerWidth,
              height: transport.getBoundingClientRect().height,
              expectedHeight: parseFloat(getComputedStyle(transport).getPropertyValue('--transport-height')),
              visibleTracks: [...document.querySelectorAll('.video-card')].filter(card => !card.hidden).length,
              images: [...document.querySelectorAll('.video-card:not([hidden]) .image-wrap')].map(image => [image.offsetWidth, image.offsetHeight]),
            };
          });
          assert.equal(geometry.overflow, false);
          assert.equal(geometry.height, geometry.expectedHeight);
          assert.equal(geometry.visibleTracks, mode === 'split' ? 2 : 8);
          assert.ok(geometry.images.every(([w, h]) => w > 0 && h > 0));
        }
      }
    }
    await panels(page, false);
    await page.evaluate(() => window.voidPlayer.setViewport({ mode: 'side-by-side' }));
    for (const count of [5, 6, 7, 8]) {
      await page.evaluate(async count => {
        const visibility = window.voidPlayer.tools.find(tool => tool.name === 'set_review_track_visibility');
        for (const [index, slot] of ['E', 'F', 'G', 'H'].entries()) await visibility.execute({ slot, visible: index + 4 < count });
      }, count);
      for (const [width, height, direction] of [[2800, 900, 'horizontal'], [800, 1600, 'vertical']]) {
        await page.setViewportSize({ width, height });
        await settle(page);
        const layout = await page.evaluate(() => {
          const screens = document.querySelector('.screens'), bounds = screens.getBoundingClientRect();
          const style = getComputedStyle(screens), dock = document.querySelector('.transport-dock').getBoundingClientRect();
          return { bounds: bounds.toJSON(), columns: Number(style.getPropertyValue('--view-columns')),
            rows: Number(style.getPropertyValue('--view-rows')), dock: dock.toJSON(), inset: parseFloat(style.getPropertyValue('--transport-inset')),
            cards: [...screens.querySelectorAll('.video-card:not([hidden])')].map(card => ({ slot: card.dataset.slot,
              box: card.getBoundingClientRect().toJSON(), heading: card.querySelector('.card-heading').getBoundingClientRect().toJSON(),
              image: card.querySelector('.image-wrap').getBoundingClientRect().toJSON(), bottom: card.classList.contains('bottom-heading'),
              bottomRow: card.classList.contains('bottom-row'), label: card.querySelector('.pixel-grid-label').getBoundingClientRect().toJSON() })) };
        });
        assert.equal(layout.columns, direction === 'horizontal' ? count === 5 ? 3 : 4 : 2, 'viewport chooses grid extension');
        assert.equal(layout.rows, direction === 'horizontal' ? 2 : Math.ceil(count / 2));
        assert.ok(Math.abs(layout.dock.bottom + layout.inset - layout.bounds.bottom) < 1, 'transport stays at the viewport bottom');
        for (const [index, card] of layout.cards.entries()) {
          const column = direction === 'horizontal' ? Math.floor(index / 4) * 2 + index % 2 : index % 2;
          const row = direction === 'horizontal' ? Math.floor(index % 4 / 2) : Math.floor(index / 2);
          assert.ok(Math.abs(card.box.left - layout.bounds.left - column * layout.bounds.width / layout.columns) < 1,
            'four-track groups keep column order');
          assert.ok(Math.abs(card.box.top - layout.bounds.top - row * layout.bounds.height / layout.rows) < 1,
            'four-track groups keep row order');
          assert.equal(card.bottom, index % 4 >= 2, `${card.slot}: each group repeats top/bottom header placement`);
          assert.equal(card.bottomRow, row === layout.rows - 1);
          const headerEdge = card.bottom ? card.bottomRow ? layout.dock.top : card.box.bottom : card.box.top;
          assert.ok(Math.abs((card.bottom ? card.heading.bottom : card.heading.top) - headerEdge) < 1,
            'bottom-row header sits above transport; other headers anchor to their cell edge');
          assert.ok(card.bottom ? card.image.bottom <= card.heading.top : card.image.top >= card.heading.bottom, 'picture avoids its own header');
          if (card.bottomRow) assert.ok(card.image.bottom <= layout.dock.top, 'last-row picture avoids transport');
          if (card.label.width) {
            assert.ok(card.bottom ? card.label.bottom <= card.heading.top : card.label.top >= card.heading.bottom, 'size label avoids its own header');
            if (card.bottomRow) assert.ok(card.label.bottom <= layout.dock.top, 'last-row size label avoids transport');
          }
        }
        if (count === 8) await page.locator('.viewport-surface').screenshot({ path: path.join(screenshots, `${browserName}-eight-track-grid-${direction}.png`) });
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    checkpoint('grid geometry verified');
    await page.evaluate(() => window.voidPlayer.setViewport({ mode: 'split', splitPos: .15 }));
    await settle(page);
    const splitHeader = await page.evaluate(() => {
      const screens = document.querySelector('.screens').getBoundingClientRect();
      const a = document.querySelector('#copy-path-A').getBoundingClientRect();
      const b = document.querySelector('.view-second .card-heading').getBoundingClientRect();
      const hit = document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2);
      return { aCenter: a.left + a.width / 2, bLeft: b.left, expectedBLeft: screens.left + screens.width / 2, aCopyHit: !!hit?.closest('#copy-path-A') };
    });
    assert.ok(splitHeader.aCenter > 1280 * .15, 'A controls remain past the moved video seam');
    assert.ok(Math.abs(splitHeader.bLeft - splitHeader.expectedBLeft) <= 1, 'B heading stays at the center');
    assert.equal(splitHeader.aCopyHit, true, 'A copy button receives clicks above the drawing surface');
    const screens = await page.locator('.screens').boundingBox();
    const grip = page.locator('.divider-grip');
    const assertGripGap = async right => {
      const box = await grip.boundingBox();
      const gap = right ? screens.x + screens.width - box.x - box.width : box.x - screens.x;
      assert.ok(gap >= 4 - .02 && gap < 5.02, `grip edge gap: ${gap}px`);
    };
    const divider = page.locator('#divider');
    const originalViewport = await page.evaluate(() => window.voidPlayer.getViewport());
    const beforeToggle = await page.evaluate(() => window.voidPlayer.getState().tracks.map(t => [t.slot, t.frame.ptsUs]));
    const hits = () => page.evaluate(() => {
      const r = document.querySelector('.screens').getBoundingClientRect();
      return [.05, .35, .8].map(x => document.elementFromPoint(r.x + r.width * x, r.y + r.height * .6)?.closest('.video-card')?.dataset.slot);
    });
    assert.deepEqual(await hits(), ['A', 'B', 'B']);
    await grip.hover();
    await grip.evaluate(node => {
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth').get;
      let reads = 0;
      Object.defineProperty(node, 'offsetWidth', { configurable: true, get() { reads++; return width.call(this); } });
      window.readGripWidth = () => { delete node.offsetWidth; return reads; };
    });
    await page.locator('#divider[role="button"]').waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => window.readGripWidth()), 0, 'arming never forces a grip layout measurement');
    const round = await grip.boundingBox();
    assert.equal(round.width, round.height);
    assert.equal(await grip.textContent(), 'A/B');
    assert.deepEqual(await hits(), ['A', 'B', 'B'], 'hover alone must not alter the wipe');
    await grip.click();
    assert.equal(await page.locator('.divider-line').isVisible(), false);
    assert.deepEqual(await hits(), ['A', 'A', 'A']);
    assert.equal(await grip.textContent(), 'A');
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getViewport()), { ...originalViewport, splitPos: 1 });
    await page.mouse.move(screens.x + screens.width * .75, screens.y + screens.height * .75);
    await grip.click();
    assert.deepEqual(await hits(), ['B', 'B', 'B']);
    assert.equal(await grip.textContent(), 'B');
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getViewport()), { ...originalViewport, splitPos: 0 });
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.map(t => [t.slot, t.frame.ptsUs])), beforeToggle);
    await page.mouse.down();
    await page.mouse.move(screens.x + screens.width * .25, round.y + round.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.locator('.divider-line').isVisible(), true);
    assert.equal(await divider.getAttribute('role'), 'slider');
    assert.deepEqual(await hits(), ['A', 'B', 'B']);
    assert.ok(Math.abs((await page.evaluate(() => window.voidPlayer.getViewport().splitPos)) - .25) < .002);
    await divider.press('Enter');
    assert.deepEqual(await hits(), ['A', 'A', 'A']);
    await divider.press('Enter');
    assert.deepEqual(await hits(), ['B', 'B', 'B']);
    await divider.press('Escape');
    assert.deepEqual(await hits(), ['A', 'B', 'B']);
    checkpoint('split hover switch, full-frame A/B, drag and keyboard return');
    const gripBox = await grip.boundingBox();
    const gripY = gripBox.y + gripBox.height / 2;
    await page.mouse.move(gripBox.x + gripBox.width / 2, gripY);
    await page.mouse.down();
    await page.mouse.move(screens.x, gripY);
    await assertGripGap(false);
    await page.mouse.move(screens.x + screens.width - 1, gripY);
    await assertGripGap(true);
    await page.mouse.up();
    await page.locator('#divider').press('ArrowRight');
    await assertGripGap(true);
    // The enlarged target moves inward at the edge. Its animation must not
    // eject a stationary pointer and repeatedly restart the hover timer.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await grip.hover();
    await page.locator('#divider[role="button"]').waitFor({ timeout: 5000 });
    await grip.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
    await settle(page);
    assert.equal(await divider.getAttribute('role'), 'button');
    await assertGripGap(true);
    assert.ok(await page.evaluate(() => {
      const line = document.querySelector('.divider-line').getBoundingClientRect();
      const area = document.querySelector('.screens');
      const cut = parseFloat(getComputedStyle(area).getPropertyValue('--split-x'));
      return Math.abs(line.x + line.width / 2 - area.getBoundingClientRect().left - cut) < .05;
    }), 'the armed line stays on the cut when the button shifts inward');
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual(await hits(), ['A', 'A', 'A']);
    await divider.press('Escape');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // B is smaller in uniform-pixel mode. The wipe can hide it completely
    // without either image leaving the stage, even with a small shared pan.
    await page.evaluate(() => window.voidPlayer.setViewport({ zoom: 1.25, offsetX: 80, offsetY: 15, splitPos: .5 }));
    await settle(page);
    const stageBox = await page.locator('#stage-A').boundingBox();
    const dividerBox = await page.locator('#divider').boundingBox();
    await page.mouse.move(dividerBox.x + dividerBox.width / 2, dividerBox.y + dividerBox.height / 2);
    await page.mouse.down();
    for (const cut of [.05, .1, .2, .5, .8, .9, .95, 1, 0, .5]) {
      await page.mouse.move(stageBox.x + stageBox.width * cut, dividerBox.y + dividerBox.height / 2, { steps: 3 });
      await settle(page);
      assert.equal(await page.locator('.recover-view:visible').count(), 0, `wipe at ${cut} does not trigger pan recovery`);
    }
    await page.mouse.up();
    const splitAfterDrag = await page.evaluate(() => window.voidPlayer.getViewport().splitPos);
    const posAfterSplitDrag = await page.evaluate(() => window.voidPlayer.getState().positionUs);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(before => !window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs > before,
      posAfterSplitDrag, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.voidPlayer.getViewport().splitPos), splitAfterDrag,
      'ArrowRight after dragging the split divider steps frames instead of moving the wipe bar');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(before => !window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs <= before,
      posAfterSplitDrag, { timeout: 5000 });
    await page.evaluate(() => window.voidPlayer.setViewport({ zoom: 1.25, offsetX: 2000, offsetY: 0, splitPos: .5 }));
    await settle(page);
    assert.equal(await page.locator('#recover-B').isVisible(), true, 'real pan beyond the whole stage still offers recovery');
    await page.locator('#recover-B').click(); await settle(page);
    assert.equal(await page.evaluate(() => window.voidPlayer.getViewport().zoom), 1.25, 'recovery retains zoom');
    assert.equal(await page.locator('#recover-B').isVisible(), false, 'recovery brings the image back into view');
    await page.evaluate(() => window.voidPlayer.setViewport({ offsetX: 80, offsetY: 15, splitPos: .95 }));
    await settle(page);
    await page.locator('.viewport-surface').screenshot({ path: path.join(screenshots, `${browserName}-split-wipe-recovery.png`) });
    // Repeat with real panel transitions enabled, including reversals while resizing.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await panels(page, false); await panels(page, true); await panels(page, false);
    await page.waitForFunction(() => !document.getElementById('workspace').classList.contains('panel-motion'));
    // Indexing indicators may spin indefinitely; only finite UI transitions settle.
    await page.waitForFunction(() => document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity)
      .every(animation => animation.playState !== 'running'));
    checkpoint('panel transitions finished');
    await page.evaluate(() => window.voidPlayer.setViewport({ mode: 'side-by-side', zoom: 2, offsetX: 20, offsetY: 15 }));
    await settle(page);
    await page.evaluate(() => window.voidPlayer.setViewport({ zoom: 1, offsetX: 0, offsetY: 0 })); await settle(page);
    assert.equal(await page.evaluate(() => window.voidPlayer.getViewport().zoom), 1);
    await page.evaluate(() => window.voidPlayer.setViewport({ offsetX: 1200, offsetY: -500 }));
    await settle(page);
    assert.equal(await page.locator('#recover-A').isVisible(), true);
    const wheelStage = await page.locator('#stage-A').boundingBox();
    await page.mouse.move(wheelStage.x + wheelStage.width / 2, wheelStage.y + wheelStage.height / 2);
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => { const view = window.voidPlayer.getViewport(); return view.zoom === 1 && view.offsetX === 0 && view.offsetY === 0; });
    assert.equal(await page.locator('#recover-A').isVisible(), false, 'zooming out at 1x restores a panned-away image');
    await page.evaluate(() => window.voidPlayer.setViewport({ offsetX: -1200, offsetY: 500 }));
    await page.locator('#stage-A').dispatchEvent('wheel', { deltaY: 8.5, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true });
    await settle(page);
    const pinchView = await page.evaluate(() => window.voidPlayer.getViewport());
    assert.deepEqual([pinchView.zoom, pinchView.offsetX, pinchView.offsetY], [1, 0, 0], 'pinching to zoom out also recenters at the minimum zoom');
    await page.locator('#stage-A').evaluate(stage => {
      const wheel = new WheelEvent('wheel', { deltaY: -1, deltaMode: 1, bubbles: true, cancelable: true });
      Object.defineProperty(wheel, 'webkitDirectionInvertedFromDevice', { value: true });
      stage.dispatchEvent(wheel);
    });
    await page.waitForFunction(() => window.voidPlayer.getViewport().zoom > 1);
    const zoomBeforeFractionalWheel = await page.evaluate(() => window.voidPlayer.getViewport().zoom);
    await page.locator('#stage-A').dispatchEvent('wheel', {
      deltaY: 90.90908893868948, deltaMode: 0, ctrlKey: false, bubbles: true, cancelable: true,
    });
    await page.waitForFunction(before => window.voidPlayer.getViewport().zoom < before, zoomBeforeFractionalWheel);
    await page.evaluate(() => window.voidPlayer.setViewport({ zoom: 1, offsetX: 0, offsetY: 0 }));
    const viewportSurface = page.locator('.viewport-surface');
    const beforeFocus = await viewportSurface.boundingBox();
    const focusButton = await page.locator('#toggle-chrome').boundingBox();
    const toolbarHeight = (await page.locator('.topbar').boundingBox()).height;
    assert.equal(await page.locator('#toggle-chrome').getAttribute('data-tooltip'), '专注模式 (F)');
    await page.locator('#toggle-chrome').click();
    await page.waitForFunction(() => document.querySelector('.topbar').getBoundingClientRect().bottom === 0);
    assert.equal(await page.locator('.transport').evaluate(el => el.inert), true);
    assert.deepEqual(await viewportSurface.boundingBox(),
      { ...beforeFocus, y: beforeFocus.y - toolbarHeight, height: beforeFocus.height + toolbarHeight });
    assert.deepEqual(await page.locator('#toggle-chrome').boundingBox(), focusButton, 'focus toggle stays in place');
    assert.equal(await page.locator('#toggle-chrome').getAttribute('data-tooltip'), '专注模式 (F)');
    await page.locator('#toggle-chrome').click();
    await page.waitForFunction(() => document.querySelector('.topbar').getBoundingClientRect().top === 0);
    assert.deepEqual(await viewportSurface.boundingBox(), beforeFocus, 'exit restores the original viewport');
    await page.locator('#toggle-annotations').click();
    checkpoint('focus mode and viewport gestures verified');
    await page.locator('#annotation-toolbar').waitFor({state:'visible'});
    assert.equal(await page.locator('#toggle-annotations').getAttribute('aria-expanded'),'true');
    await page.locator('#toggle-analysis-overlay').click();
    await page.locator('#analysis-overlay-panel').waitFor({state:'visible'});
    await page.locator('#toggle-annotations').click();
    assert.equal(await page.locator('#toggle-annotations').getAttribute('aria-expanded'),'false');
    assert.ok(await page.locator('#analysis-overlay-panel').isVisible(),'annotation activation does not close overlay controls');
    await page.locator('#toggle-analysis-overlay').click();
    for(const [width,time,stepping] of [[800,true,true],[500,false,true],[300,false,false],[220,false,false]]) {
      await page.setViewportSize({width,height:800});await settle(page);
      assert.equal(await page.locator('.transport-time').isVisible(),time,'time editing gives way first');
      for(const id of ['previous','next'])assert.equal(await page.locator(`#${id}`).isVisible(),stepping,'frame stepping gives way second');
      const boxes=[];
      for(const id of ['play','timeline','toggle-super-resolution','toggle-annotations','toggle-analysis-overlay','fullscreen','toggle-chrome']) {
        assert.ok(await page.locator(`#${id}`).isVisible(),`${id} remains visible at ${width}px`);
        boxes.push(await page.locator(`#${id}`).boundingBox());
      }
      const bounds=await page.locator('.transport-dock').boundingBox();
      for(let i=0;i<boxes.length;i++) {
        const box=boxes[i];assert.ok(box.x>=bounds.x && box.x+box.width<=bounds.x+bounds.width+.1,'control remains inside the bar');
        assert.ok(Math.abs(box.y+box.height/2-(bounds.y+bounds.height/2))<1,'controls align in one row');
        if(i)assert.ok(box.x>=boxes[i-1].x+boxes[i-1].width-.1,'transport controls never overlap');
      }
      for(const box of boxes.slice(2))assert.equal(box.width,28,'viewport tool buttons never shrink');
      await page.locator('#toggle-chrome').click();await settle(page);
      assert.deepEqual(await page.locator('#toggle-chrome').boundingBox(),boxes.at(-1),'focus escape stays in the same row position');
      await page.locator('#toggle-chrome').click();
    }
    await page.setViewportSize({width:1280,height:800});await settle(page);
    await page.locator('#remove-track-B').click();
    await page.waitForFunction(() => !window.voidPlayer.getState().tracks.some(track => track.slot === 'B'));
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.dragSurface), 'A');
    for (const slot of ['C', 'D', 'E', 'F', 'G', 'H', 'A']) await page.locator(`#remove-track-${slot}`).click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'open');
  }, { checkTimeoutMs:120000 });

  await check('GPU startup shares programs and reuses unchanged workspace presentation safely', async page => {
    const entry = path.join(temporary, 'gpu-startup.ts');
    await writeFile(entry, `export {initializeGpuPresentation,refreshGpuColorMode,disposeGpuPresentation,keepNativeGpuResource} from ${JSON.stringify(path.join(root, 'src/presentation/webgpu-presenter.ts'))};
      export {defaultPresentationSettings} from ${JSON.stringify(path.join(root, 'src/presentation/presentation-channel.ts'))};
      export {createExternalSurface} from ${JSON.stringify(path.join(root, 'src/presentation/webgpu-color-surface.mjs'))};`);
    const fixture = await buildFixture({ configFile:false, logLevel:'silent', build:{ write:false, minify:false,
      lib:{ entry, formats:['iife'], name:'GpuStartupFixture' }, rolldownOptions:{output:{codeSplitting:false}} } });
    const script = [fixture].flat().flatMap(output => output.output).find(output => output.type === 'chunk').code;
    await page.route('**/gpu-startup-fixture', route => route.fulfill({ contentType:'text/html', body:'<!doctype html><body></body>' }));
    await page.goto(`${base}/gpu-startup-fixture`); await page.addScriptTag({ content:script });
    const result = await page.evaluate(async () => {
      const {initializeGpuPresentation,refreshGpuColorMode,disposeGpuPresentation,keepNativeGpuResource,defaultPresentationSettings,createExternalSurface} = GpuStartupFixture;
      const stats = { devices: 0, generalPipelines: 0, nv12Pipelines: 0 }, devices = [];
      const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
      let blockNext;
      const makeDevice = () => {
        const loss = deferred(), gate = blockNext; blockNext = undefined; stats.devices++;
        const device = { lost:loss.promise, lose:() => loss.resolve({ reason:'unknown', message:'injected loss' }), fail:false,
          addEventListener(){}, removeEventListener(){}, destroy(){ loss.resolve({ reason:'destroyed', message:'' }); },
          createShaderModule:() => ({ getCompilationInfo:async () => ({ messages:[] }) }),
          createRenderPipelineAsync: async ({ fragment }) => {
            if (fragment.constants?.sdrNv12 === 1) stats.nv12Pipelines++;
            else stats.generalPipelines++;
            if (gate) await gate.promise;
            if (device.fail) { device.fail = false; throw Error('injected compile failure'); }
            return {};
          },
          createBuffer:() => ({ destroy(){} }), createSampler:() => ({}), queue:{ submit(){} } };
        devices.push(device); return device;
      };
      Object.defineProperty(navigator, 'gpu', { configurable:true, value:{ requestAdapter:async () => ({requestDevice:async () => makeDevice()}),getPreferredCanvasFormat:() => 'bgra8unorm' } });
      if (!globalThis.GPUBufferUsage) globalThis.GPUBufferUsage = { UNIFORM:1, COPY_DST:2 };
      const originalContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type, ...args) {
        return type === 'webgpu' ? { configure(){}, unconfigure(){} } : originalContext.call(this, type, ...args);
      };
      const sources = Array.from({length:8}, () => {
        const stage = document.createElement('div'); stage.className='frame-stage';
        const source = document.createElement('canvas'); stage.append(source); document.body.append(stage); return source;
      });
      const until = async condition => { for(let i=0;i<100;i++) { if(condition()) return; await new Promise(r=>setTimeout(r,0)); } throw Error('GPU lifecycle did not settle'); };
      const assert = (condition, message) => { if (!condition) throw Error(message); };
      const nodes = () => [...document.querySelectorAll('.frame-presentation')];
      try {
        const settings = { ...defaultPresentationSettings(), colorMode: 'reference' };
        await initializeGpuPresentation(sources, settings);
        assert(stats.devices === 1 && stats.generalPipelines === 6, 'eight SDR surfaces share one native/YUV program set');
        assert(stats.nv12Pipelines === 1, 'eight SDR surfaces share one NV12 specialization');
        const before = nodes(); await refreshGpuColorMode();
        assert(stats.devices===1 && nodes().every((node,i)=>node===before[i]), 'unchanged restoration retains the device and canvases');
        assert(stats.generalPipelines === 6 && stats.nv12Pipelines === 1, 'unchanged restoration reuses every pipeline');
        const output = settings.colorOutput; settings.colorOutput = {...output, hdrWhiteNits: 250}; await refreshGpuColorMode();
        assert(stats.devices===2 && nodes().every(node=>!before.includes(node)), 'changed output rebuilds presentation');
        devices.at(-1).lose(); await until(()=>stats.devices===3 && nodes().length===8 && keepNativeGpuResource());
        devices.at(-1).lose(); await new Promise(r=>setTimeout(r,10));
        assert(stats.devices===3, 'a second device loss reports failure without another automatic rebuild');
        await refreshGpuColorMode(); assert(stats.devices===4, 'an explicit refresh cannot reuse a lost device');
        disposeGpuPresentation();
        let gate = deferred(); blockNext=gate;
        const startup = initializeGpuPresentation(sources, settings); await until(()=>stats.devices===5);
        const joined = refreshGpuColorMode(); gate.resolve(); await Promise.all([startup,joined]);
        assert(stats.devices===5 && nodes().length===8, 'same-configuration restore joins the in-flight startup');
        disposeGpuPresentation(); gate=deferred(); blockNext=gate;
        const stale = initializeGpuPresentation(sources, settings); await until(()=>stats.devices===6);
        const staleCanvas=nodes()[0];
        settings.colorOutput = {...output, hdrWhiteNits: 300}; await refreshGpuColorMode(); const current=nodes().filter(node=>node!==staleCanvas);
        gate.resolve(); await stale;
        assert(stats.devices===7 && nodes().length===8 && nodes().every((node,i)=>node===current[i]), 'late startup cannot overwrite a newer output configuration');
        const borrowed = makeDevice(); borrowed.fail=true;
        await createExternalSurface(document.createElement('canvas'),borrowed,'planes').then(()=>{throw Error('compile failure was swallowed');},()=>{});
        const retry = await createExternalSurface(document.createElement('canvas'),borrowed,'planes'); retry.dispose();
        return stats;
      } finally { disposeGpuPresentation(); HTMLCanvasElement.prototype.getContext=originalContext; }
    });
    assert.equal(result.devices, 8);
  });

  await check('analysis overlay preserves dense small-block edges when scaled down', async page => {
    const entry = path.join(temporary, 'overlay-raster.ts');
    await writeFile(entry, `export {createAnalysisOverlay} from ${JSON.stringify(path.join(root, 'src/ui/analysis/picture-overlay/controller.ts'))};
      export {readIntraFrame} from ${JSON.stringify(path.join(root, 'src/ui/analysis/picture-overlay/prediction-model.ts'))};
      export {readInterFrame} from ${JSON.stringify(path.join(root, 'src/ui/analysis/picture-overlay/inter-prediction.ts'))};
      export {setPresentationGeometry,disposePresentation} from ${JSON.stringify(path.join(root, 'src/presentation/presenter.ts'))};`);
    const fixture = await buildFixture({ configFile:false, logLevel:'silent', build:{ write:false, minify:false,
      lib:{ entry, formats:['iife'], name:'OverlayRasterFixture' }, rolldownOptions:{output:{codeSplitting:false}} } });
    const script = [fixture].flat().flatMap(output => output.output).find(output => output.type === 'chunk').code;
    await page.addScriptTag({ content:script });
    const checks = await page.evaluate(() => {
      const {createAnalysisOverlay,setPresentationGeometry,disposePresentation} = OverlayRasterFixture;
      const stage = document.createElement('div'); stage.className = 'frame-stage';
      const source = document.createElement('canvas'); stage.append(source); document.body.append(stage);
      const picture = {sourceVersion:'dense-blocks',stream:'video',configuration:0,au:0,picture:0,layer:0,field:'frame'};
      const token = {generation:1,commit:1,picture,sourcePtsUs:0,geometry:{codedWidth:256,codedHeight:128,visibleRect:{x:0,y:0,width:256,height:128},displayWidth:256,displayHeight:128,rotation:0}};
      // The right half has real 4x4 partitions surrounded by 16x16 partitions.
      // All those small blocks used to disappear below the 2 CSS px cutoff.
      const blocks = [];
      for (const [start,end,size] of [[0,128,16],[128,256,4]])
        for (let y=0;y<128;y+=size) for(let x=start;x<end;x+=size) blocks.push({x,y,width:size,height:size,qp:28,mode:'inter'});
      const result = {picture,width:256,height:128,sourcePtsUs:0,confidence:'exact',codec:'hevc',blocks};
      const session = {getPresentedFrame:()=>token,cachedBitstreamAnalysis:()=>result,subscribePresentedFrames:()=>()=>{},subscribe:()=>()=>{}};
      const overlay = createAnalysisOverlay(session,'A',source), rows = [];
      overlay.setResult(result);
      for (const dpr of [1,2]) for (const scale of [.125,.25,.4,.5,1]) {
        const width=256*scale+16,height=128*scale+16,offsetX=.25,offsetY=.25;
        setPresentationGeometry(source,{width,height,imageWidth:256*scale,imageHeight:128*scale,zoom:1,offsetX,offsetY,dpr});
        const canvas=stage.querySelector('.analysis-picture-overlay'),ctx=canvas.getContext('2d');
        const pixel=(x,y)=>ctx.getImageData(Math.floor(x*dpr),Math.floor(y*dpr),1,1).data;
        // Independent oracle: source x=132,148,... are real small-block edges.
        for (const x of [132,148,180,212,244]) for(const y of [10,34,66,98,118]) {
          if (!pixel(8+offsetX+x*scale,8+offsetY+y*scale)[3]) throw Error(`Missing small edge at ${x},${y}, scale ${scale}, DPR ${dpr}`);
        }
        if (pixel(1,1)[3]) throw Error('Edges leaked outside the displayed picture');
        overlay.setDisplay({fill:'none',boundaries:false,labels:false});
        if (ctx.getImageData(0,0,canvas.width,canvas.height).data.some(value=>value)) throw Error('Boundary-off must clear the canvas');
        if (!overlay.hit(8+offsetX+150*scale,8+offsetY+66*scale)) throw Error('Hover must remain available without visible boundaries');
        for(const fill of ['qp','modes']) {
          overlay.setDisplay({fill,boundaries:false,labels:false});
          const edge = () => [...pixel(8 + offsetX + 152 * scale, 8 + offsetY + 68 * scale)];
          const fillOnly = edge();
          const interior = pixel(8 + offsetX + 8 * scale, 8 + offsetY + 8 * scale);
          if (!fillOnly[3]) throw Error('Fill remains visible independently of boundaries');
          if (scale >= .5 && interior[3] !== 255) throw Error('Fill interiors must be opaque before toolbar opacity');
          overlay.setDisplay({ fill, boundaries: true, labels: false });
          if (edge().every((value, i) => value === fillOnly[i])) throw Error('Enabling boundaries must draw the known edge');
          overlay.setDisplay({ fill, boundaries: false, labels: false });
          if (edge().some((value, i) => value !== fillOnly[i])) throw Error('Disabling boundaries must restore exactly the fill-only pixel');
        }
        overlay.setDisplay({fill:'none',boundaries:true,labels:false});
        rows.push({scale,dpr,blocks:blocks.length,metrics:canvas.analysisMetrics});
      }
      const swatches = { intra: 'rgb(64,200,255)', inter: 'rgb(255,160,60)', skip: 'rgb(80,220,110)' };
      blocks.forEach((block, i) => { block.mode = ['intra', 'inter', 'skip'][i % 3]; });
      const canvas = stage.querySelector('.analysis-picture-overlay'), ctx = canvas.getContext('2d');
      let paints = 0;
      const paintOrder = [];
      for (const method of ['fill', 'fillRect']) {
        const paint = ctx[method].bind(ctx);
        ctx[method] = (...args) => { paints++; paintOrder.push(method); return paint(...args); };
      }
      // The first 16x16 blocks align at 5/16 scale, the following 4x4 blocks
      // do not. Also model roundoff from normalizing a 1920-wide picture.
      const drift = Math.abs(1920 * (496 / 1920) - 496);
      for (const [offset, scale] of [[0, 1], [.25, 1], [0, 5 / 16], [drift, 1], [0, 1100 / 1920]]) {
        const left = 136 - 128 * scale + offset, top = 72 - 64 * scale + offset;
        setPresentationGeometry(source, {
          width: 272, height: 144, imageWidth: 256 * scale, imageHeight: 128 * scale, zoom: 1, offsetX: offset, offsetY: offset, dpr: 1,
        });
        paints = 0; paintOrder.length = 0;
        overlay.setDisplay({ fill: 'modes', boundaries: false, labels: false });
        const actual = ctx.getImageData(0, 0, 272, 144).data;
        if (scale === 5 / 16 && paintOrder.slice(0, 4).join() !== 'fill,fill,fill,fillRect') {
          throw Error('A fractional fill overtook queued aligned blocks: ' + paintOrder.slice(0, 4));
        }
        if (offset < .001 && scale === 1 && paints !== 3) throw Error('Expected one aligned paint per color, received ' + paints);
        // Use the same canvas. GPU and software-backed contexts can round
        // antialiased colors differently even with identical draw commands.
        const expected = ctx;
        expected.save();
        expected.setTransform(1, 0, 0, 1, 0, 0);
        expected.clearRect(0, 0, 272, 144);
        expected.beginPath();
        expected.rect(left, top, 256 * scale, 128 * scale);
        expected.clip();
        for (const block of blocks) {
          expected.fillStyle = swatches[block.mode];
          expected.fillRect(left + block.x * scale, top + block.y * scale, block.width * scale, block.height * scale);
        }
        expected.restore();
        const oracle = expected.getImageData(0, 0, 272, 144).data;
        const diff = oracle.findIndex((v, i) => actual[i] !== v);
        if (diff !== -1) throw Error('Batched fills changed edge pixels ' + JSON.stringify({ diff, actual: actual[diff], expected: oracle[diff], offset, scale, paints }));
        overlay.setDisplay({ fill: 'none', boundaries: true, labels: false });
      }
      // Predictions can subdivide a CU or cover only part of it. The oracle
      // draws every base swatch, followed by the actual Y and PU partitions.
      const yRegions = [], interRegions = [];
      for (const block of blocks) {
        for (let y = block.y; y < block.y + block.height; y += 4) for (let x = block.x; x < block.x + block.width; x += 4) {
          if ((x === 8 || x === 12) && y === 12) continue;
          (block.mode === 'intra' ? yRegions : interRegions).push({ x, y, width: 4, height: 4, mode: block.mode });
        }
      }
      const predictions = {
        plane: 'Y', intraDirections: true, interTools: true, mvL0: false, mvL1: false,
        intraFrame: OverlayRasterFixture.readIntraFrame({ codec: 'hevc', width: 256, height: 128,
          payload: Uint8Array.from(yRegions.flatMap(r => [r.x, 0, r.y, 0, 4, 4, 1, 0, 0, 1, 3, 0, 0, 0, 0, 0])).buffer }),
        interFrame: OverlayRasterFixture.readInterFrame({ codec: 'hevc', width: 256, height: 128,
          payload: Uint8Array.from(interRegions.flatMap(r => [
            r.x, 0, r.y, 0, 4, 4, r.mode === 'skip' ? 3 : 0, 1, 0, 0, 0, 0, 255, 255, 255, 255,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 255, r.mode === 'skip' ? 0 : 255, 1, 255, 0, 0, 0,
          ])).buffer }),
      };
      const detail = { intra: 'rgb(120,170,210)', inter: 'rgb(255,146,52)', skip: 'rgb(74,210,118)' };
      for (const [offset, scale] of [[0, 1], [.25, 1], [0, 1100 / 1920]]) {
        const left = 136 - 128 * scale + offset, top = 72 - 64 * scale + offset;
        setPresentationGeometry(source, {
          width: 272, height: 144, imageWidth: 256 * scale, imageHeight: 128 * scale, zoom: 1, offsetX: offset, offsetY: offset, dpr: 1,
        });
        paints = 0;
        overlay.setDisplay({ fill: 'modes', boundaries: false, labels: false, predictions });
        const actual = ctx.getImageData(0, 0, 272, 144).data;
        if (offset === 0 && scale === 1 && paints !== 4) throw Error('Expected three prediction paints and one partial base, received ' + paints);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, 272, 144);
        ctx.beginPath();
        ctx.rect(left, top, 256 * scale, 128 * scale);
        ctx.clip();
        for (const [regions, colors] of [[blocks, swatches], [yRegions, detail], [interRegions, detail]]) {
          for (const r of regions) {
            ctx.fillStyle = colors[r.mode];
            ctx.fillRect(left + r.x * scale, top + r.y * scale, r.width * scale, r.height * scale);
          }
        }
        ctx.restore();
        const oracle = ctx.getImageData(0, 0, 272, 144).data;
        const diff = oracle.findIndex((v, i) => actual[i] !== v);
        if (diff !== -1) throw Error('Prediction fills changed pixels ' + JSON.stringify({ diff, actual: actual[diff], expected: oracle[diff], offset, scale }));
        overlay.setDisplay({ fill: 'none', boundaries: true, labels: false });
      }
      overlay.dispose();setPresentationGeometry(source,null);disposePresentation();stage.remove();
      return rows;
    });
    assert.equal(checks.length,10,'mixed partitions checked at five scales and two DPRs');
  });

  await check('analysis recovery preserves coverage and retries through production controls', async page => {
    const media = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    await page.evaluate(id => window.voidPlayer.tools.find(tool => tool.name === 'load_library_item').execute({id,slot:'A'}), media.id);
    await page.locator('#toggle-analysis').click();
    await page.locator('#analysis-status-items').waitFor();
    const sheets=await page.locator('link[rel=stylesheet]').evaluateAll(nodes=>nodes.map(node=>node.href));
    const markup=await page.locator('body').innerHTML();
    const entry=path.join(temporary,'analysis-recovery.ts');
    await writeFile(entry, `export {ReviewSession} from ${JSON.stringify(path.join(root,'src/session.ts'))};
      export {BitstreamAnalysisService} from ${JSON.stringify(path.join(root,'src/analysis/bitstream/service.ts'))};
      export {AnalysisFailure} from ${JSON.stringify(path.join(root,'shared/analysis/bitstream/failure.ts'))};
      export {installBitstreamControls} from ${JSON.stringify(path.join(root,'src/ui/bitstream-controls.ts'))};
      export {installAnalysisPanel} from ${JSON.stringify(path.join(root,'src/ui/analysis/panel.ts'))};
      export {rgbaDescription} from ${JSON.stringify(path.join(root,'shared/media/frame-description.ts'))};
      export {packLegacy,summaryOf} from ${JSON.stringify(path.join(root,'shared/analysis/bitstream/products.ts'))};`);
    const fixture=await buildFixture({configFile:false,logLevel:'silent',build:{write:false,minify:false,
      lib:{entry,formats:['iife'],name:'RecoveryFixture'},rolldownOptions:{output:{codeSplitting:false}}}});
    const script=[fixture].flat().flatMap(output=>output.output).find(output=>output.type==='chunk').code;
    await page.route('**/recovery-fixture',route=>route.fulfill({contentType:'text/html',body:
      `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">${sheets.map(href=>`<link rel="stylesheet" href="${href}">`).join('')}</head><body>${markup}</body></html>`}));
    await page.goto(`${base}/recovery-fixture`);
    // The simplified harness mounts controls directly. Include the styles
    // Vite split out of those modules before measuring the retry caption.
    for (const asset of [fixture].flat().flatMap(output => output.output)) {
      if (asset.type === 'asset' && asset.fileName.endsWith('.css')) await page.addStyleTag({ content: String(asset.source) });
    }
    await page.addScriptTag({content:script});
    await page.evaluate(async()=>{
      const {ReviewSession,BitstreamAnalysisService,AnalysisFailure,installBitstreamControls,installAnalysisPanel,rgbaDescription,packLegacy,summaryOf}=RecoveryFixture;
      const manifest=await fetch(new URL('/vendor/voidplayer-analysis/manifest.json',location.href)).then(r=>r.json()),buildId=manifest.buildId??manifest.revision;
      const sourceVersion='recovery-source';
      window.recovery={streams:0,pictures:0,failure:'error',commit:0};
      const result=au=>({schema:1,codec:'h264',analyzerVersion:'0.1.0',buildId,recipe:'blocks-basic-v4',
        picture:{sourceVersion,stream:'video',configuration:0,au,picture:0,layer:0,field:'frame'},sourcePtsUs:100+au*100,
        width:16,height:16,confidence:'exact',reasons:[],capabilities:{blocks:'ready',qp:'ready',modes:'ready',motion:'unsupported'},
        qp:{component:'luma',bitDepth:8,weighting:'pixel-area',mean:23},blocks:[{x:0,y:0,width:16,height:16,qp:23,mode:'intra'}],
        metrics:{startAu:0,packets:au+1,bytesRead:100,elapsedMs:1,recordBytes:12,heapBytes:67108864},gop:{startAu:0,endAu:3,configuration:0,anchor:'closed'}});
      const fail=()=>{if(recovery.failure==='error')throw Error('Temporary network error');if(recovery.failure==='unsupported')throw new AnalysisFailure('unsupported-codec','Unsupported codec');};
      BitstreamAnalysisService.prototype.localRange=async function(_file,_target,_signal,consume,progress){
        recovery.streams++; (recovery.windows??=[]).push(_target.window); fail();
        if(recovery.hold)await new Promise((resolve,reject)=>{recovery.release=resolve;_signal.addEventListener('abort',()=>reject(_signal.reason),{once:true});});
        progress({pictures:0,totalPictures:3,checkedUs:0,totalUs:300,indexComplete:true});
        for(let au=0;au<3;au++){const r=result(au),hit=_target.product==='summary'?this.diagrams.getSummary(r.picture,buildId,_target.indexIdentity??null):_target.product==='blocks'?this.cache.getProduct(r.picture,buildId,_target.indexIdentity??null):this.cache.getMatching(r.picture,buildId,_target.indexIdentity??null);consume(hit??(_target.product==='summary'?summaryOf(r,_target.indexIdentity??null):_target.product==='blocks'?packLegacy(r,_target.indexIdentity??null):r),!!hit);}
      };
      BitstreamAnalysisService.prototype.local=async function(_file,target){recovery.pictures++;(recovery.targets??=[]).push(target.picture.au);fail();return packLegacy(result(target.picture.au),target.indexIdentity??null);};
      const session=new ReviewSession((_slot,frame)=>{frame.presentedCommit=++recovery.commit;});
      recovery.session=session;
      // Exercise production lazy construction; only backend methods are mocked.
      // Cache eviction below follows the coordinator's read-only query owner.
      Object.defineProperty(recovery,'root',{get:()=>session.bitstream.queries});
      if(session.getBitstreamAnalysisState('A').state!=='idle'||recovery.root!==undefined)throw Error('Recovery fixture must begin with the real idle coordinator');
      document.getElementById('analysis-range-editor')?.remove();
      document.getElementById('analysis-panel').replaceChildren();document.getElementById('analysis-panel').hidden=false;
      const life=new AbortController();
      const chart=installAnalysisPanel(session,async run=>{await run();},{signal:life.signal,isOpen:()=>false,selectedSlot:()=> 'A'}); recovery.chart=chart;
      const canvases=Object.fromEntries(['A','B','C','D','E','F','G','H'].map(slot=>[slot,document.getElementById(`canvas-${slot}`)]));
      const overlay=installBitstreamControls(session,canvases,{selected:()=> 'A'});
      const offOverlay=session.subscribe(()=>overlay.render(session.getState()));
      recovery.dispose=async()=>{offOverlay();life.abort();overlay.dispose();await session.dispose();};
      const source={info:{id:sourceVersion,name:'recovery.mp4',container:'isobmff',size:1,lastModified:0,codec:'h264',decoder:'webcodecs',width:16,height:16,firstPtsUs:100,durationUs:30_000_000},bitstreamFile:new Blob(['fixture']),
        async frameAt(time){const au=Math.min(2,Math.floor(time/100));return {kind:'video-sample',ptsUs:au*100,sourcePtsUs:100+au*100,durationUs:100,description:rgbaDescription(16,16),width:16,height:16,byteSize:1024,sourcePicture:result(au).picture,close(){}};},
        async framesAfter(){return[];},async *framesFrom(){},dispose(){}};
      await session.load('A',async()=>source);
      if(session.getBitstreamAnalysisState('A').state!=='idle'||recovery.root!==undefined)throw Error('Loading must preserve lazy analysis ownership');
      chart.setOpen(true);overlay.setOpen(true);
    });
    await page.locator('#bitstream-retry-A').waitFor({state:'visible'});
    await page.locator('#analysis-retry-A').waitFor({state:'visible'});
    assert.ok(await page.locator('#bitstream-retry-A').evaluate(button => {
      const box = button.getBoundingClientRect(), text = button.lastElementChild.getBoundingClientRect();
      return text.left >= box.left && text.right <= box.right && text.top >= box.top && text.bottom <= box.bottom;
    }), 'the recovery caption fits its button without covering the track switches');
    assert.equal(await page.evaluate(()=>recovery.streams),0,'opening the overlay never starts a stream');
    assert.equal(await page.evaluate(()=>recovery.pictures),1,'failed current picture is automatically attempted once');
    await page.locator('#bitstream-close').click();await page.locator('#toggle-analysis-overlay').click();
    assert.equal(await page.evaluate(()=>recovery.pictures),1,'closing and reopening does not loop failed requests');
    await page.screenshot({path:path.join(screenshots,`${browserName}-analysis-retry.png`)});
    await page.evaluate(()=>{recovery.failure='';});
    await page.locator('#bitstream-retry-A').click();
    await page.waitForFunction(()=>recovery.session.cachedBitstreamAnalysis('A')?.picture.au===0 && recovery.session.getBitstreamAnalysisState('A').state==='ready');
    assert.equal(await page.evaluate(()=>recovery.pictures),2,'overlay retry recovers the current picture before any full scan');
    assert.equal(await page.evaluate(()=>recovery.streams),0,'overlay retry also avoids whole-stream analysis');
    await page.evaluate(async()=>{recovery.failure='error';await recovery.session.requestBitstreamStream('A').catch(()=>{});});
    await page.locator('#analysis-retry-A').waitFor({state:'visible'});
    await page.evaluate(()=>{recovery.failure='';});
    await page.locator('#analysis-retry-A').click();
    await page.waitForFunction(()=>recovery.session.getBitstreamAnalysisState('A').state==='ready' && recovery.session.getBitstreamAnalysisState('A').stream?.pictures===3);
    assert.equal(await page.evaluate(()=>recovery.streams),2,'chart retry explicitly restarts the visible region');
    assert.deepEqual(await page.evaluate(()=>recovery.windows.at(-1)), {startUs:0,endUs:10_000_000,axis:'pts'});
    assert.equal(await page.evaluate(()=>recovery.session.getBitstreamAnalysisState('A').completedStream),undefined,'visible coverage is not whole-source completion');
    assert.equal(await page.locator('#analysis-retry-A').isVisible(),false);
    for(const time of [100,200]){
      await page.evaluate(async time=>{recovery.root.cache.clear();await recovery.session.seek(time);},time);
      await page.waitForFunction(au=>recovery.session.cachedBitstreamAnalysis('A')?.picture.au===au,time/100);
    }
    assert.deepEqual(await page.evaluate(()=>recovery.targets),[0,0,1,2],'initial inspection, retry and newly presented missing frames are requested');
    assert.equal(await page.evaluate(()=>recovery.pictures),4,'both evicted frames are automatically replenished');
    assert.equal(await page.evaluate(()=>recovery.streams),2,'picture replenishment does not restart whole-stream analysis');
    await page.evaluate(async()=>{recovery.failure='error';recovery.root.cache.clear();await recovery.session.seek(0);});
    await page.locator('#bitstream-retry-A').waitFor({state:'visible'});
    assert.equal(await page.evaluate(()=>recovery.session.getBitstreamAnalysisState('A').completedStream),undefined);
    await page.evaluate(()=>{recovery.failure='';});await page.locator('#bitstream-retry-A').click();
    await page.waitForFunction(()=>recovery.session.cachedBitstreamAnalysis('A')?.picture.au===0 && recovery.session.getBitstreamAnalysisState('A').state==='ready');
    assert.equal(await page.evaluate(()=>recovery.pictures),6,'overlay retry recovers the failed picture');
    await page.evaluate(async()=>{recovery.failure='unsupported';await recovery.session.requestBitstreamStream('A').catch(()=>{});});
    assert.equal(await page.locator('#analysis-retry-A').isVisible(),false);
    assert.equal(await page.locator('#bitstream-retry-A').isVisible(),false);
    const attempts=await page.evaluate(()=>recovery.streams);
    await page.locator('#bitstream-close').click();await page.locator('#toggle-analysis-overlay').click();await settle(page);
    assert.equal(await page.evaluate(()=>recovery.streams),attempts,'unsupported capability is never retried automatically');
    await page.locator('#analysis-range-trigger').click();
    await page.waitForFunction(()=>document.querySelector('#analysis-range-editor').matches(':popover-open'));
    const handles=page.locator('.analysis-window-handle');
    assert.equal(await handles.count(),2);
    assert.equal(await handles.nth(1).getAttribute('aria-valuenow'),'10000000','fresh view shows the first ten seconds');
    await page.evaluate(()=>{const saved=recovery.chart.getAnalysisState();recovery.chart.restoreAnalysisState({...saved,view:{start:15_000_000,end:20_000_000}});});
    await page.waitForFunction(()=>document.querySelector('[data-edge=end]')?.getAttribute('aria-valuenow')==='20000000');
    await handles.nth(1).press('ArrowLeft');
    await page.waitForFunction(()=>document.querySelector('[data-edge=end]')?.getAttribute('aria-valuenow')==='19900000');
    // The native popover positions after opening. Wait for actionable geometry
    // before retaining coordinates for the explicit pointer-capture gesture.
    await handles.nth(1).hover(); await settle(page);
    const pointer=await handles.nth(1).boundingBox();
    await page.mouse.move(pointer.x+pointer.width/2,pointer.y+pointer.height/2);
    await page.mouse.down();
    await page.waitForFunction(()=>document.querySelector('.analysis-window-handle.end')?.dataset.dragging==='true');
    await page.mouse.move(pointer.x-20,pointer.y+pointer.height/2); await page.mouse.up();
    await page.waitForFunction(()=>+document.querySelector('[data-edge=end]').getAttribute('aria-valuenow')<19900000);
    await page.evaluate(()=>{const saved=recovery.chart.getAnalysisState();recovery.chart.restoreAnalysisState({...saved,view:{start:15_000_000,end:19_900_000}});});
    await page.waitForFunction(()=>document.querySelector('[data-edge=end]')?.getAttribute('aria-valuenow')==='19900000');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'range controls add no page width');
    await page.evaluate(()=>{recovery.failure='';recovery.hold=true;recovery.pending=recovery.session.requestBitstreamStream('A',undefined,{startUs:15_000_000,endUs:19_900_000,axis:'pts'}).catch(()=>{});});
    const action=page.locator('#analysis-status-items .analysis-progress-action');
    await action.waitFor({state:'visible'});
    const centers=await action.evaluate(el=>{const b=el.getBoundingClientRect(),ring=el.querySelector('.analysis-track-progress').getBoundingClientRect();return {dx:ring.x+ring.width/2-b.x-b.width/2,dy:ring.y+ring.height/2-b.y-b.height/2};});
    assert.ok(Math.abs(centers.dx)<1 && Math.abs(centers.dy)<1,'progress ring is centered');
    await action.hover();
    assert.equal(await action.getAttribute('aria-label'),'暂停分析轨道 A');
    const pauseGlyph=await action.locator('[data-icon=playback]').innerHTML();
    await action.click();
    await page.waitForFunction(()=>recovery.session.getBitstreamAnalysisState('A').state==='paused');
    assert.equal(await action.getAttribute('aria-label'),'继续分析轨道 A');
    assert.notEqual(await action.locator('[data-icon=playback]').innerHTML(),pauseGlyph,'pause and play reuse the animated playback icon');
    await page.screenshot({path:path.join(screenshots,`${browserName}-analysis-paused-range.png`)});
    await page.evaluate(()=>{recovery.hold=false;});
    await action.click();
    await page.waitForFunction(()=>recovery.session.getBitstreamAnalysisState('A').state==='ready');
    assert.deepEqual(await page.evaluate(()=>recovery.windows.at(-1)),{startUs:15_000_000,endUs:19_900_000,axis:'pts'},'resume uses the restored and edited visible window');
    await page.evaluate(()=>recovery.dispose());
  });

  await check('library file context menu copies exact paths, downloads and follows shared menu behavior', async page => {
    const entry = listing.entries.find(entry => entry.name === 'review/shots/path-tooltip.mp4');
    assert.ok(entry);
    await page.locator('#toggle-sources').click();
    await page.locator('#library-mounts .library-mount').first().waitFor();
    assert.equal(await page.locator('#library-mounts .source-group-label').textContent(), '库列表');
    await page.evaluate(() => {window.previousSourceNodes = [...document.querySelector('#source-list').children];});
    let releaseNavigation;
    const navigationGate = new Promise(resolve => {releaseNavigation = resolve;});
    const navigationRoute = '**/api/library/browse?*';
    await page.route(navigationRoute, async route => {await navigationGate; await route.continue();});
    const navigating = page.waitForRequest(request => new URL(request.url()).pathname === '/api/library/browse');
    await page.locator('#library-location').fill(`library:${entry.rootId}/review/shots`);
    await page.locator('#library-location').press('Enter');
    await navigating;
    await page.waitForFunction(() => document.querySelector('#source-list')?.getAttribute('aria-busy') === 'true');
    assert.equal(await page.evaluate(() => window.previousSourceNodes.every((node,index) => document.querySelector('#source-list').children[index] === node)), true, 'navigation retains the old DOM until the new page publishes');
    assert.equal(await page.locator('#source-list').getAttribute('aria-busy'), 'true');
    releaseNavigation();
    const row = page.locator('#source-list .source-row').filter({has:page.locator('.filename', {hasText:'path-tooltip.mp4'})});
    await row.waitFor(); await page.unroute(navigationRoute);
    for (const theme of ['light','dark']) {
      await page.emulateMedia({colorScheme:theme});
      await row.locator('.source-open').hover(); await page.mouse.down();
      assert.equal(await row.locator('.source-open').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'press highlights only the outer row');
      await page.screenshot({path:path.join(screenshots,`${browserName}-source-press-${theme}.png`)});
      await page.mouse.move(0,0); await page.mouse.up();
    }
    const menu = page.locator('#library-file-menu');
    assert.equal(await menu.count(), 1, 'one delegated menu serves the whole list');
    const filmIcon = await page.locator('#toggle-sources svg').innerHTML();
    assert.equal(await page.locator('#start-library-more svg').innerHTML(), filmIcon, 'welcome library entry uses the toolbar film icon');
    await page.evaluate(() => {
      window.contextCopies = [];
      Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
        writeText: async text => {window.contextCopies.push(text);},
        write: async items => {window.contextCopies.push(await (await items[0].getType('text/plain')).text());},
      }});
    });
    await row.click({button:'right'});
    assert.deepEqual(await menu.locator('button').allTextContents(), ['上屏','拷贝文件名','拷贝绝对路径','拷贝媒体库路径','下载文件']);
    assert.equal(await menu.locator('[data-action=copy-library-path] svg').innerHTML(), filmIcon, 'library path action uses the same film icon');
    assert.equal(await menu.evaluate(el => getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter), 'blur(8px)');
    await page.screenshot({path:path.join(screenshots, `${browserName}-library-context-menu.png`)});
    await page.emulateMedia({colorScheme:'dark'});
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.screenshot({path:path.join(screenshots, `${browserName}-library-context-menu-dark.png`), clip:{x:1040,y:40,width:240,height:220}});
    await page.emulateMedia({colorScheme:'light'});
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await menu.locator('[data-action=copy-name]').click();
    await page.waitForFunction(() => window.contextCopies.length === 1);
    await row.click({button:'right'});
    await menu.locator('[data-action=copy-library-path]').click();
    await page.waitForFunction(() => window.contextCopies.length === 2);
    await row.click({button:'right'});
    await menu.locator('[data-action=copy-path]').click();
    await page.waitForFunction(() => window.contextCopies.length === 3);
    assert.deepEqual(await page.evaluate(() => window.contextCopies), ['path-tooltip.mp4', `library:${entry.rootId}/review/shots/path-tooltip.mp4`, await realpath(path.join(roots[0], 'review/shots/path-tooltip.mp4'))]);
    assert.equal(await row.locator('.source-open').evaluate(el => document.activeElement === el), true, 'actions return focus without loading the source');
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0);
    await row.press('Shift+F10');
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), true);
    await page.keyboard.press('End');
    assert.equal(await menu.locator('[data-action=download]').evaluate(el => document.activeElement === el), true);
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    assert.equal(await menu.locator('[data-action=download]').evaluate(el => document.activeElement === el), true);
    const downloading = page.waitForEvent('download');
    await page.keyboard.press('Enter');
    const download = await downloading;
    assert.equal(download.suggestedFilename(), 'path-tooltip.mp4');
    const url = new URL(download.url());
    assert.equal(url.searchParams.get('v'), entry.version);
    assert.equal(url.searchParams.get('download'), '1');
    await download.delete();
    await row.press('Shift+F10'); await page.keyboard.press('Escape');
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false);
    assert.equal(await row.locator('.source-open').evaluate(el => document.activeElement === el), true);
    await row.click({button:'right'}); await page.locator('#library-location').click();
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false, 'outside click dismisses');
    await row.click({button:'right'});
    await page.locator('#source-list').dispatchEvent('scroll');
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), true, 'queued scroll without movement retains the menu');
    await page.locator('#source-list').evaluate(list => {list.style.maxHeight = '24px'; list.scrollTop = list.scrollHeight;});
    await page.waitForFunction(() => !document.querySelector('#library-file-menu').matches(':popover-open'));
    await page.locator('#source-list').evaluate(list => {list.style.maxHeight = '';});
    // Dismissing a context menu consumes the gesture instead of opening the file below.
    await row.click({button:'right'});
    await row.click({position:{x:8,y:8}});
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false);
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0, 'outside dismissal never adds the clicked source');
    // Exercise the shared touch/pen gesture path, including click suppression and scroll cancellation.
    const bounds = await row.boundingBox();
    const contact = {pointerId:41,pointerType:'touch',isPrimary:true,button:0,clientX:bounds.x+12,clientY:bounds.y+12};
    await row.dispatchEvent('pointerdown', contact);
    await page.waitForFunction(() => document.querySelector('#library-file-menu').matches(':popover-open'));
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), true, 'long press opens the file menu');
    await row.dispatchEvent('pointerup', contact);
    assert.equal(await row.evaluate(el => el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))), false, 'release click is consumed');
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0);
    await page.keyboard.press('Escape');
    await row.dispatchEvent('pointerdown', contact);
    await row.dispatchEvent('pointermove', {...contact,clientY:contact.clientY+30});
    await page.waitForTimeout(550);
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false, 'scroll movement cancels long press');
    await row.dispatchEvent('pointerup', contact);
    const pathPart = page.locator('#library-pathbar [aria-current]');
    await pathPart.dispatchEvent('pointerdown', {...contact,pointerId:42});
    await page.waitForFunction(() => document.querySelector('#library-path-menu').matches(':popover-open'));
    assert.equal(await page.locator('#library-path-menu').evaluate(el => el.matches(':popover-open')), true, 'path buttons support long press too');
    await pathPart.dispatchEvent('pointerup', {...contact,pointerId:42});
    await pathPart.evaluate(el => el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1})));
    await page.keyboard.press('Escape');
    if (browserName === 'chromium') {
      const touch = await page.context().newCDPSession(page);
      await touch.send('Emulation.setTouchEmulationEnabled', {enabled:true});
      await touch.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:bounds.x+12,y:bounds.y+12}]});
      await page.waitForFunction(() => document.querySelector('#library-file-menu').matches(':popover-open'));
      await touch.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0, 'native touch release never adds a source');
      await page.keyboard.press('Escape');
      await touch.send('Emulation.setTouchEmulationEnabled', {enabled:false}); await touch.detach();
    }
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({width,height:800});
      await settle(page);
      await row.dispatchEvent('contextmenu', {clientX:width-2,clientY:798});
      const bounds = await menu.boundingBox();
      assert.ok(bounds.x >= 4 && bounds.y >= 4 && bounds.x + bounds.width <= width - 3 && bounds.y + bounds.height <= 797, 'menu stays inside the viewport');
      await page.keyboard.press('Escape');
    }
    await row.click({button:'right'});
    await page.locator('#library-location').fill('library:/'); await page.locator('#library-location').press('Enter');
    await row.waitFor({state:'detached'});
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false, 'replacing rows dismisses stale actions');
  });

  await check('track source buttons reveal their exact library file and rows show track badges', async page => {
    const nested = listing.entries.find(entry => entry.name === 'review/shots/path-tooltip.mp4');
    assert.ok(nested);
    const other = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    assert.ok(other);
    await page.evaluate(async ids => {
      const load = window.voidPlayer.tools.find(tool => tool.name === 'load_library_item');
      await load.execute({ id: ids[0], slot: 'B' }); await load.execute({ id: ids[1], slot: 'C' });
    }, [nested.id, other.id]);
    await page.locator('#toggle-sources').click();
    await page.locator('#library-location').fill('no-file-matches-this');
    await page.locator('#library-recents .panel-empty').waitFor();
    const offsets = [], refreshes = [];
    await page.route('**/api/library/browse?*', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('root') !== nested.rootId || url.searchParams.get('directory') !== 'review/shots') return route.continue();
      const offset = Number(url.searchParams.get('offset') ?? 0);
      // Background refresh conditionally revalidates the first page by ETag.
      const headers = { ...route.request().headers() };
      (offset === 0 && headers['if-none-match'] ? refreshes : offsets).push(offset);
      // This fixture replaces JSON pages, including conditional refreshes.
      // Ask the origin for a body rather than attempting to parse a 304.
      delete headers['if-none-match'];
      const response = await route.fetch({ headers }), data = await response.json();
      const entries = offset === 0 ? Array.from({length:60}, (_, i) => ({...nested, id:`decoy-${i}`, name:`review/shots/decoy-${i}.mp4`})) : [nested];
      await route.fulfill({response, json:{...data, entries, directories:[], total:61, offset, nextOffset:offset === 0 ? 60 : null}});
    });
    for (const slot of ['B', 'C']) {
      await page.locator(`#source-activity-track-${slot}`).click();
      await page.waitForFunction(name => document.querySelector('#source-list .source-row.is-located .filename')?.textContent === name, slot === 'B' ? 'path-tooltip.mp4' : 'ci_h264_smoke.mp4');
      const row = page.locator('#source-list .source-row.is-located');
      assert.equal(await row.locator('.filename').textContent(), slot === 'B' ? 'path-tooltip.mp4' : 'ci_h264_smoke.mp4');
      assert.deepEqual(await row.locator('.source-track-badges .slot').allTextContents(), [slot]);
      const badge = row.locator('.source-meta .source-track-badges .slot');
      assert.equal(await badge.count(), 1, 'track badge lives in the metadata row');
      const badgeBox = await badge.boundingBox();
      assert.equal(badgeBox.width, badgeBox.height, 'track badge stays square');
      assert.equal(await page.locator('#library-location').evaluate(el => el === document.activeElement), false);
      assert.equal(await page.locator('#source-search-field').count(), 0);
      if (slot === 'B') assert.match(await page.locator('#library-location').inputValue(), /shots/);
      const box = await row.boundingBox(), list = await page.locator('#source-list').boundingBox(), foot = await page.locator('#source-foot').boundingBox();
      assert.ok(box.y >= list.y && box.y + box.height <= foot.y + 1, 'located file is visible above the footer');
      assert.equal(await page.locator('#source-activity-details').isVisible(), false, 'locating keeps the details folded');
      if (slot === 'B') {
        const refresh = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/library/browse' && url.searchParams.get('root') === nested.rootId
            && url.searchParams.get('directory') === 'review/shots' && url.searchParams.get('offset') === '0'
            && Boolean(response.request().headers()['if-none-match']);
        });
        // Exercise the existing background refresh while the located view is open.
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await refresh;
        await page.waitForFunction(() => document.querySelector('#source-list')?.getAttribute('aria-busy') === 'false');
        assert.equal(await page.locator('#source-list .source-row.is-located .filename').textContent(), 'path-tooltip.mp4');
      }
    }
    assert.deepEqual(offsets, [0, 60], 'locate automatically reaches files beyond the first page');
    assert.ok(refreshes.length > 0, 'background refresh is exercised without discarding the located row');
    await page.locator('#remove-track-B').click();
    await page.waitForFunction(() => document.querySelector('#source-list .source-track-badges')?.textContent === 'C');
    await page.screenshot({ path: path.join(screenshots, `${browserName}-source-locate-badges.png`) });
  });

  await check('eight-track presentation status keeps one row and stable load-stage geometry', async page => {
    // Exercise the production view with deterministic session publications so
    // brief decoder milestones and unknown-length reads are all observable.
    const fixture = await buildFixture({ configFile: false, logLevel: 'silent', build: {
      write: false, minify: false, lib: { entry: path.join(root, 'src/ui/source-activity.ts'), formats: ['iife'], name: 'SourceActivityFixture' },
    } });
    const script = [fixture].flat().flatMap(output => output.output).find(output => output.type === 'chunk').code;
    const markup = await page.locator('#source-foot').evaluate(element => element.outerHTML);
    const sheets = await page.locator('link[rel=stylesheet]').evaluateAll(elements => elements.map(element => element.href));
    await page.route('**/activity-fixture', route => route.fulfill({ contentType: 'text/html', body:
      `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">${sheets.map(href => `<link rel="stylesheet" href="${href}">`).join('')}</head><body><aside id="sources-panel" class="sources-panel side-panel glass" style="position:relative;width:250px;height:500px"><div id="source-list" class="source-list"></div>${markup}</aside></body></html>` }));
    await page.goto(`${base}/activity-fixture`);
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      let listener;
      const tracks = [...'ABCDEFGH'].map(slot => ({ slot, id: `media-${slot}`, sourceGen: 1, name: `camera-${slot}-long-source-name.mp4`, width: 1920, height: 1080, size: 1000, visible: true, indexState: 'complete' }));
      window.activityState = { tracks, mediaLoad: null };
      window.activityStartedAt = Date.now() - 15000;
      window.publishActivity = load => { window.activityState.mediaLoad = load; listener(); };
      window.activityLife = new AbortController();
      SourceActivityFixture.installSourceActivity({
        getViewState: () => window.activityState,
        subscribe: cb => { listener = cb; return () => {}; },
        cancelLoad: () => window.publishActivity({ ...window.activityState.mediaLoad, state: 'cancelled', finishedAt: Date.now() }),
      }, window.activityLife.signal);
    });
    const toggle = page.locator('#source-activity-toggle'), tabs = page.locator('#source-activity-tracks');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#source-activity-details').isVisible(), false);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const foldSamples = await page.evaluate(async () => {
      const details = document.querySelector('#source-activity-details'), foot = document.querySelector('#source-foot');
      const samples = [];
      for (const expanded of [true, false]) {
        document.querySelector('#source-activity-toggle').click();
        details.getBoundingClientRect(); // Materialize the real CSS transitions.
        const animations=details.getAnimations().filter(animation=>animation.effect.getComputedTiming().endTime>0);
        if(!animations.length)throw Error('fold must create real transitions');
        for(const animation of animations)animation.pause();
        const frames = [];
        for(const progress of [0,.2,.4,.6,.8,1]){
          for(const animation of animations)animation.currentTime=animation.effect.getComputedTiming().endTime*progress;
          // RO publishes the measured reserve in the following frame. Sample
          // fixed animation positions, rather than demanding a cloud frame rate.
          for(let frame=0;frame<5;frame++){
            await new Promise(requestAnimationFrame);
            const reserve=parseFloat(document.querySelector('#sources-panel').style.getPropertyValue('--foot-h'));
            if(frame>0&&Math.abs(reserve-foot.getBoundingClientRect().height)<=1)break;
          }
          const sample={ height: details.getBoundingClientRect().height, foot: foot.getBoundingClientRect().height,
            reserve: parseFloat(document.querySelector('#sources-panel').style.getPropertyValue('--foot-h')) };
          if(Math.abs(sample.reserve-sample.foot)>1)throw Error('list reserve must follow every sampled footer height');
          frames.push(sample);
        }
        for(const animation of animations)animation.finish();
        samples.push({ expanded, frames });
      }
      return samples;
    });
    for (const { expanded, frames } of foldSamples) {
      const heights = frames.map(frame => frame.height), low = Math.min(...heights), high = Math.max(...heights);
      assert.ok(heights.some(height => height > low + 1 && height < high - 1), 'fold has intermediate heights');
      assert.ok(expanded ? heights.at(-1) > heights[0] : heights.at(-1) < heights[0], 'fold animates in the chosen direction');
      assert.ok(new Set(frames.map(frame => frame.reserve)).size > 3, 'list reserve moves throughout the animation');
      assert.ok(Math.abs(frames.at(-1).reserve - frames.at(-1).foot) <= 1, 'list reserve settles at the actual footer height');
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    async function settleFold() {
      await page.locator('#source-activity-details').evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
      });
      await settle(page);
    }
    for (const width of [160, 200, 250, 320, 400]) {
      await page.locator('#sources-panel').evaluate((element, width) => { element.style.width = `${width}px`; }, width);
      await settle(page);
      const row = await page.locator('.source-activity-heading').boundingBox(), button = await toggle.boundingBox();
      const list = await tabs.boundingBox();
      assert.equal(await tabs.locator('button').count(), 8);
      assert.equal(await tabs.locator('button').first().evaluate(element => element.getBoundingClientRect().width), 28, 'idle progress leaves no gap beside the track letter');
      assert.equal(list.height, 28, `${width}: eight tracks never wrap`);
      assert.equal(button.width, 28, `${width}: collapse target does not shrink`);
      assert.ok(list.x + list.width <= button.x && button.x + button.width <= row.x + row.width + 1);
      await page.locator('#source-activity-track-A').focus(); await page.keyboard.press('End'); await settle(page);
      const last = await page.locator('#source-activity-track-H').boundingBox();
      assert.ok(last.x >= list.x && last.x + last.width <= list.x + list.width + 1, `${width}: keyboard reveals the last track without moving the pane`);
      assert.equal(await page.locator('#source-activity-track-H').getAttribute('aria-selected'), 'true');
      for (const expanded of [false, true]) {
        if ((await toggle.getAttribute('aria-expanded')) !== String(expanded)) { await toggle.click(); await settleFold(); }
        await settle(page);
        assert.equal(await page.locator('.source-activity-summary').isVisible(), expanded, 'collapsed state has no status text underneath');
        const foot = await page.locator('#source-foot').boundingBox();
        const reserve = await page.locator('#sources-panel').evaluate(element => parseFloat(element.style.getPropertyValue('--foot-h')));
        assert.ok(Math.abs(reserve - foot.height) <= 1, 'list reserve follows the chosen fold state');
        if ([160, 250, 400].includes(width)) await page.locator('#sources-panel').screenshot({ path: path.join(screenshots, `${browserName}-activity-eight-${width}-${expanded ? 'expanded' : 'collapsed'}.png`) });
      }
    }
    await page.locator('#sources-panel').evaluate(element => { element.style.width = '200px'; });
    const stages = ['queued', 'download', 'decode', 'inspect', 'index', 'decoder', 'first-frame', 'synchronize'];
    for (const expanded of [false, true]) {
      if ((await toggle.getAttribute('aria-expanded')) !== String(expanded)) { await toggle.click(); await settleFold(); }
      let previous;
      for (const [index, stage] of stages.entries()) {
        await page.evaluate(stage => window.publishActivity({ slot: 'H', name: 'camera-H-long-source-name.mp4', state: 'loading', stage, startedAt: window.activityStartedAt, ...(stage === 'index' ? { indexProgress: { scannedBytes: 375, totalBytes: 1000, packets: 32 } } : {}) }), stage);
        await settle(page);
        const ring = page.locator('#source-activity-track-H [role=progressbar]');
        assert.equal(await ring.getAttribute('aria-hidden'), 'false', `${stage}: progress visible while collapsed or expanded`);
        assert.equal(await ring.getAttribute('aria-valuenow'), stage === 'index' ? '37.5' : null);
        assert.equal(await ring.evaluate(element => element.classList.contains('is-waiting')), stage !== 'index');
        const circle = await ring.locator('svg').boundingBox();
        assert.equal(circle.width, 20, 'progress uses the shared compact circle');
        assert.equal(circle.height, 20);
        const geometry = await page.evaluate(() => {
          const rect = id => { const r = document.querySelector(id).getBoundingClientRect(); return [r.y, r.height]; };
          return { panel: rect('#source-activity'), row: rect('.source-activity-heading'), summary: rect('.source-activity-summary'), circle: rect('#source-activity-track-H .analysis-progress-ring') };
        });
        if (previous) assert.deepEqual(geometry, previous, `${stage}: progress never moves the footer or list during loading`);
        previous = geometry;
        assert.ok((await page.locator('#source-activity-stage').textContent()).length > 0);
        await page.locator('#sources-panel').screenshot({ path: path.join(screenshots, `${browserName}-activity-${stage}-${expanded ? 'expanded' : 'collapsed'}.png`) });
      }
    }
    await page.evaluate(() => {
      const ring = document.querySelector('#source-activity-track-H .analysis-progress-ring');
      window.activityRing = ring;
      window.activityState.mediaLoad.indexProgress = { scannedBytes: 0, totalBytes: 1000, packets: 0 };
      window.publishActivity(window.activityState.mediaLoad);
    });
    const ring = page.locator('#source-activity-track-H [role=progressbar]');
    assert.equal(await ring.getAttribute('aria-valuenow'), '0', 'known zero progress remains determinate');
    assert.equal(await ring.evaluate(element => element.classList.contains('is-waiting')), false);
    await page.evaluate(() => {
      for (let i = 1; i <= 100; i++) window.publishActivity({ ...window.activityState.mediaLoad, indexProgress: { scannedBytes: i * 10, totalBytes: 1000, packets: i } });
    });
    assert.equal(await page.evaluate(() => window.activityRing === document.querySelector('#source-activity-track-H .analysis-progress-ring')), true, 'progress publications retain the circle node');
    assert.equal(await ring.getAttribute('aria-valuenow'), '100');
    for (const state of ['complete', 'cancelled', 'error']) {
      await page.evaluate(state => window.publishActivity({ ...window.activityState.mediaLoad, state, finishedAt: Date.now(), error: state === 'error' ? '测试片源读取失败' : undefined }), state);
      await settle(page);
      assert.equal(await ring.getAttribute('aria-hidden'), 'true');
      assert.equal(await page.locator('#source-activity-cancel').isVisible(), false);
      await page.locator('#sources-panel').screenshot({ path: path.join(screenshots, `${browserName}-activity-${state}.png`) });
    }
    await page.evaluate(() => {
      const track = window.activityState.tracks.find(track => track.slot === 'A');
      track.indexState = 'building'; track.indexProgress = { scannedBytes: 250, totalBytes: 1000, packets: 80 };
      window.publishActivity(window.activityState.mediaLoad);
    });
    await page.locator('#source-activity-track-A').click();
    assert.equal(await page.locator('#source-activity-track-A [role=progressbar]').getAttribute('aria-valuenow'), '25', 'background indexing shares the progress circle after presentation');
    assert.match(await page.locator('#source-activity-stage').textContent(), /25.0%/);
    await page.locator('#sources-panel').screenshot({ path: path.join(screenshots, `${browserName}-activity-background-index.png`) });
    await page.evaluate(() => window.activityLife.abort());
  });

  await check('all source additions preserve occupied tracks and full capacity has no replace dialog', async page => {
    const bytes = [...await readFile(path.join(fixtures, 'ci_h264_smoke.mp4'))];
    await page.locator('#file-A').setInputFiles({ name: 'first.mp4', mimeType: 'video/mp4', buffer: Buffer.from(bytes) });
    await page.waitForFunction(() => window.voidPlayer.getState().tracks[0]?.frame);
    const first = await page.evaluate(() => window.voidPlayer.getState().tracks[0].id);
    await page.locator('#file-A').setInputFiles({ name: 'second.mp4', mimeType: 'video/mp4', buffer: Buffer.from(bytes) });
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 2 && window.voidPlayer.getState().tracks.every(track => track.frame));
    assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.find(track => track.slot === 'A').id), first, 'even the A file input adds to an empty track');
    assert.equal(await page.locator('#name-B').textContent(), 'second.mp4');
    const occupied = await page.evaluate(async bytes => {
      try { await window.voidPlayer.loadFile('A', new File([new Uint8Array(bytes)], 'blocked.mp4')); }
      catch (error) { return error.message; }
    }, bytes);
    assert.match(occupied, /已有视频.*不能覆盖/);
    await page.locator('.card-heading [data-drag-surface="A"]').focus(); await page.keyboard.press('Alt+ArrowRight');
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.map(track => track.slot)), ['B', 'A']);
    await page.evaluate(async bytes => {
      for (const slot of 'CDEFGH') await window.voidPlayer.loadFile(slot, new File([new Uint8Array(bytes)], `${slot}.mp4`));
    }, bytes);
    const identities = () => page.evaluate(() => window.voidPlayer.getState().tracks.map(({ slot, id, sourceGen, offsetUs }) => ({ slot, id, sourceGen, offsetUs })));
    const before = await identities();
    let pickers = 0; page.on('filechooser', () => pickers++);
    await page.locator('#open').click();
    await page.locator('.toast-warning').filter({ hasText: '没有空轨道' }).waitFor();
    assert.equal(pickers, 0, 'full capacity never falls back to a file picker for an occupied slot');
    if (await page.locator('#toggle-sources').getAttribute('aria-expanded') !== 'true') await page.locator('#toggle-sources').click();
    await browseLibrary(page, listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4').rootId);
    await page.getByRole('button', { name: '添加到视图：ci_h264_smoke.mp4', exact: true }).click();
    assert.equal(await page.locator('#replace-source-dialog').count(), 0);
    assert.deepEqual(await identities(), before, 'library additions at capacity cannot alter sources or order');
    await page.screenshot({ path: path.join(screenshots, `${browserName}-tracks-full.png`) });
    await panels(page, false);
    await page.setViewportSize({width:320, height:786});
    await page.locator('#toggle-analysis-overlay').click();
    const badges = page.locator('#bitstream-tracks > button');
    await badges.first().waitFor({ state: 'visible' });
    assert.equal(await badges.count(), 8);
    await badges.last().focus();
    const tops = await badges.evaluateAll(items => items.map(el => el.getBoundingClientRect().top));
    assert.equal(new Set(tops).size, 1, 'all eight stream switches stay on the first row at 320px');
    assert.ok(await page.locator('#bitstream-inspector').evaluate(el => el.scrollWidth <= el.clientWidth),
      'badge overflow stays within the switch row');
  });

  await check('stalled incoming loads can be cancelled or superseded without locking the add buttons', async page => {
    const entries = listing.entries.filter(entry => entry.name === 'same.mp4');
    const stalled = [];
    await page.route(`**/api/media/${encodeURIComponent(entries[0].id)}/content?*`, route => { stalled.push(route); });
    await page.locator('#toggle-sources').click();
    await browseLibrary(page, entries[0].rootId);
    const row = entry => page.locator(`#source-list .source-row[data-source-key=${JSON.stringify(sourceKey(entry,entry.id))}]`);
    const add = entry => row(entry).locator('.source-open');
    const nextRequest = () => page.waitForRequest(request => new URL(request.url()).pathname === `/api/media/${encodeURIComponent(entries[0].id)}/content`);
    try {
      let request = nextRequest();
      await add(entries[0]).click();
      assert.ok((await request).headers().range, 'library MP4 reads its startup packet via Range after obtaining its server index');
      const cancel = page.locator('#source-list .source-file[aria-busy="true"]');
      await cancel.waitFor();
      assert.equal(await page.locator('.frame-loading').count(), 0, 'loading is represented only by the existing badge');
      assert.equal(await page.locator('#empty-A').isVisible(), true, 'the initial view remains until an actual frame is ready');
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0, 'loading feedback creates no source track');
      // Thread selection prepares the indexed startup packet before entering the decoder deadline.
      assert.equal(await page.locator('#source-activity-stage').textContent(), '正在建立帧索引');
      assert.match(await page.locator('#source-activity-name').textContent(), /same\.mp4/);
      assert.equal(await page.locator('#source-activity-cancel').isVisible(), false, 'collapsed state only shows track controls');
      assert.equal(await page.locator('#source-activity-details').isVisible(),false,'incoming load retains the collapsed preference');
      assert.equal(await page.locator('#source-activity-track-A [role=progressbar]').getAttribute('aria-valuenow'),null,'stalled startup IO has an indeterminate circle');
      await page.locator('#source-activity-toggle').click();
      assert.equal(await page.locator('#source-activity-cancel').isVisible(), true);
      await page.waitForFunction(() => !document.getElementById('source-activity-time').textContent.includes('0 秒'));
      await page.setViewportSize({ width: 600, height: 800 });
      await settle(page);
      await browseLibrary(page, listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4').rootId);
      await checkScrollBoundary(page, '#source-list');
      await page.locator('#source-list').evaluate(element => { element.scrollTop = element.scrollHeight; });
      const panelBox = await page.locator('#sources-panel').boundingBox();
      const footBox = await page.locator('#source-foot').boundingBox();
      const files = await page.locator('#source-list').boundingBox();
      const searchToggle = await page.locator('#library-location').boundingBox();
      const scopeTrigger = await page.locator('.crumbs-back').boundingBox();
      const listPadBottom = await page.locator('#source-list').evaluate(el => parseFloat(getComputedStyle(el).paddingBottom));
      assert.ok(Math.abs(listPadBottom - footBox.height) <= 1, 'list bottom padding reserves exactly the floating foot height');
      assert.ok(Math.abs((footBox.y + footBox.height) - (panelBox.y + panelBox.height)) <= 1, 'foot pinned to panel bottom');
      const localBox = await page.locator('#local-sources').boundingBox();
      const activityBox = await page.locator('#source-activity').boundingBox();
      assert.equal(localBox, null, 'empty local section has no placeholder');
      assert.equal(await page.locator('#source-activity').evaluate(el => getComputedStyle(el).borderTopWidth), '0px', 'empty local section leaves no orphan divider');
      const listPaddingTop = await page.locator('#source-list').evaluate(el => parseFloat(getComputedStyle(el).paddingTop));
      const toolsHeight = await page.locator('#source-tools').evaluate(el => el.getBoundingClientRect().height);
      assert.ok(Math.abs(listPaddingTop - toolsHeight) <= 1, 'list top padding reserves exactly the floating tools height');
      assert.ok(searchToggle.y + searchToggle.height <= files.y + listPaddingTop + 1, 'floating tools stay within the list top padding');
      assert.equal(searchToggle.y, scopeTrigger.y);
      // Only the custom rail is inset; the list still scrolls under both glass
      // panels. Check dragging over the shorter rail, including a taller footer.
      assert.ok(Math.abs(files.y - panelBox.y) <= 1 && Math.abs(files.height - panelBox.height) <= 1, 'list retains its full-height layer beneath the glass panels');
      await page.locator('#source-scrollbar').waitFor({state:'visible'});
      const rail = await page.locator('#source-scrollbar').boundingBox();
      const toolbar = await page.locator('#source-tools').boundingBox();
      assert.ok(Math.abs(rail.y - (toolbar.y + toolbar.height)) <= 1, 'scrollbar begins below the glass toolbar');
      assert.ok(Math.abs(rail.y + rail.height - footBox.y) <= 1, 'scrollbar ends above the expanded glass footer');
      const thumb = page.locator('#source-scrollbar-thumb');
      let handle = await thumb.boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 - rail.height, {steps:6});
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('#source-list').scrollTop <= 1);
      await settle(page);
      handle = await thumb.boundingBox();
      assert.ok(handle.y >= rail.y - 1, 'thumb remains below the toolbar at the list start');
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + rail.height - handle.height + 2, {steps:6});
      await page.mouse.up();
      await page.waitForFunction(() => { const list = document.querySelector('#source-list'); return list.scrollTop >= list.scrollHeight - list.clientHeight - 1; });
      await settle(page);
      handle = await thumb.boundingBox();
      assert.ok(handle.y + handle.height <= footBox.y + 1, 'thumb remains above the footer at the list end');
      await page.locator('#library-location').click();
      assert.equal(await page.locator('#library-location').evaluate(el => document.activeElement === el), true, 'folder field receives input focus');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#library-location').evaluate(el => document.activeElement === el), false, 'escape returns to the folder label');
      await page.screenshot({ path: path.join(screenshots, `${browserName}-loading.png`) });
      await page.setViewportSize({ width: 1280, height: 800 });
      await settle(page);
      await browseLibrary(page, entries[1].rootId);
      assert.equal(await add(entries[1]).isEnabled(), true);
      await browseLibrary(page, entries[0].rootId);
      await page.locator('#source-activity-cancel').click();
      assert.equal(await page.locator('#source-activity-stage').textContent(), '已取消载入');
      assert.equal(await page.locator('#empty-A').isVisible(), true, 'cancellation returns to recent files');
      await page.waitForFunction(() => !window.voidPlayer.getState().busy);
      await browseLibrary(page, entries[0].rootId);
      assert.equal(await add(entries[0]).isEnabled(), true);
      request = nextRequest();
      await add(entries[0]).click();
      await request;
      await cancel.waitFor();
      await browseLibrary(page, entries[1].rootId);
      await add(entries[1]).click();
      await page.waitForFunction(id => {
        const state = window.voidPlayer.getState();
        return !state.busy && state.tracks.length === 1 && state.tracks[0].source.id === id;
      }, entries[1].id, { timeout: 10000 });
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().error), null);
      await browseLibrary(page, entries[0].rootId);
      assert.equal(await add(entries[0]).isEnabled(), true);
      assert.equal(await page.locator('.source-row[aria-busy="true"]').count(), 0);
      assert.equal(await page.locator('#source-activity-stage').textContent(), '已上屏');
      assert.equal(await page.locator('#source-activity-cancel').isVisible(), false);
      assert.equal(await page.locator('#image-A').isVisible(), true);
      // Pending additions must not expand an empty viewport or resize the already presented frame.
      const original = await page.evaluate(() => window.voidPlayer.getState().tracks[0].id);
      const originalBox = await page.locator('#image-A').boundingBox();
      await page.evaluate(id => { window.pendingLoad = window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ slot: 'B', id }).catch(error => error.name); }, entries[0].id);
      await page.locator('#source-activity-track-B[data-state=pending]').waitFor();
      assert.equal(await page.locator('#source-activity-track-B').getAttribute('data-state'), 'pending');
      assert.equal(await page.locator('.video-card[data-slot=B]').isVisible(), false);
      assert.deepEqual(await page.locator('#image-A').boundingBox(), originalBox, 'preparing an additional source preserves the viewport layout');
      assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.map(t => t.id)), [original]);
      await page.locator('#source-activity-cancel').click();
      assert.equal(await page.evaluate(() => window.pendingLoad), 'AbortError');
      assert.equal(await page.locator('.video-card[data-slot=B]').isVisible(), false);
      // Direct facade calls cannot overwrite a presented source, even while a slot is available elsewhere.
      const occupied = await page.evaluate(async id => {
        try { await window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ slot: 'A', id }); }
        catch (error) { return error.message; }
      }, entries[0].id);
      assert.match(occupied, /已有视频.*不能覆盖/);
      assert.deepEqual(await page.locator('#image-A').boundingBox(), originalBox);
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks[0].id), original);
      // Workspace restoration reports loading in its badge and publishes only ready source frames.
      const workspace = await page.evaluate(() => window.voidPlayer.exportState());
      await page.locator('#remove-track-A').click();
      const restoring = [], restoreRoute = `**/api/media/${encodeURIComponent(entries[1].id)}/content?*`;
      await page.route(restoreRoute, route => restoring.push(route));
      const restoreRequest = page.waitForRequest(request => new URL(request.url()).pathname === `/api/media/${encodeURIComponent(entries[1].id)}/content`);
      await page.evaluate(document => { window.pendingRestore = window.voidPlayer.applyState(document); }, workspace);
      await restoreRequest;
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().busy), true);
      assert.equal(await page.locator('#app').evaluate(el => el.hasAttribute('data-workspace-opening')), true);
      assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0);
      assert.equal(await page.locator('.image-wrap:visible').count(), 0);
      assert.equal(await page.locator('.frame-loading').count(), 0);
      await page.screenshot({ path: path.join(screenshots, `${browserName}-workspace-loading.png`) });
      await page.unroute(restoreRoute);
      await Promise.all(restoring.map(route => route.continue()));
      await page.evaluate(() => window.pendingRestore);
      assert.equal(await page.locator('#image-A').isVisible(), true);
      assert.equal(await page.locator('#source-activity-track-A').getAttribute('data-state'), 'ready');
      await page.evaluate(() => window.voidPlayer.loadFile('B', new File([], 'empty.ts')).catch(() => {}));
      assert.equal(await page.locator('#source-activity-stage').textContent(), '载入失败');
      assert.equal(await page.locator('.frame-loading').count(), 0, 'failure leaves no loading or missing-source placeholder');
      assert.match(await page.locator('#source-activity-hint').textContent(), /非空的视频文件/);
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.screenshot({ path: path.join(screenshots, `${browserName}-error.png`) });
    } finally { await Promise.all(stalled.map(route => route.abort().catch(() => {}))); }
  });

  await check('distinct same-metadata sources load and survive history restore', async page => {
    const entries = listing.entries.filter(entry => entry.name === 'same.mp4');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].size, entries[1].size);
    assert.equal(entries[0].lastModified, entries[1].lastModified);
    await page.locator('#toggle-sources').click();
    for (const [i, entry] of entries.entries()) {
      await browseLibrary(page, entry.rootId);
      const row = page.locator(`#source-list .source-row[data-source-key=${JSON.stringify(sourceKey(entry,entry.id))}]`);
      await row.click();
      await page.waitForFunction(count => window.voidPlayer.getState().tracks.length === count, i + 1);
    }
    const state = await page.evaluate(() => ({
      ids: window.voidPlayer.getState().tracks.map(track => track.source.id),
      history: JSON.parse(localStorage.getItem('voidplayer.sources.v1')).map(item => item.libraryId),
    }));
    assert.deepEqual(state.ids, entries.map(entry => entry.id));
    assert.deepEqual(new Set(state.history), new Set(state.ids));
    await browseLibrary(page, entries[0].rootId);
    const firstRow = page.locator(`#source-list .source-row[data-source-key=${JSON.stringify(sourceKey(entries[0],entries[0].id))}]`);
    async function checkLoadedRowDensity() {
      await page.emulateMedia({reducedMotion: 'no-preference'});
      await page.mouse.move(0, 0);
      assert.equal(await firstRow.locator('.source-remove').evaluate(el => getComputedStyle(el).opacity), '1');
      await firstRow.hover();
      assert.equal(await firstRow.evaluate(el => getComputedStyle(el).transitionDuration), '0s', 'row hover reacts immediately with motion enabled');
      const button = firstRow.locator('.source-remove'), normal = await button.boundingBox();
      const row = await firstRow.boundingBox();
      assert.ok(Math.abs(normal.y + normal.height / 2 - row.y - row.height / 2) < 1, 'comfortable remove button is centered');
      await page.locator('#library-compact').click();
      await firstRow.hover(); await button.hover();
      const compact = await firstRow.boundingBox(), small = await button.boundingBox();
      const badge = await firstRow.locator('.source-track-badges .slot').first().boundingBox();
      const thumb = await firstRow.locator('.source-thumb').boundingBox(), name = await firstRow.locator('.filename').boundingBox();
      assert.ok(badge && Math.abs(badge.x - thumb.x - thumb.width - 4) < 1 && badge.x + badge.width <= name.x,
        'compact track badge sits between the thumbnail and filename with a 4px thumbnail gap');
      assert.ok(Math.abs(small.height - compact.height) < 1 && Math.abs(small.y - compact.y) < 1
        && Math.abs(small.x + small.width - compact.x - compact.width) < 1, 'compact remove fills the row height and meets the right edge');
      assert.equal(await button.evaluate(el => getComputedStyle(el).padding), '0px');
      assert.equal(await page.evaluate(({x, y}) => !!document.elementFromPoint(x, y)?.closest('.source-remove'),
        {x: compact.x + compact.width - 1, y: compact.y + compact.height / 2}), true, 'the right edge is a usable remove target');
      await page.mouse.move(0, 0);
      assert.equal(await button.evaluate(el => getComputedStyle(el).opacity), '1', 'remove remains visible without row hover');
      assert.ok(await button.evaluate(el => parseFloat(getComputedStyle(el).borderRadius) > 0), 'compact remove keeps rounded corners');
    }
    await checkLoadedRowDensity();
    await page.locator('#library-compact').click();
    for (const theme of ['light','dark']) {
      await page.emulateMedia({colorScheme:theme}); await firstRow.hover();
      await page.screenshot({path:path.join(screenshots,`${browserName}-source-hover-remove-${theme}.png`)});
    }
    await firstRow.hover();
    await firstRow.locator('.source-remove').click();
    await page.waitForFunction(id => !window.voidPlayer.getState().tracks.some(t => t.source.id === id), entries[0].id);
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.map(t => t.source.id)), [entries[1].id], 'removing a source preserves the same-named file from another root');
    assert.equal(await firstRow.isVisible(), true, 'removed source remains available to add');
    // Re-add, then remove the same source from the recent list.
    await firstRow.click();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 2);
    await browseLibrary(page);
    await page.waitForFunction(() => document.querySelectorAll('#library-recents .source-thumb img[data-thumb-decoded="true"]').length === 2);
    for (const [width, detail] of [[420,'full'],[270,'minutes'],[240,'minutes'],[180,'hidden'],[420,'full']]) {
      await page.locator('#sources-panel').evaluate((el,width) => {el.style.width = `${width}px`;}, width);
      const columns = await page.locator('#library-recents .source-meta-columns').evaluateAll(rows => rows.map(row => {
        const rect = el => {const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
        const time = row.querySelector('.source-meta-time');
        return {meta:rect(row), value:rect(row.querySelector('.source-size-value')), origin:rect(row.querySelector('.source-meta-origin')),
          time:rect(time), visible:[...time.children].filter(el => el.getClientRects().length).map(el => el.className)};
      }));
      assert.equal(columns.length, 2);
      for (const item of columns) {
        assert.deepEqual(item.visible, detail === 'hidden' ? [] : [`recent-time-${detail}`], 'show a complete timestamp or hide it when controls leave insufficient room');
        assert.ok(Math.abs(item.value.left-item.meta.left)<1, 'size starts at the metadata edge');
        if (detail === 'hidden') { assert.ok(item.origin.right <= item.meta.right + 1); continue; }
        assert.ok(Math.abs(item.time.right-item.meta.right)<1, 'time ends at the metadata edge');
        assert.ok(item.time.top>=item.meta.top-1 && item.time.bottom<=item.meta.bottom+1, 'time stays on the metadata line');
        assert.ok(item.origin.left>=item.value.right && item.origin.right<=item.time.left, 'source fits between size and time');
      }
      assert.ok(Math.abs(columns[0].origin.left-columns[1].origin.left)<1, 'source column aligns across rows');
      if (width === 420 || width === 240) await page.screenshot({path:path.join(screenshots,`${browserName}-source-columns-${width}.png`)});
    }
    const time = page.locator('#library-recents .source-meta-time').first();
    await time.hover();
    await page.waitForFunction(() => !document.querySelector('#control-tooltip').hidden &&
      document.querySelector('#control-tooltip').textContent === document.querySelector('#library-recents .source-meta-time').dataset.tooltip);
    await page.locator('#sources-panel').evaluate(el => {el.style.width='';});
    await firstRow.click({button:'right'});
    await page.locator('#library-file-menu [data-action=remove-from-view]').click();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 1);
    assert.deepEqual(await page.evaluate(() => window.voidPlayer.getState().tracks.map(t => t.source.id)), [entries[1].id]);
    await firstRow.click({button:'right'});
    await page.locator('#library-file-menu [data-action=add-to-view]').click();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 2);
    await checkLoadedRowDensity();
    await firstRow.locator('.source-remove').click();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 1);
    await page.locator('#library-compact').click();
    await page.goto(base); await page.waitForFunction(() => window.voidPlayer);
    await page.waitForFunction(() => document.querySelectorAll('#start-library-list .start-recent-row').length === 2);
    const rows = await page.locator('#start-library-list .start-recent-row').allTextContents();
    assert.ok(entries.every(entry => rows.some(text => text.includes(entry.root))));
    const recent = page.locator('#start-library-list .start-recent-row').first();
    const timeOnStart = recent.locator('.source-meta-time');
    assert.ok(await timeOnStart.isVisible(), 'welcome rows use the detailed metadata layout');
    await page.locator('#toggle-sources').click();
    await page.locator('#library-compact').click();
    assert.equal(await timeOnStart.isVisible(), false, 'welcome rows follow the library density');
    await page.locator('#library-compact').click();
    assert.equal(await timeOnStart.isVisible(), true);
    await page.locator('#toggle-sources').click();
    await recent.locator('.start-recent-go').click();
    await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 1 && document.querySelector('#empty-A').hidden);

  });
  await check('recent history isolates disconnected library roots and migrates resolved legacy references', async page => {
    const original = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    const foreignId = 'f'.repeat(24), foreignRoot = 'another-service-root';
    const history = [{ ...original, libraryId: original.id },
      { name: 'foreign.mp4', size: 10, lastModified: 1, libraryId: foreignId, libraryRootId: foreignRoot },
      { name: 'legacy-missing.mp4', size: 10, lastModified: 1, libraryId: 'e'.repeat(24) },
      { name: 'my-local.mp4', size: 10, lastModified: 1 }];
    let foreignRequests = 0;
    page.on('request', request => { if (request.url().includes(foreignId)) foreignRequests++; });
    await page.addInitScript(history => localStorage.setItem('voidplayer.sources.v1', JSON.stringify(history)), history);
    await page.reload(); await page.waitForFunction(() => window.voidPlayer);
    const localSupported = await page.evaluate(() => typeof window.showOpenFilePicker === 'function' && isSecureContext);
    await page.waitForFunction(count => document.querySelectorAll('.start-recent-row').length === count, localSupported ? 2 : 1);
    const rows = await page.locator('.start-recent-row').allTextContents();
    assert.ok(rows.some(text => text.includes(original.name)));
    assert.equal(rows.some(text => text.includes('my-local.mp4')), localSupported);
    assert.equal(foreignRequests, 0, 'other libraries are not queried against this service');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('voidplayer.sources.v1')).some(item => item.libraryRootId && item.name === 'ci_h264_smoke.mp4'));
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('voidplayer.sources.v1')));
    assert.equal(saved.find(item => item.libraryId === original.id).libraryRootId, original.rootId);
    assert.ok(saved.some(item => item.libraryId === foreignId), 'disconnected history is retained for its own library');
    await page.locator('#toggle-sources').click();
    await browseLibrary(page);
    assert.equal(await page.locator('#library-recents .source-row').count(), localSupported ? 2 : 1, 'both history views use the same library scope');
  });

  await check('recent library history cleans confirmed obsolete records and recovers unavailable records without relink UI', async page => {
    const original = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    const missingId = '0'.repeat(24), offlineId = '1'.repeat(24);
    let online = false, missingRequests = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === `/api/media/${missingId}`) missingRequests++; });
    await page.route(`**/api/media/${offlineId}`, route => online
      ? route.fulfill({status:200, json:{...original, id:offlineId, name:'offline-reference.mp4'}})
      : route.fulfill({status:503, body:'{}'}));
    const history = [
      {...original, libraryId:missingId, libraryRootId:original.rootId, name:'missing-reference.mp4'},
      {...original, libraryId:original.id, libraryRootId:original.rootId, version:'0'.repeat(24)},
      {...original, libraryId:original.id, libraryRootId:original.rootId},
      {...original, libraryId:offlineId, libraryRootId:original.rootId, name:'offline-reference.mp4'},
    ];
    // Seed once in the new document, after pending writes from the old page have ended.
    await page.addInitScript(history => {
      if (sessionStorage.getItem('history-seeded')) return;
      localStorage.setItem('voidplayer.sources.v1', JSON.stringify(history));
      sessionStorage.setItem('history-seeded','1');
    }, history);
    await page.reload(); await page.waitForFunction(() => window.voidPlayer);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('voidplayer.sources.v1')).length === 2);
    assert.deepEqual(await page.locator('.start-recent-row .filename').allTextContents(), ['ci_h264_smoke.mp4']);
    await page.locator('#toggle-sources').click(); await browseLibrary(page);
    assert.equal(await page.locator('#library-recents .source-file').count(), 1);
    assert.equal(await page.locator('[aria-label^="检查媒体引用"]').count(), 0);
    assert.equal(await page.locator('.toast').count(), 0, 'history cleanup has no relink notifications');
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('voidplayer.sources.v1')));
    assert.ok(stored.some(item => item.libraryId === offlineId), 'temporary failures do not delete history');
    assert.ok(stored.every(item => item.libraryId !== missingId && item.version !== '0'.repeat(24)));
    online = true;
    await page.waitForFunction(() => document.querySelector('#library-recents').textContent.includes('offline-reference.mp4'));
    assert.equal(await page.locator('#library-recents .source-file').count(), 2, 'polling recovers without user reassociation');
    assert.equal((await page.evaluate(() => window.voidPlayer.getState())).tracks.length, 0);
    const checked = missingRequests;
    await page.reload(); await page.waitForFunction(() => document.querySelectorAll('.start-recent-row').length === 2);
    assert.equal(missingRequests, checked, 'cleaned records stay removed after reload');
    assert.equal(await page.locator('.toast').count(), 0);
    await page.screenshot({path:path.join(screenshots, `${browserName}-source-history-cleanup.png`)});
  });

  await check('unsupported local files do not appear in either recent entry point or create empty tracks', async page => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showOpenFilePicker', { value: undefined, configurable: true });
      localStorage.setItem('voidplayer.sources.v1', JSON.stringify([{ name: 'local-history.mp4', size: 100, lastModified: 1 }]));
    });
    await page.reload(); await page.waitForFunction(() => window.voidPlayer);
    assert.equal(await page.locator('.start-recent-row').filter({ hasText: 'local-history.mp4' }).count(), 0);
    await page.locator('#toggle-sources').click();
    await browseLibrary(page);
    assert.equal(await page.locator('#source-list').getByText('local-history.mp4', { exact: true }).count(), 0);
    assert.equal((await page.evaluate(() => window.voidPlayer.getState())).tracks.length, 0);
    const logs = await page.evaluate(() => window.voidPlayer.tools.find(tool => tool.name === 'get_review_logs').execute({ limit: 2000 }));
    assert.ok(logs.events.some(event => event.msg === '会话启动' && event.data.persistentLocalFiles === false));
    assert.equal(await page.locator('.toast').filter({ hasText: '重新选择' }).count(), 0, 'one-time histories do not produce a reselect warning');
    await page.screenshot({ path: path.join(screenshots, 'local-history-unsupported.png') });
  });
  await check('dropdown labels ignore double-click selection and retain keyboard navigation', async page => {
    await page.locator('#settings-open').click();
    const language = page.locator('#language-choice');
    await language.locator('span').dblclick();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), '', 'a double-click cannot select the dropdown label');
    if (await language.getAttribute('aria-expanded') === 'true') await page.keyboard.press('Escape');
    await language.press('ArrowDown');
    await page.locator('#language-choice-menu:popover-open').waitFor();
    await page.keyboard.press('Escape');
    await language.click();
    await page.locator('#language-choice-menu:popover-open').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#accent-hex').fill('#aabbcc');
    await page.locator('#accent-hex').evaluate(input => input.select());
    assert.equal(await page.locator('#accent-hex').evaluate(input => input.selectionEnd - input.selectionStart), 7);
  });
  await check('viewport scroll preferences persist, sync and preserve pinch and inertia', async page => {
    const id = listing.entries.find(e => e.name === 'ci_h264_smoke.mp4').id;
    await page.evaluate(id => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ slot: 'A', id }), id);
    const menu = page.locator('#viewport-wheel-behavior');
    const settings = async p => {
      await p.locator('#settings-open').click();
      await p.getByRole('tab', { name: '首选项', exact: true }).click();
    };
    const choose = async value => {
      await menu.click(); await page.locator(`#viewport-wheel-behavior-menu [data-value="${value}"]`).click();
      await page.locator('#settings-close').click(); await page.locator('#settings').waitFor({ state: 'hidden' });
    };
    const wheel = (dx, dy, ctrl = false, tail = false) => page.locator('#stage-A').evaluate((el, [dx, dy, ctrl, tail]) => {
      const before = window.voidPlayer.getViewport();
      const event = new WheelEvent('wheel', { deltaX: dx, deltaY: dy, ctrlKey: ctrl, clientX: 300, clientY: 230, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'momentum', { value: tail }); el.dispatchEvent(event);
      const after = window.voidPlayer.getViewport();
      return [after.zoom / before.zoom, after.offsetX - before.offsetX, after.offsetY - before.offsetY];
    }, [dx, dy, ctrl, tail]);
    const pinch = () => page.locator('#stage-A').evaluate(el => {
      const before = window.voidPlayer.getViewport().zoom;
      for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.1], ['gestureend', 1.1]]) {
        el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: 300, clientY: 230, scale }));
      }
      return window.voidPlayer.getViewport().zoom / before;
    });
    await settings(page); assert.equal(await menu.innerText(), '自动');
    await choose('pan');
    assert.deepEqual(await wheel(0, -120), [1, 0, 120]);
    assert.deepEqual(await wheel(0, -24, false, true), [1, 0, 24]);
    assert.ok((await wheel(0, -8, true))[0] > 1);
    assert.ok(Math.abs(await pinch() - 1.1) < 1e-9);
    const [peer] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open(location.href); })]);
    try {
      await settings(peer);
      assert.equal(await peer.locator('#viewport-wheel-behavior').innerText(), '始终平移');
      await settings(page); await choose('vertical-zoom');
      await peer.locator('#viewport-wheel-behavior').filter({ hasText: '竖向滚动缩放' }).waitFor();
      assert.ok((await wheel(0, -6))[0] > 1);
      assert.deepEqual(await wheel(12, 0), [1, -12, 0]);
      assert.deepEqual(await wheel(6, 0, false, true), [1, -6, 0]);
      assert.ok((await wheel(0, -5, true))[0] > 1);
      assert.ok(Math.abs(await pinch() - 1.1) < 1e-9);
      await page.reload(); await settings(page);
      assert.equal(await menu.innerText(), '竖向滚动缩放');
      await choose('auto');
    } finally { await peer.close(); }
  });
  await check('viewport gesture trace records only on demand and downloads locally', async page => {
    const id = listing.entries.find(e => e.name === 'ci_h264_smoke.mp4').id;
    await page.evaluate(id => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ slot: 'A', id }), id);
    await page.waitForFunction(() => window.voidPlayer.getState().tracks[0]?.frame);
    const openLogs = async () => { await page.locator('#settings-open').click(); await page.locator('#settings-tab-logs').click(); };
    await openLogs();
    const download = page.locator('#viewport-trace-download');
    assert.equal(await download.isHidden(), true, 'no download action until a trace is ready');
    const uploads = [];
    page.on('request', req => { if (req.method() === 'POST' && /\/api\/logs/.test(req.url())) uploads.push(req.url()); });
    await page.locator('#viewport-trace-start').click();
    await page.locator('#settings').waitFor({ state: 'hidden' });
    const picture = await page.locator('#image-A').boundingBox(), x = picture.x + picture.width / 2, y = picture.y + picture.height / 2;
    await page.mouse.move(x, y); await page.mouse.down({ button: 'right' });
    assert.equal(await page.locator('#stage-A .image-wrap').evaluate(el => getComputedStyle(el).cursor), 'grabbing');
    await page.mouse.move(x + 20, y + 10, { steps: 3 }); await page.mouse.up({ button: 'right' });
    assert.notEqual(await page.locator('#stage-A .image-wrap').evaluate(el => getComputedStyle(el).cursor), 'grabbing');
    await page.mouse.wheel(2, 3);
    await page.waitForFunction(() => window.voidPlayer.getViewport().offsetY !== 10);
    const applied = await page.locator('#stage-A').evaluate(el => {
      const before = window.voidPlayer.getViewport();
      // Both axes can exceed a mouse notch during a fast two-finger pan.
      for (const [dx, dy] of [[4, -8], [6, -75], [0, -64], [0, -59], [0, -54], [0, -50], [0, -46]]) {
        el.dispatchEvent(new WheelEvent('wheel', { deltaX: dx, deltaY: dy, bubbles: true, cancelable: true }));
      }
      const after = window.voidPlayer.getViewport();
      const tail = new WheelEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true });
      Object.defineProperty(tail, 'momentum', { value: true }); el.dispatchEvent(tail);
      return [after.zoom - before.zoom, after.offsetX - before.offsetX, after.offsetY - before.offsetY, window.voidPlayer.getViewport().offsetY - after.offsetY];
    });
    assert.deepEqual(applied, [0, -10, 356, 40], 'direct and native momentum displacements are both conserved');
    await openLogs(); await page.locator('#viewport-trace-stop').click();
    await page.locator('#viewport-trace-interval').filter({ hasText: 'P95' }).waitFor();
    const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
    assert.match(file.suggestedFilename(), /^voidplayer-viewport-.*\.json$/);
    const json = await readFile(await file.path(), 'utf8'), trace = JSON.parse(json);
    assert.equal(trace.schema, 'voidplayer-viewport-trace');
    assert.equal(trace.endReason, 'manual');
    for (const snapshot of [trace.context, trace.endContext]) {
      const track = snapshot.tracks.find(t => t.slot === 'A');
      assert.ok(track.colorExecutor && (track.renderer === null || typeof track.renderer === 'string'),
        'a recording identifies the actual presentation path even when the renderer name is unavailable');
    }
    assert.ok(trace.rows.some(r => r.type === 'input' && r.kind === 'drag' && r.onImage && r.decision === 'apply'));
    assert.ok(trace.rows.some(r => r.type === 'input' && r.kind === 'wheel-pan'));
    assert.ok(trace.rows.some(r => r.type === 'commit' && r.firstInput && r.lastInput && r.gridMs >= 0));
    assert.ok(trace.summary.gestureRafIntervalMs.count > 0 && trace.summary.latestInputToCommitEndMs.count > 0);
    assert.ok(!json.includes('ci_h264_smoke.mp4'));
    assert.deepEqual(uploads, []);
  });
  await check('canvas grid follows pan in the same frame and repaints on theme changes', async page => {
    const id=listing.entries.find(e=>e.name==='ci_h264_smoke.mp4').id;
    await page.evaluate(id=>window.voidPlayer.tools.find(t=>t.name==='load_library_item').execute({slot:'A',id}),id);
    await page.emulateMedia({colorScheme:'light'});
    await page.addStyleTag({content:'@media (prefers-color-scheme: dark) { :root[data-theme] { --viewport-grid-line: #c0d0e0; } }'});
    await settle(page);
    const count=await page.locator('#grid-A').evaluate(e=>Number(e.dataset.gridDraws));
    assert.ok(count>0);
    await page.emulateMedia({colorScheme:'dark'});
    await page.waitForFunction(before=>Number(document.querySelector('#grid-A').dataset.gridDraws)>before,count);
    assert.equal(await page.locator('#grid-A').evaluate(e=>e.getContext('2d').strokeStyle),'#c0d0e0');
    const after=await page.locator('#grid-A').evaluate(e=>Number(e.dataset.gridDraws));
    await settle(page);
    assert.equal(await page.locator('#grid-A').evaluate(e=>Number(e.dataset.gridDraws)),after,'no continuous redraw while paused');
    const stage = page.locator('#stage-A'), box = await stage.boundingBox();
    await stage.evaluate(el => el.addEventListener('pointerdown', e => { el.dataset.testPanId = String(e.pointerId); }, { once: true }));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down({ button: 'right' });
    const aligned = await stage.evaluate(async el => {
      const grid = document.querySelector('#grid-A'), image = document.querySelector('#image-A');
      const rect = el.getBoundingClientRect(), x = Math.floor(rect.left + rect.width / 2), y = Math.floor(rect.top + rect.height / 2);
      const sourceWidth = window.voidPlayer.getState().tracks[0].width;
      const dpr = grid.width / el.clientWidth, ctx = grid.getContext('2d');
      const samples = [];
      for (const dx of [5, 18, 31, 9]) {
        el.dispatchEvent(new PointerEvent('pointermove', { pointerId: Number(el.dataset.testPanId), buttons: 2, clientX: x + dx, clientY: y, bubbles: true }));
        await new Promise(requestAnimationFrame);
        const picture = image.getBoundingClientRect(), spacing = picture.width * 320 / sourceWidth;
        const origin = ((picture.left - rect.left) % spacing + spacing) % spacing;
        const column = Math.round(origin * dpr);
        samples.push(column < grid.width && ctx.getImageData(column, 1, 1, 2).data.every((v, i) => i % 4 !== 3 || v > 0));
      }
      return samples;
    });
    await page.mouse.up({ button: 'right' });
    assert.deepEqual(aligned, [true, true, true, true], 'the painted grid and the picture agree on every drag frame, including reversals');
    const zoom = await stage.evaluate(async el => {
      const frame = () => new Promise(requestAnimationFrame);
      const results = [];
      for (const burst of [false, true]) {
        await window.voidPlayer.setViewport({ zoom: 1.5, offsetX: 19, offsetY: -8 });
        await frame(); await frame();
        const grid = document.querySelector('#grid-A'), before = Number(grid.dataset.gridDraws);
        let maxDrift = 0;
        const image = document.querySelector('#image-A');
        for (const [clientX, clientY, deltaY] of [[180, 200, -4], [230, 215, 6], [290, 224, -8], [204, 177, -3]]) {
          const before = burst ? null : image.getBoundingClientRect();
          el.dispatchEvent(new WheelEvent('wheel', { clientX, clientY, deltaY, ctrlKey: true, bubbles: true, cancelable: true }));
          if (before) {
            await frame();
            const after = image.getBoundingClientRect();
            const x = after.left + (clientX - before.left) * after.width / before.width;
            const y = after.top + (clientY - before.top) * after.height / before.height;
            maxDrift = Math.max(maxDrift, Math.abs(x - clientX) * devicePixelRatio, Math.abs(y - clientY) * devicePixelRatio);
          }
        }
        await frame();
        results.push({ maxDrift, view: window.voidPlayer.getViewport(), box: document.querySelector('#annotations-A').getAttribute('viewBox'), paints: Number(grid.dataset.gridDraws) - before });
      }
      return results;
    });
    assert.ok(zoom[0].maxDrift < 1, 'the source point under each moving cursor stays within one physical pixel');
    assert.equal(zoom[0].paints, 4);
    assert.equal(zoom[1].paints, 1, 'one frame of zoom inputs paints the final geometry once');
    assert.deepEqual(zoom[1].view, zoom[0].view, 'batching preserves every moving zoom anchor and reversal');
    assert.equal(zoom[1].box, zoom[0].box);
  });

  await check('analysis panel streaming NR quality chart links to overlay block degradation inspection', async page => {
    let analysisRequests = 0;
    page.on('request', request => { if (request.url().includes('/bitstream-analysis/')) analysisRequests++; });
    const media = listing.entries.find(entry => entry.name === 'ci_h264_smoke.mp4');
    await page.evaluate(id => window.voidPlayer.tools.find(t => t.name === 'load_library_item').execute({ id, slot: 'A' }), media.id);
    await page.waitForFunction(() => !window.voidPlayer.getState().busy && !document.querySelector('#timeline').disabled);
    await panels(page, false);
    await page.locator('#toggle-analysis').click();
    await page.locator('#analysis-diagrams [data-value="quality"]').waitFor({ state: 'visible' });
    await settle(page);
    assert.equal(analysisRequests, 0, 'opening default analysis panel does not start deep bitstream quality analysis');

    await page.locator('#analysis-diagrams [data-value="quality"]').click();
    await page.waitForFunction(() => Number(document.querySelector('#bitstream-diagram-quality')?.dataset.qualityPictures) > 0, undefined, { timeout: 30000 });
    const stats = await page.locator('#bitstream-diagram-quality').evaluate(el => ({
      pictures: Number(el.dataset.qualityPictures),
      mean: Number(el.dataset.qualityMean),
      min: Number(el.dataset.qualityMin),
      yMin: Number(el.dataset.yMin),
      yMax: Number(el.dataset.yMax),
    }));
    assert.ok(stats.pictures > 0 && Number.isFinite(stats.mean) && stats.mean >= 0 && stats.mean <= 100);
    assert.ok(Number.isFinite(stats.min) && stats.min <= stats.mean);
    assert.ok(stats.yMin >= 0 && stats.yMax <= 100 && stats.yMax - stats.yMin >= 20, `adaptive quality Y bounds stay valid: ${JSON.stringify(stats)}`);
    assert.ok(stats.min >= stats.yMin && stats.mean <= stats.yMax, 'adaptive Y bounds contain visible quality scores');

    const headerGeometry = await page.locator('.bitstream-diagrams[data-diagram="quality"] .bitstream-diagram-head').evaluate(head => {
      const hr = head.getBoundingClientRect();
      const buttons = [...head.querySelectorAll('.bitstream-diagram-actions button')].map(button => {
        const br = button.getBoundingClientRect();
        return { action: button.dataset.qualityAction, left: br.left, right: br.right, width: br.width, headLeft: hr.left, headRight: hr.right };
      });
      return { buttons };
    });
    assert.equal(headerGeometry.buttons.length, 2, 'quality header exposes both worst and overlay-link actions');
    for (const button of headerGeometry.buttons) {
      assert.ok(button.width > 0 && button.left >= button.headLeft - 0.5 && button.right <= button.headRight + 0.5,
        `quality header action stays unclipped inside header: ${JSON.stringify(button)}`);
    }

    const qualityCanvas = page.locator('#bitstream-diagram-quality');
    await qualityCanvas.scrollIntoViewIfNeeded();
    const qBox = await qualityCanvas.boundingBox();
    await page.mouse.move(qBox.x + 46 + (qBox.width - 46 - 16) * 0.5, qBox.y + qBox.height * 0.5);
    await page.locator('.analysis-linked-card [data-kind="quality"]').waitFor({ state: 'visible' });
    const qualityCardCheck = await page.locator('.analysis-linked-card').evaluate(card => {
      const time = card.querySelector('.analysis-card-track-time')?.textContent?.trim() ?? '';
      const labels = [...card.querySelectorAll('[data-kind="quality"] tbody th')].map(th => ({
        text: th.textContent?.trim() ?? '', scrollWidth: th.scrollWidth, clientWidth: th.clientWidth,
      }));
      const factors = card.querySelectorAll('[data-kind="quality"] .analysis-quality-factor').length;
      return { time, labels, factors };
    });
    assert.ok(qualityCardCheck.time && qualityCardCheck.time !== '—', `quality hover card shows concrete time instead of dash: ${qualityCardCheck.time}`);
    assert.ok(qualityCardCheck.labels.length >= 2 && qualityCardCheck.labels.every(l => l.scrollWidth <= l.clientWidth + 1),
      `quality hover card labels must not truncate: ${JSON.stringify(qualityCardCheck.labels)}`);
    assert.ok(qualityCardCheck.factors >= 3, `quality hover card renders structured degradation factor grid: ${qualityCardCheck.factors}`);
    await page.mouse.move(4, 4);

    const worstButton = page.locator('[data-diagram="quality"] [data-quality-action="worst"]');
    await worstButton.waitFor({ state: 'visible' });
    await worstButton.click();
    await page.locator('#analysis-overlay-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#bitstream-mode [data-mode="quality"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#bitstream-inspect-frame').getAttribute('aria-expanded'), 'true');
    await page.waitForFunction(() => {
      const overlay = document.querySelector('#bitstream-overlay-A');
      return overlay && !overlay.hidden && overlay.dataset.fill === 'quality' && Number(overlay.dataset.blocks) > 0;
    }, undefined, { timeout: 30000 });
    const binButtons = page.locator('#bitstream-frame-inspector [data-bins] button[data-key]');
    assert.ok(await binButtons.count() > 0, 'quality frame inspector renders severity distribution bins');
    const firstKey = await binButtons.first().getAttribute('data-key');
    const wasPressed = await binButtons.first().getAttribute('aria-pressed') === 'true';
    await binButtons.first().click();
    await page.waitForFunction(({ expected }) => document.querySelector('#bitstream-overlay-A')?.dataset.filter === expected,
      { expected: wasPressed ? '' : `quality:${firstKey}` });

    const stage = page.locator('#stage-A'), box = await stage.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.bitstream-hit-tooltip:not([hidden]) .bitstream-hit-quality:not([hidden])').waitFor({ state: 'visible' });
    const hoverQuality = await page.locator('.bitstream-hit-tooltip [data-field="quality"]').textContent();
    assert.ok(hoverQuality && /\d+\.\d/.test(hoverQuality), `block hover card displays degradation score: ${hoverQuality}`);
  }, { viewport: { width: 1200, height: 820 } });
  assert.ok(completedChecks > 0, 'Browser filter matched no checks');
  console.log(`Browser regressions passed (${browserName}); status screenshots saved under artifacts/source-activity.`);
} finally {
  try { await browser?.close(); }
  finally {
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await library?.close();
    await rm(temporary, { recursive: true, force: true });
  }
}
