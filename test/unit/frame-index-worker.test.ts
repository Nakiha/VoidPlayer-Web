import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MediaLibraryIndex } from '../../server/library.ts';
import { demuxFlv, FlvReader } from '../../shared/media/containers/flv-demux.ts';
import { serializeFlvIndex } from '../../shared/media/indexing/flv-index-cache.ts';
import { syntheticFlv } from '../flv-fixture.ts';
import { FLV_MEDIA_INDEX_IDENTITY } from '../../shared/media/indexing/media-index-identity.ts';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';

for(const kind of ['database','build'] as const)test(`runtime ${kind} termination rejection remains observed and blocks queued replacement work`,async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'vp-runtime-index-stop-')),database=path.join(root,'library.sqlite');
  const library=new MediaLibraryIndex([],{database,watch:false}),jobs=library.indexJobs as any;
  let worker:Worker|undefined,stop:(()=>Promise<number>)|undefined;
  try{
    const failure=kind==='build'?undefined:Error('injected stop failure');
    if(kind==='database'){
      const result=jobs.call('epoch').then(()=>null,(error:Error)=>error);worker=jobs.worker;stop=worker!.terminate.bind(worker);
      worker!.terminate=async()=>{throw failure;};worker!.emit('messageerror');assert.match((await result).message,/反序列化/);
    }else{
      worker=new Worker(new URL('../helpers/index-ownership-worker.ts',import.meta.url),{workerData:{database}});await once(worker,'message');stop=worker.terminate.bind(worker);
      worker.terminate=async()=>{throw failure;};let starts=0;jobs.createBuildWorker=()=>{starts++;return worker;};
      const request={id:'a'.repeat(24),version:'b'.repeat(24),epoch:0,size:1,filePath:'unused',identity:FLV_MEDIA_INDEX_IDENTITY};
      const active=jobs.startBuild(request),queued=jobs.startBuild({...request,id:'c'.repeat(24)});
      const activeRejected=assert.rejects(active.promise,e=>e===failure),queuedRejected=assert.rejects(queued.promise,(e:any)=>e.code==='index-stop-uncertain');
      worker.emit('messageerror');await Promise.all([activeRejected,queuedRejected]);assert.equal(starts,1);assert.equal(jobs.buildQueue.length,0);
    }
    await new Promise(r=>setImmediate(r));assert.ok(jobs.stoppingWorkers.has(worker));assert.notEqual(worker!.threadId,-1);
    await assert.rejects(jobs.call('epoch'),(e:any)=>e.code==='index-stop-uncertain');
    assert.throws(()=>jobs.acquireUpload(),(e:any)=>e.code==='index-stop-uncertain');
    await assert.rejects(library.close(),AggregateError);assert.throws(()=>new MediaLibraryIndex([],{database,watch:false}),/另一个实例/);
  }finally{await stop?.();try{await library.close();}catch{}(library as any).store.close();await rm(root,{recursive:true,force:true});}
});

test('identity-aware cache RPC checks media version and clear epoch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vp-index-worker-')); await mkdir(path.join(root, 'media'));
  const bytes = syntheticFlv(), file = path.join(root, 'media', 'one.flv'); await writeFile(file, bytes);
  const library = new MediaLibraryIndex([path.join(root, 'media')], { watch: false });
  try {
    await library.refresh(); let entry = library.browse().entries[0];
    const reader = new FlvReader({ file: new Blob([bytes]) });
    const index = serializeFlvIndex(await demuxFlv(reader), bytes.length); reader.close();
    const put = async (epoch: number, target = entry, value: unknown = index) => {
      const body = new TextEncoder().encode(JSON.stringify({ epoch, index: value }));
      return library.indexJobs.call('put', {
        id: target.id, version: target.version!, size: target.size, identity: FLV_MEDIA_INDEX_IDENTITY, bytes: body,
      }, [body.buffer]);
    };
    await put(0);
    library.frameIndexes.remove();
    await assert.rejects(put(0), /清理/);
    assert.equal(library.frameIndexes.list().count, 0);
    await writeFile(file, Buffer.concat([bytes, Buffer.from([0])])); await library.refresh();
    await assert.rejects(put(1, entry), /改变/);
    await writeFile(file, bytes); await library.refresh(); entry = library.browse().entries[0];
    await put(1);
    const [encoded, present, epoch] = await Promise.all([
      library.indexJobs.call('get', { id: entry.id, version: entry.version!, identity: FLV_MEDIA_INDEX_IDENTITY }),
      library.indexJobs.call('has', { id: entry.id, version: entry.version!, identity: FLV_MEDIA_INDEX_IDENTITY }),
      library.indexJobs.call('epoch'),
    ]);
    assert.equal(present, true);
    assert.equal(epoch, 1);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(encoded)), { epoch: 1, index });
  } finally { await library.close(); await rm(root, { recursive: true, force: true }); }
});

