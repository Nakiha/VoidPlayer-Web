import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FfmpegIndexConsumer } from '../../src/media/indexing/ffmpeg-index-consumer.ts';
import { MediaIndexClient } from '../../src/media/indexing/media-index-client.ts';
import { FFMPEG_INDEX_RECORD_BYTES } from '../../shared/media/indexing/ffmpeg-index-cache.ts';
import {createServer} from 'node:http';

const ID = 'a'.repeat(24);
const encoder = new TextEncoder();

test('a source-bound HTTP index never follows a redirect to another index authority',async()=>{
 let foreignRequests=0;const foreign=createServer((_req,res)=>{foreignRequests++;res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({epoch:0,index:{forged:true}}));});
 await new Promise<void>(resolve=>foreign.listen(0,'127.0.0.1',resolve));
 const redirect=createServer((_req,res)=>res.writeHead(302,{location:`http://127.0.0.1:${(foreign.address() as {port:number}).port}/forged`}).end());
 await new Promise<void>(resolve=>redirect.listen(0,'127.0.0.1',resolve));
 const client=new MediaIndexClient(`http://127.0.0.1:${(redirect.address() as {port:number}).port}/api/media/${ID}/content?v=1`,'js-matroska',10000,1000,true);
 try{assert.equal(await client.read(),null);assert.equal(foreignRequests,0);}finally{client.close();for(const server of [redirect,foreign]){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}}
});

function ndjsonResponse(lines: string[], disconnect = false): Response {
  const bytes = encoder.encode(lines.join('\n') + '\n');
  let offset = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < bytes.length) {
        const end = Math.min(bytes.length, offset + 37);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      } else if (disconnect) controller.error(new Error('simulated connection reset'));
      else controller.close();
    },
  }), { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } });
}

test('an index transfer rejects mismatched event forms, invalid progress and malformed document envelopes', async t => {
  const endpoint = 'http://localhost/api/media/' + ID + '/content?v=1';
  const value = { epoch: 1, index: { example: true } };
  const bytes = encoder.encode(JSON.stringify(value));
  const manifest = { type: 'manifest', protocol: 1, epoch: 1, kind: 'flv', state: 'complete', encoding: 'json-utf8-base64',
    totalBytes: bytes.length, batchBytes: 65536, lastSeq: 0 };
  const batch = { type: 'batch', seq: 0, data: Buffer.from(bytes).toString('base64') };
  const progress = { type: 'progress', phase: 'transfer', seq: 0, bytesSent: bytes.length };
  const complete = { type: 'complete', lastSeq: 0, totalBytes: bytes.length };
  let lines: unknown[] = [manifest, batch, progress, complete];
  let legacy = false, posts = 0;
  t.mock.method(globalThis, 'fetch', async (_: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') { posts++; return new Response(null); }
    return legacy ? Response.json({ epoch: 1 }) : ndjsonResponse(lines.map(event => JSON.stringify(event)));
  });
  const read = async () => {
    const client = new MediaIndexClient(endpoint, 'flv', 1024);
    try {
      const index = await client.read();
      if (legacy) await client.save({});
      return index;
    } finally { client.close(); }
  };
  assert.deepEqual(await read(), value.index);
  for (const bad of [
    [manifest, batch, { ...progress, seq: '0' }, complete],
    [manifest, batch, { ...progress, totalBytes: bytes.length + 1 }, complete],
    [manifest, { ...batch, buildId: 'another', count: 1, safePresentationUs: 0 }, complete],
    [manifest, batch, { ...complete, buildId: 'another', frames: 1, stablePresentationUs: 0 }],
  ]) {
    lines = bad;
    assert.equal(await read(), null);
  }
  legacy = true;
  assert.equal(await read(), null);
  assert.equal(posts, 0, 'a missing index field does not grant a write epoch');
});

