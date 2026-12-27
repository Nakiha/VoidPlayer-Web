import { validatePredictions, copyPredictions } from '../../shared/analysis/bitstream/predictions.ts';
import { validateRange, validateStream } from '../../shared/analysis/bitstream/contract.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisResult } from '../../shared/analysis/bitstream/contract.ts';
import { blockCursor } from '../../shared/analysis/bitstream/block-records.ts';
import { OwnedBlocks, packLegacy, summaryOf, legacyOf, encodeProduct, decodeProduct, validateProduct, validateRecords, PRODUCT_LIMIT } from '../../shared/analysis/bitstream/products.ts';
import { blockColor, qpGradient, summarizeBlocks } from '../../src/ui/analysis/picture-overlay/block-display.ts';
import { DiagramStore } from '../../shared/analysis/bitstream/diagrams.ts';
const result = (): AnalysisResult => ({
  schema: 1,
  codec: "h264",
  analyzerVersion: "0.1.0",
  buildId: "test",
  recipe: "blocks-basic-v4",
  picture: {
    sourceVersion: "local:uuid",
    stream: "video",
    configuration: 0,
    au: 3,
    picture: 0,
    layer: 0,
    field: "frame",
  },
  sourcePtsUs: 100,
  width: 16,
  height: 16,
  confidence: "exact",
  reasons: [],
  capabilities: {
    blocks: "ready",
    qp: "ready",
    modes: "ready",
    motion: "unsupported",
  },
  qp: { component: "luma", bitDepth: 8, weighting: "pixel-area", mean: 23 },
  blocks: [{ x: 0, y: 0, width: 16, height: 16, qp: 23, mode: "intra" }],
  metrics: {
    startAu: 0,
    packets: 4,
    bytesRead: 1000,
    elapsedMs: 3,
    recordBytes: 12,
    heapBytes: 67108864,
  },
});

test('coverage across 32-cell word boundaries detects overlap and holes even in unsorted rows', () => {
  const frame = { ...result(), width: 392, height: 8 };
  const block = (x: number, y: number, width: number) => ({ ...frame.blocks[0], x, y, width, height: 4 });
  const records = [block(124, 4, 260), block(128, 0, 264), block(0, 4, 124), block(384, 4, 8), block(0, 0, 128)];
  const mean = () => validateRecords(frame, records.length, i => records[i]);
  assert.equal(mean(), 23);
  records[4].width += 4;
  assert.throws(mean, /Overlapping/);
  records[4].width -= 8;
  assert.throws(mean, /Incomplete block coverage/);
});

test('summary has independent readable coverage after blocks eviction', () => {
  const diagrams = new DiagramStore(); const r = result(); r.nalus = [{offset:0,size:1,type:5,temporalId:0,layer:0}]; const summary = summaryOf(r);
  diagrams.putSummary(summary);
  assert.equal('blocks' in summary, false);
  assert.deepEqual(diagrams.getSummary(summary.picture, summary.buildId, null), summary);
  assert.equal(diagrams.getSummary(summary.picture, 'other-build', null), null);
});
test('packed transport preserves null, checksums header and payload, owns buffers', async () => {
  const original = result(), packed = packLegacy(original), owned = new OwnedBlocks(packed);
  const view = owned.view();
  assert.ok(Object.isFrozen(view.blocks[0]));
  const a = blockCursor(view.blocks), b = blockCursor(view.blocks);
  const first = a(0);
  assert.equal(first, a(0), 'a scan reuses one record');
  assert.notEqual(first, b(0), 'nested scans have independent scratch storage');
  assert.equal(first.qp, original.blocks[0].qp);
  Object.assign(first, { qp: 777 });
  assert.equal(view.blocks[0].qp, original.blocks[0].qp, 'no mutable owner alias');
  assert.equal(b(0).qp, original.blocks[0].qp);
  assert.equal(a(0).qp, original.blocks[0].qp);
  new Uint8Array(packed.payload).fill(0);
  assert.deepEqual(owned.legacy(), original);
  const transfer = owned.copy(); structuredClone(transfer, {transfer: [transfer.payload]});
  assert.deepEqual(owned.legacy(), original);
  const bytes = await encodeProduct(owned.copy());
  const decoded = await decodeProduct(bytes);
  assert.equal(decoded.product, 'blocks');
  if (decoded.product === 'blocks') assert.deepEqual(new OwnedBlocks(decoded).legacy(), original);
  for (const offset of [10, bytes.length - 34]) { const corrupt = bytes.slice(); corrupt[offset] ^= 1; await assert.rejects(decodeProduct(corrupt)); }
  await assert.rejects(decodeProduct(new Uint8Array(PRODUCT_LIMIT.frame + 1)));
  const summary = summaryOf(original); assert.throws(() => validateProduct({...summary, blocks: []} as any));
});

test('coded size preserves zero and unsigned counts through packed transport and cache', async () => {
  const frame = result(), base = frame.blocks[0];
  frame.capabilities.bits = 'ready';
  frame.blocks = [{...base, width: 8, bits: 0}, {...base, x: 8, width: 8, bits: 0xffffffff}];
  const packed = packLegacy(frame);
  assert.equal(packed.encoding, 'blocks-le16-v3');
  assert.equal(packed.payload.byteLength, 32);
  const decoded = await decodeProduct(await encodeProduct(packed));
  assert.equal(decoded.product, 'blocks');
  if (decoded.product !== 'blocks') throw Error('Missing packed blocks');
  const owned = new OwnedBlocks(decoded);
  assert.deepEqual(owned.legacy(), frame);
  assert.deepEqual([...owned].map(block => block.bits), [0, 0xffffffff]);
  const bins = summarizeBlocks(owned.view()).distributions.bits;
  assert.deepEqual(bins.map(({count, pixels}) => ({count, pixels})), [{count: 1, pixels: 128}, {count: 1, pixels: 128}]);
  assert.notEqual(blockColor('bits', bins[0].key), blockColor('bits', bins[1].key));
  assert.deepEqual(summarizeBlocks(legacyOf(packLegacy(result()))).distributions.bits, []);
  assert.throws(() => validateProduct({...packed, capabilities: result().capabilities}), /encoding/);
  assert.throws(() => validateProduct({...packed, payload: packed.payload.slice(0, 24)}), /payload length/);
  for (const bad of [undefined, -1, 0.5, 0x100000000]) {
    frame.blocks[0].bits = bad;
    assert.throws(() => packLegacy(frame), /Invalid analysis block/);
  }
});

test('QP palette distinguishes common values and shares the full scale with its legend', () => {
  const colors = Array.from({ length: 64 }, (_, qp) => blockColor('qp', String(qp)));
  const hues = colors.map(color => Number(color.slice(4).split(',')[0]));
  assert.ok(hues.every((hue, qp) => qp === 0 || hue < hues[qp - 1]));
  assert.ok(hues[20] - hues[40] >= 180, 'QP 20–40 uses at least three quarters of the hue range');
  assert.ok(hues[27] - hues[33] >= 100, 'QP 27 and 33 have visibly different hues');
  assert.equal(qpGradient, `linear-gradient(to right,${colors.join(',')})`);
});

test('frame inspection keeps coded area, rectangular dimensions, depth zero and unavailable QP distinct', () => {
  const original = result(), base = original.blocks[0];
  const frame: AnalysisResult = {...original, codec: 'vvc', blockDepth: 'vvc-qt', width: 12, height: 8,
    blocks: [{...base, width: 8, height: 8, depth: 0, qp: 10}, {...base, x: 8, width: 4, height: 8, depth: 1, qp: 40, mode: 'skip'}],
    qp: {...original.qp, mean: 20}};
  const stats = summarizeBlocks(new OwnedBlocks(packLegacy(frame)).view());
  assert.deepEqual(stats.qp, {min: 10, mean: 20, max: 40});
  assert.equal(stats.codedPixels, 96);
  assert.equal(new Set(['8×32', '16×16', '32×8', '64×4'].map(size => blockColor('sizes', size))).size, 4);
  assert.deepEqual(stats.distributions.sizes, [{key: '8×8', count: 1, pixels: 64}, {key: '4×8', count: 1, pixels: 32}]);
  assert.deepEqual(stats.distributions.depth, [{key: '0', count: 1, pixels: 64}, {key: '1', count: 1, pixels: 32}]);
  const unknown = summarizeBlocks({...original, qp: {...original.qp, mean: null}, blocks: [{...base, qp: null}]});
  assert.deepEqual(unknown.qp, {min: null, mean: null, max: null});
  assert.deepEqual(unknown.distributions.qp, []); assert.deepEqual(unknown.distributions.depth, []);
});