test('manifest identity keeps FLV and FFmpeg payloads separate for one media version', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vp-ffmpeg-index-worker-'));
  const mediaRoot = path.join(root, 'media');
  await mkdir(mediaRoot);
  const file = path.join(mediaRoot, 'one.flv'), media = syntheticFlv();
  await writeFile(file, media);
  const library = new MediaLibraryIndex([mediaRoot], { watch: false });
  try {
    await library.refresh();
    const entry = library.browse().entries[0];
    const records = Buffer.alloc(96);
    records.writeBigInt64LE(10n, 0); records.writeBigInt64LE(9n, 8); records.writeBigInt64LE(3000n, 16);
    records.writeBigInt64LE(0n, 24); records.writeInt32LE(100, 32); records.writeUInt32LE(3, 36);
    records.writeBigInt64LE(20n, 48); records.writeBigInt64LE(19n, 56); records.writeBigInt64LE(3000n, 64);
    records.writeBigInt64LE(-1n, 72); records.writeInt32LE(50, 80); records.writeUInt32LE(0, 84);
    records.writeBigUInt64LE(0n, 40); records.writeBigUInt64LE(1n, 88);
    const ffmpegIdentity = { kind: 'ffmpeg' as const, streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) };
    const ffmpegDocument = {
      schema: 3, kind: 'ffmpeg-container', size: entry.size, codec: 'mpeg2video',
      timeBaseNum: 1, timeBaseDen: 90000, width: 1280, height: 720,
      streamIndex: 0, indexerBuild: ffmpegIdentity.indexerBuild,
      recordBytes: 48, count: 2, firstPts: '10', originVerified: false, records: records.toString('base64'),
    };
    const flvReader = new FlvReader({ file: new Blob([media]) });
    const flvDocument = serializeFlvIndex(await demuxFlv(flvReader), media.length); flvReader.close();
    const put = async (identity: typeof ffmpegIdentity | typeof FLV_MEDIA_INDEX_IDENTITY, document: unknown) => {
      const body = new TextEncoder().encode(JSON.stringify({ epoch: 0, index: document }));
      await library.indexJobs.call('put', {
        id: entry.id, version: entry.version!, size: entry.size, identity, bytes: body,
      }, [body.buffer]);
    };
    await put(ffmpegIdentity, ffmpegDocument);
    await put(FLV_MEDIA_INDEX_IDENTITY, flvDocument);
    const encoded = await library.indexJobs.call('get', {
      id: entry.id, version: entry.version!, identity: ffmpegIdentity,
    });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(encoded)), { epoch: 0, index: ffmpegDocument });
    assert.equal(library.frameIndexes.has(entry.id, entry.version!, 'ffmpeg', ffmpegIdentity), true);
    assert.equal(library.frameIndexes.has(entry.id, entry.version!, 'flv'), true);
    assert.equal(library.frameIndexes.list().count, 2);
  } finally { await library.close(); await rm(root, { recursive: true, force: true }); }
});

