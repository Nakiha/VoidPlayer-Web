import { getEventListeners } from 'node:events';
import { summaryOf, packLegacy, validateSummaryPacket } from '../../shared/analysis/bitstream/products.ts';
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
// Local service fixtures use the same independently fetched current manifest.
let fixtureLocation:PropertyDescriptor|undefined,fixtureFetch:typeof fetch;
beforeEach(()=>{fixtureLocation=Object.getOwnPropertyDescriptor(globalThis,'location');fixtureFetch=globalThis.fetch;Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));});
afterEach(()=>{globalThis.fetch=fixtureFetch;if(fixtureLocation)Object.defineProperty(globalThis,'location',fixtureLocation);else Reflect.deleteProperty(globalThis,'location');});
import { inspectPacketPicture } from "../../shared/media/codecs/packet-picture.ts";
import { ANNEX_B_PACKET_BUILD } from '../../shared/media/indexing/annex-b-index.ts';
import {
  pictureId,
  validateResult,
} from "../../shared/analysis/bitstream/contract.ts";
import { AnalysisCache } from "../../shared/analysis/bitstream/cache.ts";
import { selectNaluType, discoverNaluTypes, resetNaluFilter } from '../../src/ui/analysis/nalu-filter.ts';
import type { AnalysisResult } from "../../shared/analysis/bitstream/contract.ts";
test('local analysis selects the codec pool only when the browser can share memory', async t => {
  const { localDecoderSettings } = await import('../../src/analysis/bitstream/service.ts');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
  const isolate = (value: boolean) => Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'crossOriginIsolated', previous);
    else Reflect.deleteProperty(globalThis, 'crossOriginIsolated');
  });
  const cpus = t.mock.getter(Navigator.prototype, 'hardwareConcurrency', () => 8);
  isolate(false);
  assert.deepEqual(localDecoderSettings('avc1.640028'), { threads: 1, contexts: 1 });
  isolate(true);
  assert.deepEqual(localDecoderSettings('avc1.640028'), { threads: 4, contexts: 4 });
  assert.deepEqual(localDecoderSettings('hvc1.1.6.L93'), { threads: 2, contexts: 1 });
  assert.deepEqual(localDecoderSettings('vvi1'), { threads: 2, contexts: 2 });
  assert.deepEqual(localDecoderSettings('av01'), { threads: 1, contexts: 1 });
  cpus.mock.mockImplementation(() => 2);
  assert.deepEqual(localDecoderSettings('h264'), { threads: 2, contexts: 2 });
  cpus.mock.mockImplementation(() => 1);
  assert.deepEqual(localDecoderSettings('hevc'), { threads: 1, contexts: 1 });
});

test('NALU solo selection survives types discovered after the press and stays track-owned', () => {
  const a={hiddenTypes:new Set<number>()},b={hiddenTypes:new Set<number>()};
  selectNaluType(a,8,true,[1,5,7,8]);
  assert.deepEqual([1,5,7,8].filter(type=>!a.hiddenTypes.has(type)),[8]);
  discoverNaluTypes(a,[1,5,6,7,8]);
  assert.deepEqual([1,5,6,7,8].filter(type=>!a.hiddenTypes.has(type)),[8],'late SEI must not leak into a PPS-only filter');
  assert.equal(b.hiddenTypes.size,0,'another track remains unfiltered');
  selectNaluType(a,8,true,[1,5,6,7,8]);
  assert.equal(a.hiddenTypes.size,0,'repeating solo restores all discovered types');
  selectNaluType(a,7,true,[1,5,6,7,8]);
  resetNaluFilter(a);discoverNaluTypes(a,[1,5,6,7,8,12]);
  assert.equal(a.hiddenTypes.size,0,'a replacement source starts with all types');
  selectNaluType(b,8,true,[8]);discoverNaluTypes(b,[6,8]);
  assert.deepEqual([6,8].filter(type=>!b.hiddenTypes.has(type)),[8],'a first press records intent even when only one type is known');
});

