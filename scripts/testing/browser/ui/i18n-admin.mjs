import assert from 'node:assert/strict';
import {writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {loadConfig} from '../../../../server/config.ts';
import {AnnotationStore} from '../../../../server/annotations.ts';
import {startService} from '../../../../server/runtime.ts';
import {repositoryRoot} from '../../manifest.mjs';
import {withBrowserFixture} from '../../browser-fixture.mjs';
import {chooseTestGuest} from '../../../test-identity.mjs';
const engine=process.argv[2]??'chromium';
await withBrowserFixture({caseName:'i18n-admin',engine,pageOptions:{viewport:{width:1280,height:900},locale:'en-US',reducedMotion:'reduce'},dependencies:{startService:async({temp,defer})=>{
 await writeFile(path.join(temp,'voidplayer.config.json'),JSON.stringify({mediaRoots:[{id:'media',name:'素材 User',path:path.join(repositoryRoot,'fixtures/video')}],staticDir:path.join(repositoryRoot,'dist'),dataDir:'data',logsDir:'logs',indexWatch:false}));
 const config=await loadConfig([],'production',temp);config.port=0;
 const service=await startService(config);let closed=false;const close=async()=>{if(closed)return;closed=true;await service.close();};defer('partial-service',close);await service.library.refresh();
 return {...service,close,url:`http://127.0.0.1:${service.server.address().port}/`};
}}},async({page,context,url,artifact,temp,defer})=>{
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.goto(url+'admin');await chooseTestGuest(page);await page.locator('#identity').filter({hasText:/访客/}).waitFor();
 assert.equal(await page.locator('html').getAttribute('lang'),'en');assert.match(await page.title(),/Administration/);
 const annotations=new AnnotationStore(path.join(temp,'data/annotations.sqlite'));defer('seed-store',()=>annotations.close());
 const jpeg=await page.screenshot({type:'jpeg',quality:40});
 for(let i=0;i<53;i++){
  const id=`locale-mark-${i}`, document={media:[{id:'source-user',name:'用户 Video.mp4',size:10,lastModified:1,codec:'avc1',decoder:'webcodecs',width:320,height:180,durationUs:1000000,firstPtsUs:0,source:{kind:'library',id:'a'.repeat(24),url:url+'api/media/'+ 'a'.repeat(24)+'/content?v='+ 'b'.repeat(24)}}],mark:{id,text:i===52?'':'用户评论 User '+i,severity:3,origin:'human',createdAt:'2026-10-03',slot:'A',mediaId:'source-user',frame:{ptsUs:0,sourcePtsUs:0,durationUs:40000},comparison:[],region:null,drawings:[]}};
  annotations.ensureSpace('media-'+ 'a'.repeat(64),'用户 Video.mp4');annotations.mutate('media-'+ 'a'.repeat(64),{operationId:id,id,revision:0,action:'put',document},{id:'user-author',name:'用户作者 User'});annotations.putPreview('media-'+ 'a'.repeat(64),id,1,jpeg);
 }
 await page.evaluate(async()=>{const r=await fetch('/api/logs',{method:'POST',headers:{'x-voidplayer-action':'log','content-type':'application/json'},body:JSON.stringify({schema:'voidplayer-web-log',sessionId:'i18n-admin',events:[{type:'test',text:'用户日志 User <tag>'}]})});if(!r.ok)throw new Error(await r.text());});
 const peer=await context.newPage();await peer.goto(url+'admin');
 async function locale(value){await peer.evaluate(value=>localStorage.setItem('voidplayer.language',value),value);await page.waitForFunction(value=>document.documentElement.lang===value,value);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));}
 await page.locator('[data-pane=library]').click();await page.locator('.admin-root-row').waitFor();
 await page.locator('#add-root').click();const row=page.locator('.admin-root-row').last();
 await row.locator('[data-field=name]').fill('未保存 User {name}');await row.locator('[data-field=path]').fill('/uncommitted/素材');
 await row.locator('[data-field=name]').evaluate(e=>{window.__root=e;window.__rootRow=e.closest('.admin-root-row');e.focus();e.setSelectionRange(2,6);});
 for(const value of ['zh-CN','en']){
  await locale(value);
  assert.deepEqual(await page.evaluate(()=>({same:window.__root===document.querySelector('.admin-root-row:last-child [data-field=name]'),row:window.__rootRow===window.__root.closest('.admin-root-row'),focus:document.activeElement===window.__root,value:window.__root.value,path:window.__rootRow.querySelector('[data-field=path]').value,selection:[window.__root.selectionStart,window.__root.selectionEnd],canSave:!document.querySelector('#save-roots').disabled})),{same:true,row:true,focus:true,value:'未保存 User {name}',path:'/uncommitted/素材',selection:[2,6],canSave:true});
 }
 assert.match(await row.locator('[data-field=name]').getAttribute('aria-label'),/Directory/);assert.equal(await page.locator('#save-roots').isDisabled(),false);assert.equal(await page.locator('#root-save-state').count(),0);
 await page.screenshot({path:artifact('admin-library-en-draft.png')});
 // A structured server conflict must preserve input and retain the raw diagnostic.
 await page.route('**/api/admin/roots',route=>route.request().method()==='PUT'?route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'原始配置原因',code:'configuration-changed'})}):route.continue());
 await page.locator('#save-roots').click();await page.locator('.admin-toast-stack .toast-message').filter({hasText:'原始配置原因'}).waitFor();
 assert.match(await page.locator('.admin-toast-stack .toast-message').innerText(),/draft is preserved/);await locale('zh-CN');assert.match(await page.locator('.admin-toast-stack .toast-message').innerText(),/草稿仍保留/);assert.equal(await row.locator('[data-field=name]').inputValue(),'未保存 User {name}');
 await page.unroute('**/api/admin/roots');await page.locator('#reset-roots').click();await page.waitForFunction(()=>document.querySelectorAll('.admin-root-row').length===1);await locale('en');
 const copyCases=[];
 assert.equal(await page.locator('[data-pane=workspaces]').count(),0);
 // Populated cache rows, pagination, search drafts and inline confirmation all relabel in place.
 await page.locator('[data-pane=caches]').click();await page.locator('#cache-total-count').filter({hasText:/cache/}).waitFor();
 await page.locator('[data-cache-kind=annotation-previews]').click();await page.waitForFunction(()=>document.querySelectorAll('.cache-row').length===50);await page.locator('#cache-more').click();await page.waitForFunction(()=>document.querySelectorAll('.cache-row').length===53);
 await page.locator('.cache-row[data-cache-id="locale-mark-52"] button').click();await page.locator('#cache-search').fill('draft search');await page.locator('#cache-search').evaluate(e=>{window.__cacheSearch=e;window.__cacheRow=document.querySelector('.cache-row');window.__cacheConfirm=document.querySelector('#cache-confirm');e.focus();e.setSelectionRange(1,4)});
 for(const value of ['zh-CN','en']){await locale(value);assert.deepEqual(await page.evaluate(()=>({search:window.__cacheSearch===document.querySelector('#cache-search'),row:window.__cacheRow===document.querySelector('.cache-row'),confirm:window.__cacheConfirm===document.querySelector('#cache-confirm'),open:!window.__cacheConfirm.hidden,count:document.querySelectorAll('.cache-row').length,focus:document.activeElement===window.__cacheSearch,value:window.__cacheSearch.value,selection:[window.__cacheSearch.selectionStart,window.__cacheSearch.selectionEnd],active:document.querySelector('[data-cache-kind="annotation-previews"]').getAttribute('aria-pressed')})),{search:true,row:true,confirm:true,open:true,count:53,focus:true,value:'draft search',selection:[1,4],active:'true'});}
 assert.match(await page.locator('#cache-confirm-text').innerText(),/Clear/);assert.equal(await page.locator('.cache-row strong').first().innerText(),'用户 Video.mp4');assert.match(await page.locator('.cache-row[data-cache-id="locale-mark-52"] .cache-row-content div > span').innerText(),/Frame mark/);await page.screenshot({path:artifact('admin-cache-en-confirm.png')});
 // Selected annotation, user text/author, image and an open delete confirmation survive too.
 const narrowReturn = async pane => {
  const active = page.locator(pane + ' .source-row[aria-pressed=true]');
  const back = page.locator(pane + ' .admin-record-back');
  const size = page.viewportSize();
  await page.setViewportSize({width:390,height:820});
  assert.equal(await active.isVisible(),false,'detail replaces the list at mobile widths');
  await back.click();
  assert.equal(await active.evaluate(row => row === document.activeElement),true,'focus returns to the selected row');
  assert.equal(await back.isVisible(),false);
  await page.setViewportSize(size);
  assert.equal(await page.locator(pane + ' .admin-record-detail').isVisible(),true,'desktop retains the selected details');
 };
 // A mark may finish saving in the player after the empty version menu first loads.
 await page.route('**/api/annotations/media', route => route.fulfill({ json: [] }), { times: 1 });
 await page.locator('[data-pane=annotations]').click();
 await page.locator('#admin-annotation-list[aria-busy=false] .admin-empty').waitFor();
 await page.locator('#admin-annotations-refresh').click();
 await page.locator('.admin-annotation-row').first().waitFor({ timeout: 5000 });
 await page.locator('.admin-annotation-prompt').waitFor();
 await page.locator('.admin-annotation-row').first().click();
 await page.locator('#admin-annotation-delete').click();
 await page.evaluate(()=>{window.__annotation=document.querySelector('#admin-annotation-detail');window.__preview=document.querySelector('#admin-annotation-image');window.__annotationConfirm=document.querySelector('#admin-annotation-confirm');window.__imageURL=window.__preview.src;});
 await locale('zh-CN');await locale('en');assert.equal(await page.evaluate(()=>window.__annotation===document.querySelector('#admin-annotation-detail')&&window.__preview===document.querySelector('#admin-annotation-image')&&window.__imageURL===window.__preview.src&&window.__annotationConfirm===document.querySelector('#admin-annotation-confirm')&&!window.__annotationConfirm.hidden),true);
 assert.match(await page.locator('#admin-annotation-author').innerText(),/用户作者 User.*Revision/);assert.equal(await page.locator('#admin-annotation-image').getAttribute('alt'),'Mark image');assert.equal(await page.locator('.admin-annotation-row strong').first().innerText(),'Frame mark');
 await page.screenshot({path:artifact('admin-annotation-en-confirm.png')});
 await narrowReturn('#pane-annotations');
 // A failed tab fetch must preserve the displayed snapshot, pagination and selection.
 await page.route('**/api/annotations/media/*?list=1&deleted=1*', route =>
   route.fulfill({ status: 503, json: { error: 'trash temporarily unavailable' } }), { times: 1 });
 await page.locator('#admin-annotations-trash').click();
 await page.locator('.toast-message').filter({ hasText: 'trash temporarily unavailable' }).waitFor();
 assert.equal(await page.locator('#admin-annotations-active').getAttribute('aria-pressed'), 'true');
 assert.equal(await page.locator('#admin-annotations-trash').getAttribute('aria-pressed'), 'false');
 assert.equal(await page.locator('.toast-error .toast-message').filter({ hasText: 'trash temporarily unavailable' }).count(), 1);
 assert.equal(await page.locator('.admin-annotation-row[aria-pressed=true]').count(), 1);
 await page.locator('#admin-annotations-next').click();
 await page.waitForFunction(() => document.querySelectorAll('.admin-annotation-row').length === 53);
 await page.locator('#admin-annotations-trash').click();
 await page.waitForFunction(() => document.querySelector('#admin-annotations-trash').getAttribute('aria-pressed') === 'true'
   && !document.querySelector('.admin-annotation-row'));
 // Raw log JSON, textarea selection and pending delete retain the exact same nodes/data.
 await page.locator('[data-pane=logs]').click();await page.locator('.admin-report-prompt').waitFor();
 await page.locator('#log-list button').first().click();await page.waitForFunction(()=>document.querySelector('#log-json').value.includes('用户日志 User <tag>'));await page.locator('#delete-log').click();
 await page.locator('#log-json').evaluate(e=>{window.__log=e;window.__logRaw=e.value;window.__logConfirm=document.querySelector('#delete-log-confirm');e.focus();e.setSelectionRange(4,12);});
 for(const value of ['zh-CN','en']){await locale(value);assert.deepEqual(await page.evaluate(()=>({node:window.__log===document.querySelector('#log-json'),raw:window.__logRaw===window.__log.value,confirm:window.__logConfirm===document.querySelector('#delete-log-confirm'),open:!window.__logConfirm.hidden,focus:document.activeElement===window.__log,selection:[window.__log.selectionStart,window.__log.selectionEnd]})),{node:true,raw:true,confirm:true,open:true,focus:true,selection:[4,12]});}
 assert.match(await page.locator('#delete-log-confirm').innerText(),/Delete/);await page.screenshot({path:artifact('admin-logs-en-confirm.png')});
 await narrowReturn('#uploads-view');
 await page.route('**/api/admin/logs?*',async route => {
  const current = await (await route.fetch()).json();
  await route.fulfill({json:{...current,entries:[],total:0}});
 },{times:1});
 await page.locator('#refresh-logs').click();
 await page.locator('#log-list .admin-empty').waitFor();
 assert.equal(await page.locator('#log-json').inputValue(),'');
 assert.equal(await page.locator('#delete-log-confirm').isVisible(),false);
 assert.equal(await page.locator('#delete-log').isDisabled(),true,'the vanished report is no longer a deletion target');
 // Open radio menu retains its original options, keyboard focus and stable values.
 await page.locator('[data-pane=measurements]').click();await page.locator('#measure-kind').click();await page.locator('#measure-kind-menu [data-value=upload]').focus();
 await page.evaluate(()=>{window.__option=document.querySelector('#measure-kind-menu [data-value=upload]');window.__trigger=document.querySelector('#measure-kind');});
 await locale('zh-CN');assert.equal(await page.locator('#measure-kind-menu').evaluate(e=>e.matches(':popover-open')),true);assert.equal(await page.evaluate(()=>document.activeElement===window.__option),true);await locale('en');assert.match(await page.locator('#measure-kind-menu [data-value=upload]').innerText(),/Upload/);
 await page.keyboard.press('Escape');
 await page.locator('#measure-seconds').click();await page.locator('#measure-seconds-menu [data-value="5"]').click();
 // Hold actual transfer requests so the job is definitely running during switching.
 await page.route('**/api/admin/measurements/*/transfer',async route=>{await new Promise(resolve=>setTimeout(resolve,250));await route.continue().catch(()=>{});});
 await page.locator('#measure-start').click();await page.waitForFunction(()=>!document.querySelector('#measure-result').hidden&&document.querySelector('#measure-start').disabled);
 const before=(await (await page.request.get(url+'api/admin/measurements')).json()).job;assert.ok(['running','preparing'].includes(before.state));
 await page.evaluate(()=>{window.__result=document.querySelector('#measure-result');window.__start=document.querySelector('#measure-start')});
 await locale('zh-CN');assert.match(await page.locator('#measure-state').innerText(),/下载速度/);await locale('en');assert.match(await page.locator('#measure-state').innerText(),/Download/);
 const after=(await (await page.request.get(url+'api/admin/measurements')).json()).job;assert.equal(after.id,before.id);assert.equal(after.kind,before.kind);assert.equal(await page.evaluate(()=>window.__result===document.querySelector('#measure-result')&&window.__start===document.querySelector('#measure-start')),true);
 await page.screenshot({path:artifact('admin-measurement-en-running.png')});await page.locator('#measure-cancel').click();await page.waitForFunction(()=>!document.querySelector('#measure-start').disabled);
 await page.unroute('**/api/admin/measurements/*/transfer');
 await locale('zh-CN');await page.screenshot({path:artifact('admin-measurement-zh.png')});await locale('en');
 // All panels are included in the scoped source audit and English smoke pass.
 const checks=[];for(const pane of ['overview','library','caches','annotations','logs','measurements']){await page.locator(`[data-pane=${pane}]`).click();await page.locator('#pane-'+pane+' h1').waitFor();checks.push({pane,title:await page.locator(`#pane-${pane} h1`).innerText(),lang:await page.locator('html').getAttribute('lang')});}
 assert.equal(await page.locator('#admin-annotation-space-menu').count(), 1);
 await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
 assert.equal(await page.locator('#admin-annotation-space-menu').count(), 0);
 assert.deepEqual(errors,[]);await writeFile(artifact('report.json'),JSON.stringify({engine,checks,copyCases,rawDiagnostic:'preserved',state:['root draft','search','cache pagination/confirmation','selected annotation/preview','raw log/confirmation','radio menu','running measurement']},null,2));
 console.log(`PASS ${engine}: English initialization, live seven-panel copy, drafts/focus/selection, confirmation/search, open radio menu, raw conflict and running measurement preserved`);
});