test('server index request and responder compile-time negative contracts remain enforced', () => {
  const result = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('database Worker messageerror rejects every pending RPC and isolates late events from recovery', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vp-db-messageerror-'));
  const library = new MediaLibraryIndex([], { database: path.join(root, 'index.sqlite'), watch: false });
  const jobs = library.indexJobs;
  try {
    const first = jobs.call('epoch').then(() => null, error => error as Error);
    const second = jobs.call('epoch').then(() => null, error => error as Error);
    const worker = (jobs as any).worker as import('node:worker_threads').Worker;
    const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()));
    worker.emit('messageerror', new Error('injected invalid database reply'));
    assert.equal((jobs as any).worker, undefined);
    assert.equal((jobs as any).pending.size, 0);
    const recovery = jobs.call('epoch');
    const next = (jobs as any).worker;
    assert.notEqual(next, worker);
    // The old worker is still terminating; its event cannot reject the new
    // generation's pending request or replace its database owner.
    worker.emit('messageerror', new Error('late old database reply'));
    assert.equal((jobs as any).worker, next);
    assert.equal(await recovery, 0);
    for (const error of await Promise.all([first, second])) {
      assert.ok(error instanceof Error);
      assert.match(error.message, /消息无法反序列化/);
    }
    await exited;
    assert.equal((jobs as any).pending.size, 0);
  } finally { await library.close(); await rm(root, { recursive: true, force: true }); }
});

test('build Worker messageerror rejects joined demand and releases the queued independent build', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vp-build-messageerror-'));
  const mediaRoot = path.join(root, 'media'); await mkdir(mediaRoot);
  const bytes = syntheticFlv(), filePath = path.join(mediaRoot, 'one.flv'), queuedPath = path.join(mediaRoot, 'two.flv');
  await writeFile(filePath, bytes); await writeFile(queuedPath, bytes);
  const library = new MediaLibraryIndex([mediaRoot], { watch: false });
  try {
    await library.refresh();
    const entries = library.browse().entries, entry = entries.find(item => item.name === 'one.flv')!, queuedEntry = entries.find(item => item.name === 'two.flv')!, jobs = library.indexJobs;
    assert.ok(entry.version); assert.ok(queuedEntry.version);
    const epoch = await jobs.call('epoch') as number;
    const request = { id: entry.id, version: entry.version, size: entry.size, filePath, epoch, identity: FLV_MEDIA_INDEX_IDENTITY };
    const active = jobs.startBuild(request), joined = jobs.startBuild(request);
    assert.equal(active.promise, joined.promise);
    const rejected = active.promise.then(() => null, error => error as Error);
    const worker = [...(jobs as any).buildWorkers][0] as import('node:worker_threads').Worker;
    assert.ok(worker);
    let physicallyExited=false;
    const exited = new Promise<void>(resolve => worker.once('exit', () => {physicallyExited=true;resolve();}));
    const queued = jobs.startBuild({ ...request, id: queuedEntry.id, version: queuedEntry.version, size: queuedEntry.size, filePath: queuedPath });
    const queuedResult = queued.promise.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as Error }));
    assert.equal((jobs as any).buildQueue.length, 1);
    worker.emit('messageerror', new Error('injected invalid build reply'));
    assert.equal((jobs as any).buildWorkers.has(worker), true, 'termination request does not release physical worker capacity');
    const error = await rejected; assert.ok(error instanceof Error); assert.match(error.message, /消息无法反序列化/);
    assert.equal(physicallyExited,true,'joined demand rejects only after the failed Worker really exits');
    assert.equal((jobs as any).buildWorkers.has(worker),false);
    const result = await queuedResult; assert.equal(result.error, undefined); assert.equal(result.value.built, true);
    await exited;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((jobs as any).activeBuilds, 0);
    assert.equal((jobs as any).buildQueue.length, 0);
    assert.equal((jobs as any).buildWorkers.size, 0);
    assert.equal((jobs as any).builds.size, 0);
    // The failed deduplication key must be reusable, not a poisoned promise.
    assert.equal((await jobs.startBuild(request).promise).built, true);
  } finally { await library.close(); await rm(root, { recursive: true, force: true }); }
});

test('build results must be complete, source-bound and drained on malformed Worker messages', async t => {
  const library = new MediaLibraryIndex([], { watch: false });
  t.after(() => library.close());
  const jobs = library.indexJobs;
  const request = {
    id: 'a'.repeat(24), version: 'v1', filePath: 'never-opened.flv', size: 100, epoch: 0, identity: FLV_MEDIA_INDEX_IDENTITY,
  };
  let seen = 0;
  for (const message of [{ value: { built: true, epoch: 1 } }, { value: {} }, { type: 'progress', data: null }]) {
    const active = jobs.startBuild(request, { onProgress: () => seen++ });
    const worker = [...Reflect.get(jobs, 'buildWorkers')][0] as Worker;
    const rejected = assert.rejects(active.promise, /索引构建.*无效/);
    worker.emit('message', message);
    await rejected;
    assert.equal(worker.threadId, -1, 'invalid messages cannot release the build slot before Worker exit');
  }
  assert.equal(seen, 0);
});