test('ordinary NALU selection and All end solo mode without changing multi-select semantics', () => {
  const filter={hiddenTypes:new Set<number>()};
  selectNaluType(filter,7,true,[1,7,8]);
  selectNaluType(filter,8,false,[1,7,8]);discoverNaluTypes(filter,[1,6,7,8]);
  assert.deepEqual([1,6,7,8].filter(type=>!filter.hiddenTypes.has(type)),[6,7,8]);
  selectNaluType(filter,8,true,[1,6,7,8]);selectNaluType(filter,null,false,[1,6,7,8]);
  discoverNaluTypes(filter,[1,6,7,8,12]);
  assert.equal(filter.hiddenTypes.size,0);
});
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
test("AU admission rejects duplicate pictures, enhancement layers and malformed length prefixes", () => {
  const config = new Uint8Array(5);
  config[4] = 3;
  assert.equal(
    inspectPacketPicture(
      "h264",
      config,
      new Uint8Array([0, 0, 0, 2, 0x65, 0x80]),
    ).closedRandomAccess,
    true,
  );
  assert.equal(
    inspectPacketPicture(
      "h264",
      config,
      new Uint8Array([0, 0, 0, 2, 0x65, 0x80, 0, 0, 0, 2, 0x61, 0x80]),
    ).singlePicture,
    false,
  );
  assert.equal(
    inspectPacketPicture(
      "h264",
      config,
      new Uint8Array([0, 0, 0, 20, 0x65, 0x80]),
    ).singlePicture,
    false,
  );
  const hevc = new Uint8Array(22);
  hevc[21] = 3;
  assert.equal(
    inspectPacketPicture(
      "hevc",
      hevc,
      new Uint8Array([0, 0, 0, 3, 0x26, 1, 0x80]),
    ).closedRandomAccess,
    true,
  );
  assert.equal(
    inspectPacketPicture(
      "hevc",
      hevc,
      new Uint8Array([0, 0, 0, 3, 0x2a, 1, 0x80]),
    ).closedRandomAccess,
    false,
    "CRA is not a closed IDR",
  );
  assert.equal(
    inspectPacketPicture(
      "hevc",
      hevc,
      new Uint8Array([0, 0, 0, 3, 0x27, 1, 0x80]),
    ).singlePicture,
    false,
  );
});
test("exact results require complete nonoverlapping coded coverage", () => {
  const r = result();
  validateResult(r);
  r.blocks.push({ ...r.blocks[0] });
  assert.throws(() => validateResult(r), /Overlapping/);
  r.blocks = [];
  assert.throws(() => validateResult(r), /Incomplete/);
});
test("cache uses persistent picture identity and releases detached copies", () => {
  const cache = new AnalysisCache(),
    r = result();
  cache.put(r);
  const shared = cache.peek(r.picture)!;
  assert.equal(
    cache.peek(r.picture),
    shared,
    "presentation hits share a stable owned view",
  );
  assert.ok(Object.isFrozen(shared.blocks));
  assert.ok(Object.isFrozen(shared.blocks[0]));
  assert.throws(() => {
    (shared.blocks[0] as any).qp = 0;
  }, TypeError);
  r.blocks[0].qp = 2;
  const hit = cache.get(r.picture)!;
  assert.equal(hit.blocks[0].qp, 23);
  hit.blocks[0].qp = 0;
  assert.equal(cache.get(r.picture)!.blocks[0].qp, 23);
  assert.equal(cache.get({ ...r.picture, sourceVersion: "other" }), null);
  assert.notEqual(
    pictureId(r.picture),
    pictureId({ ...r.picture, configuration: 1 }),
  );
  cache.clear();
  assert.equal(cache.sizeBytes, 0);
});
test("coded crop and rotation share the presenter rectangle and have an exact inverse", async () => {
  const { codedToViewport, projectBlocks, viewportToCoded } = await import(
    "../../src/ui/analysis/picture-overlay/geometry.ts"
  );
  for (const rotation of [0, 90, 180, 270]) {
    const token: any = {
      geometry: {
        visibleRect: { x: 8, y: 4, width: 64, height: 32 },
        rotation,
      },
    };
    const g = {
      width: 500,
      height: 400,
      imageWidth: 256,
      imageHeight: 128,
      zoom: 3,
      offsetX: 11,
      offsetY: -9,
      dpr: 2,
    };
    const projected = codedToViewport(24, 12, token, g),
      inverse = viewportToCoded(projected.x, projected.y, token, g);
    assert.equal(inverse.x, 24);
    assert.equal(inverse.y, 12);
    const project = projectBlocks(token, g);
    const end = codedToViewport(40, 24, token, g);
    assert.deepEqual(project({ x: 24, y: 12, width: 16, height: 12 }), {
      x: Math.min(projected.x, end.x), y: Math.min(projected.y, end.y),
      w: Math.abs(end.x - projected.x), h: Math.abs(end.y - projected.y),
    });
    assert.equal(project({ x: 400, y: 400, width: 4, height: 4 }), null);
    // The extra stroke margin must never cull a thin visible edge.
    assert.ok(project({ x: 32, y: 16, width: .01, height: .01 }));
  }
});
test("atomic cache rejects corrupted and incomplete chunks; quota evicts old pictures", async () => {
  const { AnalysisStore } = await import("../../server/analysis/bitstream/store.ts");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  const folder = await mkdtemp(join(tmpdir(), "vp-analysis-store-"));
  try {
    const store = new AnalysisStore(folder, 1100),
      a = "a".repeat(64),
      b = "b".repeat(64),
      r = result();
    await store.put(a, r);
    assert.deepEqual(await new AnalysisStore(folder).get(a), r);
    await writeFile(join(folder, a + ".json"), "truncated");
    assert.equal(await store.get(a), null);
    await store.put(a, r);
    await store.put(b, { ...r, picture: { ...r.picture, au: 4 } });
    assert.equal(await store.get(a), null);
    assert.ok(await store.get(b));
    await store.put("c".repeat(64), {
      ...r,
      confidence: "partial",
      reasons: ["missing-reference"],
      blocks: [],
    });
    assert.equal(await store.get("c".repeat(64)), null);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("VVC 8-bit luma QP extends to 63 while AVC and HEVC stop at 51", () => {
  const r = result();
  r.blocks[0].qp = 52;
  assert.throws(() => validateResult(r));
  r.codec = "vvc";
  r.qp.mean=52;
  validateResult(r);
  r.blocks[0].qp = 64;
  assert.throws(() => validateResult(r));
});

test("failure transport preserves stable categories and never classifies by message text", async () => {
  const { AnalysisFailure, failureInfo, restoreFailure, coreFailure } =
    await import("../../shared/analysis/bitstream/failure.ts");
  const { MediaOpenError } = await import("../../shared/media/io/media-errors.ts");
  for (const [code, kind] of [
    ["unsupported-container", "unsupported"],
    ["no-safe-anchor-within-budget", "unsupported"],
    ["resource-limit", "limited"],
    ["source-changed", "error"],
    ["internal-error", "error"],
  ] as const) {
    const reason = new AnalysisFailure(code, "source diagnosis").info;
    assert.equal(reason.kind, kind);
    assert.deepEqual(
      failureInfo(restoreFailure(JSON.parse(JSON.stringify(reason)))),
      reason,
    );
  }
  assert.equal(
    failureInfo(new Error("unsupported container resource limit")).code,
    "internal-error",
  );
  assert.equal(
    failureInfo(new MediaOpenError("resource", "anything")).code,
    "resource-limit",
  );
  assert.equal(coreFailure(-48, "allocation").info.kind, "limited");
  assert.equal(
    restoreFailure({ code: "unknown", message: "bad" }).code,
    "internal-error",
  );
  for (const [width, height, code] of [
    [0, 16, "internal-error"],
    [8196, 16, "resource-limit"],
    [8192, 4612, "resource-limit"],
  ] as const) {
    assert.throws(
      () => validateResult({ ...result(), width, height }),
      (error) => failureInfo(error).code === code,
    );
  }

  const r = result();
  r.reasonCodes = ["unsupported-qp-depth"];
  r.qp.bitDepth = 10;
  r.qp.mean = null;
  r.blocks[0].qp = null;
  r.capabilities.qp = "unsupported";
  validateResult(r);
  r.reasonCodes = ["unknown" as any];
  assert.throws(() => validateResult(r));
});

test('GOP grouping follows AU order, preserves open-GOP dependence and splits configuration changes', async () => {
  const { groupAnalysisGops, gopForAu } = await import('../../shared/analysis/bitstream/stream.ts');
  const packets = [0, 1, 2, 3, 4, 5].map(au => ({ au, pts: [0, 3, 1, 2, 5, 4][au], dts: au,
    key: au === 0 || au === 3, configuration: au < 5 ? 0 : 1, size: 6, offset: au * 6 }));
  const groups = groupAnalysisGops(packets);
  assert.deepEqual(groups.map(g => [g.startAu, g.endAu, g.configuration]), [[0, 3, 0], [3, 5, 0], [5, 6, 1]]);
  assert.equal(gopForAu(groups, 3).startAu, 3, 'PTS reordering does not alter GOP membership');
  assert.equal(gopForAu(groups, 3).anchor, 'unknown', 'container key is not proof of a closed anchor');
  const value = result(); value.gop = { startAu: 0, endAu: 4, configuration: 0, anchor: 'dependent' };
  validateResult(value);
  assert.throws(() => validateResult({ ...value, gop: { ...value.gop!, endAu: 3 } }), /GOP/);
});

test('summary transport validates the complete cold or cached packet without inventing cache hits', () => {
  const first = summaryOf({ ...result(), gop: { startAu: 0, endAu: 8, configuration: 0, anchor: 'dependent' } });
  const second = { ...structuredClone(first), picture: { ...first.picture, au: 4 }, sourcePtsUs: 200 };
  const expected = { cursor: 0, published: 2, sourceVersion: first.picture.sourceVersion, buildId: first.buildId };
  const packet = { summaryBatch: [first, second], startCursor: 1, cursor: 2, cached: false };
  assert.equal(validateSummaryPacket(packet, expected).cached, false);
  assert.equal(validateSummaryPacket({ cachedGop: [first, second], startCursor: 1, cursor: 2, cached: true }, expected).cached, true);
  assert.throws(() => validateSummaryPacket({ ...packet, cached: true }, expected), /transport/);
  assert.throws(() => validateSummaryPacket({ ...packet, startCursor: 2 }, expected), /transport/);
  assert.throws(() => validateSummaryPacket(packet, { ...expected, published: 1 }), /transport/);
  for (const invalid of [first, { ...second, buildId: 'other' }, { ...second, picture: { ...second.picture, sourceVersion: 'other' } },
    { ...second, indexIdentity: { ...second.indexIdentity, schemaVersion: 2 } }]) {
    assert.throws(() => validateSummaryPacket({ ...packet, summaryBatch: [first, invalid] }, expected));
  }
  assert.equal(first.picture.au, 3, 'rejected packets do not modify cached data');
});

test('stream progress waits for transport completion after all pictures, and follows a growing duration', async () => {
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const service = new BitstreamAnalysisService(() => {});
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), pending = new Promise<void>(resolve => { reached = resolve; });
  (service as any).localRange = async (_file: unknown, _target: unknown, _signal: unknown, consume: (r: AnalysisResult) => void, progress: (p: unknown) => void) => {
    const r = result(); r.picture.au = 0; r.gop = { startAu: 0, endAu: 1, configuration: 0, anchor: 'closed' };
    progress({ pictures: 0, totalPictures: 1, checkedUs: 0, totalUs: 100, indexComplete: false, waitingForIndex: true });
    consume(r);
    progress({ pictures: 1, totalPictures: 1, checkedUs: 1000, totalUs: 1000, indexComplete: true, waitingForIndex: false });
    reached(); await gate;
  };
  const source = { info: {}, bitstreamFile: new Blob() } as import('../../src/media/contract.ts').MediaSource;
  const run = service.requestStream(source, { mode: 'stream', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 100 }, 'A');
  await pending;
  assert.equal(service.state.state, 'pending'); assert.equal(service.state.stream!.pictures, 1);
  assert.ok(service.state.stream!.checkedUs < service.state.stream!.totalUs, '100 percent requires actual task completion');
  release(); const complete = await run;
  assert.equal(service.state.state, 'ready'); assert.equal(complete.totalUs, 1000); assert.equal(complete.checkedUs, 1000);
});

import { readNalus, validateDiagram, DiagramStore, referenceLayers } from '../../shared/analysis/bitstream/diagrams.ts';
test('inferred reference layers repeat between I/P anchors without climbing across historical B references', () => {
  for (const codec of ['h264', 'hevc', 'vvc'] as const) {
  const store = new DiagramStore(), records: AnalysisResult[] = [];
  const put = (au: number, pts: number, frameType: 'I' | 'P' | 'B', refs: number[]) => {
    const r = result(); r.codec = codec; r.picture.au = au; r.sourcePtsUs = pts * 1000;
    r.nalus = [{ offset: 4, size: 20, type: frameType === 'I' ? 5 : 1, temporalId: 0, layer: 0 }];
    r.references = { kind: 'active-lists', state: 'ready', poc: pts, frameType, edges: refs.map((au, i) => ({ au, list: i % 2 as 0 | 1 })) };
    records.push(r); store.put(r);
  };
  put(0, 0, 'I', []);
  let previousAnchor = 0, previousB: number | undefined;
  const roots: number[] = [], children: number[] = [];
  for (let group = 0; group < 24; group++) {
    const au = 1 + group * 4, start = group * 4;
    put(au, start + 4, 'P', [previousAnchor]);
    put(au + 1, start + 2, 'B', [previousAnchor, au, ...(previousB === undefined ? [] : [previousB])]);
    put(au + 2, start + 1, 'B', [previousAnchor, au + 1]);
    put(au + 3, start + 3, 'B', [au + 1, au]);
    roots.push(au + 1); children.push(au + 2, au + 3); previousAnchor = au; previousB = au + 3;
  }
  const whole = store.queryChart('local:uuid', 0, 100_000).pictures;
  const levels = new Map(whole.map(p => [p.picture.au, p.referenceLayer]));
  for (const au of roots) assert.deepEqual(levels.get(au), { level: 1, source: 'inferred' });
  for (const au of children) assert.deepEqual(levels.get(au), { level: 2, source: 'inferred' });
  for (const p of whole) assert.deepEqual(p.references, records[p.picture.au].references, 'layout preserves all active-list edges');
  const zoom = store.queryChart('local:uuid', 41_000, 44_000).pictures;
  for (const p of zoom) assert.deepEqual(p.referenceLayer, levels.get(p.picture.au), 'off-screen anchors still determine the same layer');
  // Results can arrive out of order or be rechecked; a later anchor must repair
  // a provisional layout without relying on insertion order.
  const replay = new DiagramStore();
  replay.put(records[2]);
  assert.equal(replay.queryChart('local:uuid', 0, 100_000).pictures[0].referenceLayer?.provisional, true);
  for (const r of [...records].reverse()) replay.put(r);
  assert.deepEqual(replay.queryChart('local:uuid', 0, 100_000).pictures.map(p => p.referenceLayer), whole.map(p => p.referenceLayer));
  }
});
test('signaled VCL temporal IDs take priority; metadata IDs and fake AVC zeros never stand in for temporal layers', () => {
  for (const codec of ['hevc', 'vvc'] as const) {
    const p = result(); p.codec = codec;
    p.references = { kind: 'active-lists', state: 'ready', poc: 10, frameType: 'P', edges: [] };
    p.nalus = [{ offset: 4, size: 20, type: 1, temporalId: 2, layer: 0 }, { offset: 24, size: 10, type: codec === 'hevc' ? 39 : 23, temporalId: 0, layer: 0 }];
    assert.deepEqual(referenceLayers([p as any]).get(3), { level: 2, source: 'temporal-id' }, 'SEI must not force an otherwise valid temporal ID to zero');
    p.nalus[0].temporalId = 0;
    assert.deepEqual(referenceLayers([p as any]).get(3), { level: 0, source: 'inferred' }, 'a single all-zero sublayer falls back to the reference hierarchy');
    const higher = structuredClone(p); higher.picture.au = 4; higher.nalus![0].temporalId = 1;
    assert.deepEqual(referenceLayers([p as any, higher as any]).get(3), { level: 0, source: 'temporal-id' }, 'T0 remains signaled when the configuration has actual temporal sublayers');
    higher.picture.configuration = 1;
    assert.equal(referenceLayers([p as any, higher as any]).get(3)?.source, 'inferred', 'another configuration cannot establish temporal sublayers for this one');
    p.nalus.push({ offset: 34, size: 10, type: 1, temporalId: 1, layer: 0 });
    assert.equal(referenceLayers([p as any]).get(3)?.source, 'inferred', 'conflicting VCL IDs cannot be presented as a signaled layer');
  }
  const avc = result(); avc.nalus = [{ offset: 4, size: 20, type: 1, temporalId: 0, layer: 0 }];
  avc.references = { kind: 'active-lists', state: 'ready', poc: 10, frameType: 'B', edges: [] };
  assert.deepEqual(referenceLayers([avc as any]).get(3), { level: 1, source: 'inferred', provisional: true });
});
test('past-only B anchors recover a VVC pyramid with all-zero temporal IDs', () => {
  const picture = (au: number, order: number, edges: [number, 0 | 1][]) => {
    const frame = result();
    frame.codec = 'vvc';
    frame.picture.stream += `@${ANNEX_B_PACKET_BUILD}`;
    frame.picture.au = au; frame.sourcePtsUs = order * 1000; frame.sourceDtsUs = null; frame.derivedDtsUs = au * 1000;
    frame.nalus = [{ offset: 4, size: 20, type: au === 0 ? 7 : 0, temporalId: 0, layer: 0 }];
    frame.references = { kind:'active-lists', state:'ready', poc:order, frameType:au === 0 ? 'I' : 'B',
      edges: edges.map(([au, list]) => ({au, list})) };
    return frame;
  };
  const records = [
    picture(0, 0, []),
    picture(1, 4, [[0, 0], [0, 1]]),
    picture(2, 2, [[0, 0], [1, 1]]),
    picture(3, 1, [[0, 0], [2, 1]]),
    picture(4, 3, [[2, 0], [1, 1]]),
    picture(5, 8, [[0, 0], [1, 0], [1, 1]]),
    picture(6, 6, [[1, 0], [3, 0], [5, 1]]),
    picture(7, 5, [[1, 0], [6, 1]]),
    picture(8, 7, [[6, 0], [5, 1]]),
  ];
  const store = new DiagramStore();
  store.put(records[1]);
  const query = (start = 0, end = 9000, axis: 'pts' | 'dts' = 'pts') =>
    store.queryChart('local:uuid', start, end, 100, axis).pictures;
  assert.equal(query()[0].referenceLayer?.provisional, true, 'a missing reference cannot establish a B anchor');
  for (const record of [...records].reverse()) store.put(record);
  assert.deepEqual(query().map(p => p.referenceLayer), [0, 2, 1, 2, 0, 2, 1, 2, 0].map(level => ({level, source:'inferred'})));
  assert.deepEqual(query(0, 9000, 'dts').map(p => p.referenceLayer?.level), [0, 0, 1, 2, 2, 0, 1, 2, 2]);
  for (const p of query(5000, 8000)) {
    assert.equal(p.references?.frameType, 'B');
    assert.deepEqual(p.references, records[p.picture.au].references, 'all reference edges are retained');
  }
});
test('NAL charts keep exact payload offsets, header types and byte accounting', () => {
  const avc = new Uint8Array(5); avc[4] = 3;
  const records = readNalus('h264', avc, new Uint8Array([0,0,0,2,0x65,0x80,0,0,0,3,0x06,0,1]));
  assert.deepEqual(records.map(n => [n.offset,n.size,n.type]), [[4,2,5],[10,3,6]]);
  assert.throws(() => readNalus('h264', avc, new Uint8Array([0,0,0,2,0x65])));
  const hevc = new Uint8Array(22); hevc[21] = 0;
  assert.deepEqual(readNalus('hevc', hevc, new Uint8Array([3,0x28,3,0x80]))[0], {offset:1,size:3,type:20,temporalId:2,layer:0});
  assert.equal(readNalus('vvc', new Uint8Array([0]), new Uint8Array([3,0,0x39,0x80]))[0].type, 7);
});
test('mean QP is retained in chart records and whole-source summaries without inventing unsupported values', () => {
  const store=new DiagramStore(2000);
  for(let au=0;au<400;au++) {const r=result();r.picture.au=au;r.sourcePtsUs=au*1000;r.sourceDtsUs=au*1000;r.nalus=[{offset:4,size:2,type:1,temporalId:0,layer:0}];r.qp.mean=au%2?30:20;store.put(r);store.put(r);}
  const chart=store.queryChart('local:uuid',0,400000,32);
  assert.ok(chart.aggregated);
  const count=chart.buckets.reduce((sum,b)=>sum+(b.qpCount ?? 0),0), total=chart.buckets.reduce((sum,b)=>sum+(b.qpSum ?? 0),0);
  assert.equal(count,400);assert.equal(total/count,25,'repeated source/AU results are not counted twice');
  const r=result();r.picture.au=401;r.sourcePtsUs=401000;r.sourceDtsUs=401000;r.nalus=[{offset:4,size:2,type:1,temporalId:0,layer:0}];r.capabilities.qp='unsupported';r.qp.mean=null;store.put(r);
  assert.equal(store.query('local:uuid',401,401000,401,1).pictures[0].qpMean,null);
  r.capabilities.qp='ready';r.qp.mean=33;store.put(r);store.put(r);
  const filled=store.queryChart('local:uuid',0,402000,32);
  assert.equal(filled.buckets.reduce((sum,b)=>sum+(b.qpCount ?? 0),0),401,'a later exact QP fills a previously missing result once');
  assert.equal(filled.buckets.reduce((sum,b)=>sum+(b.qpSum ?? 0),0),10033);
});

test('diagram metadata is detached, source-owned, bounded and retains cross-GOP reference identities', () => {
  const store = new DiagramStore(), r = result();
  r.nalus = [{offset:4,size:2,type:1,temporalId:0,layer:0}];
  r.references = {kind:'active-lists',state:'ready',poc:6,frameType:'B',edges:[{au:1,list:0},{au:2,list:1}]};
  r.gop = {startAu:3,endAu:8,configuration:0,anchor:'dependent'};
  store.put(r); r.nalus[0].size = 100;
  const q = store.query('local:uuid', 3, 100, 0, 256);
  assert.equal(q.pictures[0].nalus[0].size, 2); assert.equal(q.pictures[0].references!.edges[0].au, 1);
  q.pictures[0].references!.edges[0].au = 0;
  assert.equal(store.query('local:uuid', 3, 100).pictures[0].references!.edges[0].au, 1);
  assert.equal(store.query('other-source', 3, 100).count, 0);
  r.references.edges[0].au = 3; assert.throws(() => validateDiagram(r as any));
  r.references.edges = [{au:1,list:0},{au:1,list:0}]; assert.throws(() => validateDiagram(r as any));
  r.references = {kind:'active-lists',state:'unsupported',poc:6,frameType:'B',edges:[]}; assert.doesNotThrow(() => validateDiagram(r as any));
});

test('whole-film chart queries aggregate every frame, deduplicate rechecks and resolve time zoom without a 128-frame window', () => {
  const store = new DiagramStore();
  for (let au = 0; au < 1200; au++) {
    const r = result(); r.picture.au = au; r.sourcePtsUs = au * 33333;
    r.nalus = [{offset:4,size:au % 30 === 0 ? 900 : 90,type:au % 30 === 0 ? 5 : 1,temporalId:0,layer:0}];
    r.references = {kind:'active-lists',state:'ready',poc:au,frameType:au % 30 === 0 ? 'I' : 'P',edges:au ? [{au:au-1,list:0}] : []};
    store.put(r); if (au % 10 === 0) store.put(r);
  }
  const whole = store.queryChart('local:uuid', 0, 40_000_000, 400);
  assert.equal(whole.count, 1200); assert.equal(whole.aggregated, true); assert.equal(whole.pictures.length, 0);
  assert.ok(whole.buckets.length <= 82);
  assert.equal(whole.buckets.reduce((sum, b) => sum + b.pictures, 0), 1200);
  assert.equal(whole.buckets.reduce((sum, b) => sum + b.naluBytes[5], 0), 40 * 900);
  assert.equal(whole.buckets.reduce((sum, b) => sum + b.naluCounts[1], 0), 1160);
  assert.equal(whole.buckets.reduce((sum, b) => sum + b.frames.I, 0), 40);
  const local = store.queryChart('local:uuid', 20_000_000, 21_000_000);
  assert.equal(local.aggregated, false); assert.ok(local.pictures.length >= 29 && local.pictures.length <= 31);
  assert.ok(local.pictures.every(p => p.sourcePtsUs >= 20_000_000 && p.sourcePtsUs < 21_000_000));
  local.pictures[0].nalus[0].size = 0;
  assert.ok(store.queryChart('local:uuid', 20_000_000, 21_000_000).pictures[0].nalus[0].size > 0);
  assert.equal(store.queryChart('other-source', 0, 40_000_000).count, 0);
});
test('whole-film summaries survive raw eviction and sparse gaps remain explicit', () => {
  const store = new DiagramStore(2000);
  for (let au = 0; au < 3000; au++) { const r = result(); r.picture.au = au; r.sourcePtsUs = au * 1_000_000; r.nalus = [{offset:4,size:20,type:1,temporalId:0,layer:0}]; store.put(r); }
  const all = store.queryChart('local:uuid', 0, 3_000_000_000);
  assert.equal(all.count, 3000); assert.equal(all.buckets.reduce((sum, b) => sum + b.pictures, 0), 3000);
  assert.equal(all.buckets.reduce((sum, b) => sum + b.naluBytes[1], 0), 60000);
  assert.equal(all.detailMissing, true); assert.ok(all.buckets.length <= 104);
  const beginning = store.queryChart('local:uuid', 0, 1_000_000);
  assert.equal(beginning.detailMissing, true); assert.equal(beginning.pictures.length, 0); assert.ok(beginning.buckets.length);
  store.clear(); assert.equal(store.queryChart('local:uuid', 0, 3_000_000_000).count, 0);
});


test('container parameter sets parse independently of frame NALs with bounded AVC/HEVC/VVC records', async () => {
  const { readContainerHeader, validateContainerHeader } = await import('../../shared/analysis/bitstream/diagrams.ts');
  const avc = Uint8Array.from([1,100,0,31,255,225,0,2,103,1,1,0,2,104,1]);
  const array = (type: number, payload: number[]) => [type,0,1,0,payload.length,...payload];
  const hevc = Uint8Array.from([1,...Array(21).fill(0),3,...array(32,[64,1]),...array(33,[66,1]),...array(34,[68,1])]);
  const vvc = Uint8Array.from([254,3,...array(14,[0,113]),...array(15,[0,121]),...array(16,[0,129])]);
  // Three sublayers, one extra level, a sub-profile and a single implicit-count OPI array.
  const ptl = Uint8Array.from([255,0,48,31,2,2,120,192,0,128,90,1,0,0,0,1,0,32,0,18,0,30,2,12,0,2,0,97,...array(15,[0,121])]);
  const cases: [AnalysisResult['codec'], Uint8Array, number[]][] = [['h264',avc,[7,8]],['hevc',hevc,[32,33,34]],['vvc',vvc,[14,15,16]],['vvc',ptl,[12,15]]];
  for (const [codec, bytes, types] of cases) {
    const header = readContainerHeader(codec, bytes); validateContainerHeader(codec, header);
    assert.deepEqual(header.nalus.map(n=>n.type), types);
    assert.ok(header.nalus.every(n=>n.size===2));
    for (let cut=0;cut<bytes.length;cut++) assert.throws(()=>readContainerHeader(codec,bytes.slice(0,cut)), /configuration|NAL|version/);
  }
  const bad = readContainerHeader('h264',avc); bad.nalus[0].size=100;
  assert.throws(()=>validateContainerHeader('h264',bad), /Invalid container NAL/);
});

test('container configurations survive detail eviction without changing frame totals or type filters', async () => {
  const { DiagramStore, readContainerHeader } = await import('../../shared/analysis/bitstream/diagrams.ts');
  const store = new DiagramStore(1200), r = result();
  r.nalus=[{offset:4,size:20,type:5,temporalId:0,layer:0}];
  r.containerHeader=readContainerHeader('h264',Uint8Array.from([1,100,0,31,255,225,0,2,103,1,1,0,2,104,1]));
  for (let au=0;au<20;au++) { r.picture.au=au; r.sourcePtsUs=au*1000; store.put(r); }
  const q=store.queryChart('local:uuid',0,20000);
  assert.equal(q.count,20); assert.deepEqual(q.types,[5]);
  assert.equal(q.containerHeaders.length,1); assert.deepEqual(q.containerHeaders[0].nalus.map(n=>n.type),[7,8]);
  assert.equal(q.buckets.reduce((n,b)=>n+b.naluBytes[5],0),400);
  store.put(r); assert.equal(store.queryChart('local:uuid',0,20000).count,20);
  q.containerHeaders[0].nalus[0].size=999;
  assert.equal(store.queryChart('local:uuid',0,20000).containerHeaders[0].nalus[0].size,2);
  assert.equal(store.queryChart('another-source',0,20000).containerHeaders.length,0);
  store.clear(); assert.equal(store.queryChart('local:uuid',0,20000).containerHeaders.length,0);
});


test('chart time bases reorder exact frames while preserving identities, layers and payload', () => {
  const store = new DiagramStore();
  for (const [au, pts, dts, frameType] of [[0, 0, -20_000, 'I'], [1, 60_000, 0, 'P'], [2, 20_000, 20_000, 'B']] as const) {
    const r = result(); r.picture.au = au; r.sourcePtsUs = pts; r.sourceDtsUs = dts;
    r.nalus = [{ offset: 0, size: 100 + au, type: au ? 1 : 5, temporalId: 0, layer: 0 }];
    r.references = { kind: 'active-lists', state: 'ready', frameType, poc: pts, edges: au ? [{ au: 0, list: 0 }] : [] };
    store.put(r);
  }
  const pts = store.queryChart('local:uuid', -20_000, 80_000, 512, 'pts');
  const dts = store.queryChart('local:uuid', -20_000, 80_000, 512, 'dts');
  assert.deepEqual(pts.pictures.map(p => p.picture.au), [0, 2, 1]);
  assert.deepEqual(dts.pictures.map(p => p.picture.au), [0, 1, 2]);
  for (const p of pts.pictures) assert.deepEqual(dts.pictures.find(d => d.picture.au === p.picture.au), p);
  assert.deepEqual(store.queryChart('local:uuid', 0, 21_000, 512, 'pts').pictures.map(p => p.picture.au), [0, 2]);
  assert.deepEqual(store.queryChart('local:uuid', 0, 21_000, 512, 'dts').pictures.map(p => p.picture.au), [1, 2]);
  assert.deepEqual(store.chartBounds('local:uuid', 'dts'), { start: -20_000, end: 20_001 });
});

test('DTS summaries survive eviction and never substitute PTS for missing DTS', () => {
  const store = new DiagramStore(2000);
  const r = result(); r.sourcePtsUs = 40_000; r.nalus = [{ offset: 0, size: 10, type: 1, temporalId: 0, layer: 0 }];
  store.put(r);
  assert.equal(store.queryChart('local:uuid', -100_000, 1_000_000, 512, 'dts').count, 0);
  assert.equal(store.chartBounds('local:uuid', 'dts'), null);
  for (let au = 0; au < 600; au++) {
    r.picture.au = au; r.sourcePtsUs = au * 20_000 + 40_000; r.sourceDtsUs = au * 20_000 - 40_000;
    store.put(r); store.put(r);
  }
  const pts = store.queryChart('local:uuid', -100_000, 13_000_000, 512, 'pts');
  const dts = store.queryChart('local:uuid', -100_000, 13_000_000, 512, 'dts');
  assert.equal(dts.count, 600); assert.equal(pts.count, 600);
  assert.equal(dts.aggregated, true); assert.equal(dts.detailMissing, true);
  assert.equal(dts.buckets.reduce((n, b) => n + b.pictures, 0), 600);
  assert.equal(dts.buckets.reduce((n, b) => n + b.naluBytes[1], 0), 6000);
  assert.ok(dts.buckets[0].startUs < pts.buckets[0].startUs);
  store.clear(); assert.equal(store.chartBounds('local:uuid', 'dts'), null);
});

test('parallel cache writers share quota and protect other jobs unread chunks', async () => {
  const { AnalysisStore } = await import('../../server/analysis/bitstream/store.ts');
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const folder = await mkdtemp(join(tmpdir(), 'vp-parallel-cache-'));
  const a = 'a'.repeat(64), b = 'b'.repeat(64), protectedFiles = new Set<string>();
  const store = new AnalysisStore(folder, 1100, () => protectedFiles);
  try {
    protectedFiles.add(store.chunkFile(a));
    const writes = await Promise.allSettled([store.put(a, result()), store.put(b, { ...result(), picture: { ...result().picture, au: 4 } })]);
    assert.equal(writes[0].status, 'fulfilled');
    assert.equal(writes[1].status, 'rejected', 'quota cannot evict a result owned by another pending job');
    assert.ok(await store.get(a)); assert.equal(await store.get(b), null);
    protectedFiles.clear();
    await store.put(b, result());
    assert.equal(await store.get(a), null); assert.ok(await store.get(b));
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('required reference ABI rejects old or incomplete cores before analysis', async () => {
  const { validateAnalysisCore, REFERENCE_EXPORTS } = await import('../../shared/analysis/bitstream/core-abi.ts');
  const current = Object.fromEntries(REFERENCE_EXPORTS.map(name => [name, () => name === '_vpa_reference_abi' ? 1 : 0]));
  current._vpa_abi = () => 1;
  assert.throws(() => validateAnalysisCore(current), /known timestamp feed/);
  current._vpa_feed_known = () => 0;
  assert.throws(() => validateAnalysisCore(current), /heap|exports/);
  const methods = ['_malloc', '_free', '_vpa_open', '_vpa_feed', '_vpa_step', '_vpa_drain', '_vpa_take', '_vpa_close',
    '_vpa_ordinal', '_vpa_count', '_vpa_invalid', '_vpa_depth', '_vpa_blocks', '_vpa_width', '_vpa_height', '_vpa_pts', '_vpa_record_bytes'];
  const complete = { ...current, HEAPU8: new Uint8Array(1), ...Object.fromEntries(methods.map(name => [name, () => 0])) };
  assert.doesNotThrow(() => validateAnalysisCore(complete));
  for (const name of [...methods, 'HEAPU8'])
    assert.throws(() => validateAnalysisCore({ ...complete, [name]: undefined }), /heap|exports/);
  assert.throws(() => validateAnalysisCore({ _vpa_abi: () => 1 }), /reference ABI 1/);
  for (const name of REFERENCE_EXPORTS) {
    const broken = { ...complete, [name]: undefined };
    assert.throws(() => validateAnalysisCore(broken), /ABI mismatch/);
  }
  assert.throws(() => validateAnalysisCore({...complete, _vpa_reference_abi: () => 2}), /ABI mismatch/);
});

test('retry admission distinguishes transient failures from unsupported capabilities', async () => {
  const { canRetryAnalysis, AnalysisFailure } = await import('../../shared/analysis/bitstream/failure.ts');
  for (const code of ['internal-error', 'resource-limit', 'cancelled'] as const) {
    const reason = new AnalysisFailure(code, code).info;
    assert.equal(canRetryAnalysis({state:reason.kind, reason}), true);
  }
  for (const code of ['unsupported-codec', 'unsupported-container', 'unsupported-qp-depth', 'invalid-request', 'source-changed'] as const) {
    const reason = new AnalysisFailure(code, code).info;
    assert.equal(canRetryAnalysis({state:reason.kind, reason}), false);
  }
  for (const state of ['idle', 'pending', 'ready']) assert.equal(canRetryAnalysis({state}), false);
});

test('session preserves source completion across eviction, multiple picture tasks, failure and replacement', async () => {
  const { ReviewSession } = await import('../../src/session.ts');
  const { rgbaDescription } = await import('../../shared/media/frame-description.ts');
  const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
  const requests: any[] = [];
  let failPicture = false, commit = 0;
  class FakeWorker {
    onmessage?: (event: {data: unknown}) => void;
    onerror?: (event: unknown) => void;
    postMessage(data: any) {
      if (!data.target) return;
      requests.push(data.target);
      const picture = (au: number) => ({...result(), picture:{...result().picture, au}, sourcePtsUs:100+au*100, gop:{startAu:0,endAu:3,configuration:0,anchor:'closed'}});
      queueMicrotask(() => {
        if (data.target.mode === 'stream') {
          this.onmessage?.({data:{event:'progress',progress:{pictures:0,totalPictures:3,checkedUs:0,totalUs:300,indexComplete:true}}});
          for (let au=0;au<3;au++) this.onmessage?.({data:{event:'chunk',result:data.target.product === 'summary' ? summaryOf(picture(au) as AnalysisResult) : picture(au)}});
          this.onmessage?.({data:{ok:true}});
        } else this.onmessage?.({data:failPicture ? {ok:false,error:'network',reason:{code:'internal-error',message:'network'}} : {ok:true,result:packLegacy(picture(data.target.picture.au) as AnalysisResult)}});
      });
    }
    terminate() {}
  }
  Object.defineProperty(globalThis,'Worker',{configurable:true,value:FakeWorker});
  Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://localhost/'}});
  const source = {
    info:{id:'local:uuid',name:'coverage.mp4',size:1,lastModified:0,codec:'h264',decoder:'webcodecs',width:16,height:16,firstPtsUs:100,durationUs:300},
    bitstreamFile:new Blob(['fixture']),
    async frameAt(time: number) { const au=Math.min(2,Math.floor(time/100)); return {kind:'video-sample',ptsUs:au*100,sourcePtsUs:100+au*100,durationUs:100,description:rgbaDescription(16,16),width:16,height:16,byteSize:1024,sourcePicture:{...result().picture,au},close(){}}; },
    async framesAfter(){return[];}, async *framesFrom(){}, dispose(){},
  } as unknown as import('../../src/media/contract.ts').MediaSource;
  const session = new ReviewSession((_slot,frame)=>{frame.presentedCommit=++commit;});
  try {
    await session.load('A',async()=>source);
    await session.requestBitstreamStream('A');
    const completed=session.getBitstreamAnalysisState('A').completedStream!;
    assert.equal(completed.sourceVersion,'local:uuid'); assert.equal(completed.pictures,3);
    // Remove full frame records exactly as the bounded cache does; completion is independent.
    (session as any).bitstream.root.cache.clear();
    for (const time of [100,200]) {
      await session.seek(time);
      assert.equal(session.cachedBitstreamAnalysis('A'),null);
      await session.requestBitstreamAnalysis('A');
      assert.equal(session.getBitstreamAnalysisState('A').stream,undefined,'latest picture task is not whole-stream coverage');
      assert.deepEqual(session.getBitstreamAnalysisState('A').completedStream,completed);
    }
    assert.equal(requests.filter(target=>target.mode==='stream').length,1);
    assert.equal(requests.filter(target=>target.picture).length,2);
    (session as any).bitstream.root.cache.clear(); failPicture=true;
    await assert.rejects(session.requestBitstreamAnalysis('A'));
    assert.equal(session.getBitstreamAnalysisState('A').state,'error');
    assert.deepEqual(session.getBitstreamAnalysisState('A').completedStream,completed);
    failPicture=false; await session.requestBitstreamAnalysis('A');
    assert.equal(session.getBitstreamAnalysisState('A').state,'ready');
    await session.removeTrack('A');
    assert.equal(session.getBitstreamAnalysisState('A').completedStream,undefined);
    await session.load('A',async()=>source);
    assert.equal(session.getBitstreamAnalysisState('A').completedStream,undefined,'replacement generation cannot inherit coverage');
  } finally {
    await session.dispose();
    if(workerDescriptor)Object.defineProperty(globalThis,'Worker',workerDescriptor);else Reflect.deleteProperty(globalThis,'Worker');
    globalThis.fetch=originalFetch;
    if(locationDescriptor)Object.defineProperty(globalThis,'location',locationDescriptor);else Reflect.deleteProperty(globalThis,'location');
  }
});


test('remote queue wait does not consume decoder time and repeated polling never renews a stalled stream', async () => {
  const { AnalysisPollingBudget } = await import('../../shared/analysis/bitstream/task-pool.ts');
  const picture = new AnalysisPollingBudget(false, 0);
  picture.observe({state:'queued',seq:0}, 60000);
  picture.observe({state:'running',seq:1}, 119000);
  picture.observe({state:'running',seq:1}, 148999);
  assert.throws(()=>picture.observe({state:'running',seq:1}, 149000), /execution stalled/);
  const queued = new AnalysisPollingBudget(false, 0);
  assert.throws(()=>queued.observe({state:'queued',seq:0}, 120000), /queue wait/);
  const stream = new AnalysisPollingBudget(true, 0);
  stream.observe({state:'queued',seq:0}, 60000);
  stream.observe({state:'running',seq:1}, 90000);
  stream.observe({state:'running',seq:2}, 110000);
  stream.observe({state:'running',seq:2}, 139999);
  assert.throws(()=>stream.observe({state:'running',seq:2}, 140000), /execution stalled/);
  assert.throws(()=>stream.observe({state:'unknown',seq:3}, 140000), /Invalid/);
  assert.throws(()=>stream.observe({state:'queued',seq:3}, 110001), /returned to queue/);
});

// Public service requests exercise the disposable browser Worker transport.
// The snapshot is an opaque test payload, never a demux admission credential.
const localTransportCases = [
  ...(['picture', 'range', 'stream'] as const).flatMap(mode =>
    ['initial-post', 'messageerror', 'error', 'snapshot-post', 'snapshot-provider', 'cancel', 'success'].map(failure => ({ mode, failure }))),
  { mode: 'stream', failure: 'index-post' },
  { mode: 'stream', failure: 'index-provider' },
  { mode: 'picture', failure: 'snapshot-cancel-pending' },
  { mode: 'stream', failure: 'snapshot-cancel-pending' },
  { mode: 'range', failure: 'ack-post' },
  { mode: 'stream', failure: 'ack-post' },
  { mode: 'range', failure: 'cache-post' },
  { mode: 'picture', failure: 'timeout' },
  { mode: 'stream', failure: 'timeout' },
] as const;
for (const { mode, failure } of localTransportCases) {
  test(`local analysis ${mode} ${failure} owns pending/timer/listeners without poisoning recovery`, async t => {
    const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
    const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({buildId:'test'}));
    let fail = true, snapshotCalls = 0;
    let releaseSnapshot: ((value: unknown) => void) | undefined;
    const workers: TestAnalysisWorker[] = [];
    class TestAnalysisWorker {
      onmessage: ((event: { data: any }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      terminated = 0;
      messages: any[] = [];
      constructor() { workers.push(this); }
      postMessage(data: any) {
        if (fail && (failure === 'initial-post' && data.target || failure === 'snapshot-post' && data.event === 'snapshot'
          || failure === 'index-post' && data.event === 'index' || failure === 'ack-post' && data.ok === true
          || failure === 'cache-post' && data.event === 'cache')) throw new Error('injected post failure');
        this.messages.push(data);
      }
      terminate() { this.terminated++; }
    }
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestAnalysisWorker });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'http://localhost/' } });
    t.after(() => {
      globalThis.fetch=originalFetch;
      if (workerDescriptor) Object.defineProperty(globalThis, 'Worker', workerDescriptor); else Reflect.deleteProperty(globalThis, 'Worker');
      if (locationDescriptor) Object.defineProperty(globalThis, 'location', locationDescriptor); else Reflect.deleteProperty(globalThis, 'location');
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const file = new Blob(['analysis fixture']);
    const source = {
      info: { id: 'local:uuid', firstPtsUs: 100, durationUs: 300 }, bitstreamFile: file,
      getBitstreamFfmpegIndex() {
        snapshotCalls++;
        if (fail && failure === 'snapshot-provider') throw new Error('injected snapshot provider failure');
        if (fail && failure === 'snapshot-cancel-pending') return new Promise(resolve => { releaseSnapshot = resolve; });
        return Promise.resolve({ transportFixture: true });
      },
      getBitstreamIndex() {
        if (fail && failure === 'index-provider') throw new Error('injected index provider failure');
        return Promise.resolve({ packets: 1, complete: true });
      },
    } as unknown as import('../../src/media/contract.ts').MediaSource;
    const wireResult = mode === 'stream' ? { ...result(), picture: { ...result().picture, au: 0 },
      gop: { startAu: 0, endAu: 1, configuration: 0, anchor: 'closed' as const } } : result();
    const token: import('../../shared/analysis/bitstream/contract.ts').PresentedFrameToken = {
      slot: 'A', generation: 1, commit: 1, picture: result().picture, sourcePtsUs: 100, normalizedMediaUs: 0,
      timeMapping: 'source-microseconds-minus-first-pts',
      geometry: { codedWidth: 16, codedHeight: 16, visibleRect: { x: 0, y: 0, width: 16, height: 16 }, displayWidth: 16, displayHeight: 16, rotation: 0 },
    };
    const service = new BitstreamAnalysisService(() => {});
    const start = (controller: AbortController) => mode === 'picture' ? service.request(source, token, controller.signal)
      : mode === 'range' ? service.requestRange(source, { sourceVersion: 'local:uuid', firstPtsUs: 100, startUs: 0, endUs: 300 }, controller.signal)
      : service.requestStream(source, { mode: 'stream', sourceVersion: 'local:uuid', firstPtsUs: 100, durationUs: 300 }, 'A', controller.signal);
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const succeed = (worker: TestAnalysisWorker) => {
      if (mode === 'picture') worker.onmessage?.({ data: { ok: true, result: packLegacy(wireResult) } });
      else {
        if (mode === 'stream') worker.onmessage?.({ data: { event: 'progress', progress: { pictures: 0, totalPictures: 1, checkedUs: 0, totalUs: 300, indexComplete: true } } });
        worker.onmessage?.({ data: { event: 'chunk', result: wireResult } });
        worker.onmessage?.({ data: { ok: true } });
      }
    };
    const controller = new AbortController();
    let outcome: { ok: boolean; error?: unknown } | undefined;
    const pending = start(controller).then(() => { outcome = { ok: true }; }, error => { outcome = { ok: false, error }; });
    await flush();
    const worker = workers[0], late = worker.onmessage;
    try {
      if (failure === 'messageerror') worker.onmessageerror?.();
      else if (failure === 'error') worker.onerror?.({ message: 'injected worker crash' });
      else if (failure === 'snapshot-post' || failure === 'snapshot-provider') worker.onmessage?.({ data: { event: 'snapshot' } });
      else if (failure === 'snapshot-cancel-pending') {
        worker.onmessage?.({ data: { event: 'snapshot' } });
        assert.ok(releaseSnapshot);
        controller.abort(new DOMException('caller cancelled', 'AbortError'));
        releaseSnapshot({ transportFixture: true });
      }
      else if (failure === 'index-post' || failure === 'index-provider') worker.onmessage?.({ data: { event: 'index' } });
      else if (failure === 'cache-post') worker.onmessage?.({ data: { event: 'cache', picture: result().picture } });
      else if (failure === 'ack-post') worker.onmessage?.({ data: { event: 'chunk', result: wireResult } });
      else if (failure === 'cancel') controller.abort(new DOMException('caller cancelled', 'AbortError'));
      else if (failure === 'timeout') t.mock.timers.tick(30000);
      else if (failure === 'success') succeed(worker);
      await flush();
      assert.ok(outcome, 'transport must settle promptly without an uncaught send error');
      assert.equal(outcome.ok, failure === 'success');
      assert.equal(worker.terminated, 1);
      for (const key of ['onmessage', 'onerror', 'onmessageerror'] as const) assert.equal(worker[key], null);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(service.state.state, failure === 'success' ? 'ready' : (failure === 'cancel' || failure === 'snapshot-cancel-pending') ? 'cancelled' : failure === 'timeout' ? 'limited' : 'error');
      assert.equal(file.size, 16);
      if (failure === 'snapshot-cancel-pending') assert.equal(worker.messages.filter(data => data.event === 'snapshot').length, 0, 'late reverse result must not post after cancellation');
      if (failure === 'success' && mode !== 'picture') assert.equal(worker.messages.filter(data => data.ok === true).length, 1, 'one consumed chunk owns one ACK');
      const snapshotsBefore = snapshotCalls, stateBefore = structuredClone(service.state);
      late?.({ data: { event: 'snapshot' } });
      late?.({ data: { ok: true, result: wireResult } });
      await flush(); t.mock.timers.tick(30000); await flush();
      assert.equal(snapshotCalls, snapshotsBefore, 'late callbacks must not query a released source');
      assert.equal(worker.terminated, 1);
      assert.deepEqual(service.state, stateBefore);
      // The same root can start an independent task after this failure. Clear
      // a consumed-but-unacknowledged result so picture recovery reaches IO.
      (service as any).cache.clear(); fail = false;
      const recoveryController = new AbortController(), recovery = start(recoveryController);
      await flush();
      const next = workers[1]; assert.ok(next);
      succeed(next); await recovery;
      assert.equal(next.terminated, 1);
      assert.equal(service.state.state, 'ready');
      assert.equal(getEventListeners(recoveryController.signal, 'abort').length, 0);
    } finally {
      controller.abort(); service.dispose(); t.mock.timers.tick(30000); await pending;
    }
  });
}

test('viewport analysis selects intersecting GOPs using the requested PTS or DTS axis', async () => {
  const { viewportAnalysisGops } = await import('../../shared/analysis/bitstream/stream.ts');
  const packets = Array.from({ length: 6 }, (_, au) => ({ au, pts: 100 + au * 10, dts: 90 + au * 10, configuration: 0, key: au % 2 === 0 })) as any;
  assert.deepEqual(viewportAnalysisGops(packets, 100, { startUs: 25, endUs: 35, axis: 'pts' }).map(group => [group.startAu, group.endAu]), [[2, 4]]);
  assert.deepEqual(viewportAnalysisGops(packets, 100, { startUs: 25, endUs: 35, axis: 'dts' }).map(group => [group.startAu, group.endAu]), [[4, 6]]);
  assert.deepEqual(viewportAnalysisGops(packets, 100, { startUs: 20, endUs: 40, axis: 'pts' }).map(group => [group.startAu, group.endAu]), [[2, 4]]);
});

test('pause and resume retain confirmed analysis coverage without borrowing another source generation', async t => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const { AnalysisFailure } = await import('../../shared/analysis/bitstream/failure.ts');
  let runs = 0, reached!: () => void, generation = 1;
  const pending = new Promise<void>(resolve => { reached = resolve; }), states: any[] = [];
  const instance = {};
  const coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation, available: true }), subscribeInvalidation: () => () => {}, changed: () => { states.push(coordinator.state('A')); } });
  t.mock.method(BitstreamAnalysisService.prototype as any, 'localRange', async (_file: unknown, _target: unknown, signal: AbortSignal, consume: (r: AnalysisResult) => void, progress: (p: unknown) => void) => {
    const first = ++runs === 1;
    progress({ pictures: 0, totalPictures: 3, checkedUs: 0, totalUs: 300, indexComplete: true });
    for (let au = 0; au < 3; au++) {
      const r = result(); r.picture.au = au; r.sourcePtsUs = au * 100; r.gop = { startAu: 0, endAu: 3, configuration: 0, anchor: 'closed' }; consume(r);
      if (first && au === 0) { reached(); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new AnalysisFailure('cancelled', 'paused')), { once: true })); }
    }
  });
  const source = { info: {}, bitstreamFile: new Blob() } as any;
  const window = { startUs: 0, endUs: 300, axis: 'pts' as const };
  const run = () => coordinator.run('A', undefined, { state: 'pending', stream: { slot: 'A', checkedUs: 0, totalUs: 300, pictures: 0, totalPictures: 3, window } }, (service, signal) => service.requestStream(source, { mode: 'stream', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 300, window }, 'A', signal));
  try {
    const first = run().catch(() => {}); await pending;
    coordinator.pause('A'); await first;
    assert.equal(coordinator.state('A').state, 'paused'); assert.equal(coordinator.state('A').stream!.pictures, 1);
    const cursor = states.length; await run();
    assert.ok(states.slice(cursor).filter(state => state.state === 'pending').every(state => state.stream.pictures <= 3), 'resumed progress is bounded by actual consumed AU coverage');
    assert.equal(coordinator.state('A').state, 'ready'); assert.equal(coordinator.state('A').stream!.pictures, 3);
    generation = 2; assert.equal(coordinator.state('A').state, 'idle');
  } finally { coordinator.dispose(); }
});


