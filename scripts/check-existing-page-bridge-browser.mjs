import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {chromium} from './testing/browser-engines.mjs';
import {startService} from '../server/runtime.ts';
import {loadConfig} from '../server/config.ts';
import {startMcpClient} from './testing/mcp-client.mjs';

const output=path.resolve('.run/existing-page-bridge');await mkdir(output,{recursive:true});
const temp=await mkdtemp(path.join(os.tmpdir(),'vp-existing-browser-'));
const checks=[],errors=[],requests=[],retireResponses=[];let browser,client,service,phase='setup';
const check=(label,value=true)=>{assert.ok(value,label);checks.push(label);console.error('PASS '+label);};
async function eventually(fn){const end=Date.now()+12000;for(;;){const value=await fn();if(value)return value;if(Date.now()>end)throw Error('Timeout: '+phase);await new Promise(r=>setTimeout(r,40));}}
async function openMcpSettings(page){
  if(!await page.locator('#settings').isVisible())await page.locator('#settings-open').click();
  await page.locator('#settings-tab-experimental').click();
}
async function closeSettings(page){
  await page.locator('#settings-close').click();
  await page.locator('#settings').waitFor({state:'hidden'});
}

try{
  const fileA=path.join(temp,'Public-generated-A.mp4'),fileB=path.join(temp,'Public-generated-B.mp4');
  for(const [file,source]of [[fileA,'testsrc2'],[fileB,'smptebars']])execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',source+'=size=160x96:rate=10','-t','4','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-g','10','-bf','2','-movflags','+faststart',file]);
  const config=await loadConfig([],'production',temp,{staticDir:path.resolve('dist'),dataDir:path.join(temp,'data'),allowEmptyRoots:true});config.port=0;config.mediaRoots=[temp];config.logsDir=null;config.indexWatch=false;
  service=await startService(config,false);const origin='http://127.0.0.1:'+service.server.address().port;
  service.server.prependListener('request',(request,response)=>{if(request.url==='/api/page-bridge/retire')response.once('finish',()=>retireResponses.push(response.statusCode));});
  browser=await chromium.launch({headless:true,...(process.env.MCP_BROWSER_EXECUTABLE?{executablePath:process.env.MCP_BROWSER_EXECUTABLE}:{})});
  const context=await browser.newContext({viewport:{width:1280,height:900},locale:'en-US'});context.setDefaultTimeout(10000);
  context.on('page',p=>{p.on('pageerror',e=>errors.push(e.message));p.on('request',r=>requests.push({method:r.method(),path:new URL(r.url()).pathname}));});
  const a=await context.newPage(),b=await context.newPage();
  for(const [page,file]of [[a,fileA],[b,fileB]]){await page.goto(origin);if(page===a){await page.locator('#identity-welcome').waitFor({state:'visible'});await page.locator('#identity-welcome button[type=submit]').click();await page.locator('#identity-welcome').waitFor({state:'hidden'});}await page.locator('#app:not([data-initializing])').waitFor();await page.locator('#file-A').setInputFiles(file);await page.locator('#image-A').waitFor({state:'visible'});await page.waitForFunction(()=>document.querySelector('#pts-A')?.textContent!=='—');}
  await a.evaluate(()=>{if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});await a.keyboard.press('n');await a.locator('[data-drawing-tool=rect]').click();
  const stage=await a.locator('#drawing-A').boundingBox();await a.mouse.move(stage.x+stage.width*.2,stage.y+stage.height*.2);await a.mouse.down();await a.mouse.move(stage.x+stage.width*.4,stage.y+stage.height*.4,{steps:5});await a.mouse.up();await a.locator('#mark-close').click();await a.locator('#annotations-A rect.annotation-object').waitFor({state:'visible'});
  check('existing ROI drawn through GUI before CLI exists');
  await a.evaluate(origin=>{const frame=document.createElement('iframe');frame.id='bridge-framing-test';frame.src=origin;document.body.append(frame);},origin);
  await a.frameLocator('#bridge-framing-test').locator('#app:not([data-initializing])').waitFor();
  check('embedded ordinary page has no bridge authorization UI',await a.frameLocator('#bridge-framing-test').locator('#page-bridge-settings[hidden]').count()===1);await a.locator('#bridge-framing-test').evaluate(e=>e.remove());
  const beforeA=await a.locator('#name-A').textContent(),beforeB=await b.locator('#name-A').textContent();
  check('two ordinary pages loaded File before independent CLI exists');
  check('ordinary HTML has no launcher bootstrap',!(await (await fetch(origin)).text()).includes('name="voidplayer-page-bridge"'));
  const unpaired=await context.newPage();await unpaired.goto(origin);await unpaired.waitForFunction(()=>!!window.voidPlayer?.tools);await unpaired.close();
  await new Promise(resolve=>setTimeout(resolve,100));
  check('closing an unpaired ordinary page sends no retirement request',retireResponses.length===0);
  async function start(){client=await startMcpClient({existingOrigin:origin});await client.initialize();await client.call('get_bridge_status');return client;}
  async function pair(page,code=client.pairingCode){await openMcpSettings(page);if(await page.locator('#page-bridge-start').isVisible())await page.locator('#page-bridge-start').click();await page.locator('#page-bridge-code').fill(code);await page.locator('#page-bridge-pair').click();}
  async function connect(page,scopes=['read']){for(const scope of ['read','view','annotate'])await page.locator('#page-bridge-'+scope).setChecked(scopes.includes(scope));await page.locator('#page-bridge-connect').click();return eventually(async()=>{const s=await client.call('get_bridge_status');return s.connected?s:false;});}
  phase='unauthorized';await start();
  check('unauthorized status has no workspace or tracks',!(await client.call('get_bridge_status')).workspace);
  check('unauthorized read denied',(await client.call('get_review_session',{epoch:'none',input:{}})).code==='host-unavailable');
  await openMcpSettings(a);
  check('idle UI offers pairing without showing codes, setup instructions or permissions',
    await a.locator('#page-bridge-start').isVisible() && await a.locator('#page-bridge-guide').isHidden() && await a.locator('#page-bridge-code').isHidden() && await a.locator('#page-bridge-target').isHidden() &&
    await a.locator('#page-bridge-permissions').isHidden() && await a.locator('#page-bridge-actions').isHidden());
  await a.locator('#page-bridge-start').click();
  check('pairing focuses the input and keeps technical help out of the way', await a.locator('#page-bridge-code').evaluate(el=>el===document.activeElement) && await a.locator('#page-bridge-command').isHidden());
  await a.locator('#page-bridge-code').fill('synthetic-private-input');
  await a.locator('#page-bridge-help').click();
  const safeChange = await a.evaluate(async () => {
    const events = (await window.voidPlayer.exportLog()).events;
    const change = events.find(e => e.data?.control === 'page-bridge-code' && e.data.event === 'change');
    return !!change && !JSON.stringify(events).includes('synthetic-private-input');
  });
  check('diagnostics record the change without the pairing code', safeChange);
  check('setup command is visible on request',await a.locator('#page-bridge-command').isVisible());
  await a.locator('#page-bridge-cancel').click();
  check('cancelling returns to the idle card',await a.locator('#page-bridge-start').isVisible() && await a.locator('#page-bridge-code').isHidden());
  check('pairing guide uses this running service', (await a.locator('#page-bridge-command').textContent()).endsWith('--existing-origin '+origin));
  await pair(a,'0'.repeat(32));await a.locator('#page-bridge-status').getByText('Pairing unavailable',{exact:false}).waitFor();check('wrong pairing rejected');await closeSettings(a);
  await pair(a);await eventually(()=>a.locator('#page-bridge-read').isEnabled());
  await eventually(async()=>(await a.locator('#page-bridge-client').textContent())!=='—');
  check('paired UI reveals target and permissions while keeping connection explicit',
    await a.locator('#page-bridge-pairing').isHidden() && await a.locator('#page-bridge-target').isVisible() &&
    await a.locator('#page-bridge-permissions').isVisible() && await a.locator('#page-bridge-connect').isDisabled());
  check('pairing alone does not authorize',(await client.call('get_bridge_status')).connected===false);
  for(const scope of ['read','view','annotate'])check(scope+' defaults unchecked',!await a.locator('#page-bridge-'+scope).isChecked());
  check('consent names exact existing page', (await a.locator('#page-bridge-status').textContent()).includes(origin));
  await pair(b);await b.locator('#page-bridge-status').getByText('Pairing unavailable',{exact:false}).waitFor();check('second page cannot consume code twice');await closeSettings(b);
  phase='readonly';let status=await connect(a),epoch=status.epoch;
  const call=(name,input={},operationId)=>client.call(name,{epoch,input,...(operationId?{operationId}:{})});
  check('accurate A selected',status.workspace.includes(beforeA));
  check('original File read via real stdio',(await call('get_review_session')).tracks[0].name===beforeA);
  const existingMarks=await call('get_review_marks');check('readonly real stdio reads original GUI ROI',existingMarks.entries.length===1&&existingMarks.entries[0].drawings[0].tool==='rect');
  check('readonly cannot seek',(await call('seek_review',{ptsUs:500000},'denied')).code==='scope-denied');
  check('readonly cannot annotate',(await call('add_review_mark',{slot:'A',text:'no'},'denied-mark')).code==='scope-denied');
  await a.locator('#page-bridge-revoke').click();await eventually(async()=>!(await client.call('get_bridge_status')).connected);
  phase='view-only';status=await connect(a,['view']);epoch=status.epoch;
  assert.deepEqual(await call('pause_review',{},'view-only-pause'),{completed:true});
  assert.deepEqual(await call('seek_review',{ptsUs:300000},'view-only-seek'),{completed:true});
  check('view-only pause and seek do not leak session or marks');check('view-only status does not leak source names',!(await client.call('get_bridge_status')).workspace.includes(beforeA));
  check('view-only read remains denied',(await call('get_review_session')).code==='scope-denied');
  await a.locator('#page-bridge-revoke').click();await eventually(async()=>!(await client.call('get_bridge_status')).connected);
  phase='annotate-only';status=await connect(a,['annotate']);epoch=status.epoch;
  const annotateOnly=await call('add_review_mark',{slot:'A',text:'Annotation-only consent'},'annotate-only');
  check('annotation-only returns only created ID and completion',typeof annotateOnly.id==='string'&&Object.keys(annotateOnly).sort().join(',')==='completed,id');
  check('annotation-only cannot read prior ROI',(await call('get_review_marks')).code==='scope-denied');
  await a.locator('#page-bridge-revoke').click();await eventually(async()=>!(await client.call('get_bridge_status')).connected);
  phase='view-annotate';status=await connect(a,['read','view','annotate']);epoch=status.epoch;await closeSettings(a);
  check('pause real independent stdio',(await call('pause_review',{},'pause')).completed);
  await call('seek_review',{ptsUs:500000},'seek');const state=await call('get_review_session');
  check('exact seek preserves loaded track',state.positionUs===500000&&state.tracks[0].name===beforeA);
  const input={slot:'A',text:'Existing page Agent ROI',severity:3,drawings:[{tool:'rect',points:[{x:.2,y:.2},{x:.6,y:.6}]}]};
  const mark=await call('add_review_mark',input,'roi');check('visible mark created',typeof mark.id==='string');
  await a.locator('#annotations-A rect.annotation-object').first().waitFor({state:'visible'});
  check('ROI read through same real client',(await call('get_review_marks')).entries.some(e=>e.id===mark.id));
  assert.deepEqual(await call('add_review_mark',input,'roi'),mark);check('stable receipt deduplicates write');
  check('other page File unchanged',await b.locator('#name-A').textContent()===beforeB);
  check('original A track preserved',await a.locator('#name-A').textContent()===beforeA);
  await a.screenshot({path:path.join(output,'existing-page-roi.png')});
  phase='unknown-write';let release,seen;const gate=new Promise(r=>release=r),entered=new Promise(r=>seen=r);let held=false;
  await a.route('**/api/page-bridge/reply',async route=>{if(held){await route.continue();return;}held=true;seen();await gate;await route.abort().catch(()=>{});});
  const pending=call('add_review_mark',{...input,text:'Unknown original write'},'unknown');await Promise.race([entered,new Promise((_,reject)=>setTimeout(()=>reject(Error('Write response gate deadline')),12000))]);
  await openMcpSettings(a);await a.locator('#page-bridge-revoke').click();
  const unknown=await pending;check('revoked dispatched write remains unknown',unknown.code==='outcome-unknown'&&unknown.automaticReplay===false);
  release();await a.unrouteAll({behavior:'wait'});status=await connect(a,['read','view','annotate']);epoch=status.epoch;
  check('unknown receipt retained',(await client.call('get_bridge_receipt',{operationId:'unknown'})).outcome==='unknown');
  check('late write not duplicated',(await call('get_review_marks')).entries.filter(e=>e.text==='Unknown original write').length===1);
  phase='identity';await closeSettings(a);await a.locator('#settings-open').click();await a.locator('#settings-tab-identity').click();await a.locator('#identity-name').fill('Public test new identity');await a.locator('#identity-save').click();await eventually(async()=>!(await client.call('get_bridge_status')).connected);check('identity switch revokes');await closeSettings(a);await openMcpSettings(a);
  status=await connect(a,['read','view']);epoch=status.epoch;await closeSettings(a);
  phase='source';await a.locator('#file-A').setInputFiles(fileB);await eventually(async()=>!(await client.call('get_bridge_status')).connected);check('source change revokes');
  await a.locator('#image-A').waitFor({state:'visible'});await openMcpSettings(a);status=await connect(a);epoch=status.epoch;
  phase='reload';await a.reload();await eventually(async()=>!(await client.call('get_bridge_status')).connected);check('reload revokes');
  check('old epoch unavailable',(await call('get_review_session')).code==='host-unavailable');
  await client.close();check('EOF preserves normal service',(await fetch(origin)).ok);await start();await pair(b);status=await connect(b);epoch=status.epoch;
  phase='EOF';check('live EOF clean exit',(await client.close()).code===0);await eventually(()=>b.locator('#page-bridge-settings[data-connected="false"]').isVisible());
  check('EOF preserves File and page',await b.locator('#name-A').textContent()===beforeB);check('EOF preserves original normal service',(await fetch(origin+'/api/agent')).ok);
  phase='fresh-client-same-loaded-page';await start();await b.locator('#page-bridge-reset').click();await b.locator('#page-bridge-code').fill(client.pairingCode);await b.locator('#page-bridge-pair').click();status=await connect(b);epoch=status.epoch;
  check('fresh client pairs same loaded page without reload or file reselection',(await call('get_review_session')).tracks[0].name===beforeB);
  phase = 'history-restore';
  const beforeRestore = retireResponses.length;
  // Inject the browser lifecycle events independently of the host BFCache
  // eligibility of a tab with active GPU and File resources.
  await b.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await eventually(() => retireResponses.length > beforeRestore);
  assert.deepEqual(retireResponses.slice(beforeRestore), [200]);
  await eventually(async () => !(await client.call('get_bridge_status')).connected);
  check('history restoration preserves the source and clears the grant and scopes',
    await b.locator('#name-A').textContent() === beforeB && await b.locator('#page-bridge-start').isVisible()
    && !await b.locator('#page-bridge-read').isChecked() && await b.locator('#page-bridge-connect').isDisabled());
  await client.close();
  await start();
  await pair(b);
  status = await connect(b);
  epoch = status.epoch;
  check('history restoration permits a new explicitly paired client', (await call('get_review_session')).tracks[0].name === beforeB);
  const retireCount=retireResponses.length;
  await b.close();await eventually(async()=>!(await client.call('get_bridge_status')).connected);check('closing selected existing page revokes');
  await eventually(()=>retireResponses.length>retireCount);
  assert.deepEqual(retireResponses.slice(retireCount), [200], 'pagehide and disposal share one successful document retirement');
  check('closing a paired page retires its document once');
  check('closing page preserves original service',(await fetch(origin+'/api/agent')).ok);
  check('no page exceptions',errors.length===0);check('File never uploaded',requests.filter(r=>r.method==='POST').every(r=>r.path.startsWith('/api/page-bridge/')||r.path==='/api/identity'));
  await writeFile(path.join(output,'evidence.json'),JSON.stringify({passed:true,browser:browser.version(),checks,errors,requests},null,2));console.log(JSON.stringify({passed:true,browser:browser.version(),checks:checks.length}));
}catch(error){await writeFile(path.join(output,'failure.json'),JSON.stringify({phase,error:String(error),stack:error.stack,checks,errors},null,2));throw error;}
finally{await client?.close();await browser?.close();await service?.close();await rm(temp,{recursive:true,force:true});}