for (const terminal of ['messageerror', 'error'] as const) {
  test(`settled build ${terminal} ignores queued progress/update messages without allocating a timer`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'vp-build-late-progress-'));
    const mediaRoot = path.join(root, 'media'); await mkdir(mediaRoot);
    const bytes = syntheticFlv(), filePath = path.join(mediaRoot, 'one.flv'); await writeFile(filePath, bytes);
    const library = new MediaLibraryIndex([mediaRoot], { watch: false });
    let timeout;
    try {
      await library.refresh(); const entry = library.browse().entries[0]; assert.ok(entry.version);
      const jobs = library.indexJobs, epoch = await jobs.call('epoch') as number;
      let progress = 0, updates = 0;
      timeout = t.mock.method(globalThis, 'setTimeout');
      const active = jobs.startBuild({ id: entry.id, version: entry.version, size: entry.size, filePath, epoch, identity: FLV_MEDIA_INDEX_IDENTITY },
        { onProgress: () => progress++, onUpdate: () => updates++ });
      const rejected = assert.rejects(active.promise, /injected|反序列化/);
      const worker = [...(jobs as any).buildWorkers][0] as import('node:worker_threads').Worker;
      const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()));
      const message = (packets: number) => ({ type: 'progress', data: { phase: 'scan', packets, scannedBytes: packets * 10, totalBytes: bytes.length } });
      worker.emit('message', message(1)); assert.equal(progress, 1);
      worker.emit(terminal, new Error('injected mid-build failure'));
      const allocated = timeout.mock.callCount(), before = { progress, updates };
      // Termination is asynchronous. Node may drain queued messages, and all
      // paths sharing finish must ignore them, including non-progress updates.
      for (let packets = 2; packets < 21; packets++) worker.emit('message', message(packets));
      for (const type of ['manifest', 'batch', 'complete']) worker.emit('message', { type, data: {} });
      assert.deepEqual({ progress, updates }, before);
      assert.equal(timeout.mock.callCount(), allocated, 'a settled build must never resurrect its idle timer');
      await rejected; await exited; await jobs.close();
      assert.equal(timeout.mock.callCount(), allocated);
      assert.equal((jobs as any).buildWorkers.size, 0);
    } finally {
      await library.close();
      // Negative runs must not leave the known resurrected watchdog alive.
      for (const call of timeout?.mock.calls ?? []) clearTimeout(call.result);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('query timeout keeps pending capacity until its worker acknowledges the cancelled operation', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vp-query-timeout-'));
  const library = new MediaLibraryIndex([], { database: path.join(root, 'index.sqlite'), watch: false });
  const jobs = library.indexJobs;
  try {
    await jobs.call('epoch');
    const worker = (jobs as any).worker as import('node:worker_threads').Worker;
    const post = t.mock.method(worker, 'postMessage', () => {});
    const selection = { id: 'a'.repeat(24), version: 'b'.repeat(24), identity: FLV_MEDIA_INDEX_IDENTITY, cancellation: new SharedArrayBuffer(4) };
    let settled = false;
    const pending = jobs.call('semantic-query', selection, [], 1).finally(() => { settled = true; });
    const rejected = assert.rejects(pending, /超时/);
    await new Promise<void>(r => setTimeout(r, 20));
    assert.equal(settled, false); assert.equal((jobs as any).pending.size, 1);
    assert.equal(Atomics.load(new Int32Array(selection.cancellation), 0), 1);
    const message = post.mock.calls[0].arguments[0] as any;
    worker.emit('message', { rpcId: message.rpcId, value: {} });
    await rejected; assert.equal((jobs as any).pending.size, 0);
  } finally { await library.close(); await rm(root, { recursive: true, force: true }); }
});