test('automatic viewports preserve explicit work and coalesce to the latest window', async () => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const instance = {}, executed: number[] = [];
  const coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation: 1, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  let release!: () => void, started!: () => void, explicitSignal!: AbortSignal;
  const gate = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { started = r; });
  const initial = { state: 'pending' as const };
  try {
    const explicit = coordinator.run('A', undefined, initial, async (_service, signal) => { explicitSignal = signal; started(); await gate; });
    await ready;
    const first = coordinator.run('A', undefined, initial, async () => { executed.push(1); }, 'automatic').catch(() => {});
    const last = coordinator.run('A', undefined, initial, async () => { executed.push(2); }, 'automatic');
    await new Promise(r => setImmediate(r));
    assert.equal(explicitSignal.aborted, false, 'automatic demand must not cancel explicit work');
    assert.deepEqual(executed, [], 'automatic work waits for explicit completion');
    release(); await Promise.all([explicit, first, last]);
    assert.deepEqual(executed, [2], 'latest window executes after explicit completion');
  } finally { release(); coordinator.dispose(); }
});

test('viewport reports index waiting before opening bounded metadata and cancels cleanly', async () => {
  const { analyzeStream } = await import('../../shared/analysis/bitstream/runner.ts');
  const controller = new AbortController(); let reads = 0, waiting = false;
  await assert.rejects(analyzeStream({ size: 100_000_000, async read() { reads++; throw new Error('metadata read before frontier'); }, close() {} },
    { mode: 'stream', sourceVersion: 'viewport', firstPtsUs: 0, durationUs: 1000, window: { startUs: 0, endUs: 100, axis: 'pts' } },
    () => assert.fail('waiting never loads core'), 'test', controller.signal, async () => assert.fail('no output before index'),
    async p => { if (p.waitingForIndex) { waiting = true; controller.abort(); } }, async () => ({ packets: 32, complete: false })), { name: 'AbortError' });
  assert.equal(waiting, true); assert.equal(reads, 0);
});


