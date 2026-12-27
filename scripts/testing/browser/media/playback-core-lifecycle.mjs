import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../../browser-engines.mjs';

// Run inside a real dedicated Worker. Count the native child constructors and
// terminations independently of the application's bookkeeping.
async function probe(base) {
  const NativeWorker = globalThis.Worker, living = new Set(), counts = [];
  const tracked = globalThis.Worker = class extends NativeWorker {
    constructor(...args) { super(...args); living.add(this); }
    terminate() { living.delete(this); super.terminate(); }
  };
  const fetch = globalThis.fetch, compile = WebAssembly.compile;
  let downloads = 0, compilations = 0;
  globalThis.fetch = (...args) => { if (String(args[0]).includes('.wasm')) downloads++; return fetch(...args); };
  WebAssembly.compile = (...args) => { compilations++; return compile(...args); };
  const { wasmFlvDecoder } = await import(base + '/src/media/decoding/flv-decoder.ts');
  const url = base + '/vendor/voidplayer-core/voidplayer-core-mt.js';
  const description = Uint8Array.fromHex('0164001fffe1001a6764001facd940f0117ef0110000030001000003003c0f18319601000668eae3cb22c0fdf8f800');
  const open = threads => wasmFlvDecoder({ codec: 'h264', description }, url, undefined, threads);
  const a = await open(2);
  counts.push(living.size);
  const b = await open(3);
  counts.push(living.size);
  a.close();
  counts.push(living.size);
  b.reset();
  b.close();
  b.close();
  counts.push(living.size);
  const c = await open(2);
  counts.push(living.size);
  c.close();
  counts.push(living.size);
  let rejected = false;
  try { await wasmFlvDecoder({ codec: 'invalid-codec', description }, url, undefined, 2); }
  catch { rejected = true; }
  const { loadCore } = await import(base + '/src/media/decoding/core-loader.ts');
  let failedStartup = false;
  try { (await loadCore(url, undefined, 1, 2)).release(); }
  catch (error) { failedStartup = error.name === 'WasmMemoryBudgetError'; }
  return { counts, rejected, failedStartup, remaining: living.size, restored: globalThis.Worker === tracked, downloads, compilations };
}

const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
const server = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { port: 0, host: '127.0.0.1', headers } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('**/lifecycle', route => route.fulfill({ body: '<!doctype html><title>Core lifecycle</title>', contentType: 'text/html', headers }));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/lifecycle');
  const result = await page.evaluate(async source => {
    const code = '(' + source + ')(location.origin).then(postMessage.bind(self), e => postMessage({error: String(e), stack: e.stack}))';
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const worker = new Worker(url, { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = event => reject(Error(event.message));
      });
    } finally { worker.terminate(); URL.revokeObjectURL(url); }
  }, probe.toString());
  console.log(result);
  assert.deepEqual(result, { counts: [2, 5, 3, 0, 2, 0], rejected: true, failedStartup: true, remaining: 0, restored: true, downloads: 1, compilations: 1 });
} finally { await browser?.close(); await server.close(); }
