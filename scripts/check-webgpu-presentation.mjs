import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {chromium,webkit} from './testing/browser-engines.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
import {platform,release,arch} from 'node:os';
const targets=process.argv.slice(2);
const unified=targets.includes('--unified');if(unified)targets.splice(targets.indexOf('--unified'),1);
if(!targets.length)targets.push('chrome','webkit');
if(targets.some(t=>!['chrome','msedge','chromium','webkit'].includes(t)))throw new Error('Usage: node scripts/check-webgpu-presentation.mjs [chrome|msedge|chromium|webkit ...]');
const evidence={unified,environment:{platform:platform(),release:release(),arch:arch()},startedAt:new Date().toISOString(),results:[]};
const server=await createServer({server:{port:0,host:'127.0.0.1'}});await server.listen();
let browser;
try{
 for(const name of targets){
  const engine=name==='webkit'?webkit:chromium;
  browser=await engine.launch({headless:false,...(['chrome','msedge'].includes(name)?{channel:name}:{}),...(name==='chrome'&&process.env.CHROME_EXECUTABLE_PATH?{executablePath:process.env.CHROME_EXECUTABLE_PATH}:{})});
  const page=await browser.newPage();
  // Common-plane GPU initialization must not decode a calibration clip.
  // Neither default resource contracts nor explicit common planes may depend on
  // a decoded calibration probe. Synthetic frames remain usable without it.
  await page.addInitScript(()=>{globalThis.VideoDecoder=undefined;});
  await page.route(/\/gpu-presentation-test(?:\?.*)?$/,r=>r.fulfill({contentType:'text/html',body:'<div class="frame-stage"><canvas id="source"></canvas></div>'}));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/gpu-presentation-test${unified?'?colorPipeline=unified':''}`);
  const report=await page.evaluate(async(unified)=>{
   const {initializeGpuPresentation,keepNativeGpuResource}=await import('/src/presentation/webgpu-presenter.ts');
   const {configureFrameResourceDemand}=await import('/src/media/policy/frame-resources.ts');
   configureFrameResourceDemand(keepNativeGpuResource);
   const {paintFrame,captureFrame,setPresentationGeometry,disposePresentation}=await import('/src/presentation/presenter.ts');
   const {VideoSample}=await import('/node_modules/mediabunny/dist/modules/src/index.js');
   const {rgbaDescription}=await import('/shared/media/frame-description.ts');
   const {sampleDescription}=await import('/src/media/decoding/frame-resource.ts');
   const adapter=await navigator.gpu?.requestAdapter();
   const environment={userAgent:navigator.userAgent,adapter:adapter?.info?{vendor:adapter.info.vendor,architecture:adapter.info.architecture,device:adapter.info.device,description:adapter.info.description,isFallbackAdapter:adapter.info.isFallbackAdapter}:null};
   const source=document.querySelector('#source');
   await initializeGpuPresentation([source]);
   if(keepNativeGpuResource()===unified||!document.querySelector('.frame-presentation'))throw new Error('Wrong GPU resource policy');
   const geometry={width:96,height:64,imageWidth:96,imageHeight:64,zoom:1,offsetX:0,offsetY:0,dpr:2};
   setPresentationGeometry(source,geometry);
   let reads=0;const original=source.getContext.bind(source);source.getContext=(...a)=>{if(a[0]==='2d')reads++;return original(...a);};
   const pixelRead=()=>{const c=captureFrame(source);return{width:c.width,height:c.height,bytes:[...c.getContext('2d').getImageData(0,0,c.width,c.height).data]};};
   // RGBA native resource exercises clone ownership, lazy synchronous capture,
   // rotation, source-sized capture independent of viewport, and paused redraw.
   const input=new OffscreenCanvas(3,2);const colors=new Uint8ClampedArray([255,0,0,255,0,255,0,255,0,0,255,255,255,255,0,255,255,0,255,255,0,255,255,255]);
   input.getContext('2d').putImageData(new ImageData(colors,3,2),0,0);
   const results=[];
   for(const rotation of [0,90,180,270]){
    const sample=new VideoSample(new VideoFrame(input,{timestamp:0}),{rotation});
    const expected=new OffscreenCanvas(rotation%180?2:3,rotation%180?3:2);sample.draw(expected.getContext('2d'),0,0,expected.width,expected.height);
    paintFrame(source,{kind:'video-sample',description:sampleDescription(sample),sample,width:sample.displayWidth,height:sample.displayHeight});sample.close();
    const eager=reads;const got=pixelRead(),reference=[...expected.getContext('2d').getImageData(0,0,expected.width,expected.height).data];
    setPresentationGeometry(source,{...geometry,zoom:3,offsetX:13,offsetY:-9});const moved=pixelRead();
    results.push({rotation,eager,got,reference,moved});
   }
   const depths=[];
   // Endpoint patches detect loss of high bits, shifted P010 interpretation,
   // odd-size plane addressing, and premature recycling of WASM output.
   for(const depth of [8,10,12,16])for(const shift of (depth===10?[0,6]:[0]))for(const semi of [false,true]){
    const w=5,h=3,b=depth===8?1:2,scale=2**(depth-8);let length=0;
    const planes=Array.from({length:semi?2:3},(_,i)=>{const width=i?3:w,height=i?2:h,stride=width*b*(i&&semi?2:1);const p={offset:length,stride,width,height};length+=stride*height;return p;});
    const pixels=new Uint8ClampedArray(length),view=new DataView(pixels.buffer);
    planes.forEach((p,i)=>{for(let y=0;y<p.height;y++)for(let x=0;x<p.stride/b;x++){const code=(i?128*scale:(x%2?235:16)*scale)*2**shift;const pos=p.offset+y*p.stride+x*b;if(b===1)pixels[pos]=code;else view.setUint16(pos,code,true);}});
    const d={revision:1,width:w,height:h,codedWidth:w,codedHeight:h,visibleRect:{x:0,y:0,width:w,height:h},displayWidth:w,displayHeight:h,stride:null,byteLength:length,format:'YUV',color:{matrix:'bt709',primaries:'bt709',transfer:'bt709',fullRange:false},yuv:{bitDepth:depth,bitShift:shift,subsampleX:1,subsampleY:1,semiplanar:semi,planes}};
    paintFrame(source,{kind:'yuv',description:d,pixels,width:w,height:h});pixels.fill(0);
    const got=pixelRead();depths.push({depth,shift,semi,black:got.bytes.slice(0,3),white:got.bytes.slice(4,7),width:got.width,height:got.height});
   }
   const colorVectors=[];
   // Colored midtones distinguish a real resource matrix/range contract from
   // neutral-endpoint success or an automatically selected transfer profile.
   for(const matrix of ['bt709','smpte170m'])for(const fullRange of [false,true]){
    const pixels=new Uint8ClampedArray([100,100,100,100,80,180]);
    const d={revision:1,width:2,height:2,codedWidth:2,codedHeight:2,visibleRect:{x:0,y:0,width:2,height:2},displayWidth:2,displayHeight:2,stride:null,byteLength:6,format:'YUV',color:{matrix,primaries:'bt709',transfer:'bt709',fullRange},yuv:{bitDepth:8,bitShift:0,subsampleX:1,subsampleY:1,semiplanar:false,planes:[{offset:0,stride:2,width:2,height:2},{offset:4,stride:1,width:1,height:1},{offset:5,stride:1,width:1,height:1}]}};
    const kr=matrix==='bt709'?.2126:.299,kb=matrix==='bt709'?.0722:.114,kg=1-kr-kb;
    const y=(100-(fullRange?0:16))/(fullRange?255:219),u=-48/(fullRange?255:224),v=52/(fullRange?255:224);
    const expected=[y+2*(1-kr)*v,y-2*kb*(1-kb)/kg*u-2*kr*(1-kr)/kg*v,y+2*(1-kb)*u].map(n=>Math.round(Math.max(0,Math.min(1,n))*255));
    paintFrame(source,{kind:'yuv',description:d,pixels,width:2,height:2});colorVectors.push({matrix,fullRange,expected,got:pixelRead().bytes.slice(0,3)});
   }
   const {yuvToRgba}=await import('/shared/color/yuv-color.ts');
   const chromaCases=[];
   for(const depth of [8,10,16])for(const semi of [false,true])for(const siting of [null,1,2,3,4,5,6]){
    const bytes=depth===8?1:2,scale=2**(depth-8),shift=depth===10?6:0,pixels=new Uint8ClampedArray(24*bytes),view=new DataView(pixels.buffer);
    const codes=Array(16).fill(100*scale).concat(semi?[64,80,192,170,90,200,160,60].map(n=>n*scale):[64,192,90,160,80,170,200,60].map(n=>n*scale));
    codes.forEach((n,i)=>bytes===1?pixels[i]=n:view.setUint16(i*2,n*2**shift,true));
    const planes=[{offset:0,stride:4*bytes,width:4,height:4},{offset:16*bytes,stride:(semi?4:2)*bytes,width:2,height:2},...semi?[]:[{offset:20*bytes,stride:2*bytes,width:2,height:2}]];
    const d={revision:1,width:4,height:4,codedWidth:4,codedHeight:4,visibleRect:{x:0,y:0,width:4,height:4},displayWidth:4,displayHeight:4,stride:null,byteLength:pixels.length,format:'YUV',color:{matrix:'bt709',primaries:'bt709',transfer:'bt709',fullRange:false},yuv:{bitDepth:depth,bitShift:shift,subsampleX:1,subsampleY:1,semiplanar:semi,chromaLocation:siting,planes}};
    const expected=yuvToRgba(d,pixels);paintFrame(source,{kind:'yuv',description:d,pixels,width:4,height:4});const got=pixelRead().bytes;
    chromaCases.push({depth,semi,siting,max:Math.max(...got.map((v,i)=>Math.abs(v-expected[i])))});
   }
   const executor=source.dataset.colorExecutor,contract=source.dataset.colorContract;
   paintFrame(source,{kind:'rgba8',description:rgbaDescription(3,2),pixels:colors,width:3,height:2});
   const fallback={executor:source.dataset.colorExecutor,pixels:pixelRead()};
   setPresentationGeometry(source,null);setPresentationGeometry(source,geometry);
   const resumed=new VideoSample(new VideoFrame(input,{timestamp:0}));
   paintFrame(source,{kind:'video-sample',description:sampleDescription(resumed),sample:resumed,width:3,height:2});resumed.close();
   const resumedExecutor=source.dataset.colorExecutor;
   await new Promise(resolve=>setTimeout(resolve,50));
   if(source.closest('.frame-stage').querySelectorAll('.frame-presentation').length!==1||!source.classList.contains('frame-source'))throw new Error('Video presentation must own exactly one hidden-source WebGPU surface');
   disposePresentation();
   const {readLogs}=await import('/src/logging/log.ts');
   return{environment,logs:await readLogs({limit:50}),results,depths,colorVectors,chromaCases,executor,contract,fallback,resumedExecutor,remaining:document.querySelectorAll('.frame-presentation').length};
  },unified);
  evidence.results.push({name,version:browser.version(),report});
  assert.equal(report.executor,'webgpu-yuv');assert.equal(report.remaining,0);assert.equal(report.fallback.executor,'webgpu-rgba');assert.deepEqual(report.fallback.pixels.bytes,report.results[0].reference);assert.equal(report.resumedExecutor,'webgpu-external');
  assert.equal(report.contract,'common-yuv-sdr');
  for(const c of report.colorVectors)assert.ok(c.got.every((v,i)=>Math.abs(v-c.expected[i])<=1),JSON.stringify(c));
  for(const c of report.chromaCases){assert.ok(c.max<=1,JSON.stringify(c));}
  for(const [i,r]of report.results.entries()){
   if(!i)assert.equal(r.eager,0,'native playback must not touch source 2D canvas');
   assert.deepEqual(r.got.bytes,r.reference,`${name} rotation ${r.rotation}`);assert.deepEqual(r.moved,r.got,'paused capture must not change with viewport');
  }
  for(const c of report.depths){assert.equal(c.width,5);assert.equal(c.height,3);assert.ok(c.black.every(v=>v<=1),JSON.stringify(c));assert.ok(c.white.every(v=>v>=254),JSON.stringify(c));}
  console.log(`PASS ${name}: ${unified?'common planes':'default resource contracts'} without calibration, clone ownership, sync capture, four rotations, paused zoom, ${report.depths.length} high-depth/shift/layout cases, RGBA upload/re-entry, cleanup`);
  await page.evaluate(async () => {
    const request = navigator.gpu.requestAdapter.bind(navigator.gpu);
    window.lossDevices = [];
    navigator.gpu.requestAdapter = async (...args) => {
      const adapter = await request(...args);
      if (adapter) {
        const create = adapter.requestDevice.bind(adapter);
        adapter.requestDevice = async (...args) => { const device = await create(...args); window.lossDevices.push(device); return device; };
      }
      return adapter;
    };
    const { defaultPresentationSettings } = await import('/src/presentation/presentation-channel.ts');
    const settings = { ...defaultPresentationSettings(), colorMode: 'reference' };
    const gpu = await import('/src/presentation/webgpu-presenter.ts'), presenter = await import('/src/presentation/presenter.ts');
    const { yuvFixture } = await import('/test/helpers/yuv-fixture.ts');
    const source = document.getElementById('source'), f = yuvFixture();
    const frame = {kind:'yuv',description:f.description,pixels:f.pixels,width:5,height:3};
    await gpu.initializeGpuPresentation([source], settings);
    presenter.setPresentationGeometry(source,{width:50,height:30,imageWidth:50,imageHeight:30,zoom:1,offsetX:0,offsetY:0,dpr:1});
    presenter.paintFrame(source,frame);
    const read = () => [...presenter.captureFrame(source).getContext('2d').getImageData(0,0,5,3).data];
    window.realLoss = {source,settings,presenter,expected:read(),read,commit:frame.presentedCommit};
    f.pixels.fill(0);window.lossDevices[0].destroy();
  });
  await page.waitForFunction(() => window.lossDevices.length === 2 && window.realLoss.source.dataset.colorExecutor === 'webgpu-yuv'
    && window.realLoss.source.dataset.presentationRecovery === 'ready');
  const restored = await page.evaluate(() => ({actual:window.realLoss.read(),expected:window.realLoss.expected}));
  assert.deepEqual(restored.actual,restored.expected,'real device rebuild restores the paused frame');
  await page.evaluate(() => window.lossDevices[1].destroy());
  await page.waitForFunction(() => window.realLoss.source.dataset.presentationRecovery === 'failed');
  const failedLoss = await page.evaluate(() => {
    let rejected=false;try{window.realLoss.read();}catch{rejected=true;}
    const value={rejected,devices:window.lossDevices.length};
    window.realLoss.presenter.disposePresentation();return value;
  });
  assert.equal(failedLoss.rejected,true,'a lost GPU cannot return stale source pixels');
  assert.equal(failedLoss.devices,2,'real device rebuild has a finite retry budget');
  evidence.results.at(-1).deviceLoss = {restored:true,repeatedLossRejected:true,devices:failedLoss.devices};
  console.log(`PASS ${name}: real device destruction, paused rebuild and explicit bounded failure`);
  await page.evaluate(async()=>{
    const t=window.realLoss;await t.presenter.disposePresentation();
    const gpu=await import('/src/presentation/webgpu-presenter.ts');
    const {yuvFixture}=await import('/test/helpers/yuv-fixture.ts'),f=yuvFixture();
    await gpu.initializeGpuPresentation([t.source], t.settings);
    t.presenter.setPresentationGeometry(t.source,{width:50,height:30,imageWidth:50,imageHeight:30,zoom:1,offsetX:0,offsetY:0,dpr:1});
    t.presenter.paintFrame(t.source,{kind:'yuv',description:f.description,pixels:f.pixels,width:5,height:3});
    window.lossDevices.at(-1).createBuffer({size:4,usage:0}); // Real validation error, not device loss.
  });
  await page.waitForFunction(()=>window.realLoss.source.dataset.colorOutputReason==='webgpu-resource-error');
  assert.equal(await page.evaluate(()=>{try{window.realLoss.read();return false;}catch{return true;}}),true,'async validation errors cannot expose stale pixels');
  await page.evaluate(()=>window.realLoss.presenter.disposePresentation());
  console.log(`PASS ${name}: asynchronous GPU resource errors explicitly stop presentation`);
  await browser.close();browser=undefined;
 }
}catch(error){evidence.error=String(error);throw error;}
finally{await browser?.close();await server.close();await mkdir('artifacts/color',{recursive:true});await writeFile(`artifacts/color/presentation-${targets.join('-')}${unified?'-unified':''}.json`,JSON.stringify(evidence,null,2));}