test('queued automatic work cannot cross a source generation or restart after cancellation', async () => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const instance = {}; let generation = 1;
  const coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { started = r; });
  try {
    const explicit = coordinator.run('A', undefined, {state:'pending'}, async () => { started(); await gate; }); await ready;
    const automatic = coordinator.run('A', undefined, {state:'pending'}, async () => assert.fail('stale window must not run'), 'automatic');
    const rejected = assert.rejects(automatic, /source changed/);
    generation++; release(); await explicit; await rejected;
  } finally { release(); coordinator.dispose(); }
});

test('a newer automatic window cancels active automatic work', async () => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const instance = {}, coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation: 1, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  let started!: () => void, oldSignal!: AbortSignal;
  const ready = new Promise<void>(r => { started = r; });
  try {
    const first = coordinator.run('A', undefined, {state:'pending'}, async (_service, signal) => { oldSignal = signal; started(); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true})); }, 'automatic').catch(() => {});
    await ready;
    let ran = false; await coordinator.run('A', undefined, {state:'pending'}, async () => { ran = true; }, 'automatic');
    await first; assert.equal(oldSignal.aborted, true); assert.equal(ran, true);
  } finally { coordinator.dispose(); }
});


test('withdrawing viewport demand stops automatic work and fences automatic waiters without cancelling explicit work', async () => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const instance = {}, coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation: 1, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  let started!: () => void, automaticSignal!: AbortSignal;
  const ready = new Promise<void>(resolve => { started = resolve; });
  try {
    const automatic = coordinator.run('A', undefined, { state: 'pending' }, async (_service, signal) => {
      automaticSignal = signal; started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }, 'automatic');
    const cancelled = assert.rejects(automatic, /cancelled/i);
    await ready; coordinator.cancelAutomatic('A'); await cancelled;
    assert.equal(automaticSignal.aborted, true);
    let release!: () => void, explicitStarted!: () => void, explicitSignal!: AbortSignal;
    const gate = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { explicitStarted = resolve; });
    const explicit = coordinator.run('A', undefined, { state: 'pending' }, async (_service, signal) => { explicitSignal = signal; explicitStarted(); await gate; });
    await admitted;
    const waiting = coordinator.run('A', undefined, { state: 'pending' }, async () => assert.fail('withdrawn viewport must not start'), 'automatic');
    const superseded = assert.rejects(waiting, /superseded/);
    coordinator.cancelAutomatic('A');
    assert.equal(explicitSignal.aborted, false);
    release(); await explicit; await superseded;
  } finally { coordinator.dispose(); }
});

