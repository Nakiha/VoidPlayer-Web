import { settleAppearance } from '../../browser-contracts.mjs';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { observeTimelineProgress } from '../../../timeline-progress.mjs';
import { withBrowserFixture } from '../../browser-fixture.mjs';
const name = process.argv[2] ?? 'webkit';
await withBrowserFixture({ caseName: 'timeline', engine: name, pageOptions: {"viewport": {"width": 1280, "height": 800}, "deviceScaleFactor": 2} }, async ({ page, ready, artifact }) => {
const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await ready();
 // bootstrap.ts 以动态 import 加载 main.ts，window.voidPlayer 不再同步可得。

 await page.evaluate(async()=>{const tool=n=>window.voidPlayer.tools.find(t=>t.name===n);const lib=await tool('list_library').execute({});for(const [slot,name] of [['A','av1_10s_1920x1080.webm'],['B','ffv1_yuv444p10le.mkv']])await tool('load_library_item').execute({slot,id:lib.entries.find(e=>e.name===name).id});});
 // load_library_item 是异步的：必须等两条轨道都解码完成、索引 complete 后再读
 // durationUs 与 #timeline 的 max。否则会读到部分时长（例如只到 33 ms），
 // 之后用陈旧 max 计算 seek 目标，游标比例与断言全部对不上。
 await page.waitForFunction(()=>{const s=window.voidPlayer.getState();return !s.busy&&s.tracks.length===2&&s.tracks.every(t=>t.frame&&t.indexState==='complete');},null,{timeout:60000});
 const seek=ptsUs=>page.evaluate(ptsUs=>window.voidPlayer.tools.find(t=>t.name==='seek_review').execute({ptsUs}),ptsUs);
 const settle=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 // Read the final visual state: selection changes start a CSS color transition.
 // Two animation frames flush layout but do not finish that transition.
 const settledBackground=locator=>locator.evaluate(async element=>{
   getComputedStyle(element).backgroundColor;
   await Promise.allSettled(element.getAnimations().map(animation=>animation.finished));
   return getComputedStyle(element).backgroundColor;
 });
 const timeline=page.locator('#timeline');
 const max=Number(await timeline.getAttribute('max'));
 const durations=await page.evaluate(()=>window.voidPlayer.getState().tracks.map(t=>t.durationUs+t.offsetUs));
 await page.locator('#toggle-inspector').evaluate(button => { if (button.getAttribute('aria-expanded') !== 'true') button.click(); });
 const order = () => page.evaluate(() => window.voidPlayer.getState().tracks.map(track => track.slot));
 const selectorA = page.locator('#track-selector [data-track-drag=A]'), selectorB = page.locator('#track-selector [data-track-drag=B]');
 await selectorA.click();
 assert.deepEqual(await order(), ['A', 'B'], 'clicking an inspector entry selects without sorting');
 const from = await selectorA.boundingBox(), to = await selectorB.boundingBox();
 await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
 await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 }); await page.mouse.up();
 assert.deepEqual(await order(), ['B', 'A'], 'the inspector uses the shared pointer sorting operation');
 await selectorA.press('Alt+ArrowUp');
 assert.deepEqual(await order(), ['A', 'B']);
 assert.equal(await page.evaluate(() => document.activeElement?.dataset.dragSurface), 'A');
 await page.locator('#toggle-inspector').click();
 const stage = await page.locator('#stage-A').boundingBox();
 await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
 await page.mouse.down({button: 'right'});
 assert.equal(await page.locator('#image-A').evaluate(el => getComputedStyle(el).cursor), 'grabbing');
 await page.mouse.move(stage.x + stage.width / 2 + 15, stage.y + stage.height / 2 + 10);
 await page.mouse.up({button: 'right'});
 assert.notEqual(await page.locator('#image-A').evaluate(el => getComputedStyle(el).cursor), 'grabbing');
 await page.evaluate(() => window.voidPlayer.setViewport({zoom: 1, offsetX: 0, offsetY: 0}));
 assert.equal(max,Math.max(...durations)-1,'main timeline uses the longest subtrack end');
 for(const ratio of [0,.5,1]){
   await seek(Math.round(max*ratio));await settle();
   const geometry=await page.evaluate(()=>{const input=document.querySelector('#timeline'),pin=document.querySelector('.timeline-playhead'),r=input.getBoundingClientRect(),p=pin.getBoundingClientRect();return{left:r.left,right:r.right,pin:p.left+p.width/2,ratio:Number(getComputedStyle(input).getPropertyValue('--progress-ratio'))};});
   assert.ok(Math.abs(geometry.pin-(geometry.left+(geometry.right-geometry.left)*ratio))<.1,'current marker reaches full-width endpoints');
   assert.ok(Math.abs(geometry.ratio-ratio)<.000001);
 }
 await seek(0);const rail=await timeline.boundingBox();
 for(const ratio of [.001,.37,.999]){
   const x=rail.x+rail.width*ratio;await page.mouse.move(x,rail.y+rail.height/2);
   await page.locator('#timeline-hover').waitFor({state:'visible'});
   const pin=await page.locator('#timeline-hover').boundingBox();assert.ok(Math.abs(pin.x+pin.width/2-x)<1,'hover tick tracks exact pointer position');
   const head=await page.evaluate(()=>{const current=getComputedStyle(document.querySelector('.timeline-playhead')),hover=getComputedStyle(document.querySelector('#timeline-hover'),'::before'),crop=getComputedStyle(document.querySelector('#timeline-hover'));return {current:[current.width,current.height,current.clipPath,current.backgroundColor],hover:[hover.width,hover.height,hover.clipPath,hover.backgroundColor],height:parseFloat(crop.height),fullHeight:parseFloat(current.height)};});
   assert.deepEqual(head.hover,['2px','10px','none',head.current[3]],'hover is a short rectangular accent tick, distinct from the progress pin');
   assert.match(head.current[2],/^polygon\(/,'the current position keeps its shaped progress pin');
   assert.equal(head.height,10,'the hover tick keeps its fixed rail-crossing height');
   assert.ok(Math.abs(pin.y+pin.height/2-(rail.y+rail.height/2))<.1,'hover tick stays vertically centered on the rail');
   if(process.env.TIMELINE_SCREENSHOT && ratio===.37)await page.locator('.transport').screenshot({path:artifact('voidplayer-timeline-hover.png')});
   await page.mouse.click(x,rail.y+rail.height/2);
   await page.waitForFunction(()=>!window.voidPlayer.getState().busy);
   const actual=await page.evaluate(()=>window.voidPlayer.getState().positionUs);
   assert.ok(Math.abs(actual/max-ratio)<.003,`native range and hover use the same full-width mapping: ${actual/max}`);
 }
 await page.mouse.move(rail.x+rail.width*.2,rail.y+rail.height/2);await page.mouse.down();
 await page.mouse.move(rail.x+rail.width*.8,rail.y+rail.height/2,{steps:8});await page.mouse.up();
 await page.waitForFunction(()=>!window.voidPlayer.getState().busy);
 assert.ok(Math.abs(await page.evaluate(()=>window.voidPlayer.getState().positionUs)/max-.8)<.003,'native range retains drag seeking with a painted marker');
 await timeline.click({ position: { x: Math.round(rail.width * .45), y: Math.round(rail.height / 2) } });
 await page.waitForFunction(()=>!window.voidPlayer.getState().busy);
 const playback = () => page.evaluate(() => {
   const { positionUs, tracks } = window.voidPlayer.getState();
   return { positionUs, frames: tracks.map(track => track.frame.ptsUs) };
 });
 const clicked = await playback();
 await page.evaluate(() => window.voidPlayer.step(1));
 const nextFrame = await playback();
 await page.evaluate(() => window.voidPlayer.step(-1));
 const previousFrame = await playback();
 assert.ok(nextFrame.positionUs > clicked.positionUs && previousFrame.positionUs < nextFrame.positionUs);
 await seek(clicked.positionUs);
 assert.deepEqual(await playback(), clicked);
 // Some browsers leave focus on the body after a pointer click. Cover the
 // retained timeline focus that otherwise turns these keys into native seeks.
 if (!await timeline.evaluate(input => document.activeElement === input)) await timeline.focus();
 await page.mouse.move(5,5);
 const preview = page.locator('#timeline-preview');
 await preview.waitFor({ state: 'hidden' });
 await timeline.evaluate(input => {
   input.dataset.stepInputCount = '0';
   input.addEventListener('input', () => input.dataset.stepInputCount = String(Number(input.dataset.stepInputCount) + 1));
 });
 for (const [key, expected] of [['ArrowRight', nextFrame], ['ArrowLeft', previousFrame]]) {
   await page.keyboard.press(key);
   assert.equal(await timeline.getAttribute('data-step-input-count'), '0', `${key} must not adjust the native range`);
   await page.waitForFunction(positionUs => !window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs === positionUs,
     expected.positionUs, { timeout: 5000 });
   assert.deepEqual(await playback(), expected, `${key} presents the same frames as transport stepping`);
   assert.equal(await preview.isVisible(), false, `${key} does not reopen the time preview`);
   assert.equal(await timeline.evaluate(input => document.activeElement === input), true, `${key} retains timeline focus`);
 }
 await page.mouse.move(rail.x + rail.width * .45, rail.y + rail.height / 2);
 await timeline.focus();await page.keyboard.press('Home');await page.waitForFunction(()=>!window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs===0);
 await timeline.focus();await page.keyboard.press('End');await page.waitForFunction(max=>!window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs===max,max);
 await page.mouse.move(5,5);assert.equal(await page.locator('#timeline-hover').isVisible(),false);
 await page.locator('#toggle-subtracks').click();await settle();
 const durationLabelGeometry=()=>page.evaluate(()=>{
   const textBox=element=>{const range=document.createRange();range.selectNodeContents(element);return range.getBoundingClientRect();};
   const state=window.voidPlayer.getState(),longest=state.tracks.reduce((a,b)=>a.durationUs+a.offsetUs>=b.durationUs+b.offsetUs?a:b);
   const ruler=document.querySelector('#subtrack-ruler'),end=ruler.lastElementChild;
   const duration=document.querySelector(`.subtrack-row[data-track-drag="${longest.slot}"] .track-duration`);
   return {rulerRight:textBox(end).right,durationRight:textBox(duration).right,
     edge:document.querySelector('.subtrack-scroll').getBoundingClientRect().right,
     lanes:[...document.querySelectorAll('.track-lane')].map(lane=>{
       const bar=lane.querySelector('.track-duration'),text=textBox(bar),box=lane.getBoundingClientRect();
       return {left:box.left,right:box.right,textLeft:text.left,textRight:text.right};
     })};
 });
 const assertDurationAlignment=async()=>{
   const geometry=await durationLabelGeometry();
   assert.ok(Math.abs(geometry.rulerRight-geometry.durationRight)<.5,`longest duration text aligns with the final ruler label: ${JSON.stringify(geometry)}`);
   assert.ok(geometry.edge-geometry.durationRight<=9.5,`right-end text keeps compact insets including contrast borders and subpixels: ${JSON.stringify(geometry)}`);
   assert.ok(geometry.lanes.every(lane=>lane.textLeft>=lane.left-1&&lane.textRight<=lane.right+1),'short-track text stays within its lane');
 };
 await assertDurationAlignment();
 assert.deepEqual(await page.locator('.subtrack-row').evaluateAll(rows => rows.map(row => row.dataset.trackDrag)), ['A', 'B']);
 // This FFV1 fixture has presentation starts at 0, 33, 67 and 100 ms. The
 // second increment rules out a fixed 33 ms or rounded frame-rate estimate.
 const offsetB = page.locator('.subtrack-row[data-track-drag="B"] .track-offset');
 await seek(0);
 const peer = await page.evaluate(() => window.voidPlayer.getState().tracks[0].frame);
 const checkOffset = async (us, focused = true) => {
   await page.waitForFunction(({ us, focused }) => {
     const input = document.querySelector('.subtrack-row[data-track-drag="B"] .track-offset');
     const state = window.voidPlayer.getState();
     return !state.busy && state.tracks[1].offsetUs === us && input.value === (us / 1000) + ' ms'
       && input.getAttribute('aria-busy') !== 'true' && (document.activeElement === input) === focused;
   }, { us, focused }, { timeout: 7000 });
   const state = await page.evaluate(() => window.voidPlayer.getState());
   assert.equal(state.positionUs, 0);
   assert.deepEqual(state.tracks[0].frame, peer, 'the other track never moves while adjusting B');
   assert.equal(state.tracks[1].frame.ptsUs, Math.abs(us));
 };
 await offsetB.focus();
 await page.keyboard.press('ArrowRight');
 await checkOffset(-33000);
 await page.keyboard.press('ArrowRight');
 await checkOffset(-67000);
 await page.keyboard.press('ArrowLeft');
 await checkOffset(-33000);
 await page.keyboard.press('Escape');
 await checkOffset(0, false);
 await offsetB.focus();
 await page.keyboard.press('ArrowRight');
 await page.keyboard.press('ArrowRight');
 await page.keyboard.press('Enter');
 await checkOffset(-67000, false);
 await offsetB.fill('-33 ms');
 await page.keyboard.press('ArrowLeft');
 await checkOffset(0);
 await offsetB.blur();
 await checkOffset(0, false);
 const controls = await page.locator('.subtrack-row').evaluateAll(rows => rows.map(row => {
   const box = selector => row.querySelector(selector).getBoundingClientRect();
   const name = box('.subtrack-label'), audio = box('.track-audio'), eye = box('.track-visibility'), offset = box('.track-offset');
   return {ordered:name.right <= audio.left && audio.right <= eye.left && eye.right <= offset.left,
     audioGap:audio.left-name.right,visibilityGap:eye.left-audio.right};
 }));
 assert.ok(controls.every(control=>control.ordered), 'each row places audio and visibility before offset in visual and tab order');
 assert.ok(controls.every(control=>Math.abs(control.audioGap-4)<.1&&Math.abs(control.visibilityGap-4)<.1),
   'each audio and visibility control has 4px of space before its full-size button');
 assert.equal(await page.locator('.marks-empty').isVisible(),false,'collapsed empty annotations have no placeholder');
 await page.locator('#toggle-marks').click();assert.equal(await page.locator('.marks-empty').isVisible(),true);
 assert.equal(await page.locator('.marks-empty .icon').count(),0);
 await settleAppearance(page);
 // a9ea458 用整行的 .annotation-strip 取代了可调宽的 .subtrack-tools rail，后者已按现行
 // 契约删除（check-mark-cards-browser 断言该选择器必须不存在）。展开后标注条应与轨道列
 // 同左边界同宽、位于轨道列下方，而不是缩回 rail 宽度。
 const strip=await page.locator('.annotation-strip').boundingBox(),tracks=await page.locator('.subtrack-scroll').boundingBox();
 assert.ok(Math.abs(strip.x-tracks.x)<1&&Math.abs(strip.width-tracks.width)<1,'expanded annotation strip spans the panel width');
 assert.ok(tracks.y+tracks.height<=strip.y+1&&strip.height>0,'annotation strip sits below the tracks column with a real height');
 await page.locator('#toggle-marks').click();
 await seek(500000);
 await page.locator('#subtrack-add-mark').hover();
 const markButton=await page.evaluate(async()=>{
   const button=document.querySelector('#subtrack-add-mark'),icon=button.firstElementChild;
   const before=getComputedStyle(button).opacity;const samples=[];let replaced=false;
   const observe=new MutationObserver(()=>{samples.push([button.disabled,getComputedStyle(button).opacity]);replaced ||= button.firstElementChild!==icon;});
   observe.observe(button,{attributes:true,childList:true,subtree:true});
   for(const direction of [1,-1,1,-1])await window.voidPlayer.tools.find(t=>t.name==='step_review').execute({direction});
   observe.disconnect();return {before,samples,replaced};
 });
 assert.equal(markButton.replaced,false);assert.ok(markButton.samples.length>0);
 assert.ok(markButton.samples.every(([disabled,opacity])=>!disabled&&opacity===markButton.before),'frame stepping neither dims nor rebuilds the annotation button');
 await page.evaluate(()=>{window.dockNodes=[...document.querySelectorAll('#subtrack-list *')];window.rulerNodes=[...document.querySelectorAll('#subtrack-ruler *')];});
 for(const slot of ['B','A','B','A']){
   const label=page.locator(`[data-track-drag=${slot}] .subtrack-name`);
   await label.click();await settle();
   assert.equal(await page.evaluate(()=>window.dockNodes.every(n=>n.isConnected)&&window.rulerNodes.every(n=>n.isConnected)),true,'track selection never replaces dock/ruler nodes');
   const trackName=await page.evaluate(slot=>window.voidPlayer.getState().tracks.find(track=>track.slot===slot).name,slot);
   assert.equal(await label.getAttribute('data-tooltip'),trackName,'filename tooltip retains the complete source path after selection');
   const selected=page.locator(`.subtrack-row[data-track-drag=${slot}]`);
   const duration=selected.locator('.track-duration');const color=await settledBackground(duration);
   const selectedColor=await selected.evaluate(element=>{
     const probe=document.createElement('span');probe.style.backgroundColor='var(--track-active)';
     element.append(probe);const color=getComputedStyle(probe).backgroundColor;probe.remove();return color;
   });
   assert.equal(color,selectedColor,'selection reaches the theme selected track color');
   await duration.hover();assert.equal(await settledBackground(duration),selectedColor,'hover preserves selected track color');
   const playhead=selected.locator('.track-playhead:not(.track-seek-preview)');assert.equal(await playhead.evaluate(e=>getComputedStyle(e).width),'2px');
   assert.equal(await playhead.evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(0, 122, 255)');
   assert.equal(await page.locator('.subtrack-row:not(.selected) .track-playhead:not(.track-seek-preview)').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(142, 142, 147)');
   await page.mouse.move(5,5);await page.locator('#control-tooltip').waitFor({state:'hidden'});
   await label.locator('.filename').evaluate(el=>{el.style.maxWidth='54px';});
   await page.waitForFunction(slot=>document.querySelector(`[data-track-drag=${slot}] .subtrack-name .filename`)?.hasAttribute('data-display'),slot);
   await label.hover();await page.locator('#control-tooltip').waitFor({state:'visible'});
   assert.equal(await page.locator('#control-tooltip').textContent(),trackName,'a truncated filename exposes the complete source path');
   await label.locator('.filename').evaluate(el=>{el.style.maxWidth='';});
 }
 // Resize the shared header/row column without rebuilding tracks or stealing timeline space.
 const splitter=page.locator('#track-label-resize');
 const columnWidth=()=>page.locator('.subtrack-name-heading').evaluate(e=>e.getBoundingClientRect().width);
 const originalWidth=await columnWidth(), splitBox=await splitter.boundingBox();
 await page.mouse.move(splitBox.x+splitBox.width/2,splitBox.y+splitBox.height/2);await page.mouse.down();
 await page.mouse.move(splitBox.x+splitBox.width/2+100,splitBox.y+splitBox.height/2);await page.mouse.up();
 assert.ok(Math.abs(await columnWidth()-originalWidth-100)<1,'header splitter adjusts filename width');
 const aligned=await page.evaluate(()=>{const ruler=document.querySelector('#subtrack-ruler').getBoundingClientRect();return [...document.querySelectorAll('.track-lane')].every(e=>Math.abs(e.getBoundingClientRect().left-ruler.left)<1 && Math.abs(e.getBoundingClientRect().width-ruler.width)<1);});
 assert.equal(aligned,true,'ruler and all tracks retain the same time geometry');
 assert.equal(await page.evaluate(()=>window.dockNodes.every(n=>n.isConnected)),true,'resizing preserves track nodes');
 await splitter.focus();await page.keyboard.press('Home');assert.equal(await columnWidth(),96);
 await page.keyboard.press('End');assert.ok((await page.locator('.track-lane').first().boundingBox()).width>=159,'splitter leaves timeline space');
 await splitter.dblclick();assert.equal(await columnWidth(),originalWidth);
 const cancelBox=await splitter.boundingBox();
 await page.mouse.move(cancelBox.x+cancelBox.width/2,cancelBox.y+cancelBox.height/2);await page.mouse.down();
 await page.mouse.move(cancelBox.x+cancelBox.width/2+80,cancelBox.y+cancelBox.height/2);await page.keyboard.press('Escape');await page.mouse.up();
 assert.equal(await columnWidth(),originalWidth,'Escape restores column width');
 for(const width of [720,1280]){
   await page.setViewportSize({width,height:800});await settle();
   await assertDurationAlignment();
 }
 await page.emulateMedia({contrast:'more'});await settle();await assertDurationAlignment();
 await page.emulateMedia({contrast:'no-preference'});await settle();
 // Both current and preview lines clamp at each track's own boundaries, including offsets.
 const setOffset=offsetUs=>page.evaluate(offsetUs=>window.voidPlayer.tools.find(t=>t.name==='set_review_track_offset').execute({slot:'B',offsetUs}),offsetUs);
 const laneB=page.locator('.subtrack-row[data-track-drag=B] .track-lane');
 for(const offsetUs of [0,1000000,-500000]){
   await setOffset(offsetUs);await seek(0);await settle();
   const start=await page.locator('#subtrack-playhead-B').evaluate(e=>parseFloat(e.style.left));
   assert.ok(Math.abs(start-Math.max(0,offsetUs)/Math.max(...durations)*100)<.001,'current line clamps to the first visible frame for delayed tracks');
   const lane=await laneB.boundingBox(),before=await page.evaluate(()=>window.voidPlayer.getState().positionUs);
   await page.mouse.move(lane.x+lane.width*.8,lane.y+lane.height/2);
   const geometry=await laneB.evaluate(e=>{const box=e.getBoundingClientRect(),bar=e.querySelector('.track-duration').getBoundingClientRect(),hover=e.querySelector('.track-seek-preview').getBoundingClientRect();return {end:bar.right,x:hover.x+hover.width/2,hidden:e.querySelector('.track-seek-preview').hidden};});
   assert.equal(geometry.hidden,false);assert.ok(Math.abs(geometry.x-geometry.end)<1,'hover line stops exactly at the short track EOF');
   assert.equal(await page.evaluate(()=>window.voidPlayer.getState().positionUs),before,'hover never seeks the decoder');
   const expected=await page.locator('.subtrack-row[data-track-drag=A] .track-seek-preview').evaluate(e=>parseFloat(e.style.left)/100);
   await page.mouse.click(lane.x+lane.width*.8,lane.y+lane.height/2);await page.waitForFunction(()=>!window.voidPlayer.getState().busy);
   const state=await page.evaluate(()=>window.voidPlayer.getState());
   assert.ok(Math.abs(state.positionUs/Math.max(...durations)-expected)<.001,'clicking beyond short EOF seeks the common preview time');
   assert.ok(state.tracks.find(t=>t.slot==='B').frame.ptsUs>1900000,'short track keeps its last frame after the common seek');
   const actual=await laneB.evaluate(e=>{const bar=e.querySelector('.track-duration').getBoundingClientRect(),cursor=e.querySelector('.track-playhead:not(.track-seek-preview)').getBoundingClientRect();return {end:bar.right,x:cursor.x+cursor.width/2};});
   assert.ok(Math.abs(actual.x-actual.end)<1,'actual playhead stops at the duration bar EOF, even with offsets');
   if(process.env.TIMELINE_SCREENSHOT && offsetUs===0)await page.locator('.subtracks-panel').screenshot({path:artifact(`voidplayer-subtrack-eof-${name}.png`)});
   await page.mouse.move(5,5);assert.equal(await laneB.locator('.track-seek-preview').isVisible(),false);
 }
 await setOffset(0);
 // Cross the short track's EOF while the long track and the presentation clock keep going.
 await seek(1850000);await timeline.focus();await page.keyboard.press('Space');
 await page.waitForFunction(()=>window.voidPlayer.getState().playing);
 const observation=await page.evaluate(observeTimelineProgress,{max,afterEndUs:2100000});
 const motion=observation.samples;

 await writeFile(artifact(`timeline-${name}.json`),JSON.stringify(observation,null,2)+'\n');
 console.log(`Timeline throughput (informational): ${observation.distinctPositions} positions over ${Math.round(observation.elapsedMs)} ms, ${observation.sampleCount} animation-frame observations`);
 await page.keyboard.press('Space');
 assert.ok(motion.every(s=>s.playing && s.value===s.position && Math.abs(s.ratio-s.position/max)<.000001),'focused timeline follows actual presentation PTS every animation frame');
 const afterEnd=motion.filter(s=>s.position>2100000);assert.ok(afterEnd.length>2);
 assert.equal(new Set(afterEnd.map(s=>s.short)).size,1,'short source holds its last frame');
 assert.ok(new Set(afterEnd.map(s=>s.long)).size>1,'long source continues playing');
 const paused=Number(await timeline.inputValue());await page.waitForTimeout(100);assert.equal(Number(await timeline.inputValue()),paused);
 await seek(max);const end=await page.evaluate(()=>window.voidPlayer.getState());
 assert.equal(end.positionUs,max);assert.equal(end.tracks.find(t=>t.slot==='B').frame.ptsUs,afterEnd[0].short);
 await seek(max-150000);await page.locator('#play').click();
 await page.waitForFunction(()=>!window.voidPlayer.getState().playing && !window.voidPlayer.getState().busy && window.voidPlayer.getState().positionUs===window.voidPlayer.getState().durationUs-1);
 await page.evaluate(()=>window.voidPlayer.setViewport({zoom:500}));await settle();assert.equal(await page.evaluate(()=>window.voidPlayer.getViewport().zoom),500);
 const surfaces=await page.locator('.frame-presentation').evaluateAll(nodes=>nodes.filter(e=>!e.hidden).map(e=>({width:e.width,height:e.height,rect:e.getBoundingClientRect().toJSON()})));
 assert.ok(surfaces.length>0);for(const surface of surfaces){assert.ok(surface.width<=Math.ceil(surface.rect.width*2)+1);assert.ok(surface.height<=Math.ceil(surface.rect.height*2)+1);}
 if(process.env.TIMELINE_SCREENSHOT)await page.screenshot({path:artifact('voidplayer-timeline.png')});
 assert.deepEqual(errors,[]);console.log(`PASS ${name}: resizable filename column, compact annotation panel, per-track EOF/offset current and hover clamps, longest-track end and last-frame hold, presentation-cadence progress, stable annotation button, empty compact rail, full-width seek/hover, stable dock selection and color, bounded 500x surface`);

});
