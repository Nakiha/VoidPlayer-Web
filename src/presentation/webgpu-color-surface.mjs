import { sameGeometry } from './presentation-surface.ts';
import { yuvKernel } from './webgpu-yuv-kernel.mjs';
import { uploadPixelBuffer } from './pixel-upload.ts';
import { resolveYuvColor, validateYuv, yuvCoefficients, chromaOffset } from '../../shared/color/yuv-color.ts';
import { defaultPresentationSettings, presentationChannelCode } from './presentation-channel.ts';
import { captureColorOutput } from '../../shared/color/color-output.ts';
import {hdrDisplayAvailable} from './display-capabilities.ts';
import { hdrTransfer } from '../../shared/color/hdr-policy.ts';
import { validateDescription } from '../../shared/media/frame-description.ts';
import { createBrowserHdrBridge } from './browser-hdr-bridge.mjs';
// One submission per microtask across canvases. Flush before overwriting a
// resource already referenced by queued commands. Frame closure follows submit.
const batches=new WeakMap();
// Programs belong to the device; per-track buffers and retained frames remain private.
const programsByDevice = new WeakMap();
function flush(device){const batch=batches.get(device);if(!batch?.commands.length)return;const commands=batch.commands.splice(0);batch.surfaces.clear();try{device.queue.submit(commands);}finally{for(const close of batch.closes.splice(0))close();}}
function beforeWrite(device,token){if(batches.get(device)?.surfaces.has(token))flush(device);}
function submit(device,token,command){let batch=batches.get(device);if(!batch){batch={commands:[],surfaces:new Set(),closes:[]};batches.set(device,batch);}const schedule=!batch.commands.length;batch.commands.push(command);batch.surfaces.add(token);if(schedule)queueMicrotask(()=>flush(device));}
function retire(device,frame){if(!frame)return;const batch=batches.get(device);if(batch?.commands.length)batch.closes.push(()=>frame.close());else frame.close();}
// Each surface owns two persistent uniforms. Compare words, since the YUV
// parameters include integer offsets and strides packed into float slots.
function uniformWriter(queue, buffer, params) {
  const words = new Uint32Array(params.buffer);
  let previous;
  return () => {
    if (previous) {
      let i = 0;
      while (i < words.length && words[i] === previous[i]) i++;
      if (i === words.length) return;
    }
    queue.writeBuffer(buffer, 0, words);
    previous ??= new Uint32Array(words.length);
    previous.set(words);
  };
}

// Keep fractional edges in the shader. The render pass clears the whole
// attachment even when panning leaves no part of the video in view.
function drawVisible(pass, texture, params, index) {
  const x = params[index], y = params[index + 1];
  const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y));
  const right = Math.min(texture.width, Math.ceil(x + params[index + 2]));
  const bottom = Math.min(texture.height, Math.ceil(y + params[index + 3]));
  if (left >= right || top >= bottom) return;
  if (left || top || right < texture.width || bottom < texture.height) pass.setScissorRect(left, top, right - left, bottom - top);
  pass.draw(3);
}