test('automatic summary cache validation publishes no pending work, but misses and build changes do', async t => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const { makeDemandPlan } = await import('../../shared/analysis/bitstream/demand.ts');
  const instance = {}, states: any[] = [], invalidations = new Set<() => void>();
  let generation = 1;
  const coordinator = new BitstreamSessionCoordinator({
    track: () => ({ instance, generation, available: true }),
    subscribeInvalidation: listener => { invalidations.add(listener); return () => { invalidations.delete(listener); }; },
    changed: () => states.push(coordinator.state('A')),
  });
  let starts = 0, build = 'test';
  const packets = Array.from({ length: 4 }, (_, au) => ({ au, configuration: 0, pts: au * 100, dts: null, offset: au, size: 1, key: au % 2 === 0 }));
  t.mock.method(BitstreamAnalysisService.prototype as any, 'localRange', async function (this: any, _file: unknown, target: any, signal: AbortSignal, consume: (r: unknown) => void, progress: (p: unknown) => void) {
    starts++;
    signal.throwIfAborted();
    const plan = makeDemandPlan(packets, target, build)!;
    this.acceptPlan(plan, target);
    const groups = plan.groups.filter(group => plan.selected.includes(group.startAu));
    let pictures = 0;
    for (const group of groups) for (let au = group.startAu; au < group.endAu; au++) {
      const frame = result();
      frame.buildId = build; frame.picture.au = au; frame.sourcePtsUs = au * 100; frame.sourceDtsUs = null; frame.gop = group;
      frame.nalus = [{ offset: 0, size: 1, type: 5, temporalId: 0, layer: 0 }];
      consume(summaryOf(frame)); pictures++;
    }
    progress({ pictures, totalPictures: pictures, checkedUs: target.window.endUs - target.window.startUs, totalUs: target.window.endUs - target.window.startUs, indexComplete: true });
  });
  globalThis.fetch = async () => new Response(JSON.stringify({ buildId: build }));
  const source = { info: {}, bitstreamFile: new Blob() } as any;
  const run = (startUs: number, endUs: number) => {
    const window = { startUs, endUs, axis: 'pts' as const };
    return coordinator.run('A', undefined, { state: 'pending', stream: { slot: 'A', product: 'summary', checkedUs: 0, totalUs: endUs - startUs, pictures: 0, totalPictures: 0, window } },
      (service, signal) => service.requestStream(source, { mode: 'stream', product: 'summary', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 400, window }, 'A', signal, true), 'automatic', { mode: 'stream', product: 'summary', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 400, window });
  };
  let release!: () => void;
  try {
    await run(0, 200);
    assert.equal(starts, 1);
    assert.ok(states.some(state => state.state === 'pending'), 'a cold miss exposes real, pausable work');
    states.length = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async () => { await gate; return new Response(JSON.stringify({ buildId: build })); };
    const warm = run(10, 110);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts, 1);
    assert.ok(states.every(state => state.state === 'ready' && !state.queued), 'manifest validation retains the ready result');
    release(); await warm;
    assert.equal(starts, 1, 'a covered pan starts no worker or analysis');
    assert.ok(states.every(state => state.state === 'ready' && !state.queued));
    assert.equal(coordinator.state('A').cacheHit, true);
    states.length = 0;
    globalThis.fetch = async () => new Response(JSON.stringify({ buildId: build }));
    await run(210, 310);
    assert.equal(starts, 2, 'an uncovered GOP still starts analysis');
    assert.ok(states.some(state => state.state === 'pending'));
    states.length = 0;
    build = 'replacement';
    await run(210, 310);
    assert.equal(starts, 3, 'current build identity is still checked before cache reuse');
    assert.ok(states.some(state => state.state === 'pending'));
    for (const action of ['cancel', 'replace-source']) {
      states.length = 0;
      const gate = new Promise<void>(resolve => { release = resolve; });
      globalThis.fetch = async () => { await gate; return new Response(JSON.stringify({ buildId: build })); };
      const rejected = assert.rejects(run(220, 320));
      await new Promise(resolve => setImmediate(resolve));
      if (action === 'cancel') coordinator.cancel('A');
      else { generation++; for (const listener of invalidations) listener(); }
      release(); await rejected;
      assert.equal(starts, 3, 'cancelled or replaced warm preparation cannot launch analysis');
      assert.ok(states.every(state => state.state !== 'pending' && !state.queued));
      assert.equal(coordinator.state('A').state, action === 'cancel' ? 'cancelled' : 'idle');
      if (action === 'cancel') {
        globalThis.fetch = async () => new Response(JSON.stringify({ buildId: build }));
        await run(210, 310);
        assert.equal(coordinator.state('A').state, 'ready', 'cancellation does not poison the valid cache');
      }
    }

  } finally { release?.(); coordinator.dispose(); }
});

