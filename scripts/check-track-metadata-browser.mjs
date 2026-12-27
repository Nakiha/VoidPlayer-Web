import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit } from './testing/browser-engines.mjs';
import { createMediaServer } from '../server/app.ts';
import { MediaLibraryIndex } from '../server/library.ts';
import { saveBrowserFailure, recordBrowserEvidence } from './browser-failure-evidence.mjs';
import { snapshotBuild } from './testing/build.mjs';
const root=path.resolve(import.meta.dirname,'..'), engine=process.argv[2]??'chromium';
const temporary=await mkdtemp(path.join(tmpdir(),'voidplayer-track-metadata-')), media=path.join(temporary,'media');await mkdir(media);
const artifacts=path.join(root,'.run/track-metadata',engine);await mkdir(artifacts,{recursive:true});
const fixtures=[
 {name:'audio.mp4',format:'MP4',presence:'present',codec:'AAC-LC',channels:1,rate:48000},
 {name:'silent.mp4',format:'MP4',presence:'absent'},
 {name:'reordered.mp4',format:'MP4',presence:'absent',bframes:2},
 {name:'surround.mp4',format:'MP4',presence:'present',codec:'AAC-LC',channels:6,rate:48000},
 {name:'unsupported.mkv',format:'Matroska',presence:'present',codec:'AC-3',channels:1,rate:48000},
 {name:'audio.flv',format:'FLV',presence:'present',codec:'AAC-LC',channels:1,rate:48000},
 {name:'audio.ts',format:'MPEG-TS',presence:'present',codec:'AAC-LC',channels:1,rate:48000},
 {name:'audio.webm',format:'WebM',presence:'present',codec:'Opus',channels:1,rate:48000},
];
let browser,library,server,activePage,evidence;const reports=[],timings=new Map();
try {
 for(const f of fixtures) execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30',
  ...(f.presence==='absent'?[]:['-f','lavfi','-i','sine=frequency=440:sample_rate=48000']),'-t','2',
  ...(f.name.endsWith('webm')?['-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','8','-c:a','libopus']:['-c:v','libx264','-preset','ultrafast','-g','30','-bf',String(f.bframes??0),'-c:a',f.name.startsWith('unsupported')?'ac3':'aac']),
  ...(f.channels===6?['-ac','6']:[]),'-y',path.join(media,f.name)]);
 for (const f of fixtures) {
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,time_base','-of','json',path.join(media,f.name)],{encoding:'utf8'}));
  f.clocks=probe.streams.filter(stream=>['video','audio'].includes(stream.codec_type)).map(stream=>stream.time_base+' s');
  f.bytes=(await stat(path.join(media,f.name))).size;
 }
 for (const f of fixtures.filter(f=>f.name.endsWith('.mp4'))) {
  const data=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_packets',
   '-show_entries','packet=pts_time,dts_time','-of','json',path.join(media,f.name)],{encoding:'utf8'}));
  timings.set(f.name,data.packets.map((p,index)=>({index,pts:Math.round(Number(p.pts_time)*1e6),dts:Math.round(Number(p.dts_time)*1e6)})));
 }
 library=new MediaLibraryIndex([media],{database:path.join(temporary,'library.sqlite'),watch:false});const listing=await library.list(true);
 let traffic=[];
 const staticDir=await snapshotBuild(path.join(root,'dist'),path.join(temporary,'static'));
 server=createMediaServer({roots:library.roots,library,staticDir,onLog(){}});
 server.on('request',(req,res)=>{if(/^\/api\/media\/[a-f0-9]+\/content(?:\?|$)/.test(req.url))res.on('finish',()=>traffic.push({range:req.headers.range,bytes:Number(res.getHeader('content-length'))}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`;
 browser=await (engine==='webkit'?webkit:chromium).launch({headless:true,...(engine==='chromium'?{args:['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']}: {})});
 const tool=(page,name,input={})=>page.evaluate(({name,input})=>window.voidPlayer.tools.find(t=>t.name===name).execute(input),{name,input});
 const checkFrameTiming=async(page,fixture)=>{
  const records=timings.get(fixture.name);if(!records)return;
  const state=await tool(page,'get_review_session'),frame=state.tracks[0].frame;
  const packet=records.find(p=>p.pts===frame.sourcePtsUs);assert.ok(packet,'displayed source PTS matches an independent packet');
  const seconds=value=>(value/1e6).toFixed(6).replace(/(\.\d{2,}?)0+$/,'$1')+' s';
  const expected={pts:`#${records.filter(p=>p.pts<frame.sourcePtsUs).length}`,dts:`#${packet.index}`,time:seconds(packet.dts),source:seconds(frame.sourcePtsUs)};
  await page.waitForFunction(expected=>document.getElementById('inspect-pts-index').textContent===expected.pts
   &&document.getElementById('inspect-dts-index').textContent===expected.dts
   &&document.getElementById('inspect-source-dts').textContent===expected.time
   &&document.getElementById('inspect-source-pts').textContent===expected.source,expected);
  for(const id of ['inspect-frame-duration','inspect-frame-delta'])
   assert.match(await page.locator(`#${id}`).textContent(),/^[+-]?\d+\.\d{2,3} ms$/,'milliseconds retain at least two decimal places');
  assert.equal((await tool(page,'get_review_session')).positionUs,state.positionUs,'inspecting packet timing never seeks');
 };
 for(const f of fixtures) for(const local of [false,true]) {
  const pair=[];
  // Warm the server-owned index before either measured run. A cold background
  // FLV index and its later cache hit are different video read plans.
  if (!local) {
    const warm=await browser.newPage();await warm.addInitScript(()=>localStorage.setItem('voidplayer.color-mode','browser'));
    await warm.goto(url);await warm.waitForFunction(()=>window.voidPlayer);
    await tool(warm,'load_library_item',{slot:'A',id:listing.entries.find(e=>e.name===f.name).id});
    await tool(warm,'seek_review',{ptsUs:1900000});
    await warm.waitForFunction(()=>window.voidPlayer.getState().tracks[0].indexState!=='building');await warm.close();
  }
  for(const open of [false,true]) {
   const context=await browser.newContext({viewport:{width:900,height:760},deviceScaleFactor:1,locale:'zh-CN',reducedMotion:'reduce'});const page=await context.newPage();activePage=page;evidence=recordBrowserEvidence(page);const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await page.addInitScript(()=>{
    localStorage.setItem('voidplayer.color-mode','browser');localStorage.setItem('voidplayer.language','zh-CN');
    window.metadataEvidence={contexts:0,decoders:0,workers:0,workerUrls:[],blobReads:[]};
    for(const [key,counter] of [['AudioContext','contexts'],['AudioDecoder','decoders']])if(window[key]){const Native=window[key];window[key]=class extends Native{constructor(...args){super(...args);window.metadataEvidence[counter]++;}};}
    const NativeWorker=Worker;window.Worker=class extends NativeWorker{constructor(...args){super(...args);window.metadataEvidence.workers++;window.metadataEvidence.workerUrls.push(String(args[0]));this.addEventListener('message',e=>{if(e.data.type==='metadata-test-read')window.metadataEvidence.blobReads.push(e.data.read);});}};
    window.metadataRankGate={hold:false,pending:[]};
    window.metadataHeaderGate = {
      hold: false, pending: [],
      async release() {
        this.hold = false;
        await Promise.all(this.pending.splice(0).map(send => send()));
        await new Promise(requestAnimationFrame);
      },
    };
    const postMessage=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(message,...args){
     const send=()=>postMessage.call(this,message,...args);
     if(message.type==='analysis-rank'&&window.metadataRankGate.hold)window.metadataRankGate.pending.push(send);
     else if (message.type === 'peek-audio' && window.metadataHeaderGate.hold) {
       window.metadataHeaderGate.pending.push(() => new Promise(resolve => {
         const reply = event => {
           if (event.data.type !== 'cached-bytes' || event.data.id !== message.id) return;
           this.removeEventListener('message', reply);
           resolve();
         };
         this.addEventListener('message', reply);
         send();
       }));
     } else send();
    };
   });
   await page.context().route(/\/assets\/(?:ffmpeg|packet)-worker-[^/]+\.js$/,async route=>{
    const response=await route.fetch();const prefix=`const spans=new WeakMap();const slice=Blob.prototype.slice;Blob.prototype.slice=function(start=0,end=this.size,...args){const part=slice.call(this,start,end,...args);spans.set(part,{offset:(spans.get(this)?.offset??0)+(start<0?Math.max(0,this.size+start):start),length:part.size});return part;};const report=blob=>self.postMessage({type:'metadata-test-read',read:spans.get(blob)??{offset:0,length:blob.size}});if(typeof FileReaderSync!=='undefined'){const Native=FileReaderSync;self.FileReaderSync=class extends Native{readAsArrayBuffer(blob){report(blob);return super.readAsArrayBuffer(blob);}}}const arrayBuffer=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=function(){report(this);return arrayBuffer.call(this);};\n`;
    await route.fulfill({response,body:prefix+await response.text()});
   });
   traffic=[];await page.goto(url);await page.waitForFunction(()=>window.voidPlayer);
   if(local){await page.locator('#file-A').setInputFiles(path.join(media,f.name));await page.waitForFunction(()=>window.voidPlayer.getState().tracks.length===1&&!window.voidPlayer.getState().busy);}
   else await tool(page,'load_library_item',{slot:'A',id:listing.entries.find(e=>e.name===f.name).id});
   await page.waitForFunction(()=>window.voidPlayer.getState().tracks[0].indexState!=='building');
   await page.locator('#toggle-subtracks').click();
   if(open){
    await page.evaluate(()=>{window.metadataDock={nodes:[...document.querySelectorAll('#subtrack-list *, #subtrack-ruler *')],offset:document.querySelector('.track-offset'),value:document.querySelector('.track-offset').value};window.metadataDock.offset.value='pending edit';});
    const firstSnapshot=!local&&f.name==='audio.flv', demuxSnapshot=!local&&f.format==='MP4';
    if(firstSnapshot||demuxSnapshot)await page.evaluate(()=>{window.metadataHeaderGate.hold=true;});
    await page.locator('#toggle-inspector').click();
    if(firstSnapshot){
     await page.waitForFunction(()=>window.metadataHeaderGate.pending.length>0);
     await page.waitForFunction(() => document.querySelector('#track-selector button[aria-pressed=true] .slot')?.textContent === 'A');
     assert.equal(await page.locator('#track-selector button[aria-pressed=true] .slot').textContent(),'A','selection responds before cached headers');
     assert.equal(await page.locator('[data-metadata-group=container]').count(),0,'first details wait for cached facts instead of painting unknown rows');
     await page.evaluate(() => window.metadataHeaderGate.release());
    }
    await page.waitForFunction(({presence,channels,codec})=>{const m=window.voidPlayer.getState().tracks[0].trackMetadata;return m?.audio.presence===presence&&(!channels||m.audio.tracks[0]?.channels===channels)&&(!codec||m.audio.tracks[0]?.codec===codec);},f);
    if(demuxSnapshot){
     assert.equal(await page.evaluate(()=>window.metadataHeaderGate.pending.length),0,'MP4 inspector uses persisted demux facts without cached-header RPC');
     await page.evaluate(()=>{window.metadataHeaderGate.hold=false;});
    }
    assert.deepEqual(await page.evaluate(()=>({connected:window.metadataDock.nodes.every(n=>n.isConnected),sameInput:window.metadataDock.offset===document.querySelector('.track-offset'),value:window.metadataDock.offset.value})),{connected:true,sameInput:true,value:'pending edit'},'cached metadata preserves dock nodes and uncommitted input');
    await page.evaluate(()=>{window.metadataDock.offset.value=window.metadataDock.value;});
    const metadata=await page.evaluate(()=>window.voidPlayer.getState().tracks[0].trackMetadata);
    const displayed=await page.locator('[data-metadata-group=container] dd').allTextContents();
    assert.deepEqual(displayed,[f.format,...f.clocks],'time bases match independent ffprobe stream clocks');
    assert.equal(await page.locator('[data-file-properties] dt').textContent(),'大小');
    assert.ok(f.bytes >= 1024 && f.bytes < 2 ** 20, 'the two-second fixtures are sized in KiB');
    const kib = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(f.bytes / 1024);
    assert.equal(await page.locator('[data-file-properties] dd').textContent(), kib + ' KiB');
    assert.equal(metadata.container,f.format);if(f.rate)assert.equal(metadata.audio.tracks[0].sampleRate,f.rate);
    assert.deepEqual(await page.locator('[data-metadata-group] h3').allTextContents(),['封装','视频','音频']);
    assert.equal(await page.locator('[data-frame-timing] dt').count(),7);
    assert.deepEqual(await page.locator('[data-frame-timing] dt').allTextContents(),
     ['PTS序','DTS序','片内 PTS','源 PTS','源 DTS','帧时长','相对游标']);
    assert.equal(await page.locator('#toggle-analysis').getAttribute('aria-expanded'),'false','frame facts work without opening analysis');
    await checkFrameTiming(page,f);
    if(f.name==='audio.mp4'&&!local){
     // Hold the real packet lookup across a seek. Every displayed timing field
     // must stay on the previous confirmed frame until its successor is ready.
     const confirmed=await page.locator('[data-frame-timing] dd').allTextContents();
     await page.evaluate(()=>{window.metadataRankGate.hold=true;});
     await tool(page,'seek_review',{ptsUs:500000});
     await page.waitForFunction(()=>window.metadataRankGate.pending.length===1);
     assert.deepEqual(await page.locator('[data-frame-timing] dd').allTextContents(),confirmed,
      'pending packet lookup preserves one complete timing snapshot without placeholders');
     await tool(page,'seek_review',{ptsUs:1000000});
     await page.evaluate(()=>window.metadataRankGate.pending.shift()());
     await page.waitForFunction(()=>window.metadataRankGate.pending.length===1);
     assert.deepEqual(await page.locator('[data-frame-timing] dd').allTextContents(),confirmed,
      'late rank from the earlier seek cannot publish mixed frame timing');
     await page.evaluate(()=>{window.metadataRankGate.hold=false;window.metadataRankGate.pending.splice(0).forEach(send=>send());});
     await checkFrameTiming(page,f);
     await tool(page,'seek_review',{ptsUs:0});await checkFrameTiming(page,f);
    }
    if(f.channels===6)assert.match(await page.locator('[data-metadata-group=audio]').innerText(),/当前播放路径不支持/);
    const before=await page.evaluate(()=>({reads:window.metadataEvidence.blobReads,workers:window.metadataEvidence.workers,track:window.voidPlayer.getState().tracks[0].sourceGen})),beforeTraffic=structuredClone(traffic);
    await page.evaluate(()=>{window.metadataNodes=[...document.querySelectorAll('[data-metadata-group] dl')];});
    // A real peer-tab preference change must relabel the existing grouped nodes.
    const peer=await page.context().newPage();await peer.goto(url);await peer.evaluate(()=>localStorage.setItem('voidplayer.language','en'));await page.waitForFunction(()=>document.documentElement.lang==='en');
    assert.equal(await page.locator('[data-frame-title]').textContent(),'Current frame','reopened details use the current language');
    assert.deepEqual(await page.locator('[data-metadata-group] h3').allTextContents(),['Container','Video','Audio']);
    assert.equal(await page.locator('[data-file-properties] dt').textContent(),'Size');
    assert.deepEqual(await page.locator('[data-frame-timing] dt').allTextContents(),['PTS order','DTS order','Clip PTS','Source PTS','Source DTS','Frame duration','Relative to playhead']);
    assert.equal(await page.evaluate(()=>window.metadataNodes.every((n,i)=>n===[...document.querySelectorAll('[data-metadata-group] dl')][i])),true);
    if(f.name==='surround.mp4'&&!local){await page.locator('#inspector-panel').screenshot({path:path.join(artifacts,'panel-en.png')});await page.locator('[data-metadata-group=audio]').scrollIntoViewIfNeeded();await page.locator('#inspector-panel').screenshot({path:path.join(artifacts,'panel-en-audio.png')});}
    await peer.evaluate(()=>localStorage.setItem('voidplayer.language','zh-CN'));await page.waitForFunction(()=>document.documentElement.lang==='zh-CN');await peer.close();
    for(let n=0;n<2;n++){await page.locator('#toggle-inspector').click();await page.locator('#toggle-inspector').click();}
    assert.deepEqual(await page.evaluate(()=>({reads:window.metadataEvidence.blobReads,workers:window.metadataEvidence.workers,track:window.voidPlayer.getState().tracks[0].sourceGen})),before);
    assert.deepEqual(traffic,beforeTraffic,'opening/closing/localizing metadata cannot read media');
    if(f.name==='surround.mp4'&&!local)await page.locator('#inspector-panel').screenshot({path:path.join(artifacts,'panel-zh.png')});
   }
   for(const ptsUs of [1000000,0,500000,1900000]) {
    await tool(page,'seek_review',{ptsUs});
    if(open)await checkFrameTiming(page,f);
   }
   if(open&&f.bframes)assert.notEqual(await page.locator('#inspect-pts-index').textContent(),
    await page.locator('#inspect-dts-index').textContent(),'B-frame presentation and decode indices differ');
   if(open&&f.bframes&&!local) {
    await page.locator('[data-frame-timing]').scrollIntoViewIfNeeded();
    await page.locator('#inspector-panel').screenshot({path:path.join(artifacts,'current-frame-timing.png')});
   }
   await tool(page,'seek_review',{ptsUs:0});
   if(open&&f.bframes&&!local){
    await checkFrameTiming(page,f);
    await page.evaluate(()=>{
     const timing=document.querySelector('[data-frame-timing]');
     window.metadataTimingSamples=[];
     window.metadataTimingObserver=new MutationObserver(()=>window.metadataTimingSamples.push([...timing.querySelectorAll('dd')].map(dd=>dd.textContent)));
     window.metadataTimingObserver.observe(timing,{childList:true,characterData:true,subtree:true});
    });
   }
   await page.locator('#play').click();
   await page.waitForFunction(()=>{const s=window.voidPlayer.getState();return !s.playing&&s.positionUs>1800000;});
   if(open&&f.bframes&&!local){
    await checkFrameTiming(page,f);
    const samples=await page.evaluate(()=>{window.metadataTimingObserver.disconnect();return window.metadataTimingSamples;});
    assert.ok(new Set(samples.map(row=>row[3])).size>=10,'real playback exercises multiple confirmed timing snapshots');
    const packets=timings.get(f.name);
    for(const row of samples){
     assert.ok([row[0],row[1],row[3],row[4]].every(value=>value!=='—'),'playback never flashes pending placeholders');
     const pts=Math.round(parseFloat(row[3])*1e6),packet=packets.find(p=>p.pts===pts);
     assert.ok(packet,'timing snapshot has a real source packet');
     assert.equal(row[0],`#${packets.filter(p=>p.pts<pts).length}`);
     assert.equal(row[1],`#${packet.index}`);
     assert.equal(Math.round(parseFloat(row[4])*1e6),packet.dts,'source DTS and both indices describe the displayed PTS');
     assert.match(row[3],/^-?\d+\.\d{2,6} s$/);
    }
    const performance=await page.locator('#inspect-playback dd').allTextContents();
    assert.match(performance[0],/^\d+\.\d{2}×$/);
    assert.match(performance[1],/^\d+\.\d{2} fps$/);
    assert.match(performance[3],/^\d+\.\d{2} ms$/);
    console.log(`PASS ${engine}: ${samples.length} playback timing snapshots without placeholders or mismatched packet facts`);
   }
   const state=await tool(page,'get_review_session');assert.equal(state.audioSlot,null);assert.equal(state.error,null);assert.ok(state.tracks[0].frame,'actual decoded frame survives inspection and seeks');
   const observed=await page.evaluate(()=>window.metadataEvidence);assert.equal(observed.contexts,0);assert.equal(observed.decoders,0);assert.ok(observed.workerUrls.every(url=>!url.includes('cached-audio')&&!url.includes('metadata')),'no audio/metadata parser workers');assert.deepEqual(errors,[]);
   pair.push({open,traffic:structuredClone(traffic),...observed,metadata:state.tracks[0].trackMetadata});
   if(open&&f.name==='audio.mp4'&&!local){
    await tool(page,'load_library_item',{slot:'B',id:listing.entries.find(e=>e.name==='audio.flv').id});
    await page.locator('#track-selector button').filter({has:page.locator('.slot',{hasText:'A'})}).click();
    const confirmedContainer=await page.locator('[data-metadata-group=container] dd').allTextContents();
    await page.evaluate(()=>{window.metadataHeaderGate.hold=true;});
    await page.locator('#track-selector button').filter({has:page.locator('.slot',{hasText:'B'})}).click();
    await page.waitForFunction(()=>window.metadataHeaderGate.pending.length>0);
    await page.waitForFunction(() => document.querySelector('#track-selector button[aria-pressed=true] .slot')?.textContent === 'B');
    assert.equal(await page.locator('#track-selector button[aria-pressed=true] .slot').textContent(),'B');
    assert.deepEqual(await page.locator('[data-metadata-group=container] dd').allTextContents(),confirmedContainer,'track switch retains coherent details while awaiting headers');
    await page.locator('#track-selector button').filter({has:page.locator('.slot',{hasText:'A'})}).click();
    await page.evaluate(() => window.metadataHeaderGate.release());
    assert.equal(await page.locator('[data-inspector-title]').textContent(),'轨道 A','late metadata cannot replace the newly selected track');
    assert.deepEqual(await page.locator('[data-metadata-group=container] dd').allTextContents(),confirmedContainer);
    await tool(page,'remove_review_track',{slot:'B'});
    // Exercise hidden stale rows after replacing the inspected source in-place.
    await page.locator('#toggle-inspector').click();
    await tool(page,'remove_review_track',{slot:'A'});
    await tool(page,'load_library_item',{slot:'A',id:listing.entries.find(e=>e.name==='silent.mp4').id});
    assert.equal(await page.evaluate(()=>window.voidPlayer.getState().tracks[0].trackMetadata),undefined,'hidden replacement does not request metadata');
    const beforeHidden=structuredClone(traffic),hiddenEvidence=await page.evaluate(()=>window.metadataEvidence);
    const peer=await context.newPage();await peer.goto(url);await peer.evaluate(()=>localStorage.setItem('voidplayer.language','en'));
    await page.waitForFunction(()=>document.documentElement.lang==='en');
    assert.deepEqual(errors,[],'localizing hidden stale inspector must not throw');
    await page.locator('#toggle-inspector').click();
    await page.waitForFunction(()=>window.voidPlayer.getState().tracks[0].trackMetadata?.audio.presence==='absent');
    assert.equal(await page.locator('[data-frame-title]').textContent(),'Current frame','reopened details use the current language');
    assert.deepEqual(await page.locator('[data-metadata-group] h3').allTextContents(),['Container','Video','Audio']);
    assert.equal(await page.locator('[data-metadata-group=audio] dd').count(),1);
    assert.equal(await page.locator('[data-metadata-group=audio] dd').innerText(),'No audio confirmed');
    assert.deepEqual(traffic,beforeHidden,'hidden replacement localization and reopening cannot read media');
    assert.deepEqual(await page.evaluate(()=>window.metadataEvidence),hiddenEvidence);
    assert.deepEqual(errors,[]);await peer.close();console.log(`PASS ${engine}: closed inspector, same-slot replacement, peer language change, reopen`);
   }
   await context.close();
  }
  assert.deepEqual(pair[1].workerUrls,pair[0].workerUrls,'inspection preserves worker creation');
  assert.deepEqual(pair[1].traffic,pair[0].traffic,`${f.name}/${local}: HTTP read sequence`);assert.deepEqual(pair[1].blobReads,pair[0].blobReads,`${f.name}/${local}: Blob offset/length sequence`);
  assert.ok(local?pair[0].blobReads.length:pair[0].traffic.length,'real reads measured');reports.push({fixture:f.name,local,pair});console.log(`PASS ${engine} ${f.name} ${local?'local':'remote'}: metadata, mute, IO, workers, seek, reopen, i18n`);
 }
 await writeFile(path.join(artifacts,'results.json'),JSON.stringify(reports,null,2));
} catch(error){if(activePage)await saveBrowserFailure({page:activePage,directory:artifacts,name:engine,error,evidence});throw error;}
finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await library?.close();
  await rm(temporary, { recursive: true, force: true });
}