test('depth transport separates measured zero from missing, rejects old wire and mismatched semantics', async () => {
  const hevc: AnalysisResult = {...result(), codec: 'hevc', blockDepth: 'hevc-cu'};
  hevc.blocks = [{...hevc.blocks[0], depth: 0}];
  const packed = packLegacy(hevc);
  assert.equal(new Uint8Array(packed.payload)[11], 1);
  assert.deepEqual(legacyOf(packed), hevc);
  assert.equal(new OwnedBlocks(packed).view().blocks[0].depth, 0);
  assert.throws(() => validateProduct({...packed, encoding: 'blocks-le12-v1'} as any));
  const wire = new Uint8Array(packed.payload);
  for (const bad of [0, 5, 255]) { wire[11] = bad; assert.throws(() => validateProduct(packed)); }
  wire[11] = 3;
  assert.equal(legacyOf(packed).blocks[0].depth, 2);
  assert.throws(() => validateProduct({...packed, blockDepth: 'vvc-qt'}));
  const unknown = packLegacy({...result(), codec: 'hevc'});
  assert.equal(new Uint8Array(unknown.payload)[11], 0);
  assert.equal(legacyOf(unknown).blocks[0].depth, undefined);
});

test('summary eviction clears readable coverage while coarse bins remain honest', () => {
  const r=result();r.nalus=[{offset:0,size:1,type:5,temporalId:0,layer:0}];
  const summary=summaryOf(r), diagrams=new DiagramStore(2500);
  diagrams.putSummary(summary);
  for(let au=4;au<20;au++)diagrams.putSummary({...summary,picture:{...summary.picture,au},sourcePtsUs:100+au});
  assert.equal(diagrams.getSummary(summary.picture,summary.buildId,null),null);
  assert.equal(diagrams.queryChart(summary.picture.sourceVersion,0,1000,100).count,17);
});
test('same source build or stream changes replace raw records AND coarse chart evidence', () => {
  const r=result();r.nalus=[{offset:0,size:1,type:5,temporalId:0,layer:0}];const original=summaryOf(r),diagrams=new DiagramStore();
  diagrams.putSummary(original);
  for(const buildId of ['replacement','third']){
    const next={...original,buildId,picture:{...original.picture,stream:buildId},qp:{...original.qp,mean:37}};
    diagrams.putSummary(next);
    assert.equal(diagrams.getSummary(original.picture,original.buildId,null),null);
    const chart=diagrams.queryChart(original.picture.sourceVersion,0,1000,100);
    assert.equal(chart.count,1);assert.equal(chart.pictures.reduce((n,p)=>n+(p.qpMean??0),0),37);
  }
});
test('summary cannot authorize block cache and corruption survives corrected checksums', async () => {
  const {AnalysisCache}=await import('../../shared/analysis/bitstream/cache.ts');
  const cache=new AnalysisCache(),r=result();cache.put(r);
  const first=cache.peek(r.picture);assert.ok(first);
  // 32MiB exact-block LRU: many bounded, disjoint source frames evict the first.
  const large={...r,width:3840,height:2880,blocks:[] as AnalysisResult['blocks']};
  for(let y=0;y<2880;y+=16)for(let x=0;x<3840;x+=16)large.blocks.push({x,y,width:16,height:16,qp:23,mode:'intra'});
  for(let au=10;au<100;au++)cache.put({...large,picture:{...large.picture,au}});
  assert.equal(cache.peek(r.picture),null);assert.ok(cache.sizeBytes<=32*1024*1024);
  // 4K 4:3, portrait 4K, and 8K frames pass geometry admission while dimensions/pixels past 8192x4608 fail.
  for(const [w,h] of [[3840,2880],[2160,3840],[4096,4096],[7680,4320],[8192,4608],[4608,8192]]){
    validateProduct({...summaryOf(r),width:w,height:h});
  }
  for(const [w,h] of [[8196,16],[16,8196],[8192,4612]]){
    assert.throws(()=>validateProduct({...summaryOf(r),width:w,height:h}),/Invalid analysis geometry/);
  }
  const packed=packLegacy(r);new DataView(packed.payload).setUint8(10,7);assert.throws(()=>validateProduct(packed));
  assert.throws(()=>validateProduct({...summaryOf(r),capabilities:{...r.capabilities,blocks:'unsupported'}}));
});
test('bounded response rejects lying content length without allocating beyond the admitted size', async () => {
  const {readBoundedResponse}=await import('../../shared/analysis/bitstream/products.ts');
  const response=new Response(new Uint8Array(20),{headers:{'content-length':'4'}});
  await assert.rejects(readBoundedResponse(response),/Oversized/);
  await assert.rejects(readBoundedResponse(new Response('x',{headers:{'content-length':String(PRODUCT_LIMIT.frame+1)}})),/budget/);
});
test('analysis startup removes only stale owned scratch files', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { randomUUID } = await import('node:crypto');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-cache-interrupted-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const id = 'a'.repeat(64), owned = randomUUID() + '.tmp', active = randomUUID() + '.tmp';
  const fresh = randomUUID() + '.tmp', directory = randomUUID() + '.tmp';
  const stale = [owned, id + '.json.page.tmp', id + '.json.product.tmp', id + '.json.quality.' + randomUUID() + '.tmp'];
  for (const name of [...stale, active, fresh, 'unrelated.tmp']) {
    const file = join(folder, name);
    await fs.writeFile(file, 'incomplete');
    if (name !== fresh) await fs.utimes(file, 1, 1);
  }
  await fs.mkdir(join(folder, directory));
  await fs.utimes(join(folder, directory), 1, 1);
  const store = new AnalysisStore(folder, undefined, () => new Set([join(folder, active)]));
  await store.putQualityReport(id, { ok: true });
  assert.deepEqual((await fs.readdir(folder)).sort(), [active, fresh, directory, 'unrelated.tmp', id + '.json.quality'].sort());
});

test('fresh analysis scratch files count against quota until safe to collect', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { randomUUID } = await import('node:crypto');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-cache-restart-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const scratch = join(folder, randomUUID() + '.tmp'), id = 'b'.repeat(64);
  await fs.writeFile(scratch, Buffer.alloc(1000));
  const store = new AnalysisStore(folder, 1024);
  await assert.rejects(store.putQualityReport(id, { ok: true }), /quota/);
  assert.equal((await fs.stat(scratch)).size, 1000);
  const future = Date.now() + 25 * 60 * 60 * 1000;
  t.mock.method(Date, 'now', () => future);
  await store.putQualityReport(id, { ok: true });
  assert.deepEqual(await fs.readdir(folder), [id + '.json.quality']);
});

test('eviction invalidates summary allocation history before a new page is admitted', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { createHash } = await import('node:crypto'), { productKey } = await import('../../shared/analysis/bitstream/products.ts');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-cache-evicted-head-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = new AnalysisStore(folder, 8192), summary = summaryOf(result());
  const id = createHash('sha256').update(productKey({ ...summary.picture, au: 0 }, summary.buildId, null, 'summary')).digest('hex');
  await store.putOutput(id, summary);
  // Isolate the admission limit without a fixture containing a quarter million JSON nodes.
  const pages = Reflect.get(store, 'pages') as Map<string, { nodes: number }>;
  const cached = pages.values().next().value!;
  cached.nodes = 262144;
  await store.putQualityReport(id, { text: 'x'.repeat(7900) });
  await assert.rejects(fs.stat(store.productFile(id)), { code: 'ENOENT' });
  const next = { ...summary, picture: { ...summary.picture, au: 4 } };
  await store.putOutput(id, next);
  assert.equal(await store.getOutput(id, 3), null);
  assert.deepEqual(await store.getOutput(id, 4), next);
  assert.equal(pages.size, 1);
});

test('post-commit sharing violations never replay a page and partial writes resume exactly once', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const { default: fs } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-cache-stamps-'));
  const store = new AnalysisStore(folder), id = 'f'.repeat(64);
  const refs = Array.from({ length: 5 }, (_, i) => ({
    id, cursor: i + 1, au: i, gop: { startAu: 0, endAu: 5, configuration: 0, anchor: 'closed' as const },
  }));
  const persist = (n: number) => store.putStreamPage(id, 0, refs.slice(0, n), new Set());
  const file = store.streamPageFile(id, 0);
  const { open, lstat } = fs;
  let failStats = 1, writes = 0;
  try {
    const swaps = t.mock.method(fs, 'rename');
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
      if (args[0] === file && failStats-- > 0) throw Object.assign(Error('locked'), { code: 'EPERM' });
      return lstat(...args);
    });
    t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[1] === 'r+') {
        const write = handle.write.bind(handle);
        t.mock.method(handle, 'write', (bytes: Buffer, offset: number, length: number, pos: number) => {
          writes++;
          return write(bytes, offset, Math.min(length, 37), pos);
        });
      }
      return handle;
    });
    syncBuiltinESMExports();
    await persist(1);
    failStats = 9;
    await persist(2);
    assert.ok(writes > 1, 'positive short writes advance through the record');
    assert.equal(swaps.mock.callCount(), 1, 'a committed append must never be reinstalled');
    assert.deepEqual(await store.streamPage(id, 0), refs.slice(0, 2));
    await persist(3);
    failStats = 0;
    await persist(4); await persist(5);
    assert.deepEqual(await store.streamPage(id, 0), refs);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await fs.rm(folder, { recursive: true, force: true }); }
});

