import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { RangeReader } from '../../shared/media/io/range-reader.ts';
import { createRangeBridge } from '../../src/media/io/range-bridge.ts';

test('FFmpeg File bridge reads each block once without speculative audio or metadata copies', {timeout:15000}, async t => {
  const data = new Uint8Array(9 * 1024 ** 2).map((_,i) => i % 251), file = new Blob([data]), slice = file.slice.bind(file);
  const peeks = t.mock.method(RangeReader.prototype, 'peek');
  let reads = 0;
  t.mock.method(file, 'slice', (start = 0, end = file.size) => { reads++; return slice(start,end); });
  const worker = new Worker(new URL('../range-bridge-worker.ts', import.meta.url));
  const bridge = createRangeBridge(worker as unknown as globalThis.Worker, {file});
  try {
    const result = new Promise<{bytes?:ArrayBuffer;error?:string}>(resolve => worker.on('message', message => {
      if (message.type === 'result') resolve(message);
    }));
    worker.postMessage({shared:bridge.shared,size:file.size,start:0,end:file.size});
    const response = await result;
    assert.equal(response.error, undefined); assert.deepEqual(new Uint8Array(response.bytes!),data);
    assert.equal(reads, 36, '9 MiB / 256 KiB with no lookups beyond the requested bytes');
    assert.equal(peeks.mock.callCount(), 0, 'unavailable parsers must not retain the initial file blocks');
    bridge.close();
    assert.equal(Atomics.load(new Int32Array(bridge.shared), 0), -2);
  } finally { bridge.close(); await worker.terminate(); }
});

for (const mode of ['large', 'eof', 'past-eof', 'cancel', 'short', 'version', 'limit', 'invalid']) test(`synchronous Range bridge: ${mode}`, { timeout: 15000 }, async t => {
  const start = 2 ** 32 + 123, length = mode === 'limit' ? 65 * 1024 * 1024 : 9 * 1024 * 1024 + 17, size = start + length;
  const worker = new Worker(new URL('../range-bridge-worker.ts', import.meta.url));
  const bridge = createRangeBridge(worker as unknown as globalThis.Worker, { url: 'https://test.invalid/large', size });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    requests++;
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec((options.headers as Record<string, string>).Range)!;
    assert.ok(+b - +a + 1 <= 256 * 1024);
    if (mode === 'cancel' && requests === 3) bridge.close();
    const data = new Uint8Array(+b - +a + 1 - (mode === 'short' && requests === 3 ? 1 : 0));
    for (let i = 0; i < data.length; i++) data[i] = (+a + i) % 251;
    return new Response(data, { status: 206, headers: { 'Content-Range': `bytes ${a}-${b}/${size}`, ETag: mode === 'version' && requests === 3 ? '"changed"' : '"original"' } });
  });
  try {
    const result = new Promise<{ bytes?: ArrayBuffer; error?: string }>(resolve => worker.on('message', message => { if (message.type === 'result') resolve(message); }));
    worker.postMessage({ shared: bridge.shared, size, start: mode === 'invalid' ? -1 : mode === 'eof' ? size : mode === 'past-eof' ? size + 1000 : start, end: size + 1000 });
    const response = await result;
    if (['cancel', 'short', 'version', 'limit', 'invalid'].includes(mode)) { assert.ok(response.error); assert.equal(response.bytes, undefined); }
    else {
      const bytes = new Uint8Array(response.bytes!);
      assert.equal(bytes.length, mode === 'large' ? length : 0);
      for (let i = 0; i < bytes.length; i++) assert.equal(bytes[i], (start + i) % 251);
      if (mode !== 'large') assert.equal(requests, 0);
    }
  } finally { bridge.close(); await worker.terminate(); }
});