test('pausing a replacement viewport during cache preparation retains the newest resume window', async t => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const { makeDemandPlan } = await import('../../shared/analysis/bitstream/demand.ts');
  const packets = Array.from({ length: 3 }, (_, au) => ({ au, configuration: 0, pts: au * 100, dts: null, offset: au, size: 1, key: au < 2 }));
  const instance = {}, windows: any[] = [];
  const coordinator = new BitstreamSessionCoordinator({ track: () => ({ instance, generation: 1, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  let started!: () => void, release!: () => void, holdWorker = true;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(BitstreamAnalysisService.prototype as any, 'localRange', async function (this: any, _file: unknown, target: any, signal: AbortSignal, consume: (r: unknown) => void, progress: (p: unknown) => void) {
    windows.push(target.window);
    this.acceptPlan(makeDemandPlan(packets, target, 'test'), target);
    const cached = result(); cached.picture.au = 0; cached.sourcePtsUs = 0; cached.sourceDtsUs = null;
    cached.nalus = [{ offset: 0, size: 1, type: 5, temporalId: 0, layer: 0 }];
    cached.gop = { startAu: 0, endAu: 1, configuration: 0, anchor: 'closed' };
    consume(summaryOf(cached));
    if (holdWorker) {
      progress({ pictures: 1, totalPictures: 3, checkedUs: 100, totalUs: 300, indexComplete: true });
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    const frame = result(); frame.picture.au = 0; frame.gop = { startAu: 0, endAu: 1, configuration: 0, anchor: 'closed' };
    consume(summaryOf(frame));
    progress({ pictures: 1, totalPictures: 1, checkedUs: 100, totalUs: 100, indexComplete: true });
  });
  const source = { info: {}, bitstreamFile: new Blob() } as any;
  const run = (window: { startUs: number; endUs: number; axis: 'pts' }, intent: 'automatic' | 'explicit' = 'automatic') => coordinator.run('A', undefined,
    { state: 'pending', stream: { slot: 'A', product: 'summary', checkedUs: 0, totalUs: 100, pictures: 0, totalPictures: 0, window } },
    (service, signal) => service.requestStream(source, { mode: 'stream', product: 'summary', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 300, window }, 'A', signal, intent === 'automatic'), intent, { mode: 'stream', product: 'summary', sourceVersion: 'local:uuid', firstPtsUs: 0, durationUs: 300, window });
  const oldWindow = { startUs: 0, endUs: 300, axis: 'pts' as const }, newWindow = { startUs: 0, endUs: 100, axis: 'pts' as const };
  try {
    const old = run(oldWindow).catch(() => {}); await startedPromise;
    const gate = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async () => { await gate; return new Response(JSON.stringify({ buildId: 'test' })); };
    const replacement = run(newWindow).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(coordinator.state('A').state, 'pending');
    assert.deepEqual(coordinator.state('A').stream?.window, newWindow);
    coordinator.pause('A'); release(); await Promise.all([old, replacement]);
    assert.equal(coordinator.state('A').state, 'paused');
    assert.deepEqual(coordinator.state('A').stream?.window, newWindow, 'late preparation cancellation cannot overwrite the paused demand');
    assert.equal(windows.length, 1, 'the paused probe starts no replacement worker');
    holdWorker = false;
    await run(coordinator.state('A').stream!.window! as typeof newWindow, 'explicit');
    assert.deepEqual(windows, [oldWindow], 'resuming the newly selected cached GOP needs no new worker');
    assert.deepEqual(coordinator.state('A').stream?.window, newWindow);
    assert.equal(coordinator.state('A').state, 'ready');
  } finally { release?.(); coordinator.dispose(); }
});

test('cold automatic summaries retain visible admission queues behind another track', async () => {
  const { BitstreamSessionCoordinator } = await import('../../src/session/bitstream-analysis.ts');
  const instances = { A: {}, B: {}, C: {} };
  const coordinator = new BitstreamSessionCoordinator({ track: slot => ({ instance: instances[slot as 'A' | 'B' | 'C'], generation: 1, available: true }), subscribeInvalidation: () => () => {}, changed() {} });
  coordinator.setConcurrency(1);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { started = resolve; });
  const window = { startUs: 0, endUs: 100, axis: 'pts' as const };
  const run = (slot: 'A' | 'B' | 'C') => coordinator.run(slot, undefined,
    { state: 'pending', stream: { slot, product: 'summary', checkedUs: 0, totalUs: 100, pictures: 0, totalPictures: 0, window } },
    async () => { if (slot === 'A') started(); await gate; }, 'automatic',
    { mode: 'stream', product: 'summary', sourceVersion: slot, firstPtsUs: 0, durationUs: 100, window });
  try {
    const a = run('A'); await ready;
    const b = run('B'), c = run('C');
    assert.equal(coordinator.state('B').state, 'pending');
    assert.equal(coordinator.state('B').queued, true);
    assert.equal(coordinator.state('C').state, 'pending');
    assert.equal(coordinator.state('C').queued, true);
    release(); await Promise.all([a, b, c]);
  } finally { release?.(); coordinator.dispose(); }
});

test('coding features retain per-set evidence and keep missing values distinct from disabled tools', async () => {
  const { readCodingFeatures } = await import('../../shared/media/codecs/coding-features.ts');
  const annex = (...units: string[]) => Buffer.from(units.map(unit => '000001' + unit).join(''), 'hex');
  // SPS/PPS from x264 and x265 with settings cross-checked using FFmpeg trace_headers.
  const avc = readCodingFeatures('h264', annex('674d4033e4280780087d808800000300080000030193350007a12000f427251803c60c6580', '68ee3c80', '685380'));
  assert.deepEqual(avc?.parameterSets.map(p => [p.kind, p.id, p.entropyCoding]), [['SPS', 0, undefined], ['PPS', 0, 'CABAC'], ['PPS', 1, 'CAVLC']]);
  assert.equal(avc?.parameterSets[0].maxReferenceFrames, 4);
  assert.equal(readCodingFeatures('h264', annex('68e0'))?.unreadableParameterSets, 1, 'RBSP stop bit cannot stand in for the entropy flag');
  const hevc = readCodingFeatures('hevc', annex('42010102200000030090000003000003003fa00e080484d96565924caf016808000003000800000300c040', '4401c172b46240'));
  assert.equal(hevc?.parameterSets[0].lumaBitDepth, 10);
  assert.equal(hevc?.parameterSets[0].profileIdc, 2);
  assert.equal(hevc?.parameterSets[1].wavefront, true);
  const partial = readCodingFeatures('hevc', annex('4201', '4401c172b42240'));
  assert.equal(partial?.unreadableParameterSets, 1);
  assert.equal(partial?.parameterSets[0].wavefront, false);
  assert.equal(readCodingFeatures('vp9', Buffer.alloc(0)), undefined);
  assert.equal(readCodingFeatures('hevc', Buffer.of(1)), undefined);
});

test('VVC SPS wavefront is independent of the PPS tile grid, including implicit repeated tiles', async () => {
  const { readCodingFeatures } = await import('../../shared/media/codecs/coding-features.ts');
  // VVenC SPS prefixes through entry-point flags, terminated with RBSP trailing bits, and complete PPS records.
  for (const [sps, pps, wavefront, tiles] of [
    ['007900ab022380000080140806047a0080', '008100000a04030222418200', true, 1],
    ['007900ab025380000080140806046a0080', '008100000a040302072bd241802000', false, 2],
  ] as const) {
    const array = (type: number, hex: string) => Buffer.concat([Buffer.from([type, 0, 1, 0, hex.length / 2]), Buffer.from(hex, 'hex')]);
    const config = Buffer.concat([Buffer.of(0xfe, 2), array(15, sps), array(16, pps)]);
    const report = readCodingFeatures('vvc', config)!;
    assert.equal(report.unreadableParameterSets, 0);
    assert.deepEqual(report.parameterSets.map(set => [set.lumaBitDepth, set.wavefront, set.tileColumns, set.tileRows]),
      [[10, wavefront, undefined, undefined], [undefined, undefined, tiles, tiles]]);
  }
  let count = 0;
  inspectPacketPicture('h264', new Uint8Array(), Buffer.from('026580026540', 'hex'), n => { count = n; });
  assert.equal(count, 2, 'two slices in the observed AVC access unit');
});

test('streaming NR subjective quality captures QP, blocking cliffs, bit starvation, hotspot pooling and temporal drops', async () => {
  const {
    QUALITY_ALGORITHM,
    analyzeBlockQuality,
    analyzePictureQuality,
    computeStreamingQuality,
    queryDegradedBlocks,
    validatePictureQuality,
  } = await import('../../shared/analysis/bitstream/quality.ts');
  const { DiagramStore } = await import('../../shared/analysis/bitstream/diagrams.ts');
  const { summaryOf } = await import('../../shared/analysis/bitstream/products.ts');
  const { blockQualityFill, matchesBlockFilter, summarizeBlocks } = await import('../../src/ui/analysis/picture-overlay/block-display.ts');

  const makeGrid = (
    codec: 'h264' | 'hevc' | 'vvc',
    cellAt: (col: number, row: number) => { qp: number | null; mode?: 'intra' | 'inter' | 'skip'; bits?: number; depth?: number },
    withBits = true,
  ) => {
    const blocks: AnalysisResult['blocks'] = [];
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const spec = cellAt(col, row);
        blocks.push({
          x: col * 16, y: row * 16, width: 16, height: 16,
          qp: spec.qp, mode: spec.mode ?? 'inter',
          ...(withBits ? { bits: spec.bits ?? 128 } : {}),
          ...(spec.depth !== undefined ? { depth: spec.depth } : {}),
        });
      }
    }
    const qpValues = blocks.map(b => b.qp).filter((v): v is number => v !== null);
    const qpReady = qpValues.length === blocks.length;
    const frame: AnalysisResult = {
      ...result(),
      codec,
      width: 64,
      height: 64,
      capabilities: {
        blocks: 'ready', qp: qpReady ? 'ready' : 'unsupported', modes: 'ready', motion: 'unsupported',
        ...(withBits ? { bits: 'ready' as const } : {}),
      },
      qp: { component: 'luma', bitDepth: 8, weighting: 'pixel-area', mean: qpReady ? qpValues.reduce((a, b) => a + b, 0) / qpValues.length : null },
      blocks,
    };
    return frame;
  };

  // 1. QP monotonicity across codecs.
  for (const codec of ['h264', 'hevc', 'vvc'] as const) {
    const clean = makeGrid(codec, () => ({ qp: 20, bits: 180 }));
    const medium = makeGrid(codec, () => ({ qp: 34, bits: 48 }));
    const heavy = makeGrid(codec, () => ({ qp: 46, bits: 4 }));
    const qClean = analyzePictureQuality(clean, clean.blocks.length, i => clean.blocks[i]);
    const qMedium = analyzePictureQuality(medium, medium.blocks.length, i => medium.blocks[i]);
    const qHeavy = analyzePictureQuality(heavy, heavy.blocks.length, i => heavy.blocks[i]);
    validatePictureQuality(qClean, 64, 64);
    validatePictureQuality(qHeavy, 64, 64);
    // A padding byte within a quartet must not decode to an invented quality tile.
    assert.throws(() => validatePictureQuality({ ...qHeavy, tiles: { cols: 1, rows: 1, data: 'AA=A' } }, 64, 64), /tile payload/);
    assert.equal(qClean.algorithm, QUALITY_ALGORITHM);
    assert.equal(qClean.state, 'ready');
    assert.ok(qClean.score! > qMedium.score! && qMedium.score! > qHeavy.score!,
      `${codec} scores must decrease with QP: ${qClean.score} > ${qMedium.score} > ${qHeavy.score}`);
    assert.ok(qClean.mos! > qHeavy.mos!);
    assert.ok(qHeavy.degradedAreaRatio! > qClean.degradedAreaRatio!);
  }

  // 2. Spatial blocking cliff + local hotspot pooling penalizes concentrated distortion over equal mean QP.
  const cliffFrame = makeGrid('h264', (col, row) => col === 1 && row === 1
    ? { qp: 48, mode: 'intra', bits: 0 }
    : { qp: 20, mode: 'inter', bits: 180 });
  const uniformMeanQp = Math.round((48 + 15 * 20) / 16);
  const uniformFrame = makeGrid('h264', () => ({ qp: uniformMeanQp, mode: 'inter', bits: 160 }));
  const cliffQuality = analyzePictureQuality(cliffFrame, cliffFrame.blocks.length, i => cliffFrame.blocks[i]);
  const uniformQuality = analyzePictureQuality(uniformFrame, uniformFrame.blocks.length, i => uniformFrame.blocks[i]);
  assert.ok(cliffQuality.score! < uniformQuality.score!,
    `localized severe block (${cliffQuality.score}) must score worse than uniform mean QP (${uniformQuality.score})`);
  assert.equal(cliffQuality.worstBlock?.x, 16);
  assert.equal(cliffQuality.worstBlock?.y, 16);
  assert.ok(cliffQuality.factors!.blocking > uniformQuality.factors!.blocking);

  // 3. Fine bit-starved blocks are flagged with starvation/blur and surfaced by queryDegradedBlocks.
  const starvedFrame: AnalysisResult = {
    ...makeGrid('hevc', () => ({ qp: 22, bits: 160 })),
    blocks: [],
  };
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      if (col === 0 && row === 0) {
        for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) {
          starvedFrame.blocks.push({ x: sx * 8, y: sy * 8, width: 8, height: 8, qp: 42, mode: 'inter', bits: 0 });
        }
      } else {
        starvedFrame.blocks.push({ x: col * 16, y: row * 16, width: 16, height: 16, qp: 22, mode: 'inter', bits: 160 });
      }
    }
  }
  const starvedBlocks = queryDegradedBlocks(starvedFrame, { minSeverity: 'moderate', limit: 10 });
  assert.ok(starvedBlocks.filteredBlocks >= 4);
  assert.ok(starvedBlocks.blocks.every(b => b.x < 16 && b.y < 16));
  assert.ok(['starvation', 'quantization', 'blur', 'blocking'].includes(starvedBlocks.blocks[0].cause));

  // 4. Unsupported QP depth never fabricates a score.
  const unsupportedFrame = makeGrid('vvc', () => ({ qp: null }), false);
  const unsupportedQ = analyzePictureQuality(unsupportedFrame, unsupportedFrame.blocks.length, i => unsupportedFrame.blocks[i]);
  assert.equal(unsupportedQ.state, 'unsupported');
  assert.equal(unsupportedQ.score, null);
  assert.equal(unsupportedQ.mos, null);
  validatePictureQuality(unsupportedQ, 64, 64);

  // 5. Streaming temporal penalty penalizes abrupt drops vs steady baseline.
  const highQ = analyzePictureQuality(makeGrid('h264', () => ({ qp: 20, bits: 200 })), 16, i => makeGrid('h264', () => ({ qp: 20, bits: 200 })).blocks[i]);
  const lowQ = analyzePictureQuality(makeGrid('h264', () => ({ qp: 38, bits: 16 })), 16, i => makeGrid('h264', () => ({ qp: 38, bits: 16 })).blocks[i]);
  const dipStream = computeStreamingQuality([
    { picture: { au: 0 }, sourcePtsUs: 0, quality: highQ },
    { picture: { au: 1 }, sourcePtsUs: 33333, quality: highQ },
    { picture: { au: 2 }, sourcePtsUs: 66667, quality: lowQ },
  ]);
  const flatStream = computeStreamingQuality([
    { picture: { au: 0 }, sourcePtsUs: 0, quality: lowQ },
    { picture: { au: 1 }, sourcePtsUs: 33333, quality: lowQ },
    { picture: { au: 2 }, sourcePtsUs: 66667, quality: lowQ },
  ]);
  assert.ok(dipStream.byAu.get(2)!.temporalDrop > 10);
  assert.ok(dipStream.byAu.get(2)!.streamingScore < flatStream.byAu.get(2)!.streamingScore,
    'sudden temporal quality plunge must depress streaming score below an equal steady frame');

  // 6. DiagramStore retains streaming quality on detailed frames and preserves qualityMin across LRU eviction.
  const store = new DiagramStore();
  const frames = [0, 1, 2, 3, 4, 5].map(au => ({
    ...cliffFrame,
    picture: { ...cliffFrame.picture, au },
    sourcePtsUs: au * 40000,
    nalus: [{ offset: 0, size: 100, type: au === 0 ? 5 : 1, temporalId: 0, layer: 0 }],
    quality: au === 2 ? lowQ : highQ,
  }));
  for (const frame of frames) store.putSummary(summaryOf(frame));
  const chart = store.queryChart(cliffFrame.picture.sourceVersion, 0, 300000, 400, 'pts');
  const dipped = chart.pictures.find(p => p.picture.au === 2);
  assert.ok(dipped?.streamingQuality && dipped.streamingQuality.temporalDrop > 10);
  const storedSummary = store.summaryAt(cliffFrame.picture.sourceVersion, 2);
  assert.ok(storedSummary && !('streamingQuality' in storedSummary));
  assert.deepEqual(storedSummary?.quality, lowQ);

  // Observe work directly: appending N pictures must not read all previous
  // quality grids, even when the caller asks for an update after every frame.
  const { DiagramHistory } = await import('../../shared/analysis/bitstream/diagram-history.ts');
  const history = new DiagramHistory([]);
  let reads = 0;
  const incremental = Array.from({ length: 96 }, (_, au) => ({
    ...frames[0], picture: { ...frames[0].picture, au }, sourcePtsUs: au * 40_000,
    get quality() { reads++; return au % 5 === 0 ? lowQ : highQ; },
  }));
  for (const p of incremental) { history.append(p); history.derive(); }
  assert.equal(reads, incremental.length);
  const shuffled = new DiagramHistory([]);
  for (let i = 0; i < incremental.length; i += 4) {
    for (const offset of [0, 3, 1, 2]) { shuffled.append({ ...incremental[i + offset] }); shuffled.derive(); }
  }
  const reference = computeStreamingQuality(incremental);
  for (const p of shuffled.range('pts', 0, Infinity)) {
    const expected = reference.byAu.get(p.picture.au)!;
    assert.equal(p.streamingQuality?.score, expected.streamingScore);
    assert.equal(p.streamingQuality?.pumping, expected.pumping);
    assert.deepEqual(shuffled.hints.get(p.picture.au), expected.temporalHint);
  }

  const evicted = new DiagramStore(3000);
  for (const frame of frames) evicted.putSummary(summaryOf(frame));
  const coarse = evicted.queryChart(cliffFrame.picture.sourceVersion, 0, 300000, 400, 'pts');
  assert.equal(coarse.aggregated, true);
  assert.equal(coarse.buckets.reduce((sum, b) => sum + (b.qualityCount ?? 0), 0), 6);
  assert.equal(Math.min(...coarse.buckets.map(b => b.qualityMin ?? Infinity)), lowQ.score);

  // 7. Overlay block-display quality mode summarizes severity tiers worst-first and filters degraded blocks.
  const blockSummary = summarizeBlocks(cliffFrame);
  assert.equal(blockSummary.quality.state, 'ready');
  assert.ok(blockSummary.distributions.quality.length >= 2);
  assert.equal(blockSummary.distributions.quality[0].key, 'severe');
  const degradedFilter = { slot: 'A' as const, picture: cliffFrame, dimension: 'quality' as const, key: 'degraded' };
  const matched = cliffFrame.blocks.filter((b, index) => matchesBlockFilter(cliffFrame, index, b, degradedFilter));
  assert.equal(matched.length, 1);
  assert.equal(matched[0].x, 16);
  assert.equal(matched[0].y, 16);
  const blockQuality = analyzeBlockQuality(cliffFrame);
  assert.notEqual(blockQualityFill(blockQuality.degradation[0]), blockQualityFill(blockQuality.degradation[5]));

  // 8. Bit-depth calibration (10-bit precision reduces perceived distortion at equal QpY) and flat-sky skip protection.
  const makeDepth = (bitDepth: 8 | 10, qp: number, mode: 'intra' | 'inter' | 'skip', bits: number, fine = false) => {
    const blocks: AnalysisResult['blocks'] = [];
    if (fine) {
      for (let y = 0; y < 64; y += 4) for (let x = 0; x < 64; x += 4) blocks.push({ x, y, width: 4, height: 4, qp, mode, bits });
    } else {
      for (let y = 0; y < 64; y += 32) for (let x = 0; x < 64; x += 32) blocks.push({ x, y, width: 32, height: 32, qp, mode, bits });
    }
    return {
      ...result(),
      codec: 'hevc' as const,
      width: 64,
      height: 64,
      capabilities: { blocks: 'ready' as const, qp: 'ready' as const, modes: 'ready' as const, motion: 'unsupported' as const, bits: 'ready' as const },
      qp: { component: 'luma' as const, bitDepth, weighting: 'pixel-area' as const, mean: qp },
      blocks,
    };
  };
  const f8 = makeDepth(8, 34, 'inter', 32, false);
  const f10 = makeDepth(10, 34, 'inter', 32, false);
  const q8 = analyzePictureQuality(f8, f8.blocks.length, i => f8.blocks[i]);
  const q10 = analyzePictureQuality(f10, f10.blocks.length, i => f10.blocks[i]);
  assert.ok(q10.score! > q8.score!, `10-bit (${q10.score}) should score better than 8-bit (${q8.score}) at equal QpY`);

  const flatSkySkip = makeDepth(8, 30, 'skip', 0, false);
  const complexSkip = makeDepth(8, 30, 'skip', 0, true);
  const qSky = analyzePictureQuality(flatSkySkip, flatSkySkip.blocks.length, i => flatSkySkip.blocks[i]);
  const qComplex = analyzePictureQuality(complexSkip, complexSkip.blocks.length, i => complexSkip.blocks[i]);
  assert.ok(qSky.factors!.blur < qComplex.factors!.blur * 0.45,
    `flat uniform skip (${qSky.factors!.blur}) must not be penalized like complex smeared texture (${qComplex.factors!.blur})`);

  // 9. Steady Hierarchical-B GOPs are detrended and must not trigger false pumping or heavy temporal drops.
  const qAnchor = analyzePictureQuality(makeGrid('hevc', () => ({ qp: 24, mode: 'inter', bits: 120 })), 16, i => makeGrid('hevc', () => ({ qp: 24, mode: 'inter', bits: 120 })).blocks[i]);
  const qHierB = analyzePictureQuality(makeGrid('hevc', () => ({ qp: 29, mode: 'inter', bits: 64 })), 16, i => makeGrid('hevc', () => ({ qp: 29, mode: 'inter', bits: 64 })).blocks[i]);
  const hierSeq = Array.from({ length: 16 }, (_, au) => {
    const isAnchor = au % 4 === 0;
    return {
      picture: { au }, sourcePtsUs: au * 33333, codec: 'hevc' as const, qp: { bitDepth: 8 },
      references: { frameType: (au === 0 ? 'I' : isAnchor ? 'P' : 'B') as 'I' | 'P' | 'B' },
      referenceLayer: { level: isAnchor ? 0 : 1 },
      quality: isAnchor ? qAnchor : qHierB,
    };
  });
  const hierResult = computeStreamingQuality(hierSeq);
  assert.ok(hierResult.byAu.get(13)!.temporalPenalty <= 1.0,
    `settled Hierarchical-B frame must not trigger false temporal penalty: ${hierResult.byAu.get(13)!.temporalPenalty}`);
  assert.ok(hierResult.summary.temporal!.pumpingMax < 15,
    `steady Hierarchical-B must not false-trigger pumping: ${hierResult.summary.temporal!.pumpingMax}`);

  // 10. Local 12.5%-area static-wall keyframe breathing is detected and highlighted as cause='pumping' on the exact blocks.
  const staticCompressedFrame = makeGrid('h264', (col, row) => col === 0 && row < 2
    ? { qp: 40, mode: 'skip', bits: 0 }
    : { qp: 22, mode: 'inter', bits: 180 });
  const keyframeBreathFrame = makeGrid('h264', (col, row) => col === 0 && row < 2
    ? { qp: 20, mode: 'intra', bits: 240 }
    : { qp: 22, mode: 'intra', bits: 180 });
  const qStaticWall = analyzePictureQuality(staticCompressedFrame, staticCompressedFrame.blocks.length, i => staticCompressedFrame.blocks[i]);
  const qBreathKey = analyzePictureQuality(keyframeBreathFrame, keyframeBreathFrame.blocks.length, i => keyframeBreathFrame.blocks[i]);
  const breathStream = computeStreamingQuality([
    { picture: { au: 0 }, sourcePtsUs: 0, codec: 'h264', references: { frameType: 'I' }, quality: qStaticWall },
    { picture: { au: 1 }, sourcePtsUs: 33333, codec: 'h264', references: { frameType: 'P' }, quality: qStaticWall },
    { picture: { au: 2 }, sourcePtsUs: 66667, codec: 'h264', references: { frameType: 'P' }, quality: qStaticWall },
    { picture: { au: 3 }, sourcePtsUs: 100000, codec: 'h264', references: { frameType: 'P' }, quality: qStaticWall },
    { picture: { au: 4 }, sourcePtsUs: 133333, codec: 'h264', references: { frameType: 'I' }, quality: qBreathKey },
    { picture: { au: 5 }, sourcePtsUs: 166667, codec: 'h264', references: { frameType: 'P' }, quality: qStaticWall },
  ]);
  const keyBreath = breathStream.byAu.get(4)!;
  assert.ok(keyBreath.pumping >= 25, `local 12.5% wall breathing at keyframe must be detected: pumping=${keyBreath.pumping}`);
  assert.ok(keyBreath.pumpingAreaRatio > 0 && keyBreath.pumpingAreaRatio <= 0.25);
  assert.ok(breathStream.summary.temporal!.pumpingFrames >= 1);
  assert.ok(keyBreath.temporalHint, 'streaming frame exposes tile temporal hint for overlay block highlighting');
  const pumpingQueried = queryDegradedBlocks(keyframeBreathFrame, { cause: 'pumping', temporal: keyBreath.temporalHint });
  assert.equal(pumpingQueried.filteredBlocks, 2, 'only the two breathing wall blocks are attributed to pumping');
  assert.ok(pumpingQueried.blocks.every(b => b.x === 0 && b.y < 32 && b.cause === 'pumping' && b.pumping >= 22));
  const pumpingFilter = { slot: 'A' as const, picture: keyframeBreathFrame, dimension: 'quality' as const, key: 'pumping' };
  const overlayMatched = keyframeBreathFrame.blocks.filter((b, idx) =>
    matchesBlockFilter(keyframeBreathFrame, idx, b, pumpingFilter, keyBreath.temporalHint));
  assert.equal(overlayMatched.length, 2, 'overlay quality:pumping filter isolates exact breathing blocks');

  // 11. Hard scene cut (completely scrambled spatial complexity layout) suppresses false breathing spikes.
  const sceneA = makeDepth(8, 36, 'inter', 24, false);
  const sceneB = makeDepth(8, 22, 'intra', 120, true);
  const qSceneA = analyzePictureQuality(sceneA, sceneA.blocks.length, i => sceneA.blocks[i]);
  const qSceneB = analyzePictureQuality(sceneB, sceneB.blocks.length, i => sceneB.blocks[i]);
  const cutStream = computeStreamingQuality([
    { picture: { au: 0 }, sourcePtsUs: 0, codec: 'hevc', references: { frameType: 'I' }, quality: qSceneA },
    { picture: { au: 1 }, sourcePtsUs: 33333, codec: 'hevc', references: { frameType: 'P' }, quality: qSceneA },
    { picture: { au: 2 }, sourcePtsUs: 66667, codec: 'hevc', references: { frameType: 'P' }, quality: qSceneA },
    { picture: { au: 3 }, sourcePtsUs: 100000, codec: 'hevc', references: { frameType: 'I' }, quality: qSceneB },
  ]);
  assert.ok(cutStream.byAu.get(3)!.pumping < 15,
    `hard scene cut with completely changed complexity must suppress false pumping: ${cutStream.byAu.get(3)!.pumping}`);

  // 12. Multi-layer RA B-pyramid (GPB L0 anchors + L1..L4 skip-heavy leaves) produces zero false pumping,
  // while genuine low-frequency anchor CBR/VBV oscillation is still detected.
  const qRa = [29, 33, 37, 40, 43].map((qp, lv) => {
    const g = makeGrid('vvc', () => ({ qp, mode: lv === 0 ? 'inter' : 'skip', bits: lv === 0 ? 96 : 0 }));
    return analyzePictureQuality(g, g.blocks.length, i => g.blocks[i]);
  });
  const raPattern = [0, 4, 3, 4, 2, 4, 3, 4, 1, 4, 3, 4, 2, 4, 3, 4];
  const raSeq = Array.from({ length: 32 }, (_, idx) => {
    const level = raPattern[idx % raPattern.length];
    return {
      picture: { au: idx }, sourcePtsUs: idx * 16667, codec: 'vvc' as const, qp: { bitDepth: 8 },
      references: { frameType: (idx === 0 ? 'I' : 'B') as 'I' | 'P' | 'B' },
      referenceLayer: { level },
      quality: qRa[level],
    };
  });
  const raRes = computeStreamingQuality(raSeq);
  assert.ok(raRes.summary.temporal!.pumpingMax < 10,
    `steady 5-layer VVC RA pyramid must not false-trigger pumping: ${raRes.summary.temporal!.pumpingMax}`);
  assert.ok(raRes.summary.score!.streamingMean > raRes.summary.score!.mean + 5,
    `skip-heavy leaf B frames should inherit reference anchor quality in continuous streaming score`);

  const qCbrGood = analyzePictureQuality(makeGrid('h264', () => ({ qp: 24, mode: 'inter', bits: 140 })), 16, i => makeGrid('h264', () => ({ qp: 24, mode: 'inter', bits: 140 })).blocks[i]);
  const qCbrBad = analyzePictureQuality(makeGrid('h264', () => ({ qp: 39, mode: 'inter', bits: 20 })), 16, i => makeGrid('h264', () => ({ qp: 39, mode: 'inter', bits: 20 })).blocks[i]);
  const cbrSeq = Array.from({ length: 36 }, (_, idx) => ({
    picture: { au: idx }, sourcePtsUs: idx * 33333, codec: 'h264' as const, qp: { bitDepth: 8 },
    references: { frameType: (idx === 0 ? 'I' : 'P') as 'I' | 'P' | 'B' },
    referenceLayer: { level: 0 },
    quality: Math.floor(idx / 6) % 2 === 0 ? qCbrGood : qCbrBad,
  }));
  const cbrRes = computeStreamingQuality(cbrSeq);
  assert.ok(cbrRes.summary.temporal!.pumpingMax >= 25,
    `low-frequency anchor CBR oscillation must trigger pumping: ${cbrRes.summary.temporal!.pumpingMax}`);
});