test('cache quota scans once, and transient read/write failures cannot discard prior commits', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const { default: fs } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { createHash } = await import('node:crypto'), { productKey } = await import('../../shared/analysis/bitstream/products.ts');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-cache-io-'));
  const store = new AnalysisStore(folder), summary = summaryOf(result());
  const id = createHash('sha256').update(productKey({ ...summary.picture, au: 0 }, summary.buildId, null, 'summary')).digest('hex');
  const next = { ...summary, picture: { ...summary.picture, au: 4 } };
  const busy = () => { throw Object.assign(Error('transient cache contention'), { code: 'EBUSY' }); };
  const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
  try {
    const scan = t.mock.method(fs, 'readdir');
    syncBuiltinESMExports();
    await store.putOutput(id, summary);
    await store.putQualityReport(id, { complete: true });
    await store.put(id, result());
    assert.equal(scan.mock.callCount(), 1, 'hot writes must not enumerate the database');
    restore();
    t.mock.method(fs, 'open', busy);
    syncBuiltinESMExports();
    assert.equal(await store.getOutput(id, 3), null);
    assert.equal(await store.getQualityReport(id), null);
    assert.equal(await store.get(id), null);
    await assert.rejects(store.putOutput(id, next), { code: 'EBUSY' });
    restore();
    const open = fs.open;
    t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[1] === 'r+') {
        const write = handle.write.bind(handle);
        t.mock.method(handle, 'write', (bytes: Buffer, offset: number, length: number, pos: number) =>
          write(bytes, offset, Math.floor(length / 2), pos));
      }
      return handle;
    });
    syncBuiltinESMExports();
    await assert.rejects(store.putOutput(id, next), /Short analysis page write/);
    restore();
    t.mock.method(fs, 'rename', busy);
    syncBuiltinESMExports();
    // Replacing a member compacts the current journal by atomic rename.
    await assert.rejects(store.putOutput(id, summary), { code: 'EBUSY' });
    restore();
    assert.deepEqual(await store.getOutput(id, 3), summary);
    assert.equal(await store.getOutput(id, 4), null);
    assert.deepEqual(await store.getQualityReport(id), { complete: true });
    assert.deepEqual(await store.get(id), result());
    await store.putOutput(id, next);
    assert.deepEqual(await store.getOutput(id, 4), next);
    assert.deepEqual(await store.getOutput(id, 3), summary);
    assert.equal((await fs.readdir(folder)).some(name => name.endsWith('.tmp')), false);
  } finally { restore(); await fs.rm(folder, { recursive: true, force: true }); }
});

test('sequential summary and stream commits append only new records and survive a torn final write', async t => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const { default: fs } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { createHash } = await import('node:crypto'), { productKey } = await import('../../shared/analysis/bitstream/products.ts');
  const folder = await fs.mkdtemp(join(tmpdir(), 'vp-append-'));
  const store = new AnalysisStore(folder), base = summaryOf(result());
  const id = createHash('sha256').update(productKey({ ...base.picture, au: 0 }, base.buildId, null, 'summary')).digest('hex');
  const summary = (au: number) => ({ ...base, picture: { ...base.picture, au } });
  const refs: import('../../server/analysis/bitstream/store.ts').StreamChunkRef[] = [];
  const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
  try {
    const swaps = t.mock.method(fs, 'rename'), opens = t.mock.method(fs, 'open');
    syncBuiltinESMExports();
    for (let au = 0; au < 32; au++) {
      await store.putOutput(id, summary(au));
      refs.push({ id, cursor: au + 1, au, gop: { startAu: 0, endAu: 32, configuration: 0, anchor: 'closed' } });
      await store.putStreamPage(id, 0, refs, new Set());
    }
    assert.ok(swaps.mock.callCount() <= 4, 'two 32-member pages need at most two installs each, got ' + swaps.mock.callCount());
    const loads = opens.mock.calls.filter(({ arguments: args }) => args[1] === 'r');
    assert.ok(loads.length <= 2, 'a sequential page does not reread each committed prefix');
    t.diagnostic('32 summary and 32 progress records. Full replacements ' + swaps.mock.callCount() + ', page reads ' + loads.length);
    restore();
    const restarted = new AnalysisStore(folder);
    for (const au of [0, 1, 16, 31]) assert.deepEqual(await restarted.getOutput(id, au), summary(au));
    assert.deepEqual(await restarted.streamPage(id, 0), refs);
    for (const file of [store.productFile(id), store.streamPageFile(id, 0)]) {
      const bytes = await fs.readFile(file);
      await fs.truncate(file, bytes.length - 8);
    }
    assert.deepEqual(await restarted.getOutput(id, 30), summary(30));
    assert.equal(await restarted.getOutput(id, 31), null, 'an incomplete append never publishes its member');
    assert.deepEqual(await restarted.streamPage(id, 0), refs.slice(0, -1));
    await restarted.putOutput(id, summary(31));
    assert.deepEqual(await restarted.getOutput(id, 0), summary(0));
    assert.deepEqual(await restarted.getOutput(id, 31), summary(31));
    // A previous process may have compacted, replaced, or evicted a hot page.
    await fs.unlink(store.productFile(id));
    const other = new AnalysisStore(folder);
    await other.putOutput(id, summary(1));
    await restarted.putOutput(id, summary(2));
    assert.deepEqual(await restarted.getOutput(id, 1), summary(1));
    assert.deepEqual(await restarted.getOutput(id, 2), summary(2));
    assert.equal(await restarted.getOutput(id, 0), null, 'a stale writer cannot resurrect evicted members');
    const file = store.streamPageFile(id, 0), bytes = await fs.readFile(file);
    bytes[bytes.indexOf(10) + 1] ^= 1;
    await fs.writeFile(file, bytes);
    await assert.rejects(restarted.streamPage(id, 0), /checksum/i, 'a bad committed link invalidates the page');
  } finally { restore(); await fs.rm(folder, { recursive: true, force: true }); }
});

test('summary pages enforce complete namespace and checksum; block magic is unambiguous', async () => {
  const {AnalysisStore}=await import('../../server/analysis/bitstream/store.ts');const {mkdtemp,rm,readFile,writeFile}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {createHash}=await import('node:crypto');const {productKey}=await import('../../shared/analysis/bitstream/products.ts');
  const folder=await mkdtemp(join(tmpdir(),'analysis-products-'));try{
    const store=new AnalysisStore(folder),r=result(),summary=summaryOf(r),id=createHash('sha256').update(productKey({...r.picture,au:0},r.buildId,null,'summary')).digest('hex');
    await store.putOutput(id,summary);assert.deepEqual(await store.getOutput(id,3),summary);
    await store.putOutput(id,{...summary,picture:{...summary.picture,au:4}});
    await store.putOutput(id, summary);
    const original = JSON.parse(await readFile(store.productFile(id), 'utf8')), page = JSON.parse(original.payload);
    assert.deepEqual(page.members.map((member: ReturnType<typeof summaryOf>) => member.picture.au), [3, 4], 'compaction preserves both members');
    await writeFile(store.productFile(id), JSON.stringify(original));
    assert.deepEqual(await store.getOutput(id, 3), summary, 'legacy compact envelopes without LF remain readable');
    page.members[1].buildId = 'wrong';
    original.payload = JSON.stringify(page);
    original.checksum = createHash('sha256').update(original.payload).digest('hex');
    await writeFile(store.productFile(id), JSON.stringify(original));
    assert.equal(await store.getOutput(id,3),null,'mixed page rejected even with valid checksum');
    const packed=packLegacy(r),blockId='c'.repeat(64);await store.putOutput(blockId,packed);const bytes=await readFile(store.productFile(blockId));assert.equal(bytes.readUInt32LE(0),0x31504156);assert.deepEqual(await store.getOutput(blockId),packed);
  }finally{await rm(folder,{recursive:true,force:true});}
});