test('NDJSON index transfer resumes after the last received sequence', async () => {
  const originalFetch = globalThis.fetch;
  const expected = { codec: 'mpeg2video', token: 'x'.repeat(70_000) };
  const document = { epoch: 7, index: expected };
  const bytes = encoder.encode(JSON.stringify(document));
  const batchBytes = 64 * 1024;
  const lastSeq = Math.ceil(bytes.length / batchBytes) - 1;
  const events = (after: number, includeScan = false) => {
    const lines = [
      ...(includeScan ? [
        { type: 'manifest', protocol: 1, epoch: 7, kind: 'ffmpeg', state: 'building', batchBytes },
        { type: 'progress', phase: 'scan', packets: 1024, scannedBytes: 8192, totalBytes: 200_000 },
      ] : []),
      {
        type: 'manifest', protocol: 1, epoch: 7, kind: 'ffmpeg', state: 'complete', encoding: 'json-utf8-base64',
        totalBytes: bytes.length, batchBytes, lastSeq,
      }, ...Array.from({ length: lastSeq - after }, (_, i) => after + i + 1).flatMap(seq => {
      const chunk = bytes.subarray(seq * batchBytes, Math.min(bytes.length, (seq + 1) * batchBytes));
      return [
        { type: 'batch', seq, data: Buffer.from(chunk).toString('base64') },
        { type: 'progress', phase: 'transfer', seq, bytesSent: Math.min(bytes.length, (seq + 1) * batchBytes) },
      ];
    }), { type: 'complete', lastSeq, totalBytes: bytes.length }];
    return lines.map(line => JSON.stringify(line));
  };
  const cursors: string[] = [];
  const scanProgress: { packets: number; scannedBytes: number; totalBytes: number }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const requestUrl = new URL(String(input));
    const after = requestUrl.searchParams.get('after') ?? '';
    cursors.push(after);
    if (cursors.length === 1) return ndjsonResponse(events(-1, true).slice(0, 5), true);
    return ndjsonResponse(events(Number(after)));
  }) as typeof fetch;

  const client = new MediaIndexClient('http://localhost/api/media/' + ID + '/content?v=1', 'ffmpeg', 200_000, 5000, false, { kind: 'ffmpeg', streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) }, progress => scanProgress.push(progress));
  try {
    assert.deepEqual(await client.read(), expected);
    assert.deepEqual(cursors, ['-1', '0']);
    assert.deepEqual(scanProgress, [{ packets: 1024, scannedBytes: 8192, totalBytes: 200_000 }]);
    assert.deepEqual({ serverIndexRequests: client.diagnostics().serverIndexRequests, reconnects: client.diagnostics().reconnects },
      { serverIndexRequests: 2, reconnects: 1 });
    assert.ok(client.diagnostics().firstIndexBatchMs !== undefined);
    assert.ok(client.diagnostics().indexCompleteMs !== undefined);
  } finally {
    client.close();
    globalThis.fetch = originalFetch;
  }
});

test('FFmpeg record batches are incrementally validated and delivered before stream completion', async () => {
  const originalFetch = globalThis.fetch;
  const identity = { kind: 'ffmpeg' as const, streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) };
  const metadata = { schema: 3, kind: 'ffmpeg-container', size: 4096, codec: 'mpeg2video', timeBaseNum: 1, timeBaseDen: 90_000,
    width: 1920, height: 1080, recordBytes: FFMPEG_INDEX_RECORD_BYTES, streamIndex: 0, indexerBuild: identity.indexerBuild,
    firstPts: '90000', originVerified: true };
  const records = new Uint8Array(FFMPEG_INDEX_RECORD_BYTES * 2);
  const view = new DataView(records.buffer);
  for (let i = 0; i < 2; i++) {
    const offset = i * FFMPEG_INDEX_RECORD_BYTES;
    view.setBigInt64(offset, BigInt(90_000 + i * 3_000), true);
    view.setBigInt64(offset + 8, BigInt(87_000 + i * 3_000), true);
    view.setBigInt64(offset + 16, 3_000n, true);
    view.setBigUint64(offset + 40, BigInt(i), true);
    view.setBigInt64(offset + 24, BigInt(i * 188), true);
    view.setInt32(offset + 32, 188, true);
    view.setUint32(offset + 36, i === 0 ? 3 : 1, true);
  }
  const buildId = '11111111-1111-4111-8111-111111111111';
  const lines = [
    { type: 'manifest', protocol: 2, epoch: 2, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64', state: 'streaming', buildId,
      identity, metadata, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: -1 },
    { type: 'progress', phase: 'scan', packets: 0, scannedBytes: 1200, totalBytes: 4096 },
    { type: 'batch', buildId, seq: 0, count: 2, safePresentationUs: 33_333, data: Buffer.from(records).toString('base64') },
    { type: 'manifest', protocol: 2, epoch: 2, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64', state: 'complete', buildId,
      identity, metadata: { ...metadata, count: 2, indexIntegrity: 'prefix', indexTruncatedAt: 2048, indexEndDts: '90000' }, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: 0 },
    { type: 'complete', buildId, lastSeq: 0, frames: 2, stablePresentationUs: 33_333 },
  ].map(event => JSON.stringify(event));
  globalThis.fetch = (async (input:RequestInfo|URL) => String(input).includes('/build?')?Response.json({state:'accepted'},{status:202}):ndjsonResponse(lines)) as typeof fetch;
  const manifests: any[] = [], batches: any[] = [], completed: any[] = [];
  const client = new MediaIndexClient('http://localhost/api/media/' + ID + '/content?v=1', 'ffmpeg', 200_000, 5000, true,
    identity, undefined, manifest => manifests.push(manifest), batch => batches.push(batch), (manifest, frames) => completed.push({ manifest, frames }));
  try {
    const result = await client.read() as any;
    assert.equal(result.streamed, true);
    assert.equal(result.count, 2);
    assert.equal(manifests[0].buildId, buildId);
    assert.equal(batches.length, 1);
    assert.deepEqual(Array.from(batches[0].records), Array.from(records));
    assert.equal(batches[0].safePresentationUs, 33_333);
    assert.equal(completed[0].frames, 2);
    assert.equal(completed[0].manifest.metadata.indexIntegrity, 'prefix');
    assert.equal(completed[0].manifest.metadata.indexTruncatedAt, 2048);
    assert.equal(completed[0].manifest.metadata.indexEndDts, '90000');
    assert.deepEqual(client.diagnostics().indexIdentity, identity);
    assert.equal(client.diagnostics().indexBuildId, buildId);
    assert.equal(client.diagnostics().serverIndexRequests, 1);
    assert.ok(client.diagnostics().firstIndexBatchMs !== undefined);
    assert.ok(client.diagnostics().indexCompleteMs! >= client.diagnostics().firstIndexBatchMs!);
  } finally {
    client.close();
    globalThis.fetch = originalFetch;
  }
});

