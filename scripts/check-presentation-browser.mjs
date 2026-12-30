import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, webkit } from './testing/browser-engines.mjs';
const server = await createServer({server:{port:0,host:'127.0.0.1'}});
await server.listen();
let browser;
try {
  const targets=process.argv.slice(2);
  if(!targets.length)targets.push('chromium',...(process.platform==='darwin'?['webkit']:[]));
  for (const name of targets) {
    const engine={chromium,webkit}[name];if(!engine)throw Error(`Unknown browser: ${name}`);
    browser = await engine.launch({headless:true});
    const page = await browser.newPage({locale:'zh-CN'}), errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/presentation-test',route=>route.fulfill({contentType:'text/html',body:'<div class="frame-stage"><canvas id="source"></canvas></div>'}));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/presentation-test`);
    const result = await page.evaluate(async () => {
      const gpu=await import('/src/presentation/webgpu-presenter.ts');
      const {paintFrame,captureFrame,setPresentationGeometry,disposePresentation,redrawPresentationChannel}=await import('/src/presentation/presenter.ts');
      const { defaultPresentationSettings } = await import('/src/presentation/presentation-channel.ts');
      const settings = { ...defaultPresentationSettings(), colorMode: 'reference' };
      const {rgbaDescription}=await import('/shared/media/frame-description.ts');
      const {sampleDescription}=await import('/src/media/decoding/frame-resource.ts');
      const {VideoSample}=await import('/node_modules/mediabunny/dist/modules/src/index.js');
      const {yuvFixture}=await import('/test/helpers/yuv-fixture.ts');
      const {yuvToRgba}=await import('/shared/color/yuv-color.ts');
      const source=document.getElementById('source'), geometry={width:13,height:11,imageWidth:5,imageHeight:3,zoom:1,offsetX:1.2,offsetY:-.4,dpr:2};
      let sourceDraws=0,glContexts=0,denyContext=false;
      const getContext=HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext=function(type,...args){
        if(type==='webgpu'&&denyContext)return null;
        if(type.startsWith('webgl')){glContexts++;throw Error('Removed WebGL path was used');}
        if(this===source&&type==='2d')sourceDraws++;
        return getContext.call(this,type,...args);
      };
      await gpu.initializeGpuPresentation([source], settings);
      setPresentationGeometry(source,geometry);
      const read=()=>[...captureFrame(source).getContext('2d').getImageData(0,0,source.width,source.height).data];
      const delta=(a,b)=>Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
      const settleGpu=async label=>{await gpu.gpuDrain(source);await new Promise(r=>setTimeout(r,0));if(source.dataset.colorOutputReason==='webgpu-resource-error')throw Error(`GPU resource error after ${label}`);};
      const cases=[];
      // Count actual submissions and binding allocations, without asserting timing
      // or relying on backend-specific memory counters.
      const inspectDraws = (makeFrame) => {
        const device = GPUDevice.prototype, queue = GPUQueue.prototype, pass = GPURenderPassEncoder.prototype;
        const bind = device.createBindGroup, encode = device.createCommandEncoder;
        const write = queue.writeBuffer, scissor = pass.setScissorRect;
        let groups = 0, encoders = 0, uniforms = 0, clipped = 0;
        try {
          paintFrame(source, makeFrame(0));
          device.createBindGroup = function(...args) { groups++; return bind.apply(this, args); };
          device.createCommandEncoder = function(...args) { encoders++; return encode.apply(this, args); };
          queue.writeBuffer = function(buffer, ...args) {
            if (buffer.usage & GPUBufferUsage.UNIFORM) uniforms++;
            return write.call(this, buffer, ...args);
          };
          pass.setScissorRect = function(x, y, w, h) {
            if (x === 10 && y === 7 && w === 11 && h === 7) clipped++;
            return scissor.call(this, x, y, w, h);
          };
          for (const rotation of [0, 90, 180, 270, 0]) paintFrame(source, makeFrame(rotation));
        } finally {
          device.createBindGroup = bind;
          device.createCommandEncoder = encode;
          queue.writeBuffer = write;
          pass.setScissorRect = scissor;
        }
        return { groups, encoders, uniforms, clipped };
      };
      const probe = yuvFixture();
      const draws = { yuv: inspectDraws(rotation => ({ ...probe, kind: 'yuv', width: 5, height: 3, rotation })) };
      for(const depth of [8,10,12,16])for(const semi of [false,true])for(const full of [false,true])for(const matrix of ['bt709','smpte170m','bt2020-ncl']){
        const f=yuvFixture(depth,semi,full,matrix),frame={kind:'yuv',description:f.description,pixels:f.pixels,width:5,height:3};
        paintFrame(source,frame);cases.push({depth,semi,full,matrix,max:delta(read(),yuvToRgba(f.description,f.pixels))});
      }
      for(const transfer of ['pq','hlg','smpte2084','arib-std-b67'])for(const depth of [10,12,16])for(const semi of [false,true]){
        const f=yuvFixture(depth,semi,false,'bt2020-ncl');f.description.color.transfer=transfer;
        paintFrame(source,{kind:'yuv',description:f.description,pixels:f.pixels,width:5,height:3});
        cases.push({transfer,depth,semi,max:delta(read(),yuvToRgba(f.description,f.pixels))});
      }
      // A 2-byte aligned UV row can be read in pairs. Vary only the storage
      // alignment, then the gamut, while reusing the same buffer size.
      const pass = GPURenderPassEncoder.prototype, setPipeline = pass.setPipeline;
      const selected = [];
      try {
        for (const [offset, stride, matrix] of [[0, 0, 'bt709'], [1, 0, 'bt709'], [0, 1, 'bt709'], [0, 0, 'bt2020-ncl'], [2, 0, 'bt709']]) {
          const {description, pixels: raw, write} = yuvFixture(8, true, true, matrix, 8, 6);
          const uv = description.yuv.planes[1], start = uv.offset, pitch = uv.stride;
          for (let y = 0; y < uv.height; y++) for (let x = 0; x < uv.width; x++) {
            write(1, x, y, 32 + 40 * x + 17 * y);
            write(2, x, y, 210 - 27 * x - 36 * y);
          }
          const pixels = new Uint8ClampedArray(raw.length + 4);
          pixels.set(raw.subarray(0, start));
          uv.offset += offset;
          uv.stride += stride;
          description.byteLength = pixels.length;
          for (let y = 0; y < uv.height; y++) {
            pixels.set(raw.subarray(start + y * pitch, start + (y + 1) * pitch), uv.offset + y * uv.stride);
          }
          pass.setPipeline = function(pipeline) { selected.push(pipeline); return setPipeline.call(this, pipeline); };
          paintFrame(source, {kind: 'yuv', description, pixels, width: 8, height: 6});
          pass.setPipeline = setPipeline;
          cases.push({offset, stride, matrix, max: delta(read(), yuvToRgba(description, pixels))});
        }
      } finally { pass.setPipeline = setPipeline; }
      if (selected.length !== 5 || selected[0] !== selected[4] || selected.slice(1, 4).some(p => p === selected[0])) {
        throw Error('Expected a shared NV12 pipeline only for aligned SDR without gamut conversion');
      }
      await settleGpu('YUV');
      // Resize the CPU-converted source, including the clamped edges. A direct
      // interpolation of YUV codes would diverge on saturated colors and HDR.
      setPresentationGeometry(source,{width:4,height:3,imageWidth:4,imageHeight:3,zoom:1,offsetX:0,offsetY:0,dpr:1});
      for (const location of [1, 2, 3, 4, 5, 6]) for (const semi of [false, true]) {
        const depth = [8, 10, 12][location % 3], hdr = depth > 8 && semi;
        const { description: d, pixels: raw, write } = yuvFixture(depth, semi, false, hdr ? 'bt2020-ncl' : 'bt709', 11, 9);
        if (hdr) d.color.transfer = depth === 10 ? 'pq' : 'hlg';
        for (let c = 1; c <= 2; c++) for (let y = 0; y < 5; y++) for (let x = 0; x < 6; x++) {
          write(c, x, y, (32 + (x * 73 + y * 99 + c * 17) % 190) * 2 ** (depth - 8));
        }
        d.visibleRect = { x: 1, y: 1, width: 9, height: 7 };
        d.width = 9;
        d.height = 7;
        d.yuv.chromaLocation = location;
        // Intentionally unaligned 16-bit samples, with unused high padding bits.
        const pixels = new Uint8ClampedArray(raw.length + 1);
        pixels.set(raw, 1);
        for (const plane of d.yuv.planes) plane.offset++;
        d.byteLength = pixels.byteLength;
        if (depth > 8) for (let i = 2; i < pixels.length; i += 2) pixels[i] |= 0xf0;
        paintFrame(source,{kind:'yuv',description:d,pixels,width:9,height:7});
        const rgb = yuvToRgba(d, pixels), viewport = await gpu.gpuCaptureViewport(source);
        const expected = [];
        const mix = (a, b, t) => a + (b - a) * t;
        for (let y = 0; y < 3; y++) for (let x = 0; x < 4; x++) for (let c = 0; c < 4; c++) {
          const u = (x + .5) * 9 / 4 - .5, v = (y + .5) * 7 / 3 - .5;
          const x0 = Math.floor(u), y0 = Math.floor(v);
          const row = j => mix(rgb[(j * 9 + x0) * 4 + c], rgb[(j * 9 + x0 + 1) * 4 + c], u - x0);
          expected.push(Math.round(mix(row(y0), row(y0 + 1), v - y0)));
        }
        cases.push({ downscale: true, depth, location, semi, max: delta([...viewport], expected) });
      }
      setPresentationGeometry(source, geometry);
      const f=yuvFixture(10,true,false,'bt709',5,3,6);
      f.description.visibleRect={x:1,y:1,width:3,height:1};f.description.width=3;f.description.height=1;
      const reference=yuvToRgba(f.description,f.pixels);
      for(const rotation of [0,90,180,270]){
        paintFrame(source,{kind:'yuv',description:f.description,pixels:f.pixels,width:3,height:1,rotation});
        const expected=[];for(const index of rotation===180||rotation===270?[2,1,0]:[0,1,2])expected.push(...reference.slice(index*4,index*4+4));
        cases.push({rotation,max:delta(read(),expected)});
      }
      await settleGpu('crop rotations');
      const shared=await import('/src/media/decoding/pixel-frame.ts');let recycled=0;
      const owned=yuvFixture(),expected=yuvToRgba(owned.description,owned.pixels);
      const frame=shared.sharePixelFrame({kind:'yuv',description:owned.description,pixels:owned.pixels,width:5,height:3,close(){recycled++;owned.pixels.fill(0);}});
      paintFrame(source,frame);frame.close();if(recycled)throw Error('Retained pixels released early');
      cases.push({ownership:true,max:delta(read(),expected)});
      const commit=frame.presentedCommit;
      for(const channel of ['y','u','v','rgb']){
        settings.channel = channel;redrawPresentationChannel();
        cases.push({channel,max:delta(read(),yuvToRgba(owned.description,owned.pixels,channel))});
        if(frame.presentedCommit!==commit)throw Error('Channel redraw changed frame identity');
      }
      await settleGpu('retained channels');
      const eager=sourceDraws;
      const colors=new Uint8ClampedArray([255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255]);
      const rgba=pixels=>({kind:'rgba8',description:rgbaDescription(2,2),pixels,width:2,height:2});
      draws.rgba = inspectDraws(rotation => ({ ...rgba(colors), rotation }));
      paintFrame(source,rgba(colors));const rgbaPixels=read();
      if(recycled!==1)throw Error('Replaced frame lease was not released');
      await settleGpu('RGBA');
      // A small synchronization read during capture must also preserve the
      // furthest pixel, after the temporary WebGPU context is unconfigured.
      const w = 1921, h = 1081, far = new Uint8ClampedArray(w * h * 4);
      for (const color of [[17, 85, 253, 255], [219, 3, 109, 255]]) {
        far.set(color, far.length - 4);
        paintFrame(source,{kind:'rgba8',description:rgbaDescription(w,h),pixels:far,width:w,height:h});
        const captured = captureFrame(source);
        await gpu.gpuDrain(source);
        const corner = captured.getContext('2d').getImageData(w - 1, h - 1, 1, 1).data;
        cases.push({ captureEdge: true, max: delta([...corner], color) });
      }
      const input=new OffscreenCanvas(2,2);input.getContext('2d').putImageData(new ImageData(colors,2,2),0,0);
      const held = new VideoSample(new VideoFrame(input, { timestamp: 0 }));
      try {
        const description = sampleDescription(held);
        draws.native = inspectDraws(rotation => ({ kind: 'video-sample', description, sample: held, width: 2, height: 2, rotation }));
      } finally { held.close(); }
      const native=[];
      for(const rotation of [0,90,180,270]){
        const sample=new VideoSample(new VideoFrame(input,{timestamp:0}),{rotation}),target=new OffscreenCanvas(2,2);
        sample.draw(target.getContext('2d'),0,0,2,2);
        const before=sourceDraws;paintFrame(source,{kind:'video-sample',description:sampleDescription(sample),sample,width:2,height:2});sample.close();
        if(sourceDraws!==before)throw Error('Playback drew the source canvas');
        native.push({rotation,max:delta(read(),target.getContext('2d').getImageData(0,0,2,2).data)});await settleGpu(`native rotation ${rotation}`);
      }
      const hdr=[];
      for(const transfer of ['pq','hlg']){
        const sample=new VideoSample(new VideoFrame(new Uint8Array([40,90,140,190,128,128]),{format:'I420',codedWidth:2,codedHeight:2,timestamp:0,colorSpace:{primaries:'bt2020',transfer,matrix:'bt2020-ncl',fullRange:false}}));
        const target=new OffscreenCanvas(2,2);sample.draw(target.getContext('2d'),0,0,2,2);
        const frame={kind:'video-sample',description:sampleDescription(sample),sample,width:2,height:2};
        paintFrame(source,frame);const first=read();paintFrame(source,frame);
        hdr.push({transfer,executor:source.dataset.colorExecutor,max:delta(first,target.getContext('2d').getImageData(0,0,2,2).data),repeat:delta(read(),first)});sample.close();await settleGpu(`HDR ${transfer}`);
      }
      for(const size of [2,4096]){
        const pixels=new Uint8ClampedArray(size*4);
        for(let x=0;x<size;x++)pixels.set(x%2?[0,0,255,255]:[255,0,0,255],x*4);
        setPresentationGeometry(source,{width:80,height:20,imageWidth:80,imageHeight:20,zoom:1,offsetX:0,offsetY:0,dpr:2});
        paintFrame(source,{kind:'rgba8',description:rgbaDescription(size,1),pixels,width:size,height:1});
        const viewport=await gpu.gpuCaptureViewport(source);
        for(const x of [37,84,129]){
          const pixel=viewport.slice((20*160+x)*4,(20*160+x)*4+4),u=(x+.5)/160,sample=Math.max(0,Math.min(size-1,u*size-.5));
          const fraction=sample-Math.floor(sample),red=Math.floor(sample)%2?fraction:1-fraction;
          const expected=size===2?(Math.floor(u*size)%2?0:255):Math.round(red*255);
          cases.push({sampling:size,x,pixel:[...pixel],expected,max:Math.abs(pixel[0]-expected)});
        }
      }
      // Rotating source rows into stripes gives an independent filter oracle.
      // Include margins so the viewport can be larger than a downscaled image.
      for (const rotation of [90, 270]) for (const [width, height, zoom] of [[8, 2, 2], [2, 8, .5]]) {
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < pixels.length / 4; i++) pixels.set([Math.floor(i / width) % 2 * 255, 0, 0, 255], i * 4);
        const view = { width: zoom > 1 ? 6 : 18, height: width * zoom, imageWidth: height, imageHeight: width, zoom, offsetX: 0, offsetY: 0, dpr: 1 };
        setPresentationGeometry(source, view);
        paintFrame(source, { kind: 'rgba8', description: rgbaDescription(width, height), width, height, pixels, rotation });
        const submitted = gpu.gpuDrain(source);
        const screen = new OffscreenCanvas(view.width, view.height).getContext('2d');
        screen.drawImage(document.querySelector('.frame-presentation'), 0, 0);
        const start = (view.width - 4) / 2;
        const red = data => Array.from({ length: 4 }, (_, x) => data[4 * (start + x)]);
        const expected = zoom < 1 ? [128, 128, 128, 128] : rotation === 90 ? [255, 255, 0, 0] : [0, 0, 255, 255];
        const presented = red(screen.getImageData(0, 0, view.width, 1).data);
        await submitted;
        const captured = red(await gpu.gpuCaptureViewport(source));
        cases.push({ rotation, zoom, presented, captured, expected, max: Math.max(delta(presented, expected), delta(captured, expected)) });
      }
      // A fractional pan leaves only the first two columns visible. Moving
      // entirely offscreen must still clear the previous picture.
      for (const offsetX of [-4.25, 10]) {
        setPresentationGeometry(source, {width: 8, height: 2, imageWidth: 4, imageHeight: 2, zoom: 1, offsetX, offsetY: 0, dpr: 1});
        const view = await gpu.gpuCaptureViewport(source);
        const alpha = Array.from({length: 8}, (_, x) => view[x * 4 + 3]);
        const expected = Array.from({length: 8}, (_, x) => offsetX < 0 && x < 2 ? 255 : 0);
        cases.push({offsetX, alpha, max: delta(alpha, expected)});
      }
      setPresentationGeometry(source,geometry);
      paintFrame(source,{kind:'rgba8',description:rgbaDescription(1,1),width:1,height:1,pixels:new Uint8ClampedArray([255,0,0,128])});
      // Flush the command batch and consume the swap texture in the same turn.
      // Waiting for GPU completion first may let the canvas advance to a new texture.
      const submitted = gpu.gpuDrain(source);
      const surface=document.querySelector('.frame-presentation'),mix=new OffscreenCanvas(surface.width,surface.height),ctx=mix.getContext('2d');
      ctx.fillStyle='blue';ctx.fillRect(0,0,mix.width,mix.height);ctx.drawImage(surface,0,0);
      const center=[...ctx.getImageData(16,10,1,1).data],margin=[...ctx.getImageData(0,0,1,1).data];
      await submitted;
      const alpha = read();
      disposePresentation();
      const nativeGpu=navigator.gpu, unavailable=[];
      let paintRejected=false,captureRejected=false;
      for(const [label,api] of [['missing-api',undefined],['missing-adapter',{requestAdapter:async()=>null}],
        ['device-failure',{requestAdapter:async()=>({requestDevice:async()=>{throw Error('Injected device failure');}})}],['missing-context',nativeGpu]]){
        denyContext=label==='missing-context';Object.defineProperty(navigator,'gpu',{value:api,configurable:true});
        let failed=false;try{await gpu.initializeGpuPresentation([source], settings);}catch(error){failed=/WebGPU/.test(error.message);}
        unavailable.push({label,failed});
        try{paintFrame(source,rgba(colors));}catch{paintRejected=true;}
        try{captureFrame(source);}catch{captureRejected=true;}
      }
      const hidden=source.classList.contains('frame-source');
      disposePresentation();HTMLCanvasElement.prototype.getContext=getContext;
      return {draws,cases,native,hdr,rgbaPixels,expected:[...colors],alpha,center,margin,glContexts,eager,unavailable,paintRejected,captureRejected,hidden,surfaces:document.querySelectorAll('.frame-presentation').length};
    });
    for(const r of [...result.cases,...result.native,...result.hdr])assert.ok(r.max<=1,JSON.stringify(r));
    for(const r of result.hdr){assert.equal(r.executor,'webgpu-browser-sdr');assert.equal(r.repeat,0);}
    const retained = { groups: 0, encoders: 5, uniforms: 4, clipped: 5 };
    assert.deepEqual(result.draws, { yuv: retained, rgba: retained, native: { ...retained, groups: 5 } });
    assert.deepEqual(result.rgbaPixels,result.expected);
    assert.deepEqual(result.alpha,[255,0,0,128]);assert.deepEqual(result.center,[128,0,127,255]);assert.deepEqual(result.margin,[0,0,255,255]);
    assert.equal(result.glContexts,0);assert.equal(result.surfaces,0);
    assert.ok(result.unavailable.every(r=>r.failed)&&result.paintRejected&&result.captureRejected&&result.hidden);
    console.log(`PASS ${name}: ${result.cases.length} YUV vectors, native rotations, RGBA alpha, HDR SDR intermediates, explicit unavailable errors without GL/2D fallback`);
    const recovery = await browser.newPage();
    recovery.on('pageerror', error => errors.push(error.message));
    await recovery.route('**/gpu-recovery-test', route => route.fulfill({contentType:'text/html',body:'<div class="frame-stage"><canvas id="source"></canvas></div>'}));
    await recovery.route('**/src/presentation/webgpu-color-surface.mjs*', route => route.fulfill({contentType:'text/javascript',body:`
      import { yuvToRgba } from '/shared/color/yuv-color.ts';
      window.testDevices = []; window.testSurfaces = []; window.releaseGpu = null;
      export async function createExternalSurface(canvas, shared) {
        let resolveLost;
        const device = shared ?? { alive:true, lost:new Promise(resolve => { resolveLost=resolve; }),
          lose(){ if(!this.alive)return;this.alive=false;resolveLost({reason:'unknown',message:'Injected device loss'}); },
          destroy(){this.lose();} };
        if (!shared) window.testDevices.push(device);
        if (window.deadNextDevice && !shared) { window.deadNextDevice=false;device.lose(); }
        if (!shared && (window.testDevices.length === 2 || window.holdNextGpu)) {
          window.holdNextGpu=false;await new Promise(resolve => { window.releaseGpu=resolve; });
        }
        let current, disposed=false;
        const surface = {device,lost:device.lost,errors:[],outputTarget:'sdr',outputFallbackReason:null,nativeHdrAvailable:false,
          nativeHdrReason:'unavailable',outputConfiguration:{displayHdr:false,format:'rgba8unorm',colorSpace:'srgb',toneMapping:'standard'},
          get available(){return device.alive&&!disposed;},setGeometry(){},
          present(frame){if(!this.available)throw Error('Lost');current={...frame,pixels:frame.pixels.slice()};},
          captureSource(target){if(!current)throw Error('No frame');target.width=current.width;target.height=current.height;
            target.getContext('2d').putImageData(new ImageData(yuvToRgba(current.description,current.pixels),current.width,current.height),0,0);return target;},
          clear(){current=null;},dispose(){if(disposed)return;disposed=true;this.clear();if(!shared)device.destroy();}};
        window.testSurfaces.push(surface);return surface;
      }
    `}));
    await recovery.goto(`http://127.0.0.1:${server.httpServer.address().port}/gpu-recovery-test`);
    await recovery.evaluate(async () => {
      const { defaultPresentationSettings } = await import('/src/presentation/presentation-channel.ts');
      const settings = { ...defaultPresentationSettings(), colorMode: 'reference' };
      const gpu = await import('/src/presentation/webgpu-presenter.ts');
      const presenter = await import('/src/presentation/presenter.ts');
      const { yuvFixture } = await import('/test/helpers/yuv-fixture.ts');
      const { SessionResources } = await import('/src/session/resources.ts');
      const source=document.getElementById('source'), f=yuvFixture();
      const frame={kind:'yuv',description:f.description,pixels:f.pixels,width:5,height:3,byteSize:f.pixels.length};
      const resources=new SessionResources();let notices=0;
      presenter.bindPresentationResources(source,resources,()=>{notices++;});
      const geometry={width:100,height:60,imageWidth:100,imageHeight:60,zoom:1,offsetX:0,offsetY:0,dpr:1};
      await gpu.initializeGpuPresentation([source], settings);presenter.setPresentationGeometry(source,geometry);presenter.paintFrame(source,frame);
      const read=()=>[...presenter.captureFrame(source).getContext('2d').getImageData(0,0,5,3).data];
      window.recoveryTest={gpu,settings,presenter,source,resources,frame,expected:read(),read,notices:()=>notices};
      f.pixels.fill(0);window.testDevices[0].lose();
    });
    await recovery.waitForFunction(() => window.releaseGpu && document.getElementById('source').dataset.presentationRecovery === 'recovering');
    const during = await recovery.evaluate(() => {
      const t=window.recoveryTest;let rejected=false;
      try{t.read();}catch{rejected=true;}
      return {rejected,notices:t.notices(),devices:window.testDevices.length,hidden:t.source.classList.contains('frame-source')};
    });
    assert.deepEqual(during,{rejected:true,notices:0,devices:2,hidden:true},'loss never exposes a stale 2D source or reports successful recovery');
    await recovery.evaluate(() => window.releaseGpu());
    await recovery.waitForFunction(() => document.getElementById('source').dataset.presentationRecovery === 'ready');
    assert.deepEqual(await recovery.evaluate(()=>window.recoveryTest.read()),await recovery.evaluate(()=>window.recoveryTest.expected),'rebuild restores retained pixels after the decoder recycled its buffer');
    assert.equal(await recovery.evaluate(()=>window.recoveryTest.notices()),1);
    await recovery.evaluate(()=>window.testDevices[1].lose());
    await recovery.waitForFunction(()=>document.getElementById('source').dataset.presentationRecovery === 'failed');
    assert.equal(await recovery.evaluate(()=>window.testDevices.length),2,'repeated loss stops after one rebuild');
    assert.equal(await recovery.evaluate(()=>{try{window.recoveryTest.read();return false;}catch{return true;}}),true);
    await recovery.evaluate(async () => {
      window.deadNextDevice=true;let rejected=false;
      try{await window.recoveryTest.gpu.initializeGpuPresentation([window.recoveryTest.source], window.recoveryTest.settings);}catch{rejected=true;}
      if(!rejected)throw Error('Already-lost initialization succeeded');
    });
    await recovery.evaluate(() => {
      window.holdNextGpu=true;window.releaseGpu=null;
      window.lateInitialization=window.recoveryTest.gpu.initializeGpuPresentation([window.recoveryTest.source], window.recoveryTest.settings);
    });
    await recovery.waitForFunction(()=>window.releaseGpu);
    const remaining = await recovery.evaluate(() => {
      const t=window.recoveryTest;t.presenter.setPresentationGeometry(t.source,null);t.presenter.disposePresentation();
      window.releaseGpu();
      return window.lateInitialization.then(()=>({bytes:t.resources.totalBytes,live:window.testSurfaces.filter(s=>s.available).length,
        surfaces:document.querySelectorAll('.frame-presentation').length}));
    });
    assert.deepEqual(remaining,{bytes:0,live:0,surfaces:0});
    await recovery.close();
    assert.deepEqual(errors, [], 'presentation reports unavailable resources without uncaught page errors');
    console.log(`PASS ${name}: injected WebGPU loss, paused/latest frame redraw, bounded rebuild and complete resource cleanup`);
    await browser.close(); browser = null;
  }
} finally { await browser?.close(); await server.close(); }