test('service warms explicit summaries without workers, preserves exact blocks, and invalidates old build overlays', async t => {
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');const {makeDemandPlan}=await import('../../shared/analysis/bitstream/demand.ts');
 const previous={Worker:Object.getOwnPropertyDescriptor(globalThis,'Worker'),location:Object.getOwnPropertyDescriptor(globalThis,'location'),fetch:globalThis.fetch};
 let build='test',created=0;
 const r=result();r.picture.au=0;r.sourcePtsUs=100;r.sourceDtsUs=null;r.nalus=[{offset:0,size:1,type:5,temporalId:0,layer:0}];r.gop={startAu:0,endAu:1,configuration:0,anchor:'closed'};
 class WorkerMock{onmessage?:({data}:{data:any})=>void;onerror:any;onmessageerror:any;constructor(){created++;}terminate(){}postMessage(data:any){if(!data.target)return;queueMicrotask(()=>{const frame={...r,buildId:build};if(data.target.mode==='stream'){
  const plan=makeDemandPlan([{au:0,configuration:0,pts:100,dts:null,offset:0,size:1,key:true}],data.target,build);this.onmessage?.({data:{event:'plan',plan}});this.onmessage?.({data:{event:'chunk',result:summaryOf(frame)}});this.onmessage?.({data:{event:'progress',progress:{pictures:1,totalPictures:1,checkedUs:100,totalUs:100,indexComplete:true}}});this.onmessage?.({data:{ok:true}});
 }else this.onmessage?.({data:{ok:true,result:packLegacy(frame)}});});}}
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:WorkerMock});Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:build}),{headers:{'content-type':'application/json'}});
 const service=new BitstreamAnalysisService(()=>{}),source={info:{},bitstreamFile:new Blob(['x'])} as any,token={picture:r.picture,sourcePtsUs:100,normalizedMediaUs:0,geometry:{codedWidth:16,codedHeight:16,visibleRect:{x:0,y:0,width:16,height:16}}} as any,target={mode:'stream' as const,product:'summary' as const,sourceVersion:r.picture.sourceVersion,firstPtsUs:100,durationUs:100,window:{startUs:0,endUs:100,axis:'pts' as const}};
 try{
  const unpack = t.mock.method(OwnedBlocks.prototype, 'legacy');
  const view = await service.request(source, token, undefined, 'block-view');
  const first = created;
  assert.equal(view, service.cached(token));
  assert.deepEqual([...view.blocks], r.blocks);
  assert.equal(await service.request(source, token, undefined, 'block-view'), view);
  assert.equal(unpack.mock.callCount(), 0, 'cold and warm overlays read packed blocks directly');
  const exact = await service.request(source, token);
  assert.deepEqual(structuredClone(exact).blocks, r.blocks);
  exact.blocks[0].x++;
  assert.deepEqual(view.blocks[0], r.blocks[0], 'mutable Agent results cannot change the overlay');
  assert.equal(created, first, 'same precise frame reuses private packed blocks');
  await service.requestStream(source,target,'A');const afterCold=created;assert.ok(service.cached(token));
  await service.requestStream(source,target,'A');assert.equal(created,afterCold);assert.equal(service.state.cacheHit,true);assert.ok(service.cached(token),'summary warm must retain same-identity blocks');
  build='replacement';await service.requestStream(source,target,'A');assert.equal(created,afterCold+1);assert.equal(service.cached(token),null,'new current build cannot read old exact blocks');
  assert.equal(service.sameDemand({...target.window,axis:'invalid'} as any),false);
 }finally{service.dispose();globalThis.fetch=previous.fetch;for(const key of ['Worker','location'] as const){if(previous[key])Object.defineProperty(globalThis,key,previous[key]!);else Reflect.deleteProperty(globalThis,key);}}
});

test('same GOP viewport moves retain one worker, latest window, pause release and AU-set resume', async () => {
 const {ReviewSession}=await import('../../src/session.ts');const {rgbaDescription}=await import('../../shared/media/frame-description.ts');const {makeDemandPlan}=await import('../../shared/analysis/bitstream/demand.ts');
 const previous={Worker:Object.getOwnPropertyDescriptor(globalThis,'Worker'),location:Object.getOwnPropertyDescriptor(globalThis,'location'),fetch:globalThis.fetch};
 const packets=Array.from({length:3},(_,au)=>({au,configuration:0,pts:100+au*100,dts:null,offset:0,size:1,key:au===0}));
 let created=0,terminated=0,repairs=0,releaseMiddle!:()=>void,reached!:()=>void;const firstReached=new Promise<void>(r=>{reached=r;});
 const frame=(au:number)=>({...result(),picture:{...result().picture,au},sourcePtsUs:100+au*100,sourceDtsUs:null,nalus:[{offset:0,size:1,type:5,temporalId:0,layer:0}],gop:{startAu:0,endAu:3,configuration:0,anchor:'closed' as const}});
 class WorkerMock{onmessage?:({data}:{data:any})=>void;onerror:any;onmessageerror:any;id=++created;terminate(){terminated++;}postMessage(data:any){if(data.event==='coverage-miss'){repairs++;this.onmessage?.({data:{event:'chunk',repair:true,result:summaryOf(frame(data.picture.au))}});return;}if(!data.target)return;queueMicrotask(()=>{
  this.onmessage?.({data:{event:'plan',plan:makeDemandPlan(packets,data.target,'test')}});
  const progress=(pictures:number)=>this.onmessage?.({data:{event:'progress',progress:{pictures,totalPictures:3,checkedUs:pictures===3?100:0,totalUs:100,indexComplete:true}}});
  if(this.id===1){this.onmessage?.({data:{event:'chunk',result:summaryOf(frame(0))}});progress(1);releaseMiddle=()=>{this.onmessage?.({data:{event:'chunk',result:summaryOf(frame(1))}});progress(2);};reached();}
  else{(session as any).bitstream.root.diagrams.clear();for(let au=0;au<2;au++)this.onmessage?.({data:{event:'coverage',picture:frame(au).picture,buildId:'test'}});this.onmessage?.({data:{event:'chunk',result:summaryOf(frame(2))}});progress(3);this.onmessage?.({data:{ok:true}});}
 });}}
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:WorkerMock});Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
 const source={info:{id:'local:uuid',name:'coalescing.mp4',size:1,lastModified:0,codec:'h264',decoder:'webcodecs',width:16,height:16,firstPtsUs:100,durationUs:300},bitstreamFile:new Blob(['x']),async frameAt(time:number){const au=Math.min(2,Math.floor(time/100));return{kind:'video-sample',ptsUs:au*100,sourcePtsUs:100+au*100,durationUs:100,description:rgbaDescription(16,16),width:16,height:16,byteSize:1024,sourcePicture:frame(au).picture,close(){}};},async framesAfter(){return[];},async *framesFrom(){},dispose(){}} as unknown as import('../../src/media/contract.ts').MediaSource;
 let commit=0;const session=new ReviewSession((_slot,frame)=>{frame.presentedCommit=++commit;});const oldWindow={startUs:0,endUs:100,axis:'pts' as const},newWindow={startUs:100,endUs:200,axis:'pts' as const};
 try{
  await session.load('A',async()=>source);const first=session.requestBitstreamViewport('A',oldWindow).catch(()=>{});await firstReached;
  const moved=session.requestBitstreamViewport('A',newWindow).catch(()=>{});await new Promise(r=>setImmediate(r));assert.equal(created,1);assert.deepEqual(session.getBitstreamAnalysisState('A').stream?.window,newWindow);
  releaseMiddle();assert.deepEqual(session.getBitstreamAnalysisState('A').stream?.window,newWindow);session.pauseBitstreamAnalysis('A');await Promise.all([first,moved]);assert.equal(terminated,1);assert.deepEqual(session.getBitstreamAnalysisState('A').stream?.window,newWindow);
  await session.resumeBitstreamAnalysis('A');assert.equal(created,2);assert.equal(terminated,2);assert.equal(repairs,2,'eviction between cache reply and coverage is repaired from the still-owned summary');assert.equal(session.getBitstreamAnalysisState('A').stream?.pictures,3);assert.deepEqual(session.getBitstreamAnalysisState('A').stream?.window,newWindow);
 }finally{await session.dispose();globalThis.fetch=previous.fetch;for(const key of ['Worker','location'] as const){if(previous[key])Object.defineProperty(globalThis,key,previous[key]!);else Reflect.deleteProperty(globalThis,key);}}
});

test('unsupported product modes fail explicitly at admission',async()=>{
 const {validateTarget,validateRange}=await import('../../shared/analysis/bitstream/contract.ts');
 assert.throws(()=>validateTarget({sourceVersion:'x',sourcePtsUs:0,normalizedMediaUs:0,product:'summary'}),/Summary requires/);
 assert.throws(()=>validateRange({sourceVersion:'x',firstPtsUs:0,startUs:0,endUs:1,product:'blocks'}),/require a stream or exact-picture/);
});