test('FFmpeg record streams resume the same build after the last accepted batch', async () => {
  const originalFetch = globalThis.fetch;
  const identity = { kind: 'ffmpeg' as const, streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) };
  const metadata = { schema: 3, kind: 'ffmpeg-container', size: 4096, codec: 'mpeg2video', timeBaseNum: 1, timeBaseDen: 90_000,
    width: 1920, height: 1080, recordBytes: FFMPEG_INDEX_RECORD_BYTES, streamIndex: 0, indexerBuild: identity.indexerBuild,
    firstPts: '90000', originVerified: true };
  const buildId = '22222222-2222-4222-8222-222222222222';
  const batch = (pts: number) => {
    const bytes = new Uint8Array(FFMPEG_INDEX_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    view.setBigUint64(40, BigInt((pts - 90_000) / 3_000), true);
    view.setBigInt64(0, BigInt(pts), true);
    view.setBigInt64(8, BigInt(pts - 3_000), true);
    view.setBigInt64(16, 3_000n, true);
    view.setBigInt64(24, BigInt(pts), true);
    view.setInt32(32, 188, true);
    view.setUint32(36, 3, true);
    return Buffer.from(bytes).toString('base64');
  };
  const requestUrls: URL[] = [];
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/build')) return Response.json({state:'accepted'},{status:202});
    requestUrls.push(url);
    const after = Number(url.searchParams.get('after'));
    if (requestUrls.length === 1) return ndjsonResponse([
      JSON.stringify({ type: 'manifest', protocol: 2, epoch: 4, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64',
        state: 'streaming', buildId, identity, metadata, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: 0 }),
      JSON.stringify({ type: 'batch', buildId, seq: 0, count: 1, safePresentationUs: 0, data: batch(90_000) }),
    ], true);
    assert.equal(after, 0);
    assert.equal(url.searchParams.get('buildId'), buildId);
    return ndjsonResponse([
      JSON.stringify({ type: 'manifest', protocol: 2, epoch: 4, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64',
        state: 'complete', buildId, identity, metadata: { ...metadata, count: 2 }, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: 1 }),
      JSON.stringify({ type: 'batch', buildId, seq: 1, count: 1, safePresentationUs: 33_333, data: batch(93_000) }),
      JSON.stringify({ type: 'complete', buildId, lastSeq: 1, frames: 2, stablePresentationUs: 33_333 }),
    ]);
  }) as typeof fetch;
  const batches: number[] = [];
  const client = new MediaIndexClient('http://localhost/api/media/' + ID + '/content?v=1', 'ffmpeg', 200_000, 5000, true,
    identity, undefined, undefined, record => batches.push(record.seq));
  try {
    const result = await client.read() as any;
    assert.equal(result.streamed, true);
    assert.equal(result.count, 2);
    assert.deepEqual(batches, [0, 1]);
    assert.deepEqual(requestUrls.map(url => url.searchParams.get('after')), ['-1', '0']);
    assert.equal(client.diagnostics().serverIndexRequests, 2);
    assert.equal(client.diagnostics().reconnects, 1);
    assert.equal(client.diagnostics().indexBuildId, buildId);
  } finally {
    client.close();
    globalThis.fetch = originalFetch;
  }
});