// Browser-managed frames use external textures. Raw WebCodecs and WASM
// planes share the YUV kernel. Canvas capture is demand-driven.
export async function createExternalSurface(canvas, sharedDevice, mode = 'external', settings = defaultPresentationSettings()) {
  const output = captureColorOutput(settings.colorOutput);
  if (!navigator.gpu) throw new Error('WebGPU unavailable');
  const adapter = sharedDevice ? null : await navigator.gpu.requestAdapter();
  if (!adapter && !sharedDevice) throw new Error('WebGPU adapter unavailable');
  const device = sharedDevice ?? await adapter.requestDevice();
  const adapterInfo = device.adapterInfo ?? adapter?.info;
  const ownsDevice = !sharedDevice;const token={};
  const errors = [];
  let resourceError, reportFailure;
  const failure = new Promise(resolve => { reportFailure = resolve; });
  const onError = e => {
    errors.push(e.error.message);if(errors.length>32)errors.shift();
    resourceError ??= new Error(e.error.message);
    reportFailure(resourceError);
  };
  device.addEventListener('uncapturederror', onError);
  if (!['external','copy','hybrid','planes','webkit-planes'].includes(mode)) throw new Error('Unknown GPU input mode');
  let lost = false, disposed = false, current, copiedTexture, copiedWidth=0, copiedHeight=0, copiedFormat;
  device.lost.then(() => {
    lost = true;
    const batch = batches.get(device);
    if (batch) { batch.commands.length = 0; batch.surfaces.clear(); for (const close of batch.closes.splice(0)) close(); }
  });
  let geometry=null,rotation=0,previewCurrent=false,sdrBridge,captureCanvas,captureContext;
  let enhancement, enhancementCompatible = false;
  const releaseCapture=()=>{
    captureContext?.unconfigure();
    if(captureCanvas)captureCanvas.width=captureCanvas.height=1;
    captureCanvas=captureContext=undefined;
  };
  let context, externalUniform, yuvBuffer, yuvSize=0, yuvUniform, browserHdrBridge;
  const yuvParams = new Float32Array(48), planeInfo = new Uint32Array(yuvParams.buffer);
  const externalParams = new Float32Array(8);
  // The shader auto-layout belongs to a pipeline. Bindings stay valid while
  // its underlying buffer/texture survives, including geometry-only redraws.
  const planeGroups = new Map(), copiedGroups = new Map();
  try {
  context = canvas.getContext('webgpu');
  if (!context) { if(ownsDevice)device.destroy(); throw new Error('WebGPU canvas unavailable'); }
  const sdrFormat=navigator.gpu.getPreferredCanvasFormat();
  const displayHdr=hdrDisplayAvailable();
  let hdrOutput=output.target==='hdr'&&displayHdr&&mode!=='copy';
  let outputFallbackReason=output.target!=='hdr'?null:!displayHdr?'hdr-display-unavailable':mode==='copy'?'hdr-copy-mode-unavailable':null;
  if(hdrOutput){
    device.pushErrorScope('validation');
    try{context.configure({device,format:'rgba16float',colorSpace:'display-p3',toneMapping:{mode:'extended'},alphaMode:'premultiplied'});
      hdrOutput=context.getConfiguration()?.toneMapping?.mode==='extended';
    }catch{hdrOutput=false;}
    const error=await device.popErrorScope();if(error)hdrOutput=false;
  }
  if(output.target==='hdr'&&!hdrOutput&&!outputFallbackReason)outputFallbackReason='hdr-canvas-unavailable';
  if(hdrOutput){try{browserHdrBridge=createBrowserHdrBridge();}catch{browserHdrBridge={available:false,reason:'browser-hdr-float16-unavailable'};}}
  const nativeHdrReason=outputFallbackReason??(browserHdrBridge?.available?null:browserHdrBridge?.reason??'hdr-output-not-requested');
  let screenSdr = !hdrOutput;
  const format=hdrOutput?'rgba16float':sdrFormat;
  if(!hdrOutput)context.configure({device,format,colorSpace:'srgb',alphaMode:'premultiplied'});
  const formats = [...new Set([format, sdrFormat, 'rgba8unorm'])];
  let programs = programsByDevice.get(device);
  if (!programs) { programs = new Map(); programsByDevice.set(device, programs); }
  const programKey = JSON.stringify([mode, hdrOutput, !!browserHdrBridge?.available, formats]);
  let compiling = programs.get(programKey);
  if (!compiling) {
    compiling = (async () => {
      const nativeShader = copied => device.createShaderModule({code:`
        @group(0) @binding(0) var input: ${copied?'texture_2d<f32>':'texture_external'};
        @group(0) @binding(1) var smp: sampler;
        @group(0) @binding(2) var<uniform> geom:array<vec4f,2>;
        struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
        @vertex fn vs(@builtin(vertex_index) i:u32)->V {
          var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
          var o:V; o.p=vec4f(p[i],0,1); o.uv=vec2f((p[i].x+1)*0.5,(1-p[i].y)*0.5); return o;
        }
        fn samplePoint(pixel:vec2f)->vec4f{
          let size=geom[1].yz;let uv=(clamp(pixel,vec2f(0),size-1)+0.5)/size;
          let c=${copied?'textureSampleLevel':'textureSampleBaseClampToEdge'}(input,smp,uv${copied?',0.0':''});
          return vec4f(${hdrOutput?'max':'clamp'}(c.rgb,vec3f(0)${hdrOutput?'':',vec3f(1)'}),c.a);
        }
        @fragment fn fs(v:V)->@location(0) vec4f {
          var uv=(v.p.xy-geom[0].xy)/geom[0].zw;
          if(any(uv<vec2f(0))||any(uv>=vec2f(1))){discard;}
          if(geom[1].x==90){uv=vec2f(uv.y,1-uv.x);}else if(geom[1].x==180){uv=1-uv;}else if(geom[1].x==270){uv=vec2f(1-uv.y,uv.x);}
          let pixel=uv*geom[1].yz-0.5;
          var c:vec4f;
          if(geom[1].w>0){let a=floor(pixel);let w=fract(pixel);c=mix(mix(samplePoint(a),samplePoint(a+vec2f(1,0)),w.x),mix(samplePoint(a+vec2f(0,1)),samplePoint(a+vec2f(1,1)),w.x),w.y);}
          else{c=samplePoint(floor(pixel+0.5));}
          return vec4f(c.rgb*c.a,c.a);
        }`});
      const shader=nativeShader(mode==='copy');
      const compilation = await shader.getCompilationInfo();
      if (compilation.messages.some(m => m.type==='error')) throw new Error(JSON.stringify(compilation.messages));
      const pipelines = new Map();
      for (const target of formats) pipelines.set(target, await device.createRenderPipelineAsync({
        layout:'auto', vertex:{module:shader,entryPoint:'vs'}, fragment:{module:shader,entryPoint:'fs',targets:[{format:target}]},primitive:{topology:'triangle-list'}
      }));
      const bridgePipelines=new Map();
      {
        const module=nativeShader(true);
        for(const target of formats)bridgePipelines.set(target,await device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vs'},fragment:{module,entryPoint:'fs',targets:[{format:target}]},primitive:{topology:'triangle-list'}}));
      }
      const yuvModule=device.createShaderModule({code:yuvKernel});
      const yuvInfo=await yuvModule.getCompilationInfo();if(yuvInfo.messages.some(m=>m.type==='error'))throw new Error(yuvInfo.messages.map(m=>m.message+' at '+m.lineNum).join('\n'));
      const compileYuv = (target, constants = {}) => device.createRenderPipelineAsync({
        layout: 'auto', vertex: { module: yuvModule, entryPoint: 'vs' },
        fragment: { module: yuvModule, entryPoint: 'fs', constants, targets: [{ format: target }] },
        primitive: { topology: 'triangle-list' },
      });
      const [variants, nv12Pipeline] = await Promise.all([
        Promise.all(formats.map(async target => [target, await compileYuv(target)])),
        mode === 'planes' && !hdrOutput ? compileYuv(sdrFormat, { sdrNv12: 1 }) : null,
      ]);
      return { pipelines, bridgePipelines, yuvPipelines: new Map(variants), nv12Pipeline };
    })();
    programs.set(programKey, compiling);
    void compiling.catch(() => { if (programs.get(programKey) === compiling) programs.delete(programKey); });
  }
  const { pipelines, bridgePipelines, yuvPipelines, nv12Pipeline } = await compiling;
  yuvUniform=device.createBuffer({size:192,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  externalUniform=device.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  const writeYuv = uniformWriter(device.queue, yuvUniform, yuvParams);
  const writeExternal = uniformWriter(device.queue, externalUniform, externalParams);
  const sampler = device.createSampler();
  function textureGroup(pipeline, resource) {
    return device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource }, { binding: 1, resource: sampler }, { binding: 2, resource: { buffer: externalUniform } },
    ] });
  }
  function planeGroup(pipeline) {
    let group = planeGroups.get(pipeline);
    if (!group) {
      group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: yuvBuffer } }, { binding: 1, resource: { buffer: yuvUniform } },
      ] });
      planeGroups.set(pipeline, group);
    }
    return group;
  }
  function copiedGroup(pipeline) {
    let group = copiedGroups.get(pipeline);
    if (!group) {
      group = textureGroup(pipeline, copiedTexture.createView());
      copiedGroups.set(pipeline, group);
    }
    return group;
  }
  function render(texture, target, { capture = false, hdrCapture = false, enhanced = null, angle = rotation } = {}) {
    if (resourceError) throw resourceError;
    if (disposed || lost || !current) throw new Error('No live GPU/frame resource');
    beforeWrite(device,token);
    const isYuv=!!current.yuv && !enhanced;
    const copied = !isYuv && (enhanced || current.rgba || previewCurrent || mode === 'copy' || browserHdrBridge?.available && hdrTransfer(current.colorSpace?.transfer));
    const pipeline = isYuv && current.sdrNv12 && target === sdrFormat ? nv12Pipeline
      : (isYuv ? yuvPipelines : copied ? bridgePipelines : pipelines).get(target);
    const params = isYuv ? yuvParams : externalParams, index = isYuv ? 32 : 0;
    if (geometry && !capture) {
      const g = geometry, w = g.imageWidth * g.zoom, h = g.imageHeight * g.zoom;
      params[index] = ((g.width - w) / 2 + g.offsetX) * g.dpr;
      params[index + 1] = ((g.height - h) / 2 + g.offsetY) * g.dpr;
      params[index + 2] = w * g.dpr;
      params[index + 3] = h * g.dpr;
    } else {
      params[index] = params[index + 1] = 0;
      params[index + 2] = texture.width;
      params[index + 3] = texture.height;
    }
    // The shader maps a rotated image rectangle, which can be narrower or
    // wider than the output attachment. Use that same rectangle for readback.
    const inputWidth = enhanced?.width ?? current.displayWidth;
    const inputHeight = enhanced?.height ?? current.displayHeight;
    const linear = params[index + 2] < (angle === 90 || angle === 270 ? inputHeight : inputWidth);
    let group;
    if (isYuv) {
      yuvParams[3] = presentationChannelCode(settings.channel);
      yuvParams[31] = angle;
      yuvParams[29] = Number(linear);
      yuvParams[45] = Number(hdrOutput && (!capture || hdrCapture));
      yuvParams[46] = output.hdrWhiteNits;
      writeYuv();
      group = planeGroup(pipeline);
    } else {
      externalParams[4] = angle;
      externalParams[5] = inputWidth;
      externalParams[6] = inputHeight;
      externalParams[7] = Number(linear);
      writeExternal();
      // Imported textures are tied to a VideoFrame; enhancement textures belong
      // to a different owner. Neither may be kept for the next decoded frame.
      group = enhanced ? textureGroup(pipeline, enhanced.createView()) : copied ? copiedGroup(pipeline)
        : textureGroup(pipeline, device.importExternalTexture({
          source: current, colorSpace: hdrOutput && (!capture || hdrCapture) ? 'display-p3' : 'srgb',
        }));
    }
    const encoder=device.createCommandEncoder();
    const pass=encoder.beginRenderPass({colorAttachments:[{view:texture.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,0]}]});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    drawVisible(pass, texture, params, index);
    pass.end();
    submit(device,token,encoder.finish());
  }
  return {
    get outputTarget(){return screenSdr?'sdr':'hdr';},outputFallbackReason,
    nativeHdrAvailable:!!browserHdrBridge?.available,nativeHdrReason,
    get outputConfiguration(){return {displayHdr,format:screenSdr?sdrFormat:format,colorSpace:screenSdr?'srgb':'display-p3',toneMapping:screenSdr?'standard':'extended'};},
    setGeometry(g, r = rotation) {
      if (sameGeometry(g, geometry) && r === rotation) return;
      geometry = g && { ...g };
      rotation = r;
      if (current && g) this.presentRetained();
    },
    presentRetained(){
      const nextSdr = !hdrOutput || !!current?.rgba || previewCurrent;
      if (screenSdr !== nextSdr) {
        screenSdr = nextSdr;
        context.configure({device,format:screenSdr?sdrFormat:format,colorSpace:screenSdr?'srgb':'display-p3',
          ...(screenSdr?{}:{toneMapping:{mode:'extended'}}),alphaMode:'premultiplied'});
      }
      const w=geometry?Math.max(1,Math.round(geometry.width*geometry.dpr)):canvas.width,h=geometry?Math.max(1,Math.round(geometry.height*geometry.dpr)):canvas.height;
      if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h;
      const texture = context.getCurrentTexture(), target = screenSdr ? sdrFormat : format;
      if (enhancement && screenSdr && enhancementCompatible && (!current.yuv || settings.channel === 'rgb')) {
        const preview = enhancement;
        const enhanced = preview.paint(current, current.displayWidth, current.displayHeight, input => {
          render(input, 'rgba8unorm', { capture: true, angle: 0 });
          flush(device);
        }, outputTexture => {
          render(texture, target, { enhanced: outputTexture });
          flush(device);
        }, () => {
          if (enhancement === preview && current && this.available) {
            try { this.presentRetained(); } catch { /* The normal presenter owns recovery. */ }
          }
        });
        if (enhanced) return;
      } else if (enhancement) enhancement.unsupported();
      render(texture, target);
    },
    attachEnhancement(preview) {
      enhancement?.dispose();
      enhancement = preview;
      const redraw = () => { if (enhancement === preview && current && geometry && this.available) this.presentRetained(); };
      try { redraw(); }
      catch (error) {
        enhancement = undefined;
        preview.dispose();
        throw error;
      }
      return {
        redraw,
        detach: () => {
          if (enhancement !== preview) return;
          enhancement = undefined;
          preview.dispose();
          if (current && geometry && this.available) this.presentRetained();
        },
      };
    },
    redrawChannel(){if(!current?.yuv)return false;this.presentRetained();return true;},
    device, failure, lost: device.lost, adapter: adapterInfo ? {vendor:adapterInfo.vendor,architecture:adapterInfo.architecture,device:adapterInfo.device,description:adapterInfo.description} : null,errors,
    // Own one clone so paused redraw and capture use precisely the same resource.
    present(frame,width=frame.displayWidth,height=frame.displayHeight,preview=false,angle=rotation) {
      beforeWrite(device,token);
      const isYuv=frame.kind==='yuv', isRgba=frame.kind==='rgba8';
      let sdrNv12 = false;
      if (!isYuv && !isRgba && hdrTransfer(frame.colorSpace?.transfer) && !browserHdrBridge?.available) preview = true;
      if(isYuv){
        const d=frame.description,l=d.yuv,plan=resolveYuvColor(d, output.preview);validateYuv(d,frame.pixels.byteLength);
        if(mode==='webkit-planes'&&d.color.matrix==null){plan.matrix='bt709';plan.primaries=d.color.primaries??'bt709';}
        if(!plan.supported)throw new Error('Unsupported raw-plane color contract');
        // An even UV start and row stride keep every byte pair in a single u32.
        // Use the generic pipeline for gamut conversion, HDR and other layouts.
        const uv = l.planes[1];
        sdrNv12 = !!nv12Pipeline && !plan.hdr && plan.primaries !== 'bt2020' && l.semiplanar && l.bitDepth === 8
          && l.subsampleX === 1 && l.subsampleY === 1 && uv.offset % 2 === 0 && uv.stride % 2 === 0;
        const length=Math.ceil(frame.pixels.byteLength/4)*4;
        if(length>device.limits.maxStorageBufferBindingSize)throw new Error('YUV frame exceeds storage budget');
        if(yuvSize!==length){planeGroups.clear();yuvBuffer?.destroy();yuvBuffer=device.createBuffer({size:length,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});yuvSize=length;}
        uploadPixelBuffer(device.queue,yuvBuffer,frame.pixels);
        yuvParams.fill(0);
        yuvParams.set([d.width,d.height,plan.primaries==='bt2020'?3:mode==='hybrid'?(plan.primaries==='smpte170m'?1:plan.primaries==='bt470bg'?2:0):0,presentationChannelCode(settings.channel),d.visibleRect.x,d.visibleRect.y,2**l.subsampleX,2**l.subsampleY,l.bitDepth>8?2:1,l.bitShift,Number(l.semiplanar),2**l.bitDepth-1]);
        for (let i = 0; i < l.planes.length; i++) {
          const p = l.planes[i], base = 12 + i * 4;
          planeInfo[base] = p.offset;
          planeInfo[base + 1] = p.stride;
          planeInfo[base + 2] = p.width;
          planeInfo[base + 3] = p.height;
        }
        yuvParams.set([2**(l.bitDepth-8),Number(plan.fullRange),...yuvCoefficients(plan.matrix),mode==='hybrid'&&plan.transfer==='bt709'?1.961:0,0,Number(mode==='webkit-planes'&&l.bitDepth===8),0],24);
        yuvParams.set(chromaOffset(l),36);
        if(plan.hdrPolicy){const p=plan.hdrPolicy;yuvParams.set([p.sourcePeakNits,p.exposureWhiteNits,p.hlgDisplayPeakNits,p.hlgSystemGamma],40);yuvParams[44]=plan.hdr==='pq'?1:2;}
        width??=d.width;height??=d.height;
      }
      if (isRgba) validateDescription(frame.description, frame.pixels?.byteLength);
      const next=isYuv||isRgba?{yuv:isYuv,rgba:isRgba,sdrNv12,displayWidth:frame.description.width,displayHeight:frame.description.height,close(){}}:frame.clone();
      const previous=current, previousPreview=previewCurrent, previousRotation=rotation;
      rotation = angle;
      const previousCompatibility = enhancementCompatible;
      current=next;previewCurrent=preview;
      enhancementCompatible = !preview && !isRgba && !hdrTransfer(frame.colorSpace?.transfer)
        && !hdrTransfer(frame.description?.color.transfer) && !hdrTransfer(frame.description?.sourceColor?.transfer);
      width??=next.displayWidth;height??=next.displayHeight;
      try {if(!geometry){if(canvas.width!==width)canvas.width=width;if(canvas.height!==height)canvas.height=height;}
        const bridge=!isYuv&&!isRgba&&!preview&&browserHdrBridge?.available&&hdrTransfer(current.colorSpace?.transfer);
        if(!isYuv&&(isRgba||preview||mode==='copy'||bridge)){
          const w=current.displayWidth,h=current.displayHeight;
          const textureFormat=bridge?'rgba16float':'rgba8unorm';
          if(!copiedTexture||copiedWidth!==w||copiedHeight!==h||copiedFormat!==textureFormat){
            copiedGroups.clear();
            copiedTexture?.destroy();copiedTexture=device.createTexture({size:[w,h],format:textureFormat,usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT});copiedWidth=w;copiedHeight=h;copiedFormat=textureFormat;
          }
          if (isRgba) {
            device.queue.writeTexture({texture:copiedTexture}, frame.pixels, {bytesPerRow:w*4}, [w,h]);
          } else {
            let input = bridge ? browserHdrBridge.draw(current) : current;
            if (preview) {
              sdrBridge ??= new OffscreenCanvas(1,1);
              if(sdrBridge.width!==w)sdrBridge.width=w;if(sdrBridge.height!==h)sdrBridge.height=h;
              const ctx=sdrBridge.getContext('2d',{colorSpace:'srgb'});
              if(!ctx)throw new Error('Browser SDR conversion unavailable');
              ctx.globalCompositeOperation='copy';ctx.drawImage(current,0,0);input=sdrBridge;
            }
            device.queue.copyExternalImageToTexture({source:input},{texture:copiedTexture,colorSpace:bridge||!preview&&hdrOutput?'display-p3':'srgb',premultipliedAlpha:false},[w,h]);
          }
        }
        this.presentRetained();
      } catch(e) {current=previous;previewCurrent=previousPreview;rotation=previousRotation;enhancementCompatible=previousCompatibility;next.close();throw e;}
      retire(device,previous);
    },
    get available(){return !lost&&!disposed&&!resourceError;},
    clear(){flush(device);planeGroups.clear();copiedGroups.clear();releaseCapture();enhancement?.clear();current?.close();current=undefined;yuvBuffer?.destroy();yuvBuffer=undefined;yuvSize=0;copiedTexture?.destroy();copiedTexture=undefined;browserHdrBridge?.dispose?.();if(sdrBridge)sdrBridge.width=sdrBridge.height=1;},
    captureSource(target) {
      if(!current)throw new Error('No frame');
      const swap=rotation===90||rotation===270;
      const w=swap?current.displayHeight:current.displayWidth,h=swap?current.displayWidth:current.displayHeight;
      target.width=w;target.height=h;const out=target.getContext('2d',{colorSpace:'srgb'});
      if(!current.yuv&&hdrTransfer(current.colorSpace?.transfer)){
        out.save();out.clearRect(0,0,w,h);out.translate(w/2,h/2);out.rotate(rotation*Math.PI/180);out.drawImage(current,-current.displayWidth/2,-current.displayHeight/2,current.displayWidth,current.displayHeight);out.restore();return target;
      }
      captureCanvas??=new OffscreenCanvas(w,h);
      if(captureCanvas.width!==w)captureCanvas.width=w;
      if(captureCanvas.height!==h)captureCanvas.height=h;
      const scratch=captureCanvas,ctx=captureContext??=scratch.getContext('webgpu');
      ctx.configure({device,format:sdrFormat,colorSpace:'srgb',alphaMode:'premultiplied'});
      try{
        render(ctx.getCurrentTexture(), sdrFormat, { capture: true });flush(device);
        out.clearRect(0,0,w,h);out.drawImage(scratch,0,0);
        // Canvas2D may defer consuming the WebGPU swap texture. Complete this
        // explicit capture before unconfiguring its temporary GPU context.
        // Only a synchronization point is needed. The caller reads its chosen
        // region later. Avoid allocating an entire throwaway RGBA image here.
        out.getImageData(0, 0, 1, 1);
        return target;
      }finally{ctx.unconfigure();}
    },
    async capture(viewport=false) {
      if(!current)throw new Error('No frame');
      if(!current.yuv&&hdrTransfer(current.colorSpace?.transfer)){
        const target=new OffscreenCanvas(1,1);this.captureSource(target);
        if(!viewport)return target.getContext('2d').getImageData(0,0,target.width,target.height).data;
        const scaled=new OffscreenCanvas(canvas.width,canvas.height),ctx=scaled.getContext('2d');
        const g=geometry,w=g?g.imageWidth*g.zoom*g.dpr:canvas.width,h=g?g.imageHeight*g.zoom*g.dpr:canvas.height;
        ctx.imageSmoothingEnabled = w < target.width;
        ctx.drawImage(target,g?((g.width-g.imageWidth*g.zoom)/2+g.offsetX)*g.dpr:0,g?((g.height-g.imageHeight*g.zoom)/2+g.offsetY)*g.dpr:0,w,h);
        return ctx.getImageData(0,0,scaled.width,scaled.height).data;
      }
      const swap=rotation===90||rotation===270;
      const width=viewport?canvas.width:swap?current.displayHeight:current.displayWidth,height=viewport?canvas.height:swap?current.displayWidth:current.displayHeight,row=Math.ceil(width*4/256)*256;
      const texture=device.createTexture({size:[width,height],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
      const buffer=device.createBuffer({size:row*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      try {
        render(texture, 'rgba8unorm', { capture: !viewport });
        const encoder=device.createCommandEncoder();encoder.copyTextureToBuffer({texture},{buffer,bytesPerRow:row},[width,height]);submit(device,token,encoder.finish());
        flush(device);await buffer.mapAsync(GPUMapMode.READ);
        const mapped=new Uint8Array(buffer.getMappedRange()),pixels=new Uint8ClampedArray(width*height*4);
        for(let y=0;y<height;y++)pixels.set(mapped.subarray(y*row,y*row+width*4),y*width*4);
        buffer.unmap();return pixels;
      } finally {buffer.destroy();texture.destroy();}
    },
    // Diagnostic only: extended Display-P3 code values, not a screen capture
    // or evidence that the physical monitor reached a particular luminance.
    async captureHdrPixels(){
      if(!hdrOutput||screenSdr||!current)throw new Error('No extended HDR surface');
      const swap=rotation===90||rotation===270,width=swap?current.displayHeight:current.displayWidth,height=swap?current.displayWidth:current.displayHeight;
      const row=Math.ceil(width*8/256)*256,texture=device.createTexture({size:[width,height],format:'rgba16float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
      const buffer=device.createBuffer({size:row*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      try{
        render(texture, 'rgba16float', { capture: true, hdrCapture: true });
        const encoder=device.createCommandEncoder();encoder.copyTextureToBuffer({texture},{buffer,bytesPerRow:row},[width,height]);submit(device,token,encoder.finish());flush(device);
        await buffer.mapAsync(GPUMapMode.READ);const raw=new Uint16Array(buffer.getMappedRange()),out=new Float32Array(width*height*4);
        const half=v=>{const sign=v&32768?-1:1,exponent=(v>>10)&31,fraction=v&1023;return sign*(exponent===0?fraction*2**-24:exponent===31?fraction?NaN:Infinity:(1+fraction/1024)*2**(exponent-15));};
        for(let y=0;y<height;y++)for(let x=0;x<width*4;x++)out[(y*width*4)+x]=half(raw[y*row/2+x]);
        buffer.unmap();return out;
      }finally{buffer.destroy();texture.destroy();}
    },
    drain:()=>{flush(device);return device.queue.onSubmittedWorkDone();},
    dispose(){if(disposed)return;flush(device);planeGroups.clear();copiedGroups.clear();disposed=true;releaseCapture();enhancement?.dispose();enhancement=undefined;current?.close();current=undefined;yuvBuffer?.destroy();yuvUniform?.destroy();externalUniform?.destroy();copiedTexture?.destroy();browserHdrBridge?.dispose?.();if(sdrBridge)sdrBridge.width=sdrBridge.height=1;context.unconfigure();device.removeEventListener('uncapturederror',onError);if(ownsDevice)device.destroy();}
  };
  } catch(error) {
    current?.close();yuvBuffer?.destroy();yuvUniform?.destroy();externalUniform?.destroy();copiedTexture?.destroy();browserHdrBridge?.dispose?.();if(sdrBridge)sdrBridge.width=sdrBridge.height=1;context?.unconfigure();
    device.removeEventListener('uncapturederror',onError);if(ownsDevice)device.destroy();
    throw error;
  }
}

export function wasmVideoFrame(frame,resolveYuvColor,validateYuv) {
  const d=frame.description,l=d.yuv;
  if(frame.kind!=='yuv'||!frame.pixels||!l)throw new Error('Experiment requires original WASM YUV');
  validateYuv(d,frame.pixels.byteLength);
  const plan=resolveYuvColor(d);
  if(!plan.supported)throw new Error('Experiment is SDR only');
  if(l.bitShift!==0||![8,10,12].includes(l.bitDepth)||l.subsampleX>1||(!l.subsampleX&&l.subsampleY))throw new Error('YUV layout has no direct VideoFrame mapping');
  if(l.semiplanar&&(l.bitDepth!==8||l.subsampleX!==1||l.subsampleY!==1))throw new Error('Only NV12 semiplanar mapping supported');
  const base=l.subsampleX?(l.subsampleY?'I420':'I422'):'I444';
  const format=l.semiplanar?'NV12':base+(l.bitDepth===8?'':`P${l.bitDepth}`);
  // Preserve actual tags. Browser constructor support is tested, never silently
  // replace rejected tags or truncate high-bit-depth data.
  const resource=new VideoFrame(frame.pixels,{format,codedWidth:d.codedWidth,codedHeight:d.codedHeight,
    visibleRect:d.visibleRect,displayWidth:d.width,displayHeight:d.height,timestamp:frame.sourcePtsUs,
    layout:l.planes.map(({offset,stride})=>({offset,stride})),
    colorSpace:{matrix:plan.matrix,primaries:plan.primaries,transfer:plan.transfer,fullRange:plan.fullRange}});
  return resource;
}
