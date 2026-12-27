import { settleAppearance } from './testing/browser-contracts.mjs';
import { browserArtifact } from './testing/browser-fixture.mjs';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm, utimes, rename } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { webkit, chromium } from './testing/browser-engines.mjs';
import { MediaLibraryIndex } from '../server/library.ts';
import { createMediaServer } from '../server/app.ts';
const directory = await mkdtemp(path.join(os.tmpdir(), 'vp-library-ui-'));
const media = path.join(directory, 'archive'), clips = path.join(media, '实验一');
await mkdir(path.join(clips, 'nested'), { recursive: true });
for (let i = 0; i < 65; i++) await mkdir(path.join(clips, `folder-${i}`));
for (let i = 0; i < 70; i++) await writeFile(path.join(clips, `clip-${String(i).padStart(3, '0')}.mp4`), 'browse fixture');
await writeFile(path.join(clips, 'nested/deep-clip.mp4'), 'deep fixture');
await copyFile('fixtures/video/ci_h264_smoke.mp4', path.join(clips, 'clip-069.mp4'));
const sample = path.join(media, 'sample.mp4'); await copyFile('fixtures/video/ci_h264_smoke.mp4', sample); await utimes(sample, 1000, 1000);
let libraryNow = Date.now();
const library = new MediaLibraryIndex([{ id: 'archive', path: media, name: '项目归档' }], { watch: false, now: () => libraryNow, scanDelayMs: 10 });
await library.refresh(); library.start();
const server = createMediaServer({ library, roots: library.roots, staticDir: path.resolve('dist'), onLog() {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const engine = process.argv.find(arg => arg === 'webkit' || arg === 'chromium') ?? 'webkit'; const browser = await (engine === 'chromium' ? chromium : webkit).launch({ headless: true });
try {
  const pathContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });
  const pathPage = await pathContext.newPage();
  await pathPage.goto(base); await pathPage.waitForFunction(() => window.voidPlayer);
  await pathPage.locator('#toggle-sources').click();
  const enterPath = async value => { await pathPage.locator('#library-location').fill(value); await pathPage.locator('#library-location').press('Enter'); };
  await enterPath('library:archive/实验一/clip-069.mp4');
  await pathPage.waitForFunction(() => window.voidPlayer.getState().tracks[0]?.name === '实验一/clip-069.mp4' && !window.voidPlayer.getState().busy);
  assert.equal(await pathPage.locator('#library-location').inputValue(), '实验一', 'file expressions reveal their parent directory');
  assert.equal(await pathPage.locator('#source-list .source-file .filename').filter({ hasText: /^clip-069\.mp4$/ }).count(), 1, 'file beyond the first page is revealed');
  await enterPath('library:archive/实验一/clip-069.mp4');
  await pathPage.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  assert.equal(await pathPage.evaluate(() => window.voidPlayer.getState().tracks.length), 1, 'an existing track is not duplicated');
  await enterPath('library:archive/sample.mp4');
  await pathPage.waitForFunction(() => window.voidPlayer.getState().tracks.length === 2 && !window.voidPlayer.getState().busy);
  assert.equal(await pathPage.locator('#library-location').inputValue(), '项目归档', 'root-level file reveals the mount');
  assert.equal(await pathPage.locator('#library-compact').evaluate(button => button.nextElementSibling?.id), 'library-view', 'view choice immediately follows density');
  await pathPage.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText:async value=>{window.fileCrumbCopy=value;},
      write:async items=>{window.fileCrumbCopy=await (await items[0].getType('text/plain')).text();},
    }});
  });
  const fileCrumb=pathPage.locator('#library-pathbar [data-kind=file]');
  for (const [action,expected] of [['copy-name','sample.mp4'],['copy-path',sample]]) {
    await fileCrumb.click({button:'right'});
    await pathPage.locator('#library-path-menu [data-action='+action+']').click();
    await pathPage.waitForFunction(value=>window.fileCrumbCopy===value,expected);
  }
  const chooseView = async mode => {
    await pathPage.locator('#library-view').click();
    await pathPage.locator(`#library-view-menu [data-value=${mode}]`).click();
  };
  await chooseView('columns');
  await pathPage.locator('.library-column[data-root=archive][data-directory=""] .source-file.in-use').waitFor();
  await enterPath('library:archive/实验一/nested');
  await pathPage.locator('.library-column[data-directory="实验一/nested"] .source-file').waitFor();
  assert.equal(await pathPage.locator('.library-column').count(), 4, 'columns retain the mount and each ancestor');
  const ancestorFile = pathPage.locator('.library-column[data-root=archive][data-directory=""] .source-file');
  assert.equal(await ancestorFile.locator('.source-track-badges').innerText(), 'B', 'ancestor files retain player track actions');
  assert.deepEqual(await ancestorFile.evaluate(row => [
    row.getAttribute('role'), row.getAttribute('aria-disabled'), row.querySelector('.source-open').ariaDisabled,
    row.querySelector('.source-remove').ariaDisabled,
  ]), ['group', null, 'true', 'false'], 'an in-use file disables only its open action');
  assert.equal(await pathPage.locator('#source-list button:not([type])').count(), 0, 'library actions never submit a form');
  await pathPage.evaluate(async () => { await window.voidPlayer.removeTrack('B'); });
  await pathPage.waitForFunction(() => !document.querySelector('.library-column[data-root=archive][data-directory=""] .source-file')?.classList.contains('in-use'));
  assert.equal(await ancestorFile.locator('.source-open').getAttribute('aria-disabled'), 'false');
  await pathPage.locator('#library-compact').click();
  assert.equal(await pathPage.locator('.library-column[data-directory="实验一/nested"] .source-file').evaluate(row => parseFloat(getComputedStyle(row).minHeight) > 28), true, 'column rows use the shared detailed density');
  await pathPage.locator('#library-compact').click();
  await chooseView('list');
  assert.equal(await pathPage.locator('#library-location').inputValue(), 'nested', 'view switching retains the current directory');
  await pathPage.locator('.library-list-view .filename').filter({hasText:/^deep-clip\.mp4$/}).waitFor();
  await pathPage.evaluate(async () => { for (const track of window.voidPlayer.getState().tracks) await window.voidPlayer.removeTrack(track.slot); });
  let releaseLookup, lookupStarted, lookupFinished;
  const held = new Promise(resolve => { releaseLookup = resolve; });
  const started = new Promise(resolve => { lookupStarted = resolve; });
  const finished = new Promise(resolve => { lookupFinished = resolve; });
  await pathPage.route('**/api/library/browse?*', async route => {
    if (new URL(route.request().url()).searchParams.get('search') !== 'clip-069.mp4') { await route.continue(); return; }
    lookupStarted(); await held;
    try { await route.continue(); } catch { /* New input cancels the old lookup. */ }
    lookupFinished();
  });
  await enterPath('library:archive/实验一/clip-069.mp4'); await started;
  await enterPath('library:archive/实验一/nested');
  await pathPage.waitForFunction(() => document.querySelector('#library-location').value === 'nested' && document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  releaseLookup(); await finished;
  await pathPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await pathPage.locator('#library-location').inputValue(), 'nested');
  assert.equal(await pathPage.evaluate(() => window.voidPlayer.getState().tracks.length), 0, 'late file lookups cannot open media after newer navigation');
  await enterPath('library:/');
  const pathManagement = pathPage.locator('#library-manage');
  for (const mode of ['columns','list','columns','list']) {
    await chooseView(mode);
    await pathManagement.waitFor({state:'visible'});
    assert.equal(await pathManagement.count(), 1, 'view switching retains a single management link');
    assert.equal(await pathManagement.evaluate(link => link.closest('[data-library-view-surface]').dataset.libraryViewSurface), mode);
  }
  await chooseView('columns');
  await enterPath('library:archive/实验一/folder-0');
  await pathPage.locator('.library-column[data-directory="实验一/folder-0"] .panel-empty').waitFor();
  await pathPage.locator('.library-column[data-directory="实验一"]').getByRole('button', { name: '打开目录：folder-1', exact: true }).click();
  await pathPage.locator('.library-column[data-directory="实验一/folder-1"] .panel-empty').waitFor();
  assert.equal(await pathPage.locator('.library-column[data-directory="实验一"] [aria-current=location]').getAttribute('data-library-path'), '实验一/folder-1', 'switching between empty folders updates player columns');
  const realMedia = await fs.realpath(media), originalReaddir = fs.readdir;
  let activeGate = null;
  const gateDirectory = name => {
    let release = () => {};
    const promise = new Promise(resolve => { release = resolve; });
    activeGate = { name, promise, release };
    return () => { if (activeGate?.name === name) activeGate = null; release(); };
  };
  fs.readdir = async (...args) => {
    const rel = path.relative(realMedia, String(args[0])).split(path.sep).join('/');
    if (activeGate?.name === rel) { const wait = activeGate.promise; await wait; }
    return originalReaddir(...args);
  };
  try {
    let release = gateDirectory('新目录');
    await mkdir(path.join(media, '新目录'));
    await writeFile(path.join(media, '新目录/first-open.mp4'), 'first open video');
    libraryNow += 31000;
    await enterPath('library:archive');
    await pathPage.locator('.library-column[data-root=archive][data-directory=""]').getByRole('button', { name: '打开目录：新目录', exact: true }).waitFor();
    await pathPage.locator('.library-column[data-root=archive][data-directory=""]').getByRole('button', { name: '打开目录：新目录', exact: true }).click();
    await pathPage.locator('.library-column[data-directory="新目录"] .panel-empty').filter({ hasText: '正在读取目录…' }).waitFor();
    let releasedAt = Date.now();
    release();
    await pathPage.locator('.library-column[data-directory="新目录"] .source-file .filename').filter({ hasText: /^first-open\.mp4$/ }).waitFor();
    assert.ok(Date.now() - releasedAt < 2000, 'columns view reveals first-open folder media promptly without a second click');

    await chooseView('list');
    release = gateDirectory('列表新目录');
    await mkdir(path.join(media, '列表新目录'));
    await writeFile(path.join(media, '列表新目录/list-open.mp4'), 'list open video');
    libraryNow += 31000;
    await enterPath('library:archive');
    await pathPage.locator('.library-list-view').getByRole('button', { name: '打开目录：列表新目录', exact: true }).waitFor();
    await pathPage.locator('.library-list-view').getByRole('button', { name: '打开目录：列表新目录', exact: true }).click();
    await pathPage.locator('.library-list-view .panel-empty').filter({ hasText: '正在读取目录…' }).waitFor();
    releasedAt = Date.now();
    release();
    await pathPage.locator('.library-list-view .source-file .filename').filter({ hasText: /^list-open\.mp4$/ }).waitFor();
    assert.ok(Date.now() - releasedAt < 2000, 'list view reveals first-open folder media promptly without a second click');

    release = gateDirectory('空新目录');
    await mkdir(path.join(media, '空新目录'));
    libraryNow += 31000;
    await enterPath('library:archive');
    await pathPage.locator('.library-list-view').getByRole('button', { name: '打开目录：空新目录', exact: true }).waitFor();
    await pathPage.locator('.library-list-view').getByRole('button', { name: '打开目录：空新目录', exact: true }).click();
    await pathPage.locator('.library-list-view .panel-empty').filter({ hasText: '正在读取目录…' }).waitFor();
    release();
    await pathPage.locator('.library-list-view .panel-empty').filter({ hasText: '当前目录没有片源' }).waitFor();
  } finally {
    activeGate?.release(); activeGate = null; fs.readdir = originalReaddir;
    for (const extra of ['新目录', '列表新目录', '空新目录']) await rm(path.join(media, extra), { recursive: true, force: true });
    await library.refresh();
  }
  await chooseView('columns');
  const sourcesResize = pathPage.locator('#sources-resize');
  const workspaceWidth = await pathPage.locator('#workspace').evaluate(el => el.clientWidth);
  const expectedHalf = Math.floor(workspaceWidth * 0.5);
  assert.equal(Number(await sourcesResize.getAttribute('aria-valuemax')), expectedHalf, 'sources panel allows resizing up to 50% width');
  const splitterBox = await sourcesResize.boundingBox();
  await pathPage.mouse.move(splitterBox.x + splitterBox.width / 2, splitterBox.y + splitterBox.height / 2);
  await pathPage.mouse.down();
  await pathPage.mouse.move(100, splitterBox.y + splitterBox.height / 2, { steps: 6 });
  await pathPage.mouse.up();
  assert.ok(Math.abs((await pathPage.locator('#sources-panel').boundingBox()).width - expectedHalf) <= 1,
    'dragging sources panel in column view reaches 50% of workspace width');
  await pathPage.reload(); await pathPage.waitForFunction(() => window.voidPlayer);
  assert.equal(await pathPage.locator('#sources-panel').getAttribute('data-library-view'), 'columns', 'player view preference survives reload');
  await pathPage.locator('#toggle-sources').click();
  await pathPage.waitForFunction(target => Math.abs(document.querySelector('#sources-panel').getBoundingClientRect().width - target) <= 1, expectedHalf);
  await pathContext.close();
  console.log(`PASS ${engine}: file expressions open root/nested files, reveal pagination, avoid duplicates and reject late navigation`);
  const context = await browser.newContext({locale:'zh-CN', viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  // These metadata layout checks use detailed rows; path activation above uses the compact default.
  await context.addInitScript(() => { if (localStorage.getItem('voidplayer.library-compact') == null) localStorage.setItem('voidplayer.library-compact', 'false'); });
  const page = await context.newPage(); const errors = [], legacy = [], protocolSearches = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/library/browse' && /^(library:|https?:)/i.test(url.searchParams.get('search') ?? '')) protocolSearches.push(url.href);
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/library/browse?recursive=1&limit=200') legacy.push(request.url()); });
  const go = async path => {
    await page.locator('#library-location').fill(path); await page.locator('#library-location').press('Enter');
    await page.waitForFunction(() => document.querySelector('#source-list')?.getAttribute('aria-busy') === 'false');
  };
  const search = async value => { await page.locator('#library-location').focus(); await page.locator('#library-location').fill(value); };
  const clearSearch = () => page.locator('#library-location').press('Escape');
  await page.goto(base); await page.waitForFunction(() => window.voidPlayer);
  await page.locator('#toggle-sources').click();
  await page.getByRole('button', {name:'打开媒体库：项目归档', exact:true}).waitFor();
  assert.match(await page.locator('#library-mounts .source-meta').innerText(), /可用\s*\/\s*共/);
  assert.equal(await page.locator('#source-tools #library-manage').count(), 0, 'management stays out of the navigation toolbar');
  const management = page.locator('#library-manage');
  assert.equal(await management.innerText(), '媒体库管理');
  assert.equal(await management.getAttribute('target'), '_blank');
  assert.equal(await management.getAttribute('href'), '/admin#library');
  assert.equal(await management.evaluate(link => link.parentElement.matches('#library-mounts > summary')), true);
  const mounts = page.locator('#library-mounts');
  await mounts.evaluate(el => { el.style.inlineSize = '185px'; });
  assert.equal(await management.locator('.library-manage-label').isVisible(), false);
  assert.equal(await management.getAttribute('aria-label'), '媒体库管理');
  assert.ok(await management.locator('.icon').isVisible());
  const popup = context.waitForEvent('page');
  await management.click();
  const managementPage = await popup;
  await managementPage.waitForLoadState('load');
  await managementPage.close();
  await page.bringToFront();
  assert.equal(await mounts.evaluate(el => el.open), true, 'link activation leaves the group expanded');
  await mounts.locator('summary .source-group-label').click();
  assert.equal(await mounts.evaluate(el => el.open), false);
  assert.ok(await management.isVisible(), 'management remains available in a collapsed group');
  await mounts.locator('summary .source-group-label').click();
  await mounts.evaluate(el => { el.style.removeProperty('inline-size'); });
  assert.ok(await management.locator('.library-manage-label').isVisible());
  assert.equal(await page.locator('#source-tools').evaluate(el => getComputedStyle(el).gap), '4px');
  assert.equal(await page.locator('#sources-search-toggle, #source-search, #source-search-field, #library-root, #library-root-menu').count(), 0);
  assert.equal(await page.locator('#library-location').inputValue(), '媒体库');
  assert.equal(await page.locator('.crumbs-back').isDisabled(), true);
  assert.equal(await page.locator('.crumbs-forward').isDisabled(), true);
  assert.deepEqual(await page.locator('.source-group-label').allTextContents(), ['库列表', '最近打开']);
  await page.evaluate(() => {
    window.copiedMountPaths=[];
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      write:async items => {window.copiedMountPaths.push(await (await items[0].getType('text/plain')).text());},
      writeText:async text => {window.copiedMountPaths.push(text);},
    }});
  });
  const mountRow = page.getByRole('button',{name:'打开媒体库：项目归档',exact:true});
  await mountRow.click({button:'right'});
  assert.deepEqual(await page.locator('#library-file-menu button').allTextContents(), ['拷贝挂载路径', '拷贝媒体库路径']);
  await page.locator('#library-file-menu [data-action=copy-mount-path]').click();
  await page.waitForFunction(() => window.copiedMountPaths.length === 1);
  assert.deepEqual(await page.evaluate(() => window.copiedMountPaths), [path.resolve(media)]);
  assert.equal(await page.locator('#library-location').inputValue(), '媒体库', 'copying a mount path does not navigate');
  await mountRow.click({button:'right'});
  await page.locator('#library-file-menu [data-action=copy-library-path]').click();
  await page.waitForFunction(() => window.copiedMountPaths.length === 2);
  assert.equal(await page.evaluate(() => window.copiedMountPaths[1]), 'library:archive');
  const contact={pointerId:53,pointerType:'touch',isPrimary:true,button:0,clientX:1100,clientY:110};
  await mountRow.dispatchEvent('pointerdown',contact);
  await page.waitForFunction(() => document.querySelector('#library-file-menu').matches(':popover-open'));
  assert.equal(await page.locator('#library-file-menu').evaluate(el => el.matches(':popover-open')),true,'mount rows support long press');
  await mountRow.dispatchEvent('pointerup',contact);
  await mountRow.evaluate(el => el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1})));
  assert.equal(await page.locator('#library-location').inputValue(), '媒体库', 'releasing a long press does not open the mount');
  await page.keyboard.press('Escape');
  assert.equal((await fetch(`${base}/api/library/roots/unknown/location`)).status,404);
  assert.equal((await fetch(`${base}/api/library/roots/archive/location`,{method:'POST'})).status,405);
  assert.equal((await fetch(`${base}/api/library/roots/%ZZ/location`)).status,400);

  await page.locator('#library-mounts > summary').click();
  assert.equal(await management.isVisible(), true, 'collapsing the mount list keeps the management link visible');
  assert.equal(await page.getByRole('button', {name:'打开媒体库：项目归档', exact:true}).isVisible(), false);
  await page.locator('#library-mounts > summary').click();
  await page.getByRole('button', {name:'打开媒体库：项目归档', exact:true}).click();
  await page.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  assert.equal(await page.locator('#source-list .library-folder .source-meta').count(), 0, 'directory rows show only their name');
  assert.equal(await page.locator('#source-list .source-file .source-meta-origin').count(), 0, 'files inside a library do not repeat its name');
  const folderRow = page.getByRole('button', {name:'打开目录：实验一',exact:true});
  await folderRow.click({button:'right'});
  assert.deepEqual(await page.locator('#library-file-menu button').allTextContents(), ['拷贝绝对路径', '拷贝媒体库路径']);
  await page.locator('#library-file-menu [data-action=copy-library-path]').click();
  await page.waitForFunction(() => window.copiedMountPaths.length === 3);
  assert.equal(await page.evaluate(() => window.copiedMountPaths[2]), 'library:archive/实验一');
  await folderRow.click({button:'right'});
  await page.locator('#library-file-menu [data-action=copy-path]').click();
  await page.waitForFunction(() => window.copiedMountPaths.length === 4);
  assert.equal(await page.evaluate(() => window.copiedMountPaths[3]), path.resolve(clips));
  assert.equal(await page.locator('#library-location').inputValue(), '项目归档', 'copying a folder path does not open it');
  await folderRow.dispatchEvent('pointerdown',contact);
  await page.waitForFunction(() => document.querySelector('#library-file-menu').matches(':popover-open'));
  assert.equal(await page.locator('#library-file-menu').evaluate(el => el.matches(':popover-open')),true,'folders support long press');
  await folderRow.dispatchEvent('pointerup',contact);
  await folderRow.evaluate(el => el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1})));
  assert.equal(await page.locator('#library-location').inputValue(), '项目归档', 'releasing a folder long press does not navigate');
  await page.keyboard.press('Escape');
  await folderRow.press('Shift+F10');
  assert.equal(await page.locator('#library-file-menu').evaluate(el => el.matches(':popover-open')),true,'folders support keyboard context menus');
  await page.keyboard.press('Escape');
  for (const theme of ['light','dark']) {
    await page.emulateMedia({colorScheme:theme});
    await page.evaluate(theme => {document.documentElement.dataset.theme=theme;}, theme);
    await settleAppearance(page);
    await page.screenshot({path:browserArtifact(`voidplayer-library-directory-${engine}-${theme}.png`)});
  }
  await page.emulateMedia({colorScheme:'light'});
  await page.getByRole('button', {name:'打开目录：实验一', exact:true}).click();
  await page.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  assert.equal(await page.locator('#library-location').inputValue(), '实验一');
  const historyStep = async direction => {
    await page.locator(`.crumbs-${direction}`).click();
    await page.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  };
  await historyStep('back');
  assert.equal(await page.locator('#library-location').inputValue(), '项目归档');
  assert.equal(await page.locator('.crumbs-forward').isDisabled(), false);
  await historyStep('forward');
  assert.equal(await page.locator('#library-location').inputValue(), '实验一');
  assert.equal(await page.locator('.crumbs-forward').isDisabled(), true);
  await search('clip-069');
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 1);
  await go('library:archive'); await historyStep('back');
  assert.equal(await page.locator('#library-location').inputValue(), 'clip-069', 'back restores the search in the visited directory');
  assert.equal(await page.locator('#source-list .source-file').count(), 1);
  const clear = page.locator('#library-navigation .list-search-clear');
  await clear.click();
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 60);
  assert.ok(await page.locator('#library-location').evaluate(input => document.activeElement === input));
  assert.ok(await clear.isHidden());
  assert.equal(await page.locator('#library-location').inputValue(), '');
  assert.equal(await page.locator('#library-location').getAttribute('placeholder'), '实验一 下搜索');
  await clearSearch();
  assert.ok(await clear.isHidden(), 'the current folder name is not a search query');
  assert.equal(await page.locator('#library-location').inputValue(), '实验一');
  const pathbar = page.locator('#library-pathbar');
  assert.deepEqual(await pathbar.locator('.library-path-label').allTextContents(), ['媒体库', '项目归档', '实验一']);
  const separator = pathbar.locator('.library-path-separator').first();
  const arrowBox = await separator.boundingBox(), capsuleBox = await pathbar.locator('.library-path-item').nth(1).boundingBox();
  assert.ok(arrowBox.x + arrowBox.width <= capsuleBox.x + 1, 'the separator stays outside the capsule background');
  await pathbar.locator('.library-path-item').nth(1).hover();
  await pathbar.screenshot({path:browserArtifact(`voidplayer-library-path-capsules-${engine}.png`)});
  await separator.click();
  await page.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  assert.equal(await page.locator('#library-location').inputValue(), '项目归档', 'the separate arrow still navigates to the following path without a dead click area');
  await historyStep('back');
  await pathbar.locator('button').first().hover(); await page.waitForTimeout(450);
  assert.equal(await page.locator('#control-tooltip').isVisible(), false, 'path buttons never display a tooltip');
  const pathBox = await pathbar.boundingBox(), footBox = await page.locator('#source-foot').boundingBox();
  assert.ok(Math.abs(pathBox.y - footBox.y) < 1, 'path bar remains above the source status');
  assert.equal(await pathbar.evaluate(bar => getComputedStyle(bar).borderTopWidth), '0px');
  await page.evaluate(() => {
    window.copiedLibraryPaths = [];
    Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
      writeText:async value => window.copiedLibraryPaths.push(value),
      write:async items => window.copiedLibraryPaths.push(await (await items[0].getType('text/plain')).text()),
    }});
  });
  for (const [name, expected] of [['媒体库', 'library:/'], ['项目归档', 'library:archive'], ['实验一', 'library:archive/实验一']]) {
    await pathbar.getByRole('button', {name, exact:true}).click({button:'right'});
    await page.locator('#library-path-menu [data-action=copy-library-path]').click();
    assert.equal(await page.evaluate(() => window.copiedLibraryPaths.at(-1)), expected);
  }
  for (const [name, label, expectedPath] of [['项目归档','拷贝库名',media], ['实验一','拷贝文件夹名',path.join(media,'实验一')]]) {
    const crumb=pathbar.getByRole('button',{name,exact:true});
    await crumb.click({button:'right'});
    await page.getByRole('menuitem',{name:label,exact:true}).click();
    assert.equal(await page.evaluate(()=>window.copiedLibraryPaths.at(-1)),name);
    await crumb.click({button:'right'});
    await page.locator('#library-path-menu [data-action=copy-path]').click();
    await page.waitForFunction(expected=>window.copiedLibraryPaths.at(-1)===expected,path.resolve(expectedPath));
  }
  await pathbar.locator('[aria-current]').focus(); await page.keyboard.press('Shift+F10');
  await page.locator('#library-path-menu [data-action=copy-library-path]').click();
  const copiedLink = await page.evaluate(() => window.copiedLibraryPaths.at(-1));
  await pathbar.locator('[aria-current]').press('Shift+F10');
  await page.locator('#library-location').click();
  assert.equal(await page.locator('#library-path-menu').evaluate(menu => menu.matches(':popover-open')), false, 'outside click dismisses the path menu');
  await clearSearch();
  const file = page.locator('#source-list .source-file').first();
  await file.dispatchEvent('contextmenu', {clientX:1100, clientY:130});
  await pathbar.locator('[aria-current]').press('Shift+F10');
  assert.equal(await page.locator('#library-file-menu').evaluate(menu => menu.matches(':popover-open')), false, 'path menu replaces the file menu');
  assert.equal(await page.locator('#library-path-menu').evaluate(menu => menu.matches(':popover-open')), true);
  await file.dispatchEvent('contextmenu', {clientX:1100, clientY:130});
  assert.equal(await page.locator('#library-path-menu').evaluate(menu => menu.matches(':popover-open')), false, 'file menu replaces the path menu');
  await page.keyboard.press('Escape');
  await page.getByRole('button', {name:'打开目录：folder-0', exact:true}).click();
  await page.waitForFunction(() => document.querySelector('#source-list').getAttribute('aria-busy') === 'false');
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(), 'folder-0');
  assert.equal(await page.locator('#source-list .source-file').count(), 0);
  assert.equal(await page.locator('.crumbs-forward').isDisabled(), true, 'new navigation after back drops the abandoned forward branch');
  await historyStep('back');
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(), '实验一');
  await historyStep('forward');
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(), 'folder-0');
  const leaf = await pathbar.locator('[aria-current]').boundingBox();
  assert.ok(leaf.x >= pathBox.x && leaf.x + leaf.width <= pathBox.x + pathBox.width + 1, 'current folder stays visible in the long trail');
  await pathbar.getByRole('button', {name:'实验一', exact:true}).focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 60);
  assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 0, 'navigation never opens media');
  await go('library:/');
  await page.screenshot({path:browserArtifact(`voidplayer-library-root-${engine}.png`)});
  await page.locator('#library-location').fill(copiedLink);
  await page.locator('#library-location').dispatchEvent('keydown', {key:'Enter', isComposing:true});
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(), '媒体库', 'IME confirmation does not navigate');
  await go(copiedLink);
  assert.deepEqual(protocolSearches, [], 'location protocols are never submitted as search terms');
  assert.equal(await page.locator('#library-location').inputValue(), '实验一');
  const webLink = new URL(base); webLink.searchParams.set('library','archive'); webLink.searchParams.set('dir','实验一');
  const legacyLink=new URL(webLink); legacyLink.searchParams.set('library','1'); legacyLink.searchParams.set('root','archive');
  const linked = await context.newPage();
  for (const link of [webLink,legacyLink]) {
    await linked.goto(link.href);
    await linked.waitForFunction(() => document.querySelector('#library-location')?.value === '实验一');
    assert.equal(await linked.locator('#sources-panel').isVisible(), true);
    assert.equal(await linked.locator('#library-pathbar [aria-current] .library-path-label').textContent(), '实验一');
  }
  await linked.close(); await go(legacyLink.href); await go(webLink.href);
  await page.locator('#library-location').fill('https://other.example/?library=1'); await page.locator('#library-location').press('Enter');
  await page.locator('.toast-stack .toast').filter({hasText:'另一个媒体服务'}).waitFor(); await clearSearch();
  if (process.argv.includes('--links-only')) {
    assert.deepEqual(errors, []); console.log(`PASS ${engine}: mounted-library roots, shared location/search field, breadcrumb navigation and path-copy menu`);
  } else {
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 60);
  const initialNode = await page.locator('#source-list .source-row').first().elementHandle();
  await page.locator('#source-list').evaluate(list => {list.scrollTop = list.scrollHeight;});
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 70);
  assert.equal(await page.locator('#source-list .library-folder').count(), 66);
  assert.ok(await initialNode.evaluate(node => node.isConnected), 'pagination preserves row identity');
  libraryNow += 31000; await writeFile(path.join(clips,'aaa-new.mp4'),'new');
  await page.waitForFunction(() => document.querySelector('#source-list').textContent.includes('aaa-new'));
  await go('library:/'); assert.equal(await page.locator('#library-recents .panel-empty').textContent(), '暂无最近片源');
  await go('library:archive/实验一');
  await page.route('**/api/library/browse?**', async route => {
    if (new URL(route.request().url()).searchParams.get('search')) await new Promise(resolve => setTimeout(resolve,300));
    await route.continue();
  });
  const beforeSearch = await page.locator('#source-list').innerText();
  await search('clip-069'); assert.equal(await page.locator('#source-list').innerText(), beforeSearch);
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 1);
  const fileRow = page.locator('#source-list .source-file');
  assert.equal(await fileRow.locator('.source-open').count(), 1, 'one main button owns source addition');
  assert.deepEqual(await fileRow.evaluate(el => {const s=getComputedStyle(el);return [s.paddingTop,s.paddingRight,s.paddingBottom,s.paddingLeft];}), ['4px','4px','4px','4px']);
  await page.locator('#source-list').getByRole('button',{name:'添加到视图：实验一/clip-069.mp4',exact:true}).click();
  await page.waitForFunction(() => window.voidPlayer.getState().tracks.length === 1 && !window.voidPlayer.getState().busy);
  await fileRow.evaluate(el => el.click());
  assert.equal(await page.evaluate(() => window.voidPlayer.getState().tracks.length), 1, 'repeated row activation never duplicates a loaded source');
  const workspace = await page.evaluate(() => window.voidPlayer.exportState());
  assert.equal(workspace.layout.sources.directory,'实验一'); assert.equal(workspace.layout.sources.query,'clip-069');
  await go('library:archive'); await search('deep');
  await page.evaluate(value => window.voidPlayer.applyState(value),workspace);
  assert.equal(await page.locator('#library-location').inputValue(),'clip-069');
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(),'实验一');
  await page.waitForFunction(() => document.querySelectorAll('#source-list .source-file').length === 1);
  await go('library:/'); assert.ok(await page.locator('#library-recents .source-row').count() > 0);
  await page.locator('#library-recents > summary').click();
  assert.equal(await page.locator('#library-recents .source-row').first().isVisible(), false);
  await page.locator('#library-recents > summary').click();
  await search('最近搜索'); const old = await page.evaluate(() => window.voidPlayer.exportState());
  old.layout.sources.tab = 'recent'; old.layout.sources.search = '';
  await go('library:archive'); await page.evaluate(value => window.voidPlayer.applyState(value),old);
  assert.equal(await page.locator('#library-location').inputValue(),'最近搜索');
  assert.equal(await pathbar.locator('[aria-current] .library-path-label').textContent(),'媒体库');
  await page.goto(base); await page.locator('#start-library-list').getByRole('button',{name:'打开：实验一/clip-069.mp4',exact:true}).waitFor();
  await page.locator('#toggle-sources').click(); await go('library:archive'); await search('deep');
  await page.waitForFunction(() => document.querySelector('#source-list').textContent.includes('deep-clip.mp4'));
  await clearSearch(); await go('library:archive');
  await page.waitForFunction(() => document.querySelector('#source-list').textContent.includes('sample.mp4'));
  await rename(media,media+'-offline'); await library.refresh(); await page.locator('#library-location').focus();
  await page.waitForFunction(() => document.querySelector('#source-list [aria-label="添加到视图：sample.mp4"]')?.getAttribute('aria-disabled') === 'true');
  assert.match(await page.locator('#source-list').innerText(),/存储离线/);
  await rename(media+'-offline',media); await library.refresh();
  await page.waitForFunction(() => document.querySelector('#source-list [aria-label="添加到视图：sample.mp4"]')?.getAttribute('aria-disabled') === 'false');
  const call = (name, args = {}) => page.evaluate(({ name, args }) => window.voidPlayer.tools.find(t => t.name === name).execute(args), { name, args });
  const entry = library.browse().entries.find(e => e.name === 'sample.mp4');
  await call('load_library_item', { slot: 'A', id: entry.id });
  await call('add_review_mark', { slot: 'A', text: 'Version anchor' });
  const saved = await call('get_uri_state');
  assert.equal(saved.tracks[0].version, entry.version);
  const originalMarks = (await call('get_review_session')).marks;
  // Download URLs and file-location URLs must still work with the version query.
  const download = await page.evaluate(() => document.querySelector('#source-action-A').getAttribute('data-action')); assert.equal(download, 'download');
  const downloaded = page.waitForEvent('download'); await page.locator('#source-action-A').click(); assert.equal((await downloaded).suggestedFilename(), 'sample.mp4');
  // Rewrite the very same bytes under a different mtime: identity is (basename,
  // size), so this is an mtime-only drift, while the service's ctime/inode churn
  // rotates ?v= by itself. Resetting utimes to the recorded 1000s would make the
  // rewrite invisible to identity and leave the warning path untested.
  const bytes = await readFile(sample); await new Promise(r => setTimeout(r, 5)); await writeFile(sample, bytes); await utimes(sample, 2000, 2000); await library.refresh();
  assert.notEqual(library.browse().entries.find(e => e.name === 'sample.mp4').version, entry.version);
  assert.notEqual(library.browse().entries.find(e => e.name === 'sample.mp4').lastModified, entry.lastModified, 'the fixture must drift the recorded mtime while keeping the bytes');
  // A changed version rejects the URI transaction and retains the currently loaded scene and annotations.
  const rejectState = value => page.evaluate(async value => { try { await window.voidPlayer.applyState(value); return ''; } catch(error) { return error.message; } }, value);
  assert.match(await rejectState(saved), /版本发生变化/);
  assert.equal((await call('get_review_session')).tracks.length,1);
  await writeFile(sample, Buffer.concat([bytes, Buffer.from([0])])); await library.refresh();
  assert.match(await rejectState(saved), /版本发生变化/);
  assert.deepEqual((await call('get_review_session')).marks,originalMarks);
  await writeFile(sample, bytes); await utimes(sample, 1000, 1000); await library.refresh();
  const unversioned = structuredClone(saved); unversioned.tracks[0].version = '';
  assert.match(await rejectState(unversioned), /片源引用无效/);
  await page.screenshot({ path: browserArtifact(`voidplayer-library-light-${engine}.png`) });
  await page.locator('#settings-open').click(); await page.locator('[data-theme-choice=dark]').click(); await page.locator('#settings-close').click();
  await page.waitForFunction(() => !document.querySelector('#settings').open); await page.screenshot({ path: browserArtifact(`voidplayer-library-dark-${engine}.png`) });
  assert.deepEqual(legacy, [], 'UI and Agent must not fetch the capped flat listing'); assert.deepEqual(errors, []);
  console.log(`PASS ${engine}: mounted libraries, collapsible history, scoped search, continuous scrolling, index invalidation, workspace restore, versioned download, strict pinned-version restore, changed-content refusal and unversioned-reference rejection`);
  }
} finally {
  await browser.close(); await new Promise(r => server.close(r)); await library.close(); await rm(directory, { recursive: true, force: true });
}