test('exact request rejects cross-product, index and build payloads before cache authorization',async()=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');const {JS_TS_MEDIA_INDEX_IDENTITY}=await import('../../shared/media/indexing/media-index-identity.ts');
 const previous={Worker:Object.getOwnPropertyDescriptor(globalThis,'Worker'),location:Object.getOwnPropertyDescriptor(globalThis,'location'),fetch:globalThis.fetch};let outgoing:any,expected='test';
 class WorkerMock{onmessage?:({data}:{data:any})=>void;onerror:any;onmessageerror:any;terminate(){}postMessage(data:any){if(data.target)queueMicrotask(()=>this.onmessage?.({data:{ok:true,result:outgoing}}));}}
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:WorkerMock});Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:expected}));
 const source={info:{},bitstreamFile:new Blob(['x'])} as any,token=(r:AnalysisResult)=>({picture:r.picture,sourcePtsUs:r.sourcePtsUs,normalizedMediaUs:0,geometry:{codedWidth:16,codedHeight:16,visibleRect:{x:0,y:0,width:16,height:16}}}) as any;
 try{for(const mode of ['legacy','summary','index','build','old-build-after-epoch']){
  const service=new BitstreamAnalysisService(()=>{}),original=result();expected='test';outgoing=packLegacy(original);await service.request(source,token(original));assert.ok(service.cached(token(original)));
  const next={...original,picture:{...original.picture,au:4}};outgoing=mode==='legacy'?next:mode==='summary'?summaryOf(next):packLegacy(next);
  if(mode==='index')outgoing.indexIdentity=JS_TS_MEDIA_INDEX_IDENTITY;if(mode==='build')outgoing.buildId='wrong';if(mode==='old-build-after-epoch')expected='replacement';
  await assert.rejects(service.request(source,token(next)),/identity mismatch/);assert.equal(service.cached(token(next)),null);
  if(mode==='old-build-after-epoch')assert.equal(service.cached(token(original)),null);
  service.dispose();
 }
 for(const fetcher of [async()=>{throw Error('network failed');},async()=>new Response('',{status:503}),async()=>new Response('{}')]){const failed=new BitstreamAnalysisService(()=>{});globalThis.fetch=fetcher;await assert.rejects(failed.request(source,token(result())));assert.notEqual(failed.state.state,'pending');failed.dispose();}
 const service=new BitstreamAnalysisService(()=>{}),r={...result(),buildId:'replacement'};let release!:(value:Response)=>void,calls=0;
 globalThis.fetch=async()=>++calls===1?await new Promise<Response>(resolve=>{release=resolve;}):new Response(JSON.stringify({buildId:'replacement'}));
 const late=service.request(source,token(r));const rejected=assert.rejects(late,/superseded/);outgoing=packLegacy(r);await service.request(source,token(r));assert.ok(service.cached(token(r)));release(new Response(JSON.stringify({buildId:'old'})));await rejected;assert.ok(service.cached(token(r)),'late old manifest cannot invalidate current blocks');service.dispose();
 }finally{globalThis.fetch=previous.fetch;for(const key of ['Worker','location'] as const){if(previous[key])Object.defineProperty(globalThis,key,previous[key]!);else Reflect.deleteProperty(globalThis,key);}}
});

test('maximum admitted NAL metadata fits products, oversized metadata/pages fail before body allocation',async()=>{
 const {AnalysisStore}=await import('../../server/analysis/bitstream/store.ts');const {mkdtemp,rm,writeFile}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const r=result();r.nalus=Array.from({length:4096},(_,i)=>({offset:i*1000,size:100,type:5,temporalId:0,layer:0}));r.containerHeader={box:'avcC',byteLength:512,nalus:Array.from({length:256},(_,i)=>({offset:i*2,size:1,type:7,temporalId:0,layer:0}))};
 const value=packLegacy(r),wire=await encodeProduct(value);assert.ok(wire.length<PRODUCT_LIMIT.frame);assert.equal((await decodeProduct(wire)).validatedBlockCount,1);
 assert.throws(()=>validateProduct({...summaryOf(r),extra:'x'.repeat(PRODUCT_LIMIT.metadata+1)} as any),/budget/);
 const folder=await mkdtemp(join(tmpdir(),'analysis-page-budget-'));try{const store=new AnalysisStore(folder),id='d'.repeat(64);await writeFile(store.productFile(id),'{'+ ' '.repeat(PRODUCT_LIMIT.page));assert.equal(await store.getOutput(id,0),null);}finally{await rm(folder,{recursive:true,force:true});}
});
test('valid binary header with low length byte 123 cannot be mistaken for a JSON page',async()=>{
 const {AnalysisStore}=await import('../../server/analysis/bitstream/store.ts');const {mkdtemp,rm,readFile}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const folder=await mkdtemp(join(tmpdir(),'analysis-magic-'));try{
  let found:ReturnType<typeof packLegacy>|undefined;
  for(let n=1;n<=256;n++){const r=result();r.picture.sourceVersion='s'.repeat(n);const value=packLegacy(r),wire=await encodeProduct(value);if(new DataView(wire.buffer).getUint32(4,true)%256===123){found=value;break;}}
  assert.ok(found);const store=new AnalysisStore(folder),id='e'.repeat(64);await store.putOutput(id,found);const bytes=await readFile(store.productFile(id));assert.equal(bytes[4],123);assert.deepEqual(await store.getOutput(id),found);
 }finally{await rm(folder,{recursive:true,force:true});}
});

test('single-picture summary preserves same-identity verified stream GOP',()=>{const store=new DiagramStore(),r=result();r.nalus=[{offset:0,size:1,type:5,temporalId:0,layer:0}];r.gop={startAu:0,endAu:30,configuration:0,anchor:'closed'};store.put(r);const single={...r};delete single.gop;store.put(single);assert.deepEqual(store.summaryAt(r.picture.sourceVersion,r.picture.au)?.gop,r.gop);store.put({...single,buildId:'new'});assert.equal(store.summaryAt(r.picture.sourceVersion,r.picture.au)?.gop,undefined);});

test('SPS layout proves exact crop across plane padding; unknown/malformed layouts fail closed',async()=>{
 const {matchesAnalysisLayout}=await import('../../shared/analysis/bitstream/contract.ts');const r=result(),token={geometry:{codedWidth:16,codedHeight:18,visibleRect:{x:0,y:0,width:16,height:16}}} as import('../../shared/analysis/bitstream/contract.ts').PresentedFrameToken;
 assert.equal(matchesAnalysisLayout(r,token),false);r.sourceLayout={provenance:'configuration-sps-v1',configuration:0,codedWidth:16,codedHeight:16,visibleRect:{x:0,y:0,width:16,height:16}};assert.equal(matchesAnalysisLayout(r,token),true);
 const packed=packLegacy(r);assert.deepEqual((await decodeProduct(await encodeProduct(packed))).sourceLayout,r.sourceLayout);assert.deepEqual(legacyOf(packed).sourceLayout,r.sourceLayout);
 assert.equal(matchesAnalysisLayout(r,{...token,geometry:{...token.geometry,visibleRect:{x:0,y:1,width:16,height:15}}}),false);
 assert.throws(()=>validateProduct({...packed,sourceLayout:{...r.sourceLayout!,provenance:'guessed'}} as unknown as typeof packed));assert.throws(()=>validateProduct({...packed,productSchema:1} as unknown as typeof packed));assert.throws(()=>validateProduct({...packed,sourceLayout:{...r.sourceLayout!,configuration:1}}));
});

test('stream rejects wrong build products and plans before raw/cache coverage, including retained plans',async()=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');const {makeDemandPlan}=await import('../../shared/analysis/bitstream/demand.ts');
 const previous={Worker:Object.getOwnPropertyDescriptor(globalThis,'Worker'),location:Object.getOwnPropertyDescriptor(globalThis,'location'),fetch:globalThis.fetch};let mode='valid';
 const frame={...result(),picture:{...result().picture,au:0},nalus:[{offset:0,size:1,type:5,temporalId:0,layer:0}],gop:{startAu:0,endAu:1,configuration:0,anchor:'closed' as const}};
 const packets=[{au:0,configuration:0,pts:100,dts:null,offset:0,size:1,key:true}];
 class WorkerMock{onmessage?:({data}:{data:any})=>void;onerror:any;onmessageerror:any;terminate(){}postMessage(data:any){if(!data.target)return;queueMicrotask(()=>{this.onmessage?.({data:{event:'plan',plan:makeDemandPlan(packets,data.target,mode==='plan'?'wrong':'test')}});const r={...frame,buildId:mode==='result'?'wrong':'test'};this.onmessage?.({data:{event:'chunk',result:data.target.product==='summary'?summaryOf(r):data.target.product==='blocks'?packLegacy(r):r}});this.onmessage?.({data:{event:'progress',progress:{pictures:1,totalPictures:1,checkedUs:100,totalUs:100,indexComplete:true}}});this.onmessage?.({data:{ok:true}});});}}
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:WorkerMock});Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
 try{for(const product of [undefined,'summary','blocks'] as const)for(const bad of ['plan','result','retained']){const service=new BitstreamAnalysisService(()=>{}),source={info:{},bitstreamFile:new Blob(['x'])} as any,target={mode:'stream' as const,product,sourceVersion:frame.picture.sourceVersion,firstPtsUs:100,durationUs:100,window:{startUs:0,endUs:100,axis:'pts' as const}};if(bad==='retained'){mode='valid';await service.requestStream(source,target,'A');(service as unknown as {diagrams:DiagramStore}).diagrams.clear();}mode=bad==='plan'?'plan':'result';const cache=(service as unknown as {cache:import('../../shared/analysis/bitstream/cache.ts').AnalysisCache}).cache;let puts=0;const put=cache.put.bind(cache);cache.put=(...args)=>{puts++;put(...args);};await assert.rejects(service.requestStream(source,target,'A'),/build identity mismatch/);assert.equal(puts,0);assert.equal(service.state.state,'error');assert.equal((service as unknown as {diagrams:DiagramStore}).diagrams.queryChart(frame.picture.sourceVersion,0,1000).count,0);service.dispose();}}
 finally{globalThis.fetch=previous.fetch;for(const key of ['Worker','location'] as const){if(previous[key])Object.defineProperty(globalThis,key,previous[key]!);else Reflect.deleteProperty(globalThis,key);}}
});