test('cancelling a queued remote range releases its lease without waiting for the next poll', async t => {
  const { BitstreamAnalysisService } = await import('../../src/analysis/bitstream/service.ts');
  const service = new BitstreamAnalysisService(() => {});
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { href: 'https://review.test/' }, configurable: true });
  t.after(() => {
    service.dispose();
    if (descriptor) Object.defineProperty(globalThis, 'location', descriptor);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  const calls: string[] = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const method = options.method ?? 'GET';
    calls.push(method + ' ' + url.pathname);
    if (method === 'POST') return Response.json({ requestId: 'example' });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ state: 'queued', seq: 0, chunks: [] });
  });
  const source = { info: { source: { url: '/api/media/clip/content?v=version' } } } as import('../../src/media/contract.ts').MediaSource;
  const controller = new AbortController();
  const pending = assert.rejects(service.requestRange(source, {
    sourceVersion: 'clip:version', firstPtsUs: 0, startUs: 0, endUs: 10000,
  }, controller.signal), { name: 'AbortError' });
  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
  await nextTurn();
  assert.equal(service.state.queued, true);
  controller.abort();
  await nextTurn();
  try {
    assert.deepEqual([...calls], [
      'POST /api/media/clip/bitstream-analysis/requests',
      'GET /api/bitstream-analysis/requests/example',
      'DELETE /api/bitstream-analysis/requests/example',
    ]);
    assert.equal(service.state.state, 'cancelled');
  } finally {
    t.mock.timers.tick(200);
    await pending;
  }
});
