import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWorker as Worker } from '../helpers/browser-worker-host.ts';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { WorkerRpc } from '../../src/media/workers/worker-rpc.ts';
import type { PacketCommands } from '../../src/media/workers/worker-protocol.ts';
import { tsPictureStream } from '../../shared/media/indexing/ts-packet-index.ts';
import { visiblePixelHash } from '../helpers/visible-pixels.ts';
import {nativeFrames,nativeVisibleHash} from '../helpers/media/native-pixels.ts';
import { loadTsCore } from '../helpers/media/ts-analysis.ts';
import { openJsTsAnalysisInput } from '../../shared/analysis/bitstream/js-ts-input.ts';
import { analyzePicture } from '../../shared/analysis/bitstream/runner.ts';
import { JsContainerEngine } from '../../src/media/decoding/js-container-engine.ts';

test('packet-worker closes an audio observer on engine replacement and explicit dispose', async () => {
  const worker = new Worker(new URL('../../src/media/decoding/packet-worker.ts', import.meta.url));
  const rpc = new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
  const file = new Blob([await readFile('fixtures/ts-analysis/h264-static.ts')]);
  const prepare = async (sourceVersion: string) => {
    const result = await rpc.call('prepare-ts', { input: { file }, sourceVersion });
    assert.equal(result.admitted, true);
  };
  try {
    await prepare('original');
    for (const replace of [true, false]) {
      const port = rpc.connectPacketAudio()!;
      const closed = once(port, 'close', { signal: AbortSignal.timeout(5000) });
      try {
        const ready = once(port, 'message', { signal: AbortSignal.timeout(3000) });
        port.postMessage({ type: 'windows', ptsUs: 0, id: 1 });
        await ready;
        if (replace) await prepare('next');
        else await rpc.call('dispose', {});
        await closed;
      } finally { port.close(); }
    }
  } finally { rpc.terminate(); }
});

test('closing before completeIndex observes cancellation and a real resumed scan error still propagates', async () => {
  const bytes = await readFile('fixtures/video/mpeg2_10s_1280x720.ts');
  let fail = false;
  class FaultyBlob extends Blob {
    override slice(start = 0, end = this.size) {
      const part = super.slice(start, end);
      if (fail) part.arrayBuffer = async () => { throw Error('injected TS input failure'); };
      return part;
    }
  }
  for (const resume of [false, true]) {
    const engine = new JsContainerEngine({ file: new FaultyBlob([bytes]) }, 'test-early-close', { persistent: true });
    try {
      await engine.preparePlayback();
      assert.equal(engine.indexComplete, false);
      if (resume) {
        fail = true;
        await assert.rejects(engine.completeIndex(), /injected TS input failure/);
      }
    } finally { engine.close(); }
    // Let a rejection from the suspended scanner reach node:test if no one observed it.
    await new Promise<void>(resolve => setImmediate(resolve));
    await assert.rejects(engine.completeIndex(), { name: 'MediaOpenError', stage: 'input' });
  }
});

test('progressive local TS pauses before the next GOP, resumes in place and prefetches after scanning', { timeout: 60000 }, async t => {
  const bytes = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=640x360:rate=25','-t','4',
    '-c:v','libx264','-preset','ultrafast','-g','12','-bf','0','-b:v','32M','-minrate','32M','-maxrate','32M','-bufsize','32M',
    '-x264-params','nal-hrd=cbr:filler=1','-f','mpegts','pipe:1'], { maxBuffer: 32 * 1024 ** 2 });
  const file = new Blob([bytes]), slice = file.slice.bind(file), reads: { start: number; end: number }[] = [];
  t.mock.method(file, 'slice', (start = 0, end = file.size) => { reads.push({start,end}); return slice(start,end); });
  const engine = new JsContainerEngine({file}, 'progressive-prefetch', {persistent:true});
  try {
    const core = new URL('../../public/vendor/voidplayer-core/', import.meta.url);
    const init = await engine.open(new URL('voidplayer-core.js',core).href, await readFile(new URL('voidplayer-core.wasm',core)), true);
    assert.equal(init.indexState, 'building', 'exercise the actual bounded startup path');
    assert.equal(init.times.length, 1, 'no closed GOP scan required for first presentation');
    assert.equal(engine.packetIndex, undefined, 'an intermediate timeline is not a complete analysis document');
    const first = await engine.at(init.firstPtsUs);
    first.frame?.close();
    assert.ok(reads.at(-1)!.end < bytes.length / 4);
    const coverage: number[] = [];
    const timing = await engine.completeIndex(data => { if (data.durationUs !== undefined) coverage.push(data.durationUs); });
    assert.equal(timing.times.length, 100);
    assert.equal(engine.indexComplete, true);
    assert.ok(coverage.some(us => us > init.durationUs && us < timing.durationUs), 'a later closed group became playable before EOF');
    let at = 0;
    for (const read of reads) {
      assert.equal(read.start, at, 'no rewind or separate startup scan');
      assert.ok(read.end - read.start <= 256 * 1024, 'background scanning is demand-only');
      at = read.end;
    }
    assert.equal(at, file.size);
    const scanned = reads.length;
    const next = await engine.next(first.pts);
    assert.equal(next?.pts, first.pts + timing.times[1]);
    next?.frame?.close();
    assert.ok(reads.slice(scanned).some(r => r.end - r.start > 256 * 1024), 'sequential playback enables prefetch');
  } finally { engine.close(); }
});