test('full legacy and blocks streams pause at 30 and resume by readable coverage without duplicate delivery or put',async()=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');
 const previous={Worker:Object.getOwnPropertyDescriptor(globalThis,'Worker'),location:Object.getOwnPropertyDescriptor(globalThis,'location'),fetch:globalThis.fetch};
 try{for(const product of [undefined,'blocks'] as const){let created=0,terminated=0,reached!:()=>void;const paused=new Promise<void>(r=>{reached=r;}),fresh:number[]=[],covered:number[]=[];
 const frame=(au:number)=>({...result(),picture:{...result().picture,au},sourcePtsUs:100+au*100,gop:{startAu:0,endAu:60,configuration:0,anchor:'closed' as const}});
 class WorkerMock{onmessage?:({data}:{data:any})=>void;onerror:any;onmessageerror:any;id=++created;au=0;stopped=false;owned:any;terminate(){this.stopped=true;terminated++;}emit(data:any){if(!this.stopped)queueMicrotask(()=>{if(!this.stopped)this.onmessage?.({data});});}next(){if(this.au===60){this.emit({ok:true});return;}this.emit({event:'cache',picture:frame(this.au).picture,buildId:'test'});}postMessage(data:any){if(data.target){this.next();return;}if(data.event==='cache'){this.owned=data.result;if(data.result){covered.push(this.au);this.emit({event:'coverage',picture:frame(this.au).picture,buildId:'test',gop:frame(this.au).gop,product});}else{fresh.push(this.au);this.emit({event:'chunk',result:product==='blocks'?packLegacy(frame(this.au)):frame(this.au)});}return;}if(data.ok){this.emit({event:'progress',progress:{pictures:this.au+1,totalPictures:60,checkedUs:(this.au+1)*100,totalUs:6000,indexComplete:true}});this.au++;if(this.id===1&&this.au===30){reached();return;}this.next();}}}
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:WorkerMock});Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
 const service=new BitstreamAnalysisService(()=>{}),cache=(service as unknown as {cache:import('../../shared/analysis/bitstream/cache.ts').AnalysisCache}).cache,puts:number[]=[],put=cache.put.bind(cache);cache.put=(...args)=>{puts.push(args[0].picture.au);put(...args);};const source={info:{},bitstreamFile:new Blob(['x'])} as any,target={mode:'stream' as const,product,sourceVersion:result().picture.sourceVersion,firstPtsUs:100,durationUs:6000};
 const controller=new AbortController(),first=service.requestStream(source,target,'A',controller.signal);const cancelled=assert.rejects(first);await paused;controller.abort();await cancelled;assert.equal(puts.length,30);const complete=await service.requestStream(source,target,'A');assert.equal(complete.pictures,60);assert.deepEqual(fresh,Array.from({length:60},(_,i)=>i));assert.deepEqual(covered,Array.from({length:30},(_,i)=>i));assert.deepEqual(puts,fresh);assert.equal(new Set(puts).size,60);assert.equal(terminated,2);service.dispose();}}
 finally{globalThis.fetch=previous.fetch;for(const key of ['Worker','location'] as const){if(previous[key])Object.defineProperty(globalThis,key,previous[key]!);else Reflect.deleteProperty(globalThis,key);}}
});

test('shared forks reject late old manifest and result namespaces while same-build concurrency remains valid',async t=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');
 const saved={fetch:globalThis.fetch,location:Object.getOwnPropertyDescriptor(globalThis,'location')};Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});
 const source={info:{},bitstreamFile:new Blob(['x'])} as any;
 const token=(r:AnalysisResult)=>({picture:r.picture,sourcePtsUs:r.sourcePtsUs,normalizedMediaUs:0,geometry:{codedWidth:16,codedHeight:16,visibleRect:{x:0,y:0,width:16,height:16}}}) as any;
 try{for(const late of ['manifest','result','same-build']){
  const root=new BitstreamAnalysisService(()=>{}),a=root.fork(()=>{}),b=root.fork(()=>{});let release!:()=>void,started!:()=>void,calls=0;
  const gate=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{started=r;});const old={...result(),buildId:late==='same-build'?'new':'old'},fresh={...result(),buildId:'new',picture:{...result().picture,au:4}};
  globalThis.fetch=async()=>{if(++calls===1){if(late==='manifest'){started();await gate;}return new Response(JSON.stringify({buildId:old.buildId}));}return new Response(JSON.stringify({buildId:'new'}));};
  t.mock.method(a as any,'local',async()=>{if(late!=='manifest'){started();await gate;}return packLegacy(old);});t.mock.method(b as any,'local',async()=>packLegacy(fresh));
  const pending=a.request(source,token(old));const check=late==='same-build'?pending:assert.rejects(pending,/namespace superseded/);await ready;await b.request(source,token(fresh));release();await check;assert.ok(b.cached(token(fresh)),'old fork never clears current blocks');assert.equal(!!a.cached(token(old)),late==='same-build');root.dispose();
 }}finally{globalThis.fetch=saved.fetch;if(saved.location)Object.defineProperty(globalThis,'location',saved.location);else Reflect.deleteProperty(globalThis,'location');}
});

test('shared stream forks cannot reauthorize late old summaries or manifests over a newer namespace',async t=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');const saved={fetch:globalThis.fetch,location:Object.getOwnPropertyDescriptor(globalThis,'location')};Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});
 const source={info:{},bitstreamFile:new Blob(['x'])} as any,target={mode:'stream' as const,product:'summary' as const,sourceVersion:'local:uuid',firstPtsUs:0,durationUs:1000};
 try{for(const late of ['manifest','result','same-build']){const root=new BitstreamAnalysisService(()=>{}),a=root.fork(()=>{}),b=root.fork(()=>{});let release!:()=>void,started!:()=>void,calls=0;const gate=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{started=r;});const old={...result(),nalus:[{offset:0,size:1,type:5,temporalId:0,layer:0}],buildId:late==='same-build'?'new':'old',gop:{startAu:0,endAu:5,configuration:0,anchor:'closed' as const}},fresh={...old,buildId:'new',picture:{...old.picture,au:4}};
 globalThis.fetch=async()=>{if(++calls===1){if(late==='manifest'){started();await gate;}return new Response(JSON.stringify({buildId:old.buildId}));}return new Response(JSON.stringify({buildId:'new'}));};
 t.mock.method(a as any,'localRange',async(_f:unknown,_t:unknown,_s:unknown,consume:(r:unknown)=>void,progress:(r:unknown)=>void)=>{if(late!=='manifest'){started();await gate;}consume(summaryOf(old));progress({pictures:1,totalPictures:1,checkedUs:1000,totalUs:1000,indexComplete:true});});t.mock.method(b as any,'localRange',async(_f:unknown,_t:unknown,_s:unknown,consume:(r:unknown)=>void,progress:(r:unknown)=>void)=>{consume(summaryOf(fresh));progress({pictures:1,totalPictures:1,checkedUs:1000,totalUs:1000,indexComplete:true});});
 const pending=a.requestStream(source,target,'A');const check=late==='same-build'?pending:assert.rejects(pending,/namespace superseded/);await ready;await b.requestStream(source,target,'B');release();await check;assert.equal((root as any).diagrams.summaryAt('local:uuid',4)?.buildId,'new');assert.equal((root as any).diagrams.summaryAt('local:uuid',3)?.buildId,late==='same-build'?'new':undefined);root.dispose();
 }}finally{globalThis.fetch=saved.fetch;if(saved.location)Object.defineProperty(globalThis,'location',saved.location);else Reflect.deleteProperty(globalThis,'location');}
});


test('evicted shared namespace cannot be revived by a late picture or plan',async t=>{
 const {BitstreamAnalysisService}=await import('../../src/analysis/bitstream/service.ts');const {makeDemandPlan}=await import('../../shared/analysis/bitstream/demand.ts');const saved={fetch:globalThis.fetch,location:Object.getOwnPropertyDescriptor(globalThis,'location')};Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
 const service=new BitstreamAnalysisService(()=>{}),source={info:{},bitstreamFile:new Blob(['x'])} as any,r=result(),token={picture:r.picture,sourcePtsUs:r.sourcePtsUs,normalizedMediaUs:0,geometry:{codedWidth:16,codedHeight:16,visibleRect:{x:0,y:0,width:16,height:16}}} as any;
 try{t.mock.method(service as any,'local',async()=>{(service as any).contexts.clear();return packLegacy(r);});await assert.rejects(service.request(source,token),/namespace superseded/);assert.equal((service as any).contexts.size,0);assert.equal(service.cached(token),null);
 const target={mode:'stream' as const,product:'summary' as const,sourceVersion:r.picture.sourceVersion,firstPtsUs:100,durationUs:100,window:{startUs:0,endUs:100,axis:'pts' as const}};(service as any).streamBuild={sequence:(service as any).sequence,buildId:'test'};const plan=makeDemandPlan([{au:0,configuration:0,pts:100,dts:null,offset:0,size:1,key:true}],target,'test');assert.throws(()=>(service as any).acceptPlan(plan,target),/namespace superseded/);assert.equal((service as any).contexts.size,0);assert.equal((service as any).plans.size,0);
 }finally{service.dispose();globalThis.fetch=saved.fetch;if(saved.location)Object.defineProperty(globalThis,'location',saved.location);else Reflect.deleteProperty(globalThis,'location');}
});

