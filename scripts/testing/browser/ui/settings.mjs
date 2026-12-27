import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withBrowserFixture } from '../../browser-fixture.mjs';
import { settleAppearance } from '../../browser-contracts.mjs';
import { checkScrollBoundary } from '../../scroll-boundary.mjs';
const name=process.argv[2]??'webkit';
const sectionLabelBox = locator => locator.evaluate(element => {
 const range = document.createRange(); range.selectNodeContents(element);
 const { x, y } = range.getBoundingClientRect(); return { x, y };
});
// Check the rendered stroke, not just matching CSS values: CSS fills and SVG
// strokes can rasterize differently even at the same nominal thickness.
async function checkConnectorPixels(page) {
 const png=await page.locator('.color-flow-connector-horizontal:visible').first().screenshot();
 const columns=await page.evaluate(async png=>{
  const image=new Image();image.src=`data:image/png;base64,${png}`;await image.decode();
  const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
  const context=canvas.getContext('2d');context.drawImage(image,0,0);
  const scale=image.width/60;
  return [7,50].map(x=>[...context.getImageData(Math.floor(x*scale),0,1,image.height).data]);
 },png.toString('base64'));
 assert.deepEqual(columns[0],columns[1],'left and right line segments have identical rendered pixels');
 assert.ok(new Set(Array.from({length:columns[0].length/4},(_,row)=>columns[0].slice(row*4,row*4+4).join(','))).size>1,'pixel comparison includes the visible stroke');
}
async function checkSettingsScrollbar(page, width, artifact) {
 await page.locator('#settings-tab-shortcuts').click();
 await checkScrollBoundary(page, '#settings-pane-shortcuts');
 const pane=page.locator('#settings-pane-shortcuts'), bar=page.locator('#settings-scrollbar'), thumb=page.locator('#settings-scrollbar-thumb');
 await pane.evaluate(e=>{e.scrollTop=0;});
 await page.waitForFunction(()=>{
  const bar=document.querySelector('#settings-scrollbar'),thumb=document.querySelector('#settings-scrollbar-thumb');
  return !bar.hidden&&thumb.clientHeight>0&&Math.abs(thumb.getBoundingClientRect().top-bar.getBoundingClientRect().top)<1;
 });
 const rail=await bar.boundingBox(), handle=await thumb.boundingBox(), header=await page.locator('.settings-floating-header').boundingBox();
 assert.ok(rail.y>=header.y+header.height,`${width}px scrollbar excludes the glass heading`);
 if(width<600) {const nav=await page.locator('.settings-navigation').boundingBox();assert.ok(rail.y>=nav.y+nav.height,'portrait scrollbar excludes the category rail');}
 const material=await page.locator('.settings-floating-header').evaluate(el=>{
  const heading=getComputedStyle(el), glass=getComputedStyle(el,'::before');
  return {background:heading.backgroundColor,fill:glass.backgroundColor,blur:glass.backdropFilter||glass.webkitBackdropFilter,mask:glass.maskImage||glass.webkitMaskImage};
 });
 assert.equal(material.background,'rgba(0, 0, 0, 0)','the heading has no separate solid plate');
 assert.ok(material.fill.includes('0.72')&&material.blur==='blur(16px)','heading glass uses a translucent reading-surface tint and blur');
 assert.equal(material.mask,'none','heading glass has no fading edge');
 await pane.evaluate(e=>{e.scrollTop=40;});
 const headingAfter=await page.locator('.settings-floating-header').boundingBox(), sectionAfter=await pane.locator('.settings-section-title').first().boundingBox();
 assert.ok(Math.abs(headingAfter.y-header.y)<1,'heading stays fixed above scrolling content');
 assert.ok(sectionAfter.y<header.y+header.height&&sectionAfter.y+sectionAfter.height>header.y,'content actually passes behind the glass heading');
 await pane.evaluate(e=>{e.scrollTop=0;});
 await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);await page.mouse.down();
 await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2+rail.height-handle.height+2,{steps:6});await page.mouse.up();
 const saved=await pane.evaluate(e=>({position:e.scrollTop,max:e.scrollHeight-e.clientHeight}));
 assert.ok(saved.max>0&&saved.position>=saved.max-1,'dragging the shortened track reaches the end of its pane');
 const end=await thumb.boundingBox();assert.ok(end.y>=rail.y-1&&end.y+end.height<=rail.y+rail.height+1,'thumb stays within the body track at the end');
 await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-scrollbar-${width}.png`)});
 await page.locator('#settings-tab-identity').click();
 await page.waitForFunction(()=>document.querySelector('#settings-scrollbar').hidden);
 await page.locator('#settings-tab-shortcuts').click();
 assert.equal(await pane.evaluate(e=>e.scrollTop),saved.position,'switching panes retains their independent scroll positions');
 const before=await pane.evaluate(e=>e.scrollTop), body=await pane.boundingBox();
 await page.mouse.move(body.x+body.width/2,body.y+body.height/2);await page.mouse.wheel(0,-180);
 await page.waitForFunction(before=>document.querySelector('#settings-pane-shortcuts').scrollTop<before,before);
}
async function checkMenuAnchor(page) {
 const viewport = page.viewportSize();
 await page.setViewportSize({...viewport, height: 400});
 const pane = page.locator('#settings-pane-appearance'), trigger = page.locator('#language-choice'), menu = page.locator('#language-choice-menu');
 await trigger.scrollIntoViewIfNeeded();
 await trigger.click();
 await menu.waitFor({state: 'visible'});
 const before = await pane.evaluate(el => el.scrollTop), body = await pane.boundingBox();
 await page.mouse.move(body.x + 12, body.y + body.height / 2);
 await page.mouse.wheel(0, 50);
 await page.waitForFunction(before => document.querySelector('#settings-pane-appearance').scrollTop > before, before);
 await page.waitForFunction(() => {
  const menu = document.querySelector('#language-choice-menu'), button = document.querySelector('#language-choice');
  const a = menu.getBoundingClientRect(), b = button.getBoundingClientRect();
  return menu.matches(':popover-open') && Math.min(Math.abs(a.top - b.bottom - 4), Math.abs(b.top - a.bottom - 4)) < 1;
 });
 assert.equal(await menu.evaluate(el => el.matches(':popover-open')), true, 'a visible anchor keeps its menu open while the pane scrolls');
 await pane.evaluate(el => { el.scrollTop = 0; });
 await page.waitForFunction(() => !document.querySelector('#language-choice-menu').matches(':popover-open'));
 assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'scrolling the anchor out of its pane dismisses the menu');
 await page.setViewportSize(viewport);
}
await withBrowserFixture({ caseName: 'settings', engine: name, pageOptions: { viewport: { width: 1280, height: 700 }, colorScheme: 'dark' } }, async ({ page, newContext, ready, artifact }) => {
 const errors=[];let uploads=0, originalSession='';
 page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/logs'))uploads++;});
 await ready();
 assert.equal(await page.locator('#more-actions').count(),0);assert.equal(await page.locator('#help').count(),0);assert.equal(await page.locator('dialog.log-panel').count(),0);
 await page.locator('#settings-open').click();
 await page.locator('#settings').waitFor({ state: 'visible' });
 await page.locator('#settings').evaluate(e => Promise.all(e.getAnimations().map(a => a.finished)));
 const geometry = await page.locator('#settings').boundingBox();
 await page.locator('#settings-tab-appearance').click();
 const preferenceHeading = await sectionLabelBox(page.locator('#theme-label'));
 await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
   const request = indexedDB.open('voidplayer-thumbnails', 2);
   request.onupgradeneeded = () => { request.result.createObjectStore('thumbs', { keyPath: 'key' }); request.result.createObjectStore('lru', { keyPath: 'key' }); };
   request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
   const tx = db.transaction(['thumbs', 'lru'], 'readwrite');
   for (const [name, bytes] of [['cache-one', 4], ['cache-two', 8]]) {
    const key = JSON.stringify([null, name, bytes, 0, null]);
    tx.objectStore('thumbs').put({ key, bytes: new ArrayBuffer(bytes), width: 2, height: 2, sourcePtsUs: 0, updatedAt: 1 });
    tx.objectStore('lru').put({ key, bytes, accessedAt: 1 });
   }
   tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
  }); db.close();
 });
 assert.equal(await page.locator('#log-description').count(), 0, 'opening preferences leaves log controls unmounted');
 await page.locator('#settings-tab-logs').click();
 await page.locator('#log-description').waitFor({ state: 'visible' });
 await page.locator('#settings-tab-caches').click();
 await page.waitForFunction(() => document.querySelectorAll('#browser-cache-list .browser-cache-row').length === 2);
 const cacheHeading = await sectionLabelBox(page.locator('#settings-pane-caches h4').first());
 assert.ok(Math.abs(cacheHeading.x - preferenceHeading.x) < 1, 'cache and preference section labels share the title inset');
 assert.ok(Math.abs(cacheHeading.y - preferenceHeading.y) < 8, 'cache and preferences share the same first-section spacing');
 const searchSurface = await page.locator('#browser-cache-search').evaluate(input => {
  const surface = element => {
   const style = getComputedStyle(element);
   return { background: style.backgroundColor, border: style.borderTopWidth, radius: style.borderRadius,
    shadow: style.boxShadow, height: style.height, padding: style.padding };
  };
  const field = input.form, card = field.closest('.settings-card'), bounds = field.getBoundingClientRect(), outer = card?.getBoundingClientRect();
  return { search: surface(field), description: surface(document.getElementById('log-description')), card: card && surface(card),
   inset: outer && [bounds.left - outer.left, outer.right - bounds.right] };
 });
 assert.ok(searchSurface.card, 'cache search belongs to an outer settings card');
 for (const key of ['background', 'height', 'radius']) {
  assert.equal(searchSurface.search[key], searchSurface.description[key], 'search and description share the settings input ' + key);
 }
 assert.equal(searchSurface.search.border, '0px');
 assert.equal(searchSurface.search.shadow, 'none');
 assert.notEqual(searchSurface.search.background, searchSurface.card.background, 'the editable field has its own surface inside the card');
 assert.deepEqual(searchSurface.inset, [16, 16], 'the card supplies equal horizontal padding');
 await page.locator('#settings').screenshot({path: artifact(`voidplayer-settings-cache-search-${name}.png`)});
 assert.equal(await page.locator('#browser-cache-bytes').textContent(), '12 B');
 await page.locator('#browser-cache-search').fill('cache-one');
 assert.equal(await page.locator('#browser-cache-list .browser-cache-row').count(), 1);
 await page.locator('#browser-cache-list button').click(); await page.locator('#browser-cache-cancel').click();
 assert.equal(await page.locator('#browser-cache-list .browser-cache-row').count(), 1);
 await page.locator('#browser-cache-list button').click(); await page.locator('#browser-cache-confirm-clear').click();
 await page.waitForFunction(() => !document.querySelectorAll('#browser-cache-list .browser-cache-row').length);
 await page.locator('#browser-cache-search').press('Escape');
 assert.equal(await page.locator('#browser-cache-search').inputValue(), '');
 assert.equal(await page.locator('#settings').isVisible(), true, 'clearing a search must not dismiss settings');
 assert.equal(await page.locator('#browser-cache-list .browser-cache-row').count(), 1, 'single cleanup keeps unrelated cache entries');
 await page.locator('#browser-cache-clear').click(); await page.locator('#browser-cache-confirm-clear').click();
 await page.waitForFunction(() => document.querySelector('#browser-cache-bytes').textContent === '0 B');
 await page.locator('#settings-tab-appearance').click();
 assert.equal(await page.locator('#settings-tab-annotations, #settings-pane-annotations, #annotation-space-choice, #annotation-space-create, #annotation-publish').count(),0,'legacy recovery page is removed');
 assert.equal(await page.locator('#settings [role=tab]:visible').count(),8);
 assert.equal(await page.locator('#chart-hover-style').innerText(),'合并显示');
 assert.equal(await page.locator('#audio-playback-behavior').innerText(),'记住上次设置');
 await page.locator('#audio-playback-behavior').click();
 await page.locator('#audio-playback-behavior-menu [data-value="on"]').click();
 assert.equal(await page.locator('#audio-playback-behavior').innerText(),'默认开启');
 assert.equal(await page.evaluate(()=>localStorage.getItem('voidplayer.audio-playback-behavior')),'on');
 await page.locator('#audio-playback-behavior').click();
 await page.locator('#audio-playback-behavior-menu [data-value="off"]').click();
 assert.equal(await page.locator('#audio-playback-behavior').innerText(),'默认关闭');
 assert.equal(await page.evaluate(()=>localStorage.getItem('voidplayer.audio-playback-behavior')),'off');
 await page.locator('#audio-playback-behavior').click();
 await page.locator('#audio-playback-behavior-menu [data-value="remember"]').click();
 assert.equal(await page.locator('#audio-playback-behavior').innerText(),'记住上次设置');
 assert.equal(await page.locator('#settings details, #settings summary').count(),0,'settings contain no disclosure controls');
 assert.equal(await page.locator('#settings [role=tabpanel]:not(#settings-pane-performance) select').count(),0,'settings use shared choice menus');
 await page.evaluate(()=>{
  window.settingsChanges=[];
  document.querySelector('#settings').addEventListener('settings-pane-change',event=>window.settingsChanges.push(event.detail));
 });
 await page.locator('#settings-tab-shortcuts span').dblclick();
 assert.equal(await page.evaluate(()=>getSelection().toString()),'','double clicking tab text never selects it');
 assert.deepEqual(await page.evaluate(()=>window.settingsChanges),['shortcuts'],'double clicking selects a new tab just once');
 for(const pane of ['caches','logs']) {
  await page.locator(`#settings-tab-${pane}`).click();
  const count=await page.evaluate(()=>window.settingsChanges.length);
  await page.locator(`#settings-tab-${pane}`).dblclick();
  assert.equal(await page.evaluate(()=>window.settingsChanges.length),count,'clicking the active tab never starts another refresh');
 }
 await page.locator('#settings-tab-appearance').click();
 await page.evaluate(()=>{
  window.logRefreshBusy=[];
  new MutationObserver(records=>window.logRefreshBusy.push(...records.map(record=>record.oldValue)))
   .observe(document.querySelector('.log-panel'),{attributes:true,attributeFilter:['aria-busy'],attributeOldValue:true});
 });
 await page.locator('#settings-tab-logs').click();
 await page.waitForFunction(()=>document.querySelector('.log-json')?.value.startsWith('{')&&!document.querySelector('#log-description').disabled);
 assert.equal(await page.evaluate(()=>window.logRefreshBusy.includes('true')),false,'showing feedback never dims its controls for a background refresh');
 for(const pane of ['appearance','caches','identity','shortcuts','logs','performance','experimental','about']) {
  await page.locator(`#settings-tab-${pane}`).click();assert.equal(await page.locator('[role=tabpanel]:visible').count(),1);assert.equal(await page.locator('dialog[open]').count(),1);
  assert.deepEqual(await page.locator('#settings').boundingBox(),geometry,'panes keep a stable window');
  assert.equal(await page.locator(`#settings-tab-${pane}`).getAttribute('aria-selected'),'true');
  assert.equal(await page.locator(`#settings-pane-${pane}`).isVisible(),true);
  const sectionSpacing = await page.locator(`#settings-pane-${pane} .settings-section`).evaluateAll(sections => sections.flatMap(section => {
   if(section.hidden) return [];
   const checks = []; let next = section.nextElementSibling;
   while(next?.hidden) next=next.nextElementSibling;
   if(next?.classList.contains('settings-section')) checks.push({kind:'section',gap:next.getBoundingClientRect().top-section.getBoundingClientRect().bottom});
   const heading = section.firstElementChild, body = heading?.nextElementSibling;
   if(heading && body) checks.push({kind:'heading',gap:body.getBoundingClientRect().top-heading.getBoundingClientRect().bottom});
   return checks;
  }));
  for(const check of sectionSpacing) assert.ok(Math.abs(check.gap-(check.kind==='section'?12:6))<1,`${pane} ${check.kind} spacing: ${check.gap}`);
  if(process.env.SETTINGS_SCREENSHOTS) await page.locator('#settings').screenshot({path:`${process.env.SETTINGS_SCREENSHOTS}-${pane}.png`});
  if(pane==='appearance') {
   await checkMenuAnchor(page);
   const help=page.locator('button[aria-labelledby=viewport-wheel-hint]');
   await help.hover();
   await page.locator('#control-tooltip').filter({hasText:'捏合或 Ctrl 加滚轮始终缩放'}).waitFor();
   await help.click();
   assert.equal(await page.locator('#control-tooltip').isVisible(),true);
   assert.equal(await page.locator('#viewport-wheel-hint').isVisible(),false);
   assert.equal(await page.locator('#local-file-access-try').isVisible(),true);
  }
  if(pane==='logs') {
   const spacing=await page.locator('.log-settings-card:has(#log-description)').evaluate(card=>{
    const box=card.getBoundingClientRect(), row=card.querySelector('.log-session-row').getBoundingClientRect();
    const description=card.querySelector('textarea').getBoundingClientRect();
    const action=card.querySelector('[data-action=download]').getBoundingClientRect();
    return [row.top-box.top,description.top-row.bottom,box.bottom-description.bottom,description.height-action.height];
   });
   assert.deepEqual(spacing,[16,8,16,0],'upload card gives the button-height description eight pixels of space above');
  }
  if(pane==='experimental') {
   assert.equal(await page.locator('#settings-tab-mcp, #settings-pane-mcp, #quality-roi-open, #quality-tasks-open').count(),0);
   assert.equal(await page.locator('#settings-pane-experimental #page-bridge-settings').isVisible(),true);
  }
  if(pane==='caches') {
   assert.equal(await page.locator('#saved-workspace-save, #saved-workspace-name, #checkpoint-history-list').count(),0);
   assert.equal(await page.locator('#state-copy-readable, #settings-tab-workspace, #saved-workspace-share').count(),0);
   assert.equal(await page.locator('#browser-cache-refresh').isVisible(),true);
  }
  if(pane==='performance') {
   const threadMode = page.locator('#wasm-thread-mode');
   assert.equal(await page.locator('#wasm-thread-mode-label').innerText(), '软件解码线程配置');
   assert.equal(await page.locator('#wasm-thread-mode-description').count(), 0);
   assert.equal(await page.locator('#hardware-depth-row + .color-setting-row #wasm-thread-mode').count(), 1);
   assert.equal(await threadMode.innerText(), '自动');
   const vvcThreads = page.locator('#vvc-thread-mode'), vvcContexts = page.locator('#vvc-frame-contexts');
   const selectMode = async (value, label) => {
    await threadMode.click();
    assert.deepEqual(await page.locator('#wasm-thread-mode-menu [role=menuitemradio]').allTextContents(), ['自动','自动扩容','手动','单线程']);
    await page.locator(`#wasm-thread-mode-menu [data-value="${value}"]`).click();
    assert.equal(await threadMode.innerText(), label);
    assert.equal(await page.evaluate(() => localStorage.getItem('voidplayer.wasm-thread-mode-v2')), value);
    for (const input of [vvcThreads, vvcContexts]) assert.equal(await input.isVisible(), value === 'manual');
   };
   assert.equal(await page.locator('#vvc-live-growth').count(), 0);
   assert.equal(await vvcThreads.isVisible(), false);
   await selectMode('manual','手动');
   for (const [input, key, value] of [
    [vvcThreads, 'voidplayer.vvc-thread-mode', '14'], [vvcContexts, 'voidplayer.vvc-frame-contexts', '18'],
   ]) {
    assert.equal(await input.getAttribute('placeholder'), '自动');
    assert.equal(await input.inputValue(), '');
    await input.fill(value);
    await input.press('Tab');
    assert.equal(await input.inputValue(), value);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), value);
   }
   await selectMode('auto-grow','自动扩容');
   await selectMode('single-thread','单线程');
   await selectMode('manual','手动');
   assert.equal(await vvcThreads.inputValue(), '14');
   assert.equal(await vvcContexts.inputValue(), '18');
   await selectMode('auto','自动');
   assert.equal(await page.locator('#analysis-concurrency').innerText(),'2 路');
   for(const value of [1,3,4,8,2]) {
    await page.locator('#analysis-concurrency').click();
    await page.locator(`#analysis-concurrency-menu [data-value="${value}"]`).click();
    assert.equal(await page.locator('#analysis-concurrency').innerText(),`${value} 路`);
    assert.equal(await page.evaluate(()=>localStorage.getItem('voidplayer.analysis-concurrency')),String(value));
   }
   const headings=await page.evaluate(()=>['performance','shortcuts'].map(pane=>{
    const el=document.querySelector(`#settings-pane-${pane} .settings-section-title`),style=getComputedStyle(el);
    return {fontSize:style.fontSize,color:style.color,fontWeight:style.fontWeight,paddingLeft:style.paddingLeft};
   }));
   assert.deepEqual(headings[0],headings[1],'color section heading matches other settings sections');
   await page.locator('[data-color-mode=reference]').click();
   await page.locator('[data-reference-decoder=hardware]').click();
   await page.waitForFunction(()=>document.querySelector('#color-flow-diagram').dataset.decoder==='hardware'&&document.querySelector('#color-flow-diagram').dataset.mode==='reference');
   const decoderGroup=page.locator('#reference-decoder');
   const decoderPalette=await decoderGroup.evaluate(el=>{
    const probe=document.createElement('span');el.append(probe);
    const color=value=>{probe.style.backgroundColor=value;return getComputedStyle(probe).backgroundColor;};
    const palette={selected:color('color-mix(in srgb, var(--accent) 12%, transparent)'),hover:color('color-mix(in srgb, var(--text) 16%, transparent)'),selectedHover:color('color-mix(in srgb, var(--accent) 28%, transparent)')};
    probe.remove();return palette;
   });
   const segmentFill=locator=>locator.evaluate(async el=>{getComputedStyle(el).backgroundColor;await Promise.all(el.getAnimations().map(animation=>animation.finished));return getComputedStyle(el).backgroundColor;});
   await page.emulateMedia({reducedMotion:'no-preference'});
   for(const decoder of ['software','hardware']) {
    const selected=decoderGroup.locator(`[data-reference-decoder=${decoder}]`), other=decoderGroup.locator(`[data-reference-decoder=${decoder==='software'?'hardware':'software'}]`);
    const icon=page.locator('.color-flow-unit > .icon').first(), before=await icon.boundingBox();
    await selected.click();await page.waitForFunction(decoder=>document.querySelector(`[data-reference-decoder=${decoder}]`).getAttribute('aria-pressed')==='true',decoder);
    assert.equal(await icon.evaluate(el=>el.getAnimations().length),0,'decoder icon swaps without motion even when animations are allowed');
    assert.deepEqual(await icon.boundingBox(),before,'decoder icon keeps its position and size when switching');
    const sizes=await decoderGroup.locator('button').evaluateAll(buttons=>buttons.map(button=>button.getBoundingClientRect().width));
    assert.ok(Math.abs(sizes[0]-sizes[1])<1,'decoder segments have equal widths despite different label lengths');
    assert.notEqual(await decoderGroup.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','decoder options share a visible base');
    await page.mouse.move(0,0);
    const fill=await segmentFill(selected);
    assert.equal(fill,decoderPalette.selected,'selected decoder uses the shared accent tint at rest');
    await other.hover();
    assert.equal(await segmentFill(other),decoderPalette.hover,'unselected decoder uses shared neutral hover feedback');
    assert.notEqual(decoderPalette.hover,fill,'neutral hover remains visually distinct from selected accent');
    assert.equal(await selected.evaluate(el=>getComputedStyle(el).backgroundColor),fill,'hover preserves the selected segment');
    assert.equal(await other.getAttribute('aria-pressed'),'false','hover never selects the other decoder');
    await selected.hover();
    assert.equal(await segmentFill(selected),decoderPalette.selectedHover,'selected hover strengthens the accent feedback');
    assert.equal(await segmentFill(other),'rgba(0, 0, 0, 0)','unselected feedback clears when the pointer leaves');
    assert.equal(await selected.evaluate(el=>getComputedStyle(el).transitionDuration),'0.24s, 0.24s','decoder buttons share the smooth color feedback');
    assert.equal(await decoderGroup.locator('[aria-pressed=true]').count(),1,'exactly one decoder is selected');
    await page.locator('#reference-decode-settings').screenshot({path:artifact(`voidplayer-decoder-segments-${decoder}-${name}.png`)});
   }
   for(const mode of ['reference','browser']) {
    await page.locator(`[data-color-mode=${mode}]`).click();
    await page.waitForFunction(mode=>document.querySelector('#color-flow-diagram').dataset.mode===mode,mode);
    for(const width of [1280,620,550,390,320]) {
     await page.setViewportSize({width,height:800});
     // WebKit may expose the previous grid display while layout is switching
     // to the vertical container query. Read one settled layout per width.
     await settleAppearance(page);
     if(mode==='reference') {
      const fits=await decoderGroup.evaluate(group=>[...group.children].every(button=>{
       const range=document.createRange();range.selectNodeContents(button);
       return range.getClientRects().length===1 && button.scrollWidth<=button.clientWidth+1;
      }) && group.parentElement.scrollWidth<=group.parentElement.clientWidth+1);
      assert.ok(fits,`decoder labels stay on one line at ${width}px`);
     }
     const lanes=await page.locator('.color-flow-nodes').evaluateAll(lanes=>lanes.map(lane=>{
      const rect=el=>el.getBoundingClientRect().toJSON();
      const horizontal=getComputedStyle(lane).display==='grid';
      return {horizontal,bounds:rect(lane),host:rect(lane.parentElement),units:[...lane.querySelectorAll('.color-flow-unit')].map(rect),icons:[...lane.querySelectorAll('.color-flow-unit > .icon')].map(rect),titles:[...lane.querySelectorAll('.color-flow-unit > strong')].map(rect),links:[...lane.querySelectorAll('.color-flow-link')].map(link=>({arrow:rect(link.querySelector(horizontal?'.color-flow-connector-horizontal':'.color-flow-connector-vertical')),text:rect(link.querySelector('span'))}))};
     }));
     for(const lane of lanes) {
      if(lane.horizontal) {
       const centers=lane.icons.map(icon=>icon.y+icon.height/2);
       assert.ok(Math.max(...centers)-Math.min(...centers)<1,`${mode} ${width}px: node icons share one axis (${centers})`);
       assert.ok(Math.max(...lane.titles.map(title=>title.y))-Math.min(...lane.titles.map(title=>title.y))<1,'node titles align');
       lane.links.forEach(link=>{
        assert.ok(Math.abs(link.arrow.y+link.arrow.height/2-centers[0])<1,'arrows align to the node axis');
        assert.ok(Math.abs(link.text.y+link.text.height/2-centers[0])<1,'action labels sit on the same axis');
        assert.ok(link.text.x>=link.arrow.x+13&&link.text.x+link.text.width<=link.arrow.x+47,'labels stay inside the gap between line segments');
       });
      } else {
       assert.ok(Math.abs(lane.bounds.x+lane.bounds.width/2-lane.host.x-lane.host.width/2)<1,'vertical steps center within the lane');
       lane.links.forEach((link,index)=>{
        const icon=lane.icons[index];
        assert.ok(Math.abs(link.arrow.x+link.arrow.width/2-icon.x-icon.width/2)<1,'vertical arrows align with node icons');
        assert.ok(link.arrow.y>=lane.units[index].y+lane.units[index].height&&link.arrow.y+link.arrow.height<=lane.units[index+1].y,'connector fits between vertical steps');
       });
      }
     }
     if(width===1280)await checkConnectorPixels(page);
     if(mode==='reference'&&[1280,390].includes(width))await page.locator('#settings').screenshot({path:artifact(`voidplayer-color-flow-${width===1280?'wide':'compact'}-${name}.png`)});
    }
   }
   await page.setViewportSize({width:1280,height:700});
   const retinaContext=await newContext({viewport:{width:1280,height:700},deviceScaleFactor:2,colorScheme:'dark',reducedMotion:'reduce'});
   const retina=await retinaContext.newPage();
   try {
    await retina.goto(page.url());await retina.locator('#settings-open').click();await retina.locator('#settings-tab-performance').click();
    await checkConnectorPixels(retina);
   } finally { await retina.close(); }
  }
  if(pane==='about') {
   const links=await page.locator('#settings-pane-about a').evaluateAll(es=>es.map(e=>e.getAttribute('href')));
   assert.ok(links.includes('https://github.com/Nakiha/VoidPlayer-Web'));
   for(const href of links.filter(h=>h.startsWith('/'))) { const response=await page.request.get(new URL(href,page.url()).href);assert.equal(response.status(),200);assert.ok(!(await response.text()).includes('<!doctype html>')); }
  }
  if(pane==='logs') {
   const headingAlignment=await page.evaluate(()=>{
    const title=document.querySelector('.settings-floating-header h2').getBoundingClientRect();
    const subtitle=document.querySelector('#settings-pane-logs .settings-section-title').getBoundingClientRect();
    const header=document.querySelector('.settings-floating-header').getBoundingClientRect();
    return { horizontal:Math.abs(title.left-subtitle.left-parseFloat(getComputedStyle(document.querySelector('#settings-pane-logs .settings-section-title')).paddingLeft)), vertical:subtitle.top-header.bottom };
   });
   assert.ok(headingAlignment.horizontal<1 && headingAlignment.vertical>=0 && headingAlignment.vertical<=12,`feedback headings align with a compact gap: ${JSON.stringify(headingAlignment)}`);
   assert.equal(await page.locator('.log-json').isVisible(),true);
   assert.equal(await page.locator('.log-panel [data-action=upload]').isVisible(),true);
   assert.equal(await page.locator('.log-panel .settings-group').count(),0);
   await page.waitForFunction(()=>document.querySelector('.log-json')?.value.startsWith('{'));
   // 当前日志预览先于 IndexedDB 历史列表显示；等菜单真正启用后再测键盘。
   // disabled 按钮无法获得焦点，ArrowDown 会误操作仍有焦点的设置标签页。
   await page.waitForFunction(()=>!document.querySelector('#log-session').disabled);
   await page.locator('#log-session').focus(); await page.keyboard.press('ArrowDown');
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.matches(':popover-open')),true);
   const menuBox=await page.locator('#log-session-menu').boundingBox(), triggerBox=await page.locator('#log-session').boundingBox();
   assert.ok(menuBox.width>=triggerBox.width,'menu is at least as wide as its trigger');
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>getComputedStyle(e).opacity),'1','opening is immediate');
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.getAnimations().length),0,'opening has no animation');
   await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-menu-width-${name}.png`)});
   assert.equal(await page.locator('#log-session-menu [aria-checked=true]').evaluate(e=>e===document.activeElement),true);
   await page.keyboard.press('Escape');
   assert.equal(await page.locator('#settings').evaluate(e=>e.open),true,'Escape closes the menu before settings');
   assert.equal(await page.locator('#log-session').evaluate(e=>e===document.activeElement),true);
   await page.locator('#log-session').click();
   const exit=await page.locator('#log-session-menu').evaluate(e=>new Promise(resolve=>{
    e.addEventListener('beforetoggle',event=>{
     if(event.newState!=='closed')return;
     requestAnimationFrame(()=>{
      const surface=document.querySelector(`[data-menu-exit-for="${e.id}"]`)??e;
      const fade=surface.getAnimations().find(a=>a.effect.getKeyframes().some(frame=>'opacity' in frame));
      if(fade){fade.pause();fade.currentTime=60;}
      const style=getComputedStyle(surface);
      resolve({ghostOpen:surface!==e && surface.matches(':popover-open'),fade:!!fade,opacity:Number(style.opacity),display:style.display,overlay:style.overlay,pointerEvents:style.pointerEvents});
     });
    },{once:true});
    e.hidePopover();
   }));
   assert.ok(exit.fade && exit.opacity>0 && exit.opacity<1,`closing visibly fades: ${JSON.stringify(exit)}`);
   assert.equal(exit.display,'flex'); assert.ok(exit.overlay==='auto'||exit.ghostOpen,'fading surface remains in the top layer'); assert.equal(exit.pointerEvents,'none');
   // Reopening interrupts the fade without waiting or inheriting partial opacity.
   await page.locator('#log-session').click();
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>getComputedStyle(e).opacity),'1');
   assert.equal(await page.locator('[data-menu-exit-for="log-session-menu"]').count(),0,'reopening clears the old fading surface');
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.getAnimations().length),0);
   await page.keyboard.press('Enter');
   assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.matches(':popover-open')),false);

   const downloadPromise=page.waitForEvent('download');await page.locator('.log-panel [data-action=download]').click();const download=await downloadPromise;
   const log=JSON.parse(await readFile(await download.path(),'utf8'));originalSession=log.sessionId;assert.ok(log.events.length>0);assert.equal(uploads,0,'viewing and downloading logs never uploads');
  }
  if(['appearance','caches','identity','shortcuts','logs','performance','experimental','about'].includes(pane))await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-unified-${pane}-${name}.png`)});
 }
 await checkSettingsScrollbar(page,1280,artifact);
 await page.locator('#settings-tab-about').click();
 await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement===document.querySelector('#settings-open'));
 await page.locator('#settings-open').click();assert.equal(await page.locator('#settings-tab-about').getAttribute('aria-selected'),'true','reopening remembers last pane');
 await page.keyboard.press('Home');assert.equal(await page.locator('#settings-tab-appearance').getAttribute('aria-selected'),'true');
 await page.keyboard.press('ArrowDown');assert.equal(await page.locator('#settings-tab-caches').getAttribute('aria-selected'),'true');
 await page.locator('#settings-tab-appearance').click();await page.locator('[data-theme-choice=light]').click();
 assert.equal(await page.locator('#settings').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(240, 241, 243)');
 await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-unified-light-${name}.png`)});
 await page.setViewportSize({width:390,height:700});
 await checkSettingsScrollbar(page,390,artifact);
 for(const pane of ['appearance','caches','identity','shortcuts','logs','performance','experimental','about']) {
  await page.locator(`#settings-tab-${pane}`).click();
  const overflow=await page.locator(`#settings-pane-${pane}`).evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth}));
  assert.ok(overflow.scroll<=overflow.width+1,`no horizontal overflow in ${pane}: ${JSON.stringify(overflow)}`);
  const bordered=await page.locator(`#settings-pane-${pane}`).evaluate(e=>[...e.querySelectorAll('.settings-card,.settings-group,.log-report')].filter(card=>card.getClientRects().length&&getComputedStyle(card).borderTopWidth!=='0px').map(card=>card.className));
  assert.deepEqual(bordered,[],`section cards have no outer border in ${pane}`);
  if(pane==='logs') {
   await page.locator('#log-session').click();
   const menu=await page.locator('#log-session-menu').boundingBox(), trigger=await page.locator('#log-session').boundingBox();
   assert.ok(menu.width>=trigger.width && menu.x>=0 && menu.x+menu.width<=390,'narrow menu follows trigger and fits viewport');
   await page.keyboard.press('Escape');
  }
  const box=await page.locator('#settings').boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390&&box.y>=0&&box.y+box.height<=700);
 }
 for (const width of [320,390,550]) {
  await page.setViewportSize({width,height:785});
  const nav=page.locator('.settings-navigation'), tablist=nav.locator('[role=tablist]');
  assert.equal(await tablist.getAttribute('aria-orientation'),'horizontal');
  await page.locator('#settings-tab-about').press('Home');
  await page.locator('#settings-tab-appearance').press('End');
  const selected=await page.locator('#settings-tab-about').boundingBox(), rail=await nav.boundingBox();
  assert.ok(selected.x>=rail.x&&selected.x+selected.width<=rail.x+rail.width+1,`${width}px keyboard navigation reveals the active tab`);
  if(width===320)assert.ok(await nav.evaluate(el=>el.scrollLeft)>0,'narrow tab rail scrolls to the final category');
  await page.locator('#settings-tab-about').press('Home');
  const first=await page.locator('#settings-tab-appearance').boundingBox();
  assert.ok(first.x>=rail.x&&first.x+first.width<=rail.x+rail.width+1,'Home reveals the first category');
  const header=await page.locator('.settings-floating-header').boundingBox(), pane=await page.locator('#settings-pane-appearance').boundingBox();
  assert.ok(rail.y+rail.height<=header.y+1,'portrait categories precede the page heading');
  assert.ok(Math.abs(header.y-pane.y)<1,'the floating heading overlays the scroll pane in portrait too');
  await page.locator('#settings-pane-appearance').evaluate(pane => { pane.scrollTop = 0; });
  const firstSection=await page.locator('#settings-pane-appearance .settings-section-title').first().boundingBox();
  assert.ok(firstSection.y>=header.y+header.height,'initial content clears the floating heading');
  const close=await page.locator('#settings-close').boundingBox();
  assert.ok(rail.x+rail.width<=close.x,'category scrolling leaves the close button accessible');
  assert.equal(await page.locator('#settings-tab-appearance').evaluate(el=>el.matches(':focus-visible')),true,'keyboard navigation keeps a visible focus cue');
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('#settings-tab-appearance')).backgroundColor!=='rgba(0, 0, 0, 0)',undefined,{timeout:5000});
  assert.notEqual(await page.locator('#settings-tab-appearance').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','keyboard focus uses a light background');
  await page.locator('#settings-tab-about').click();await page.locator('#settings-tab-appearance').click();
  const tabFeedback=await page.locator('#settings-tab-appearance').evaluate(el=>{
   const probe=document.createElement('span');probe.style.background='color-mix(in srgb, var(--accent) 28%, transparent)';el.append(probe);
   const expected=getComputedStyle(probe).backgroundColor;probe.remove();return {expected,actual:getComputedStyle(el).backgroundColor};
  });
  assert.equal(tabFeedback.actual,tabFeedback.expected,'the selected portrait tab shares accent hover feedback');
  await page.mouse.move(0,0);
  assert.equal(await page.locator('#settings-tab-appearance').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','pointer selection retains its underline without a filled tile at rest');
  assert.equal(await page.locator('#settings-tab-appearance').evaluate(el=>getComputedStyle(el,'::after').height),'2px');
  if(width===550) {
   for(const theme of ['light','dark']) {
    await page.locator(`[data-theme-choice=${theme}]`).click();
    await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-tabs-portrait-${theme}-${name}.png`)});
   }
   await page.locator('[data-theme-choice=light]').click();
  }
 }
 await page.setViewportSize({width:390,height:700});
 await page.locator('#settings-tab-logs').click();await page.locator('#settings').screenshot({path:artifact(`voidplayer-settings-unified-mobile-${name}.png`)});
 assert.equal(await page.locator('#settings-current-title').textContent(),'日志');
 const headerBefore=await page.locator('.settings-floating-header').boundingBox();
 const closeBefore=await page.locator('#settings-close').boundingBox(), mobileDialog=await page.locator('#settings').boundingBox();
 assert.ok(Math.abs((closeBefore.y-mobileDialog.y)-(mobileDialog.x+mobileDialog.width-closeBefore.x-closeBefore.width))<1,'mobile close button stays in the window corner');
 await page.locator('#settings-pane-logs').evaluate(el=>{el.scrollTop=el.scrollHeight;});
 const headerAfter=await page.locator('.settings-floating-header').boundingBox();
 assert.ok(Math.abs(headerBefore.y-headerAfter.y)<1,'feedback glass header stays fixed while content scrolls');
 await page.locator('#settings-close').click();await page.locator('#settings').waitFor({state:'hidden'});await page.keyboard.press('Control+,');assert.equal(await page.locator('#settings').evaluate(e=>e.open),true);
 await page.setViewportSize({width:1280,height:700});
 // The keyboard shortcut returns during settings-enter. Wait for its transform to
 // settle, then sample both rectangles in one frame before comparing their insets.
 await page.waitForFunction(()=>{
  const dialog=document.querySelector('#settings');
  return dialog.open&&!dialog.hasAttribute('data-closing')&&dialog.getAnimations().every(animation=>animation.playState==='finished');
 },null,{timeout:30000});
 const [desktopHeader,desktopClose]=await page.evaluate(()=>['.settings-floating-header','#settings-close'].map(selector=>document.querySelector(selector).getBoundingClientRect().toJSON()));
 assert.ok(Math.abs((desktopClose.y-desktopHeader.y)-(desktopHeader.x+desktopHeader.width-desktopClose.x-desktopClose.width))<1,'desktop close button has equal top and right inset');
 if (!process.argv.includes('--ui-only')) {
 await page.evaluate(async()=>{const tools=window.voidPlayer.tools,lib=await tools.find(t=>t.name==='list_library').execute({});await tools.find(t=>t.name==='load_library_item').execute({slot:'A',id:lib.entries.find(e=>e.name==='ci_h264_smoke.mp4').id});});
 await page.locator('#settings-tab-performance').click();
 for (const width of [1280, 791, 390]) {
  await page.setViewportSize({width,height:700});
  const runtime=await page.evaluate(()=>{
   const left=selector=>document.querySelector(selector).getBoundingClientRect().left;
   const rect=selector=>document.querySelector(selector).getBoundingClientRect();
   return {track:left('#color-runtime-tracks'),alignment:left('#alignment'),meta:left('.color-runtime-row .evidence'),rowRight:rect('#performance-current').right,decodeRight:rect('#decode').right};
  });
  assert.ok(Math.abs(runtime.alignment-runtime.track)<1,`${width}px runtime count alignment`);
  assert.ok(Math.abs(runtime.meta-runtime.track)<1,`${width}px runtime metadata alignment`);
  assert.ok(runtime.decodeRight<=runtime.rowRight-13,`${width}px runtime seek fits the card`);
 }
 await page.setViewportSize({width:1280,height:700});
 assert.equal(await page.locator('#benchmark, #benchmark-result, #benchmark-json').count(),0,'settings no longer expose playback benchmarking');
 }
 await page.locator('#settings').evaluate(e=>Promise.all(e.getAnimations().map(a=>a.finished)));
 // A drag starting inside the window must not dismiss it when released outside.
 const bounds=await page.locator('#settings').boundingBox();
 await page.mouse.move(bounds.x+200,bounds.y+20);await page.mouse.down();await page.mouse.move(5,5);await page.mouse.up();
 assert.equal(await page.locator('#settings').evaluate(e=>e.open),true);
 await page.mouse.click(5,5);await page.locator('#settings').waitFor({state:'hidden'});
 await page.locator('#settings-open').click();
 const closeColor=await page.locator('#settings-close').evaluate(e=>getComputedStyle(e).color);assert.notEqual(closeColor,'rgb(206, 57, 57)');
 await page.locator('#settings-close').hover();await page.locator('#settings-close').evaluate(e=>Promise.all(e.getAnimations().map(a=>a.finished)));assert.equal(await page.locator('#settings-close').evaluate(e=>getComputedStyle(e).color),'rgb(206, 57, 57)');
 // Reopening during exit cancels the pending close, without a late close/focus jump.
 await page.locator('#settings-close').click();await page.keyboard.press('Control+,');
 await page.locator('#settings').evaluate(e=>Promise.all(e.getAnimations().map(a=>a.finished)));
 assert.equal(await page.locator('#settings').evaluate(e=>e.open),true);
 await page.emulateMedia({reducedMotion:'reduce'});await page.locator('#settings-close').click();await page.locator('#settings').waitFor({state:'hidden'});
 await page.locator('#settings-open').click();assert.equal(await page.locator('#settings').evaluate(e=>e.getAnimations().length),0);
 await page.keyboard.press('Escape');await page.locator('#settings').waitFor({state:'hidden'});
 // Archived sessions remain selectable after reload, using the same menu inside the modal.
 await page.reload(); await page.locator('#settings-open').click();
 await page.locator('#settings-tab-performance').click();
 assert.equal(await page.locator('#wasm-thread-mode').innerText(), '自动');
 assert.equal(await page.locator('#vvc-thread-mode').isVisible(), false);
 await page.locator('#settings-tab-logs').click();
 await page.waitForFunction(()=>document.querySelector('.log-json')?.value.startsWith('{'));
 await page.locator('#log-session').click();
 await page.locator(`#log-session-menu [data-value="${originalSession}"]`).click();
 await page.waitForFunction(id=>document.querySelector('.log-json').dataset.sessionId===id,originalSession);
 assert.equal(await page.locator('.log-panel [data-action=refresh]').count(),0);
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await page.waitForFunction(id=>document.querySelector(`#log-session-menu [aria-checked=true]`)?.dataset.value===id,originalSession);
 await page.locator('#log-session').click(); await page.locator('#settings-tab-appearance').click();
 assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.matches(':popover-open')),false,'switching panes closes the menu');
 assert.equal(await page.locator('#log-session-menu').evaluate(e=>e.getAnimations().length),0,'reduced motion disables fading');
 for (const [preferences, label] of [
  [{'voidplayer.wasm-thread-mode':'multi-thread','voidplayer.vvc-thread-mode':'14','voidplayer.vvc-frame-contexts':'18'},'手动'],
  [{'voidplayer.wasm-thread-mode':'auto','voidplayer.vvc-live-growth':'1'},'自动扩容'],
  [{'voidplayer.wasm-thread-mode':'single-thread','voidplayer.vvc-thread-mode':'14','voidplayer.vvc-live-growth':'1'},'单线程'],
  [{'voidplayer.wasm-thread-mode-v2':'auto','voidplayer.vvc-thread-mode':'14','voidplayer.vvc-live-growth':'1'},'自动'],
 ]) {
  const context = await newContext({ reducedMotion:'reduce' });
  const migrated = await context.newPage();
  try {
   await migrated.addInitScript(values => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value); }, preferences);
   await migrated.goto(page.url());await migrated.locator('#settings-open').click();await migrated.locator('#settings-tab-performance').click();
   assert.equal(await migrated.locator('#wasm-thread-mode').innerText(), label);
   assert.equal(await migrated.locator('#vvc-thread-mode').isVisible(), label === '手动');
   if (label === '手动') {
    assert.equal(await migrated.locator('#vvc-thread-mode').inputValue(), '14');
    assert.equal(await migrated.locator('#vvc-frame-contexts').inputValue(), '18');
   }
  } finally { await migrated.close(); }
 }
 assert.equal(uploads,0);assert.deepEqual(errors,[]);console.log(`PASS ${name}: direct settings, eight persistent panes, unified geometry/material, Escape/focus/shortcut/navigation, log download without upload, narrow layouts`);
});