for (const name of ['ts-analysis/h264-padded-long.ts', 'video/mpeg2_10s_1280x720.ts']) {
  test(`TS ${name} can display and advance while the tail is blocked`, { timeout: 30000 }, async () => {
    const bytes = await readFile('fixtures/' + name);
    let release!: () => void, held!: () => void, furthest = 0;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const requested = new Promise<void>(resolve => { held = resolve; });
    class SlowBlob extends Blob {
      override slice(start = 0, end = this.size) {
        furthest = Math.max(furthest, end);
        const result = super.slice(start, end), read = result.arrayBuffer.bind(result);
        if (start > this.size / 4) result.arrayBuffer = async () => { held(); await blocked; return read(); };
        return result;
      }
    }
    const file = new SlowBlob([bytes]), engine = new JsContainerEngine({ file }, name, { persistent: true });
    const core = new URL('../../public/vendor/voidplayer-core/', import.meta.url);
    let completion: ReturnType<typeof engine.completeIndex> | undefined, successor: ReturnType<typeof engine.next> | undefined;
    try {
      const init = await engine.open(new URL('voidplayer-core.js', core).href, await readFile(new URL('voidplayer-core.wasm', core)));
      assert.equal(init.indexState, 'building');
      const first = await engine.at(init.firstPtsUs);
      assert.ok(first.pixels);
      assert.equal(first.packetPicture, undefined);
      first.frame?.close();
      assert.ok(furthest <= 4 * 1024 * 1024);
      const waiting = new Promise<void>(resolve => { engine.onIndexWaiting = value => { if (value) resolve(); }; });
      successor = engine.next(first.pts);
      await waiting;
      completion = engine.completeIndex();
      await requested;
      const next = await successor;
      assert.ok(next && next.pts > first.pts);
      next.frame?.close();
      assert.equal(engine.indexComplete, false);
      release();
      const timing = await completion;
      assert.equal(timing.times.length, 600);
      assert.equal(timing.firstPtsUs, init.firstPtsUs);
      assert.equal(timing.times[1], next.pts - first.pts);
      const again = await engine.at(first.pts);
      assert.equal(again.pts, first.pts);
      again.frame?.close();
    } finally {
      release();
      engine.close();
      await Promise.allSettled([completion, successor]);
    }
  });
}