test('active index streams may outlast the per-request idle timeout', async () => {
  const originalFetch = globalThis.fetch;
  const identity = { kind: 'ffmpeg' as const, streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) };
  const metadata = { schema: 3, kind: 'ffmpeg-container', size: 4096, codec: 'mpeg2video', timeBaseNum: 1, timeBaseDen: 90_000,
    width: 1920, height: 1080, recordBytes: FFMPEG_INDEX_RECORD_BYTES, streamIndex: 0, indexerBuild: identity.indexerBuild,
    firstPts: '90000', originVerified: true, count: 1 };
  const buildId = '33333333-3333-4333-8333-333333333333';
  const records = new Uint8Array(FFMPEG_INDEX_RECORD_BYTES);
  const view = new DataView(records.buffer);
  view.setBigInt64(0, 90_000n, true);
  view.setBigInt64(8, 87_000n, true);
  view.setBigInt64(16, 3_000n, true);
  view.setBigInt64(24, 0n, true);
  view.setInt32(32, 188, true);
  view.setUint32(36, 3, true);
  const lines = [
    { type: 'manifest', protocol: 2, epoch: 5, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64', state: 'complete', buildId,
      identity, metadata, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: 0 },
    { type: 'batch', buildId, seq: 0, count: 1, safePresentationUs: 0, data: Buffer.from(records).toString('base64') },
    { type: 'complete', buildId, lastSeq: 0, frames: 1, stablePresentationUs: 0 },
  ].map(event => encoder.encode(JSON.stringify(event) + '\n'));
  globalThis.fetch = (async (input:RequestInfo|URL) => String(input).includes('/build?')?Response.json({state:'accepted'},{status:202}):new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (lines.length) {
        const line = lines.shift()!;
        await new Promise(resolve => setTimeout(resolve, 10));
        controller.enqueue(line);
      } else controller.close();
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } })) as typeof fetch;
  const client = new MediaIndexClient('http://localhost/api/media/' + ID + '/content?v=1', 'ffmpeg', 200_000, 25, true, identity);
  try {
    const result = await client.read() as any;
    assert.equal(result.streamed, true);
    assert.equal(result.buildId, buildId);
    assert.equal(client.diagnostics().serverIndexRequests, 1);
  } finally {
    client.close();
    globalThis.fetch = originalFetch;
  }
});

test('record batches reject gaps and duplicate ordinals atomically and release validation state without rescanning', t => {
  const buildId = '44444444-4444-4444-8444-444444444444';
  const identity = { kind: 'ffmpeg' as const, streamKey: 'video:0', schemaVersion: 3, indexerBuild: 'a'.repeat(40) };
  const metadata = { schema: 3, kind: 'ffmpeg-container', size: 4096, codec: 'h264', timeBaseNum: 1, timeBaseDen: 90_000,
    width: 1920, height: 1080, recordBytes: FFMPEG_INDEX_RECORD_BYTES, streamIndex: 0, indexerBuild: identity.indexerBuild,
    firstPts: '0', originVerified: true };
  const consumer = new FfmpegIndexConsumer({ maxBytes: 160 * 1024 * 1024, startedAt: performance.now(),
    onRecordBatch: batch => { structuredClone(batch.records, { transfer: [batch.records.buffer] }); } });
  consumer.accept({ type: 'manifest', protocol: 2, epoch: 1, kind: 'ffmpeg', encoding: 'ffmpeg-records-base64', state: 'streaming',
    buildId, identity, metadata, recordBytes: FFMPEG_INDEX_RECORD_BYTES, lastSeq: -1 });
  const batch = (seq: number, ordinals: number[], safePresentationUs = 0) => {
    const bytes = Buffer.alloc(ordinals.length * FFMPEG_INDEX_RECORD_BYTES);
    ordinals.forEach((n, i) => bytes.writeBigUInt64LE(BigInt(n), i * FFMPEG_INDEX_RECORD_BYTES + 40));
    return consumer.accept({ type: 'batch', buildId, seq, count: ordinals.length, safePresentationUs, data: bytes.toString('base64') });
  };
  const complete = (lastSeq: number, frames: number) => consumer.accept({ type: 'complete', buildId, lastSeq, frames, stablePresentationUs: 0 });
  assert.throws(() => batch(0, [2 ** 32]), /batch/);
  assert.throws(() => batch(0, [2_000_000]), /batch/);
  assert.equal(batch(0, [8192, 1, 0]), 'continue');
  assert.throws(() => complete(0, 3), /不连续/);
  assert.throws(() => batch(1, [2, 0]), /重复/);
  assert.throws(() => batch(1, [3, 2, 3]), /batch/);
  assert.throws(() => batch(1, [2], 1), /watermark/);
  assert.equal(batch(1, Array.from({ length: 8190 }, (_, i) => 8191 - i)), 'continue');
  const conversions = t.mock.method(globalThis, 'BigInt');
  assert.equal(complete(1, 8193), 'complete');
  assert.equal(conversions.mock.callCount(), 0, 'completion never walks the ordinal domain');
  assert.equal(Reflect.get(consumer, 'ordinals').size, 0);
  assert.equal(consumer.result()?.epoch, 1);
  assert.equal(batch(2, [0]), 'stop', 'terminal consumers cannot re-admit released identities');
});