test('remote cold and cached summary transport validates and publishes atomically without picture downloads', async () => {
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const { makeDemandPlan } = await import('../../shared/analysis/bitstream/demand.ts');
  const saved = { fetch: globalThis.fetch, location: Object.getOwnPropertyDescriptor(globalThis, 'location') };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'http://localhost/' } });
  const target = { mode: 'stream' as const, product: 'summary' as const, sourceVersion: 'media@version', firstPtsUs: 100, durationUs: 80000,
    window: { startUs: 0, endUs: 80000, axis: 'pts' as const } };
  const source = { info: { source: { url: 'http://localhost/api/media/media/content?v=version' } } } as any;
  const summaries = [0, 1].map(au => summaryOf({ ...result(), sourcePtsUs: 100 + au * 40000, sourceDtsUs: null,
    picture: { ...result().picture, sourceVersion: target.sourceVersion, au }, gop: { startAu: 0, endAu: 2, configuration: 0, anchor: 'closed' },
    nalus: [{ offset: 0, size: 1, type: 5, temporalId: 0, layer: 0 }] }));
  const plan = makeDemandPlan([0, 1].map(au => ({ au, pts: 100 + au * 40000, dts: null, configuration: 0, offset: au, size: 1, key: au === 0 })), target, 'test');
  let mode = 'valid', downloads = 0;
  const released: [string, string | null][] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.equal(new URL(url).pathname.includes('/content/'),false,'analysis subresources are siblings of content');
    if (init?.method === 'DELETE') {
      released.push([url, new Headers(init.headers).get('content-type')]);
      assert.equal(new Headers(init.headers).get('x-voidplayer-action'), 'bitstream-analysis');
      return Response.json({ ok: true });
    }
    if (url.includes('capabilities')) return Response.json({ buildId: 'test' });
    if (init?.method === 'POST') {
      if (mode === 'proxy') return new Response('<h1>Unavailable</h1>', { status: 502 });
      if (mode === 'invalid') return Response.json({ requestId: '..' });
      return Response.json({ requestId: 'request' });
    }
    if (url.includes('/chunks/')) { downloads++; throw Error('unexpected picture download'); }
    if (mode === 'poll-proxy') return new Response('<h1>Bad gateway</h1>', { status: 502 });
    if (mode === 'poll-expired') return new Response(null, { status: 404 });
    if (mode === 'poll-invalid') return new Response('not json');
    assert.equal(new URL(url).searchParams.get('pack'), 'summary');
    const batch = structuredClone(summaries);
    if (mode === 'build') batch[1].buildId = 'other';
    if (mode === 'duplicate') batch[1] = batch[0];
    return Response.json({ state: 'complete', seq: 1, buildId: 'test', published: 2, plan,
      progress: { pictures: 2, totalPictures: 2, totalUs: 80000, checkedUs: 80000, indexComplete: true },
      chunks: [{ startCursor: 1, cursor: mode === 'cursor' ? 3 : 2, cached: mode !== 'cold',
        ...(mode === 'cold' ? { summaryBatch: batch } : { cachedGop: batch }) }] });
  };
  try {
    for (mode of ['valid', 'cold', 'build', 'duplicate', 'cursor']) {
      const counts: number[] = [], service = new BitstreamAnalysisService(() => { const count = service.state.stream?.pictures; if (count !== undefined) counts.push(count); });
      if (mode === 'valid' || mode === 'cold') {
        assert.equal((await service.requestStream(source, target, 'A')).pictures, 2);
        assert.ok(!counts.includes(1), 'a cached GOP becomes visible in a single publication');
        assert.equal(service.queryChart(target.sourceVersion, 100, 80100, 100).count, 2);
      } else {
        await assert.rejects(service.requestStream(source, target, 'A'), /Invalid summary batch/);
        assert.equal(service.queryChart(target.sourceVersion, 100, 80100, 100).count, 0, 'invalid batches publish no partial chart');
      }
      service.dispose();
    }
    const failures = {
      proxy: /Server analysis unavailable \(502\)/,
      invalid: /Invalid analysis request identifier/,
      'poll-proxy': { code: 'internal-error', message: /Analysis status failed \(502\)/ },
      'poll-expired': { code: 'cancelled', message: /Analysis lease expired/ },
      'poll-invalid': /Invalid analysis status JSON/,
    };
    for (const [key, failure] of Object.entries(failures)) {
      mode = key;
      const service = new BitstreamAnalysisService(() => {});
      try {
        await assert.rejects(service.requestStream(source, target, 'A'), failure);
      } finally { service.dispose(); }
    }
    assert.deepEqual(released, Array.from({ length: 8 }, () => ['http://localhost/api/bitstream-analysis/requests/request', null]));
    assert.equal(downloads, 0);
  } finally { globalThis.fetch = saved.fetch; if (saved.location) Object.defineProperty(globalThis, 'location', saved.location); else Reflect.deleteProperty(globalThis, 'location'); }
});

test('cached GOP status bodies stay bounded even without a trustworthy content length', async () => {
  const { readSummaryStatus, SUMMARY_BATCH_LIMIT } = await import('../../shared/analysis/bitstream/products.ts');
  const maximum = SUMMARY_BATCH_LIMIT.bytes + 1024 * 1024;
  await assert.rejects(readSummaryStatus(new Response('{}', { headers: { 'content-length': String(maximum + 1) } })), /transport budget/);
  let cancelled = false;
  const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(maximum + 1)); }, cancel() { cancelled = true; } }));
  await assert.rejects(readSummaryStatus(response), /transport budget/); assert.equal(cancelled, true);
});


test('exact prediction products reject corrupt records, bad references and stream requests', async () => {
  const r = result(), frame = {...summaryOf(r), product: 'prediction-intra' as const, encoding: 'intra-le16-v1' as const};
  const y = Uint8Array.of(0, 0, 0, 0, 16, 16, 1, 0, 0, 2, 0, 255, 0, 0, 0, 0);
  const c = y.slice(); c[6] = 6; c[10] = 1; c[11] = c[9];
  const pair = Uint8Array.from([...y, ...c]);
  const bytes = await encodeProduct({...frame, payload: pair.buffer});
  const got = await decodeProduct(bytes);
  assert.ok(got.product === 'prediction-intra');
  assert.deepEqual(new Uint8Array(got.payload), pair);
  bytes[bytes.length - 33] ^= 1;
  await assert.rejects(decodeProduct(bytes));
  const check = (data: Uint8Array<ArrayBuffer>) => validatePredictions('prediction-intra', data.buffer, r);
  assert.throws(() => check(pair.slice(1)), /length/);
  assert.throws(() => check(Uint8Array.from([...c, ...c])), /Overlapping/);
  for (const [idx, value] of [[4, 0], [6, 2], [7, 1], [8, 3], [9, 17], [11, 1], [15, 1]]) {
    const bad = y.slice(); bad[idx] = value;
    assert.throws(() => check(bad));
  }
  assert.throws(() => validatePredictions('prediction-inter', new ArrayBuffer(0), r), /AVC/);
  const hevc = {...r, codec: 'hevc' as const};
  const inter = new Uint8Array(32), view = new DataView(inter.buffer);
  inter[4] = 16; inter[5] = 16; inter[7] = 1; inter[27] = 1;
  view.setInt32(12, -1, true); inter[25] = inter[26] = inter[28] = 255;
  validatePredictions('prediction-inter', inter.buffer, hevc);
  for (const idx of [8, 12, 20, 24, 25, 26, 28, 31]) {
    const bad = inter.slice(); bad[idx] = 42;
    assert.throws(() => validatePredictions('prediction-inter', bad.buffer, hevc));
  }
  validatePredictions('prediction-inter', new ArrayBuffer(0), hevc);
  assert.throws(() => copyPredictions({_vpa_prediction_count: () => -48}, 'prediction-intra'), {code: 'resource-limit'});
  assert.throws(() => copyPredictions({_vpa_prediction_count: () => -52}, 'prediction-intra'), {code: 'unsupported-picture-layout'});
  const target = {mode: 'stream', product: 'prediction-intra', sourceVersion: 'A', firstPtsUs: 0, startUs: 0, endUs: 1};
  for (const checkTarget of [validateRange, validateStream]) assert.throws(() => checkTarget(target as never), {code: 'invalid-request'});
});