test('direct TS URL preserves a late Range failure and keeps the primed picture readable', { timeout: 15000 }, async () => {
  const { createServer } = await import('node:http');
  const bytes = await readFile('fixtures/ts-analysis/h264-static.ts');
  let rejected = 0;
  const server = createServer((req, res) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')!;
    if (+a >= 4 * 1024 * 1024) {
      rejected++;
      res.writeHead(503).end();
      return;
    }
    res.writeHead(206, { 'content-range': `bytes ${a}-${b}/${bytes.length}`, etag: '"stable"' }).end(bytes.subarray(+a, +b + 1));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/video.ts`;
  const engine = new JsContainerEngine({ url, size: bytes.length }, 'remote', { persistent: true });
  try {
    const core = new URL('../../public/vendor/voidplayer-core/', import.meta.url);
    const init = await engine.open(new URL('voidplayer-core.js', core).href, await readFile(new URL('voidplayer-core.wasm', core)));
    const first = await engine.at(init.firstPtsUs);
    assert.ok(first.pixels);
    first.frame?.close();
    assert.equal(rejected, 0);
    await assert.rejects(engine.completeIndex(), { stage: 'input', message: /503/ });
    assert.equal(rejected, 1);
    assert.equal(engine.packetIndex, undefined);
    const again = await engine.at(first.pts);
    assert.equal(again.pts, first.pts);
    again.frame?.close();
  } finally {
    engine.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('MPEG-2 library cover stops at the first decoded picture before later transport damage', async () => {
  const { loadServerPlaybackCore } = await import('../../server/playback-core.ts');
  const { decodeCover } = await import('../../server/thumbnail-decode.ts');
  const { fileVersion } = await import('../../server/file-stat.ts');
  const { stat } = await import('node:fs/promises');
  const filePath = resolve('fixtures/video/mpeg2_10s_1280x720.ts');
  const core = await loadServerPlaybackCore(resolve('public/vendor/voidplayer-core'));
  const cover = async (filePath: string) => decodeCover(core, { filePath, fingerprint: fileVersion(await stat(filePath)) });
  const clean = await cover(filePath);
  const dir = await mkdtemp(join(tmpdir(), 'vp-ts-cover-'));
  try {
    const bytes = await readFile(filePath);
    bytes[188 * 3072] = 0;
    const damaged = join(dir, 'tail.ts');
    await writeFile(damaged, bytes);
    const actual = await cover(damaged);
    assert.equal(actual.sourcePtsUs, clean.sourcePtsUs);
    assert.deepEqual(actual.bytes, clean.bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('cold library TS presents and grows using server batches before the complete document arrives', { timeout: 30000 }, async t => {
  const { MediaLibraryIndex } = await import('../../server/library.ts');
  const { createMediaServer } = await import('../../server/app.ts');
  const { ownLibraryIndexReference } = await import('../../src/media/indexing/library-index-reference.ts');
  const { mkdir, copyFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'vp-ts-startup-')), root = join(dir, 'media');
  await mkdir(root);
  await copyFile('fixtures/ts-analysis/h264-static.ts', join(root, 'video.ts'));
  const library = new MediaLibraryIndex([root], { database: join(dir, 'db'), watch: false });
  const server = createMediaServer({ roots: [root], library, onLog() {} });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  let release!: () => void, pending!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atTransfer = new Promise<void>(resolve => { pending = resolve; });
  const call = library.indexJobs.call.bind(library.indexJobs);
  t.mock.method(library.indexJobs, 'call', async (...args: Parameters<typeof call>) => {
    if (args[0] === 'get') { pending(); await gate; }
    return Reflect.apply(call, library.indexJobs, args);
  });
  let engine: JsContainerEngine | undefined;
  try {
    await library.refresh();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin, href: origin + '/' } });
    const { id, version, size } = library.browse().entries[0];
    const input = { url: `${origin}/api/media/${id}/content?v=${version}`, size, library: ownLibraryIndexReference(id, version!) };
    engine = new JsContainerEngine(input, `${id}@${version}`, { persistent: true });
    const core = new URL('../../public/vendor/voidplayer-core/', import.meta.url);
    const init = await engine.open(new URL('voidplayer-core.js', core).href, await readFile(new URL('voidplayer-core.wasm', core)));
    assert.equal(init.indexSource, 'server');
    assert.equal(init.indexState, 'building');
    assert.equal(init.jsIndexPacketsScanned, 0);
    const first = await engine.at(init.firstPtsUs);
    assert.ok(first.pixels);
    first.frame?.close();
    const completed = engine.completeIndex();
    await atTransfer;
    const next = await engine.next(first.pts);
    assert.ok(next && next.pts > first.pts);
    next.frame?.close();
    assert.equal(engine.packetIndex, undefined);
    release();
    const timing = await completed;
    assert.equal(timing.times.length, 600);
    assert.equal(timing.jsIndexPacketsScanned, 0);
    assert.equal(timing.firstPtsUs, first.pts);
    const last = await engine.extract(599);
    assert.ok(last.packetPicture);
    last.frame?.close();
  } finally {
    release();
    engine?.close();
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await library.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('real packet Worker TS engine drains, seeks and shares exact identity with independent codec analysis without container WASM', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'voidplayer-js-ts-engine-'));
  const bytes = await readFile('fixtures/ts-analysis/h264-static.ts');
  const glue = pathToFileURL(resolve('public/vendor/voidplayer-core/voidplayer-core.js')).href;
  // Trap the actual loaded core API, rather than inferring routing from names.
  const wrapper = join(directory, 'packet-only.mjs');
  await writeFile(wrapper, `import load from ${JSON.stringify(glue)}; export default async function(options) { const core = await load(options); core._vp_open = () => { throw new Error('container WASM forbidden'); }; return core; }`);
  const worker = new Worker(new URL('../../src/media/decoding/packet-worker.ts', import.meta.url));
  const rpc = new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
  try {
    const admitted = await rpc.call('prepare-ts', {input:{file:new Blob([bytes])},sourceVersion:'engine-ts-v1'});
    assert.equal(admitted.admitted,true);
    assert.deepEqual(await rpc.call('analysis-index',{}),{packets:600,complete:true});
    const initialized = await rpc.call('init', { container: 'ts', input: { file: new Blob([bytes]) }, sourceVersion: 'engine-ts-v1', preparedTsSession:admitted.session,
      glueURL: pathToFileURL(wrapper).href, wasmBinary: new Uint8Array(await readFile('public/vendor/voidplayer-core/voidplayer-core.wasm')),
      forceWasm: false, threads: 1 }, [], 60000);
    assert.equal(initialized.decoder, 'ffmpeg-wasm', 'Node native-unavailable fallback is packet-fed');
    assert.equal(initialized.codec, 'h264'); assert.equal(initialized.times.length, 600);
    const index = await rpc.call('analysis-ts-index', {});
    assert.equal(index.sourceVersion, 'engine-ts-v1'); assert.equal(index.packets.length, 600);
    assert.equal(initialized.seekAnchorCount,index.packets.filter(packet=>packet.key).length);assert.ok(initialized.seekAnchorCount!>0);
    assert.equal(index.packets.filter(p => p.timing.dts === null).length, 138);
    const checks=[0,3,200,560,599,0],display=checks.map(au=>index.packets.filter(p=>p.ptsUs<index.packets[au].ptsUs).length);
    const expectedFrames=nativeFrames('fixtures/ts-analysis/h264-static.ts',display,'yuv420p',1920*1080*3/2);
    for (const au of checks) {
      const frame = await rpc.call('at', { pts: index.packets[au].ptsUs }); assert.ok(frame);
      assert.deepEqual(frame.packetPicture, { au, configuration: 0, stream: tsPictureStream(index) });
      assert.equal(frame.pts, index.packets[au].ptsUs);
      const position=index.packets.filter(p=>p.ptsUs<index.packets[au].ptsUs).length;
      assert.equal(visiblePixelHash(frame.description, frame.pixels!),nativeVisibleHash(frame.description,expectedFrames.get(position)!), `AU ${au}: full visible planes`);
      frame.frame?.close();
    }
    const ids = new Set<number>();
    let frame = await rpc.call('at', { pts: index.packets[0].ptsUs });
    while (frame) {
      assert.ok(frame.packetPicture); assert.ok(!ids.has(frame.packetPicture.au)); ids.add(frame.packetPicture.au);
      const pts = frame.pts; frame.frame?.close(); frame = await rpc.call('next', { pts });
    }
    assert.equal(ids.size, 600, 'actual complete EOF output, no fabricated index frames');
    const reader = { size: bytes.length, async read(offset: number, length: number) { return bytes.subarray(offset, offset + length); }, close() {} };
    const signal = new AbortController().signal;
    // Worker serialization is metadata, not an authority token: a separate
    // analysis reader fully verifies it, while playback retains its own cursor.
    const analysis = await openJsTsAnalysisInput(reader, index.sourceVersion, signal, index);
    const packet = analysis.packets[560], picture = analysis.picture(packet, index.sourceVersion);
    const core = await loadTsCore(); core._vpd_open = () => { throw new Error('analysis container WASM forbidden'); };
    const result = await analyzePicture(reader, { sourceVersion: index.sourceVersion, sourcePtsUs: packet.pts, normalizedMediaUs: 0, picture }, core, 'engine-test', signal, { input: analysis });
    assert.equal(result.confidence, 'exact'); assert.deepEqual(result.picture, picture);
    const after = await rpc.call('at', { pts: index.packets[560].ptsUs }); assert.ok(after);
    assert.deepEqual(after.packetPicture, { au: picture.au, configuration: picture.configuration, stream: picture.stream });
    after.frame?.close();
    const presentationOrder = [...index.packets].sort((a,b)=>a.ptsUs-b.ptsUs);
    const ranked = await rpc.call('extract', {position:3}); assert.equal(ranked?.packetPicture?.au,presentationOrder[3].au); ranked?.frame?.close();
    await assert.rejects(rpc.call('extract', { position: 600 }), /out of bounds/);
    assert.equal((await rpc.call('analysis-index', {})).complete, true, 'failed input request leaves the source intact');
    await rpc.call('dispose', {});
    await assert.rejects(rpc.call('at', { pts: index.packets[0].ptsUs }), /未初始化/);
  } finally { rpc.terminate();  await rm(directory, { recursive: true, force: true }); }
});

test('admitted multislice and MBAFF TS prepare without a decoder and never claim exact picture identity', async () => {
  for (const name of ['progressive-two-slices.ts','mbaff.ts']) {
    const worker = new Worker(new URL('../../src/media/decoding/packet-worker.ts', import.meta.url));
    const rpc = new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
    try {
      const bytes = await readFile(`fixtures/ts-analysis/${name}`);
      const result=await rpc.call('prepare-ts',{sourceVersion:`admitted-${name}`,input:{file:new Blob([bytes])}},[],60000);
      assert.equal(result.admitted,true);
      assert.equal(result.index.kind,'js-ts-packets');
      assert.equal(result.index.sourceVersion,`admitted-${name}`);
      assert.equal(result.index.exactPictureMapping,false);
      assert.ok(result.index.packets.length>0);
      await rpc.call('dispose', {});
    } finally { rpc.terminate(); }
  }
});


test('real late PSI changes defer the declared combination, while bad CRC remains a hard input failure', async () => {
  const original = new Uint8Array(await readFile('fixtures/ts-analysis/h264-static.ts'));
  let found = -1, sectionStart = 0, sectionEnd = 0;
  for(let at=Math.floor(original.length/2/188)*188;at+188<=original.length;at+=188) {
    if(!(original[at+1]&64)||!(original[at+3]&16))continue;
    let pos=at+4;if(original[at+3]&32)pos+=1+original[pos];if(pos>=at+188)continue;
    pos+=1+original[pos];if(pos+3>=at+188||original[pos]!==2)continue;
    const end=pos+3+((original[pos+1]&15)*256+original[pos+2]);
    if(end<=at+188){found=at;sectionStart=pos;sectionEnd=end;break;}
  }
  assert.ok(found>=0,'actual PMT after the startup prefix');
  for(const badCrc of [false,true]) {
    const bytes=original.slice();bytes[sectionStart+5]^=2;
    let crc=0xffffffff;
    for(const b of bytes.subarray(sectionStart,sectionEnd-4)){crc^=b<<24;for(let i=0;i<8;i++)crc=(crc<<1)^(crc&0x80000000?0x04c11db7:0);}
    new DataView(bytes.buffer).setUint32(sectionEnd-4,(crc>>>0)^(badCrc?1:0));
    const worker=new Worker(new URL('../../src/media/decoding/packet-worker.ts',import.meta.url));
    const rpc=new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
    try {
      const request=rpc.call('prepare-ts',{input:{file:new Blob([bytes])},sourceVersion:'psi-boundary'},[],60000);
      if(badCrc)await assert.rejects(request,/invalid PSI CRC/);
      else {const result=await request;assert.equal(result.admitted,false);if(!result.admitted)assert.match(result.reason,/program-map changes/);}
      await rpc.call('dispose',{});
    } finally {rpc.terminate();}
  }
});

test('native and software first-frame failures release each actual timeline decoder once', async () => {
  const {TsEngine}=await import('../../src/media/decoding/ts-engine.ts');
  const {MediaOpenError}=await import('../../shared/media/io/media-errors.ts');
  const bytes=await readFile('fixtures/ts-analysis/h264-static.ts');
  const closed={native:0,software:0};
  const failed=(name:'native'|'software'):import('../../src/media/decoding/flv-decoder.ts').PacketDecoder=>({
    kind:name==='native'?'webcodecs':'ffmpeg-wasm',reset(){},receive(){return null;},drain:async()=>{},
    async send(){throw new MediaOpenError('decode',`${name} first frame failed`);},close(){closed[name]++;},
  });
  const engine=new TsEngine({file:new Blob([bytes])},'failed-firsts',{
    native:async()=>failed('native'),software:async()=>failed('software'),
  });
  try {await assert.rejects(engine.open('unused-core',undefined,false),/software first frame failed/);}
  finally {engine.close();}
  assert.deepEqual(closed,{native:1,software:1});
  assert.equal(engine.packetIndex,undefined);assert.equal(engine.analysisIndex,undefined);
});

test('real Worker concurrent index requests reject during initialization and remain usable after ready and disposal', async () => {
  const {createServer}=await import('node:http');
  const bytes=await readFile('fixtures/ts-analysis/h264-static.ts');
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const requested=new Promise<void>(resolve=>{entered=resolve;});
  const server=createServer(async(req,res)=>{
    entered();await gate;if(res.destroyed)return;
    const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range??'');
    const start=range?Number(range[1]):0,end=range?Math.min(Number(range[2]),bytes.length-1):bytes.length-1;
    res.writeHead(range?206:200,{'content-length':end-start+1,'accept-ranges':'bytes',etag:'"ts-ready"',
      ...(range?{'content-range':`bytes ${start}-${end}/${bytes.length}`}:{})});res.end(bytes.subarray(start,end+1));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const worker=new Worker(new URL('../../src/media/decoding/packet-worker.ts',import.meta.url));
  const rpc=new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
  try {
    const init=rpc.call('init',{container:'ts',sourceVersion:'ready-race',input:{url:`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/video`,size:bytes.length},
      forceWasm:true,glueURL:pathToFileURL(resolve('public/vendor/voidplayer-core/voidplayer-core.js')).href,
      wasmBinary:new Uint8Array(await readFile('public/vendor/voidplayer-core/voidplayer-core.wasm'))},[],60000);
    void init.catch(()=>{});
    let timer:ReturnType<typeof setTimeout>;
    try {await Promise.race([requested,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('HTTP gate was not entered')),1500);})]);}
    finally{clearTimeout(timer!);}
    const early=await Promise.allSettled([rpc.call('analysis-ts-index',{}),rpc.call('analysis-index',{})]);
    for(const result of early){assert.equal(result.status,'rejected');if(result.status==='rejected')assert.match(String(result.reason),/not ready/);}
    release();await init;
    assert.equal((await rpc.call('analysis-ts-index',{})).packets.length,600);
    assert.deepEqual(await rpc.call('analysis-index',{}),{packets:600,complete:true});
    await rpc.call('dispose',{});
    await assert.rejects(rpc.call('analysis-ts-index',{}),/未初始化/);
    await assert.rejects(rpc.call('analysis-index',{}),/未初始化/);
  } finally {release();rpc.terminate();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('native first-frame decode failure uses real packet WASM with the same verified JS index',async()=>{
  const {TsEngine}=await import('../../src/media/decoding/ts-engine.ts');
  const {MediaOpenError}=await import('../../shared/media/io/media-errors.ts');
  const bytes=await readFile('fixtures/ts-analysis/h264-static.ts');
  const directory=await mkdtemp(join(tmpdir(),'voidplayer-ts-native-failure-'));
  const glue=pathToFileURL(resolve('public/vendor/voidplayer-core/voidplayer-core.js')).href;
  const wrapper=join(directory,'packet-only.mjs');
  await writeFile(wrapper,`import load from ${JSON.stringify(glue)};export default async options=>{const core=await load(options);core._vp_open=()=>{throw Error('container demux forbidden');};return core;};`);
  let nativeClosed=0;
  const engine=new TsEngine({file:new Blob([bytes])},'native-failure-real-wasm',{
    native:async()=>({kind:'webcodecs',reset(){},receive(){return null;},drain:async()=>{},async send(){throw new MediaOpenError('decode','injected native decode failure');},close(){nativeClosed++;}}),
  });
  try {
    const index=await engine.prepare();
    const info=await engine.open(pathToFileURL(wrapper).href,new Uint8Array(await readFile('public/vendor/voidplayer-core/voidplayer-core.wasm')),false);
    assert.equal(info.decoder,'ffmpeg-wasm');assert.equal(nativeClosed,1);assert.equal(engine.packetIndex,index,'fallback retains the actual verified JS index');
    const frame=await engine.at(index.packets[200].ptsUs);
    assert.deepEqual(frame.packetPicture,{au:200,configuration:0,stream:tsPictureStream(index)});
    const position=index.packets.filter(p=>p.ptsUs<index.packets[200].ptsUs).length,expected=nativeFrames('fixtures/ts-analysis/h264-static.ts',[position],'yuv420p',1920*1080*3/2).get(position)!;
    assert.equal(visiblePixelHash(frame.description,frame.pixels!),nativeVisibleHash(frame.description,expected));frame.frame?.close();
  } finally {engine.close();await rm(directory,{recursive:true,force:true});}
});

// These use the actual product packet Worker and actual HTTP Range reads, not
// a fabricated progress heartbeat or the independent server index watchdog.
for(const mode of ['advancing','stalled'] as const)test(`product prepare-ts ${mode} Range scan retains a genuine progress-idle deadline`,{timeout:20000},async()=>{
  const {createServer}=await import('node:http');
  const bytes=mode==='advancing'?execFileSync('ffmpeg',['-v','error','-i','fixtures/video/h264_9s_1920x1080.mp4','-map','0:v:0','-an','-c:v','copy','-frames:v','128','-bsf:v','h264_mp4toannexb','-f','mpegts','pipe:1'],{maxBuffer:8*1024*1024}):await readFile('fixtures/ts-analysis/h264-static.ts');let requests=0;
  const server=createServer((req,res)=>{
    const match=/^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range));assert.ok(match);
    const start=Number(match[1]),end=Math.min(Number(match[2]),bytes.length-1);requests++;
    if(mode==='stalled'&&requests>5)return;
    const timer=setTimeout(()=>{if(!res.destroyed){res.writeHead(206,{'content-range':`bytes ${start}-${end}/${bytes.length}`,'content-length':end-start+1});res.end(bytes.subarray(start,end+1));}},80);
    res.once('close',()=>clearTimeout(timer));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const worker=new Worker(new URL('../../src/media/decoding/packet-worker.ts',import.meta.url));
  const rpc=new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
  const advances:{wall:number;data:any}[]=[];worker.on('message',message=>{if(message.type==='index-progress')advances.push({wall:performance.now(),data:message.data});});
  await assert.rejects(rpc.call('analysis-index',{},[],2000),/not ready/);
  const started=performance.now(),idle=500;
  try{
    const pending=rpc.call('prepare-ts',{input:{url:`http://127.0.0.1:${(server.address() as {port:number}).port}/fixture.ts`,size:bytes.length},sourceVersion:`product-${mode}`},[],idle,true);
    if(mode==='advancing'){
      const result=await pending;assert.equal(result.admitted,true);if(result.admitted)assert.equal(result.index.packets.length,128);
      assert.ok(performance.now()-started>idle*2,'actual scan outlives at least two shortened idle periods');
      assert.ok(advances.length>=3);assert.equal(advances.at(-1)!.data.packets,128);
      assert.ok(advances.some(item=>item.data.scannedBytes===bytes.length));
      for(let i=1;i<advances.length;i++)assert.ok(advances[i].data.bytesRead>=advances[i-1].data.bytesRead,'reported IO is actual monotonic source work');
      await rpc.call('dispose',{});
    }else{
      await assert.rejects(pending,/prepare-ts.*超时/);assert.ok(requests>=2,'real Range request stalls after successful work');
      assert.ok(advances.some(item=>item.data.bytesRead>0),'failure follows real measured work');
      assert.ok(performance.now()-advances.at(-1)!.wall>=idle-20,'no periodic heartbeat renews a stalled reader');
      assert.equal(Reflect.get(rpc,'pending').size,0);await assert.rejects(rpc.call('analysis-ts-index',{}),/超时/);
    }
  }finally{rpc.terminate();await worker.terminate();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('product TS admission abort settles a genuinely held Range request and terminates its own worker',{timeout:10000},async()=>{
  const {createServer}=await import('node:http'),{admitTsMedia}=await import('../../src/media/decoding/js-container-media.ts');
  const bytes=await readFile('fixtures/ts-analysis/h264-static.ts');let entered!:()=>void;const requested=new Promise<void>(resolve=>{entered=resolve;});
  const server=createServer(()=>entered());await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const worker=new Worker(new URL('../../src/media/decoding/packet-worker.ts',import.meta.url));const exited=once(worker,'exit');const abort=new AbortController();
  const pending=admitTsMedia({url:`http://127.0.0.1:${(server.address() as {port:number}).port}/held.ts`,size:bytes.length},{name:'held.ts',size:bytes.length,lastModified:0},'product-cancel',
    {signal:abort.signal,workerFactory:()=>worker as unknown as globalThis.Worker});void pending.catch(()=>{});
  try{
    let timer:ReturnType<typeof setTimeout>;try{await Promise.race([requested,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('held product request did not start')),1500);})]);}finally{clearTimeout(timer!);}
    abort.abort(new Error('cancel owned TS admission'));await assert.rejects(pending,/cancel owned TS admission/);
    let endedTimer:ReturnType<typeof setTimeout>;try{await Promise.race([exited,new Promise<never>((_,reject)=>{endedTimer=setTimeout(()=>reject(new Error('admission did not terminate its owned worker')),1500);})]);}finally{clearTimeout(endedTimer!);}
  }finally{abort.abort();await worker.terminate();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('actual product prepare-ts examines a second same-packet PMT section before any decoder initialization',async()=>{
  const original=new Uint8Array(await readFile('fixtures/ts-analysis/h264-static.ts'));
  let start=-1,end=0,packetAt=0;
  for(let at=0;at+188<=original.length;at+=188){
    if(!(original[at+1]&64)||!(original[at+3]&16))continue;
    let pos=at+4;if(original[at+3]&32)pos+=1+original[pos];if(pos>=at+188)continue;pos+=1+original[pos];
    if(pos+3>=at+188||original[pos]!==2)continue;
    const next=pos+3+((original[pos+1]&15)*256+original[pos+2]);
    if(next+(next-pos)<=at+188){start=pos;end=next;packetAt=at;break;}
  }
  assert.ok(start>=0,'real startup PMT has room for a second complete section');
  for(const mode of ['repeat','changed','crc','adaptation'] as const){
    const bytes=original.slice(),second=bytes.slice(start,end);
    if(mode==='changed'){
      second[5]^=2;let crc=0xffffffff;for(const b of second.subarray(0,-4)){crc^=b<<24;for(let bit=0;bit<8;bit++)crc=(crc<<1)^(crc&0x80000000?0x04c11db7:0);}
      new DataView(second.buffer).setUint32(second.length-4,crc>>>0);
    }else if(mode==='crc')second[second.length-1]^=1;
    bytes.set(second,end);
    if(mode==='adaptation'){bytes[packetAt+3]=(bytes[packetAt+3]&15)|0x30;bytes[packetAt+4]=184;}
    const worker=new Worker(new URL('../../src/media/decoding/packet-worker.ts',import.meta.url)),rpc=new WorkerRpc<PacketCommands>(worker as unknown as globalThis.Worker);
    try{
      const pending=rpc.call('prepare-ts',{input:{file:new Blob([bytes])},sourceVersion:`second-section-${mode}`},[],60000,true);
      if(mode==='crc'||mode==='adaptation')await assert.rejects(pending,mode==='crc'?/invalid PSI CRC/:/invalid PSI adaptation length/);
      else{const result=await pending;assert.equal(result.admitted,mode==='repeat');if(result.admitted)assert.equal(result.index.packets.length,600);else assert.match(result.reason,/program-map changes/);}
      await rpc.call('dispose',{});
    }finally{rpc.terminate();await worker.terminate();}
  }
});
