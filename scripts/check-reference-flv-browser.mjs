import { playbackBenchmarksEnabled, verifyPlaybackPresentation } from './testing/playback-presentation.mjs';
// Real native/WASM decoding through the production facade. Synthetic SDR
// clips isolate policy; hardware/GPU use and high-resolution speed are separate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit } from './testing/browser-engines.mjs';
import { MediaLibraryIndex } from '../server/library.ts';
import { createMediaServer } from '../server/app.ts';

const root = await mkdtemp(path.join(tmpdir(), 'vp-reference-flv-'));
const ffmpegEncoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
const av1Encoder = ffmpegEncoders.includes('libaom-av1') ? 'libaom-av1'
  : ffmpegEncoders.includes('libsvtav1') ? 'libsvtav1' : null;
if (!av1Encoder) throw new Error('reference FLV browser check requires an FFmpeg AV1 encoder (libaom-av1 or libsvtav1).');
const unhex = dump => Buffer.from(dump.split('\n').filter(l => l.includes(': ')).map(l => l.split(': ')[1].split('  ')[0].replaceAll(' ', '')).join(''), 'hex');
const u24 = n => { const b = Buffer.alloc(3); b.writeUIntBE(n & 0xffffff, 0, 3); return b; };
const nativeProbes=new Map();
const tag = (data, time) => { const size = Buffer.alloc(4); size.writeUInt32BE(11 + data.length); return Buffer.concat([Buffer.from([9]), u24(data.length), u24(time), Buffer.from([time >>> 24, 0, 0, 0]), data, size]); };
async function fixture(codec) {
  const file = path.join(root, `${codec}.mp4`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=25', '-t', '3', '-an',
    '-vf', 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    '-c:v', codec === 'h264' ? 'libx264' : codec === 'hevc' ? 'libx265' : av1Encoder, '-threads', '1',
    ...(codec === 'av1' ? (av1Encoder === 'libaom-av1' ? ['-cpu-used', '8'] : ['-preset', '12', '-crf', '45']) : ['-preset', 'ultrafast']), '-g', '25', '-bf', '0',
    '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    ...(codec === 'hevc' ? ['-x265-params', 'pools=1:frame-threads=1:log-level=error', '-tag:v', 'hvc1'] : []), file], { timeout: 30000 });
  const doc = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_packets', '-show_data', '-of', 'json', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
  nativeProbes.set(codec,{width:doc.streams[0].width,height:doc.streams[0].height,description:[...unhex(doc.streams[0].extradata)],packets:doc.packets.slice(0,25).map(p=>({type:p.flags.includes('K')?'key':'delta',timestamp:Math.round(Number(p.pts_time)*1e6),data:[...unhex(p.data)]}))});
  const id = codec === 'h264' ? 7 : codec === 'hevc' ? 12 : 13;
  const parts = [Buffer.from('464c5601010000000900000000', 'hex'), tag(Buffer.concat([Buffer.from([0x10 | id, 0, 0, 0, 0]), unhex(doc.streams[0].extradata)]), 0)];
  for (const packet of doc.packets) {
    const pts = Math.round(Number(packet.pts_time) * 1000) + 2000, dts = Math.round(Number(packet.dts_time) * 1000) + 2000;
    parts.push(tag(Buffer.concat([Buffer.from([(packet.flags.includes('K') ? 0x10 : 0x20) | id, 1]), u24(pts - dts), unhex(packet.data)]), dts));
  }
  await writeFile(path.join(root, `${codec}.flv`), Buffer.concat(parts));
}
let library, server, browser;
try {
  await fixture('h264'); await fixture('hevc'); await fixture('av1');
  library = new MediaLibraryIndex([root], { watch: false }); await library.refresh();
  server = createMediaServer({ library, roots: library.roots, staticDir: path.resolve('dist'), onLog() {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const engine = process.argv[2] ?? 'chromium';
  browser = await (engine === 'webkit' ? webkit : chromium).launch({ headless: true,
    ...(engine === 'chromium' && process.env.CHROME_EXECUTABLE_PATH ? { executablePath: process.env.CHROME_EXECUTABLE_PATH } : {}) });
  let av1NativeCapability;
  async function run({ codec = 'h264', local = false, fault, software = false } = {}) {
    const context = await browser.newContext({locale:'zh-CN'}), page = await context.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      localStorage.setItem('voidplayer.color-mode', 'reference');
      const post = Worker.prototype.postMessage;
      const pending = new WeakMap();
      window.witnesses = [];
      Worker.prototype.postMessage = function(message, ...rest) {
        if (message?.type === 'reference-witness') {
          const data = { core: new URL(message.glueURL).pathname.split('/').at(-1), threads: message.threads, reads: 0 };
          pending.set(this, data);
          window.witnesses.push(data);
        }
        if (message?.type === 'at' && pending.has(this)) pending.get(this).reads++;
        return post.call(this, message, ...rest);
      };
    });
    if (fault) await page.route(/\/assets\/(packet-worker|native-yuv-worker)-.*\.js$/, async route => {
      const response = await route.fetch(); let prefix = '';
      if (fault === 'unsupported' && route.request().url().includes('/packet-worker-')) prefix = 'VideoDecoder.isConfigSupported=async config=>({supported:false,config});';
      if (route.request().url().includes('/native-yuv-worker-')) {
        if (fault === 'readback') prefix = 'VideoFrame.prototype.copyTo=async()=>{throw new DOMException("injected readback refusal","NotSupportedError")};';
        if (fault === 'mismatch') prefix = 'const originalCopy=VideoFrame.prototype.copyTo;VideoFrame.prototype.copyTo=async function(bytes,options){const layout=await originalCopy.call(this,bytes,options);bytes[0]^=1;return layout;};';
      }
      await route.fulfill({ response, body: prefix + await response.text() });
    });
    try {
      await page.goto(base); await page.waitForFunction(() => window.voidPlayer);
      const call = (name, args = {}) => page.evaluate(({ name, args }) => window.voidPlayer.tools.find(t => t.name === name).execute(args), { name, args });
      if (software) await call('set_reference_decode', { decoder: 'software', depth: 2 });
      const loadLibraryItem = async args => {
        try { return await call('load_library_item', args); }
        catch (error) {
          const logs = await call('get_review_logs', { limit: 500 }).catch(() => null);
          const mediaEvents = logs?.events?.filter(e => e.cat === 'media') ?? logs;
          throw new Error(`load_library_item failed: ${error instanceof Error ? error.message : String(error)}; media events: ${JSON.stringify(mediaEvents)}`, { cause: error });
        }
      };
      assert.deepEqual((await call('get_review_session')).referenceDecode, { decoder: software ? 'software' : 'hardware', depth: 2 });
      if (local) {
        await page.locator('#file-A').setInputFiles({ name: 'renamed.bin', mimeType: 'application/octet-stream', buffer: await readFile(path.join(root, `${codec}.flv`)) });
        await page.waitForFunction(() => {
          const s = window.voidPlayer.getState();
          return !s.busy && (s.tracks[0]?.frame || s.error || s.mediaLoad?.state === 'failed');
        });
        const localState = await call('get_review_session');
        assert.ok(localState.tracks[0]?.frame, localState.error ?? JSON.stringify(localState.mediaLoad));
      } else {
        const listing = await call('list_library');
        await loadLibraryItem({ id: listing.entries.find(e => e.name === `${codec}.flv`).id, slot: 'A' });
      }
      const state = await call('get_review_session'), logs = await call('get_review_logs', { limit: 500 });
      const decisions = logs.events.filter(e => e.msg === '原生解码路径探测').flatMap(e => e.data?.decisions ?? []);
      if (fault || software) assert.equal(state.tracks[0].decoder, 'ffmpeg-wasm');
      else if (state.tracks[0].decoder !== 'webcodecs') {
        const refusal = decisions.length && decisions.every(d => d.reason === 'webcodecs-unavailable' || d.reason === 'capability-probe' && !d.supported);
        const gate = logs.events.find(e => e.msg === 'WebCodecs 路径不可用，尝试 WASM 回退');
        const reusedSoftwareWitness = logs.events.some(e => e.msg === '硬件首帧核验失败，复用共享容器索引并切换软件解码器');
        const firstFrameTrace = logs.events.find(e => e.msg === '媒体管线追踪' && e.data?.phase === 'first-frame-ready')?.data;
        const inPlaceSoftwareFallback = state.tracks[0].decoder === 'ffmpeg-wasm'
          && firstFrameTrace?.container === 'flv'
          && firstFrameTrace?.demuxBackend === 'flv-engine'
          && firstFrameTrace?.nativeOpenCount === 1
          && firstFrameTrace?.softwareOpenCount === 0;
        // Playwright WebKit on Linux reports AV1 probe support but ships no AV1
        // decoder: first-frame failure with a working WASM fallback is the platform
        // gap, not an admission bug (see verification notes). Chromium keeps the rule.
        const webkitAv1DecodeGap = engine === 'webkit' && codec === 'av1' && !fault && !software
          && decisions.some(d => d.reason === 'native-failed')
          && state.tracks[0].decoder === 'ffmpeg-wasm';
        assert.ok(refusal || gate || webkitAv1DecodeGap || reusedSoftwareWitness || inPlaceSoftwareFallback, JSON.stringify({ decisions, events: logs.events.filter(e => e.cat === 'media') }));
        let verifiedNativeDecodeGap=false;
        if(codec==='av1'&&!fault&&!software&&!refusal&&!webkitAv1DecodeGap){
          // Check the encoded packets independently, without FLV/source/admission
          // helpers. A successful capability probe alone cannot certify decoding.
          av1NativeCapability??=await page.evaluate(async probe=>{
            let decoder,decoded=0,failure;
            try{
              decoder=new VideoDecoder({output(frame){decoded++;frame.close();},error(error){failure=error.message;}});
              decoder.configure({codec:probe.codec,codedWidth:probe.width,codedHeight:probe.height,
                description:new Uint8Array(probe.description),hardwareAcceleration:'prefer-hardware',optimizeForLatency:true});
              for(const packet of probe.packets)decoder.decode(new EncodedVideoChunk({...packet,data:new Uint8Array(packet.data)}));
              await decoder.flush();return {decoded,failure:failure??null};
            }catch(error){return {decoded,failure:failure??error.message};}
            finally{if(decoder&&decoder.state!=='closed')decoder.close();}
          },{...nativeProbes.get('av1'),codec:decisions.find(d=>d.reason==='capability-probe')?.codec});
          const witnessFallback = logs.events.find(e => e.msg === '硬件首帧核验失败，复用共享容器索引并切换软件解码器')?.data ?? null;
          const verifiedWitnessMismatch = engine === 'webkit' && reusedSoftwareWitness && inPlaceSoftwareFallback
            && /^硬件原始平面未通过软件首帧核对：平面 [012] 的可见样本不一致/.test(witnessFallback?.error ?? '');
          verifiedNativeDecodeGap=!!av1NativeCapability.failure&&decisions.some(d=>d.reason==='native-failed');
          assert.ok(verifiedNativeDecodeGap || verifiedWitnessMismatch,`AV1 admission failed despite a working independent decoder: ${JSON.stringify({av1NativeCapability,gate,witnessFallback,decisions})}`);
          if (verifiedWitnessMismatch) console.log(`WITNESS REFUSAL ${engine} av1: ${JSON.stringify(witnessFallback)}, WASM fallback active`);
          else console.log(`PLATFORM GAP ${engine} av1: independent VideoDecoder failed ${JSON.stringify(av1NativeCapability)}, WASM fallback active`);
        }
        if (webkitAv1DecodeGap) console.log('PLATFORM GAP webkit av1: probe passed but first-frame decode failed, WASM fallback active');
        else if (inPlaceSoftwareFallback) console.log(`IN-PLACE FALLBACK ${codec}: shared FLV demux/index, no second software source open`);
        else console.log(`ADMISSION REFUSAL ${codec}: ${JSON.stringify(gate?.data ?? decisions)}`);
      } else assert.ok(state.tracks[0].output.yuv, 'native source reaches raw YUV output');
      if (software) assert.equal(decisions.length, 0, 'explicit software skips native probing');
      else assert.ok(decisions.length > 0, 'reference hardware actually probes native FLV');
      if (fault === 'readback' || fault === 'mismatch') {
        const failureMatches = e => {
          const reason = e.msg === 'WebCodecs 路径不可用，尝试 WASM 回退' ? e.data?.reason
            : e.msg === '硬件首帧核验失败，复用共享容器索引并切换软件解码器' ? e.data?.error : undefined;
          return fault === 'mismatch' ? /平面 .*样本不一致/.test(reason ?? '') : /injected readback/.test(reason ?? '');
        };
        assert.ok(logs.events.some(failureMatches), 'fallback reports the actual admission failure');
      }
      async function checkWitness(container, decoder) {
        const actual = await page.evaluate(() => window.witnesses.at(-1));
        if (!actual && decoder !== 'webcodecs') return;
        console.log('Reference admission', container, decoder, JSON.stringify(actual));
        assert.equal(actual?.core, 'voidplayer-core.js', 'a temporary witness does not start a pthread pool');
        assert.equal(actual.threads, 1);
        if (decoder === 'webcodecs') assert.equal(actual.reads, 1, 'first presentation consumes the certified native frame');
      }
      await checkWitness('flv', state.tracks[0].decoder);
      for (const ptsUs of [1000000, 0, 500000]) await call('seek_review', { ptsUs });
      assert.equal((await call('get_review_session')).tracks[0].frame.ptsUs, 480000);
      if (!fault && !software && !local && codec === 'h264') {
        // MP4 uses the normal threaded software fallback candidates. The
        // one-frame admission probe must stay independent of that selection.
        const listing = await call('list_library');
        await call('remove_review_track', { slot: 'A' });
        await page.evaluate(() => { window.witnesses = []; });
        await loadLibraryItem({ id: listing.entries.find(e => e.name === 'h264.mp4').id, slot: 'A' });
        await checkWitness('mp4', (await call('get_review_session')).tracks[0].decoder);
      }
      if (!fault && !software && codec === 'av1' && !local) {
        if (!playbackBenchmarksEnabled) await verifyPlaybackPresentation(page);
        else {
        const benchmark = await call('benchmark_review', { durationMs: 1200 });
        console.log(`BENCH ${JSON.stringify(benchmark)}`);
        assert.equal(benchmark.error, null); assert.equal(benchmark.staleAfterPause, false);
        }
      }
      assert.deepEqual(errors, []);
      console.log(`PASS ${engine}: ${codec} ${local ? 'local sniff' : 'remote'} ${fault ?? (software ? 'page software' : 'default hardware')} -> ${state.tracks[0].decoder}`);
    } finally { await context.close(); }
  }
  await run(); await run({ local: true }); await run({ codec: 'hevc' }); await run({ codec: 'hevc', local: true }); await run({ codec: 'av1' }); await run({ codec: 'av1', local: true });
  await run({ software: true });
  // Faults exercise readback and full-plane certification, not just selection.
  if (engine === 'chromium') {
    await run({codec:'av1',fault:'unsupported'});
    // Certification faults must reach a working native decoder, even on hosts
    // whose AV1 implementation fails its independent first-frame probe.
    const certificationCodec=av1NativeCapability?.failure?'h264':'av1';
    await run({codec:certificationCodec,fault:'readback'});
    await run({codec:certificationCodec,fault:'mismatch'});
  }
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  await library?.close(); await rm(root, { recursive: true, force: true });
}