test('Elecard prediction model derives exact intra directions, dual-tree chroma lookup, GPM split lines and inter details', async () => {
  const {
    describeInterRecord,
    describeIntraRecord,
    gpmSplitSegment,
    interVisualCategory,
    intraCategory,
    intraDirectionVector,
    readIntraFrame,
  } = await import('../../src/ui/analysis/picture-overlay/prediction-model.ts');
  const { readInterFrame } = await import('../../src/ui/analysis/picture-overlay/inter-prediction.ts');

  // AVC 4x4, 16x16 and CbCr direction vectors.
  assert.deepEqual(intraDirectionVector('h264', { components: 'Y', width: 4, family: 'direction', mode: 0 }), { dx: 0, dy: 1 });
  assert.deepEqual(intraDirectionVector('h264', { components: 'Y', width: 4, family: 'direction', mode: 1 }), { dx: 1, dy: 0 });
  assert.equal(intraDirectionVector('h264', { components: 'Y', width: 4, family: 'direction', mode: 2 }), null);
  assert.deepEqual(intraDirectionVector('h264', { components: 'CbCr', width: 16, family: 'direction', mode: 1 }), { dx: 1, dy: 0 });
  assert.deepEqual(intraDirectionVector('h264', { components: 'CbCr', width: 16, family: 'direction', mode: 2 }), { dx: 0, dy: 1 });
  assert.equal(intraDirectionVector('h264', { components: 'CbCr', width: 16, family: 'direction', mode: 3 }), null);

  // HEVC Planar, DC, Horz (10), Diag (18), Vert (26), BL->TR (2), TR->BL (34).
  assert.equal(intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 0 }), null);
  assert.equal(intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 1 }), null);
  assert.deepEqual(intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 10 }), { dx: 1, dy: 0 });
  assert.deepEqual(intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 26 }), { dx: 0, dy: 1 });
  const hevcBlTr = intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 2 })!;
  assert.ok(hevcBlTr.dx > 0.7 && hevcBlTr.dy < -0.7);
  const hevcTrBl = intraDirectionVector('hevc', { components: 'Y', width: 8, family: 'direction', mode: 34 })!;
  assert.ok(hevcTrBl.dx < -0.7 && hevcTrBl.dy > 0.7);

  // VVC directions, MIP, CCLM, BDPCM and dual-tree Y/CbCr indexing.
  assert.deepEqual(intraDirectionVector('vvc', { components: 'Y', width: 8, family: 'direction', mode: 18 }), { dx: 1, dy: 0 });
  assert.deepEqual(intraDirectionVector('vvc', { components: 'Y', width: 8, family: 'direction', mode: 50 }), { dx: 0, dy: 1 });
  assert.equal(intraDirectionVector('vvc', { components: 'Y', width: 8, family: 'MIP', mode: 3 }), null);
  assert.equal(intraDirectionVector('vvc', { components: 'CbCr', width: 16, family: 'CCLM', mode: 69 }), null);
  assert.deepEqual(intraDirectionVector('vvc', { components: 'Y', width: 8, family: 'BDPCM', mode: 50 }), { dx: 0, dy: 1 });

  const vvcBase = { ...summaryOf({ ...result(), codec: 'vvc' as const }), product: 'prediction-intra' as const, encoding: 'intra-le16-v1' as const };
  const intraBytes = new Uint8Array(48), dv = new DataView(intraBytes.buffer);
  // Record 0: Y luma tree 8x8 at (0,0), VVC mode 18 Horz, ISP-H (1), MRL #1.
  dv.setUint16(0, 0, true); dv.setUint16(2, 0, true); intraBytes.set([8, 8, 1, 1, 0, 18, 0, 255, 1, 1, 0, 0], 4);
  // Record 1: Y luma tree 8x8 at (8,0), MIP #4.
  dv.setUint16(16, 8, true); dv.setUint16(18, 0, true); intraBytes.set([8, 8, 1, 1, 1, 4, 0, 255, 0, 0, 0, 0], 20);
  // Record 2: CbCr chroma tree 16x16 at (0,0), DM selector=4 -> mode 18 Horz, ACT=1.
  dv.setUint16(32, 0, true); dv.setUint16(34, 0, true); intraBytes.set([16, 16, 6, 2, 0, 18, 1, 4, 0, 0, 1, 0], 36);
  const intraFrame = readIntraFrame({ ...vvcBase, payload: intraBytes.buffer });
  assert.equal(intraFrame.hasDualTree, true);
  assert.equal(intraFrame.yRecords.length, 2);
  assert.equal(intraFrame.chromaRecords.length, 1);
  const yHit = intraFrame.recordAt('Y', { x: 10, y: 2 })!;
  const cHit = intraFrame.recordAt('CbCr', { x: 10, y: 2 })!;
  assert.equal(yHit.family, 'MIP');
  assert.equal(intraCategory('vvc', yHit), 'mip');
  assert.equal(cHit.width, 16);
  assert.equal(cHit.tree, 'chroma');
  const cDesc = describeIntraRecord('vvc', cHit);
  assert.match(cDesc.modeText, /^DM → /);
  assert.ok(cDesc.tags.includes('ACT'));
  const y0Desc = describeIntraRecord('vvc', intraFrame.recordAt('Y', { x: 2, y: 2 })!);
  assert.ok(y0Desc.tags.includes('ISP-H') && y0Desc.tags.includes('MRL #1'));

  // All 64 VVC GPM partition indices produce valid clipped segments inside the CU rectangle.
  for (let p = 0; p < 64; p++) {
    const seg = gpmSplitSegment(32, 64, 32, 32, p);
    assert.ok(seg, `GPM partition ${p} produces a split segment`);
    for (const pt of seg) {
      assert.ok(pt.x >= 32 - 1e-3 && pt.x <= 64 + 1e-3 && pt.y >= 64 - 1e-3 && pt.y <= 96 + 1e-3);
    }
  }
  const diagGpm = gpmSplitSegment(0, 0, 32, 32, 10)!; // angleIdx=4, distanceIdx=0 -> exact 45 deg diagonal.
  assert.ok(Math.abs((diagGpm[0].x + diagGpm[1].x) / 2 - 16) < 0.01 && Math.abs((diagGpm[0].y + diagGpm[1].y) / 2 - 16) < 0.01);

  // HEVC inter MV & VVC affine/GPM descriptions.
  const hevcInterBase = { ...summaryOf({ ...result(), codec: 'hevc' as const }), product: 'prediction-inter' as const, encoding: 'inter-le32-v1' as const };
  const interBytes = new Uint8Array(32), idv = new DataView(interBytes.buffer);
  idv.setUint16(0, 0, true); idv.setUint16(2, 0, true); interBytes[4] = 8; interBytes[5] = 16;
  interBytes[6] = 2; interBytes[7] = 3; // merge + L0 & L1
  idv.setInt32(8, 0, true); idv.setInt32(12, 1, true);
  idv.setInt16(16, -1, true); idv.setInt16(18, 0, true); idv.setInt16(20, 2, true); idv.setInt16(22, -4, true);
  idv.setInt8(24, 0); idv.setInt8(25, 0); interBytes[26] = 2; interBytes[27] = 1; interBytes[28] = 255;
  const interFrame = readInterFrame({ ...hevcInterBase, payload: interBytes.buffer });
  const { predictionCoverage } = await import('../../src/ui/analysis/picture-overlay/prediction-canvas.ts');
  const options = { plane: 'Y' as const, intraDirections: true, interTools: true, mvL0: false, mvL1: false, intraFrame, interFrame };
  const rect = { x: 0.5, y: 0, width: 16, height: 8 };
  for (const rotation of [0, 90, 180, 270]) {
    const geometry = { rotation, visibleRect: { x: 0, y: 0, width: 16, height: 16 } };
    assert.equal(predictionCoverage(options, geometry, rect, 1), null);
    const covered = predictionCoverage(options, geometry, rect, 2)!;
    assert.equal(covered({ x: 0, y: 0, width: 16, height: 8, mode: 'intra' }), true);
    assert.equal(covered({ x: 0, y: 0, width: 16, height: 16, mode: 'intra' }), false);
    assert.equal(covered({ x: 0, y: 0, width: 8, height: 16, mode: 'inter' }), true);
    assert.equal(covered({ x: 0, y: 0, width: 16, height: 16, mode: 'skip' }), false);
    const mvOnly = { ...options, intraDirections: false, interTools: false, mvL0: true };
    assert.equal(predictionCoverage(mvOnly, geometry, rect, 2), null);
  }
  const pu = interFrame.recordAt({ x: 4, y: 8 })!;
  assert.equal(interVisualCategory('hevc', pu), 'bi');
  const lines = describeInterRecord('hevc', pu);
  assert.ok(lines.some(s => s.includes('L0[0]→AU 0 (-0.25, 0)')));
  assert.ok(lines.some(s => s.includes('L1[0]→AU 1 (+0.5, -1)')));
  assert.ok(lines.some(s => s === 'Merge #2'));
});
