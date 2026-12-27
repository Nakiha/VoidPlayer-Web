// Measure the actual CPU-thumbnail path, with no decoder or media URL available.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, webkit } from './testing/browser-engines.mjs';
const targets = process.argv.slice(2);
if (targets.some(name => !['chromium', 'webkit'].includes(name))) throw new Error('Usage: check-thumbnail-worker.mjs [chromium] [webkit]');
const web = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
await web.listen();
try {
  for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
    if (targets.length && !targets.includes(name)) continue;
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      await page.route('**/thumbnail-test', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
      await page.goto('http://127.0.0.1:' + web.httpServer.address().port + '/thumbnail-test');
      const ranges = [];
      page.on('request', request => { if (request.headers().range || /\/api\/media\//.test(request.url())) ranges.push(request.url()); });
      const loading = await page.evaluate(async () => {
        const { installLibraryThumbnails } = await import('/src/ui/library-thumbnails.ts');
        const { localCacheKey } = await import('/shared/thumbnails/contract.ts');
        const { putLocalThumbnail, localThumbnailCacheEntries } = await import('/src/thumbnails/local-store.ts');
        const { getLiveObjectUrl } = await import('/src/thumbnails/client.ts');
        const list = document.createElement('div'), controller = new AbortController();
        list.style.marginTop = '4000px';
        document.body.append(list);
        const item = i => ({ name: i + '.mp4', size: 1, lastModified: 2 });
        const key = localCacheKey(item(0).name, 1, 2);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 4;
        canvas.getContext('2d').fillRect(0, 0, 4, 4);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
        if (!await putLocalThumbnail({ key, blob, width: 4, height: 4, sourcePtsUs: 0, updatedAt: 1 })) throw Error('missing seed');
        const reads = [], active = new Set();
        const { observe, disconnect } = MutationObserver.prototype, get = IDBObjectStore.prototype.get;
        let global = false;
        MutationObserver.prototype.observe = function(node, options) {
          if (node === document.documentElement) global = true;
          if (node === list) active.add(this);
          return observe.call(this, node, options);
        };
        MutationObserver.prototype.disconnect = function() { active.delete(this); return disconnect.call(this); };
        IDBObjectStore.prototype.get = function(k) {
          if (this.name === 'thumbs') reads.push(k);
          return get.call(this, k);
        };
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        try {
          const thumbs = installLibraryThumbnails([list], controller.signal);
          for (let i = 0; i < 50; i++) {
            const row = document.createElement('div');
            row.style.height = '140px';
            list.append(row);
            thumbs.attach(row, item(i));
          }
          await frame();
          await frame();
          await localThumbnailCacheEntries();
          const offscreen = { reads: reads.length, url: Boolean(getLiveObjectUrl(key)) };
          list.firstChild.scrollIntoView();
          const deadline = performance.now() + 5000;
          while (!list.querySelector('img[data-thumb-decoded]') && performance.now() < deadline) await frame();
          const img = list.querySelector('img[data-thumb-decoded]');
          const decoded = !!img && img.dataset.thumbKey === key && img.naturalWidth === 4;
          list.replaceChildren();
          await frame();
          await frame();
          return { offscreen, global, decoded, visibleReads: reads.length, cleared: !img?.getAttribute('src'), active: active.size };
        } finally {
          controller.abort();
          list.remove();
          MutationObserver.prototype.observe = observe;
          MutationObserver.prototype.disconnect = disconnect;
          IDBObjectStore.prototype.get = get;
        }
      });
      assert.deepEqual(loading.offscreen, { reads: 0, url: false }, JSON.stringify(loading));
      assert.ok(loading.decoded && loading.visibleReads > 0 && loading.visibleReads < 20, JSON.stringify(loading));
      assert.ok(!loading.global && loading.cleared && !loading.active, JSON.stringify(loading));
      console.log('PASS', name, 'local thumbnail visibility', loading);
      const result = await page.evaluate(async () => {
        if (typeof OffscreenCanvas !== 'function') throw Error('OffscreenCanvas unavailable for thumbnail rendering and pixel readback');
        const { offerFirstFrameCandidate } = await import('/src/thumbnails/offer.ts');
        const { runThumbnailTask } = await import('/src/thumbnails/tasks.ts');
        const { thumbnailState } = await import('/src/thumbnails/state.ts');
        const { rgbaDescription } = await import('/shared/media/frame-description.ts');
        const { getLiveObjectUrl } = await import('/src/thumbnails/client.ts');
        const { getLocalThumbnail } = await import('/src/thumbnails/local-store.ts');
        const { renderThumbnailCanvas } = await import('/src/presentation/presenter.ts');
        const { yuvToRgba } = await import('/shared/color/yuv-color.ts');
        const small = renderThumbnailCanvas({ kind: 'rgba8', width: 2, height: 2,
          description: rgbaDescription(2, 2), pixels: Uint8ClampedArray.from([
            0,0,0,255, 255,255,255,255, 255,255,255,255, 0,0,0,255,
          ]) }, 1);
        const pixel = small.canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
        if (pixel[0] !== 128 || pixel[1] !== 128 || pixel[2] !== 128) throw Error('downscale must interpolate source pixels');
        const longTasks = [];
        let observer;
        if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
          observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => e.duration)));
          observer.observe({ type: 'longtask' });
        }
        const timings = [];
        // Repeat to include both cold Worker startup and warm module cache.
        for (let n = 0; n < 6; n++) {
          const isYuv = n >= 3, w = 3840, h = 2160, luma = w * h;
          const pixels = new Uint8ClampedArray(isYuv ? luma * 1.5 : luma * 4); pixels.fill(128);
          let description = rgbaDescription(w, h);
          if (isYuv) {
            pixels.fill(81, 0, luma); pixels.fill(90, luma, luma * 1.25); pixels.fill(240, luma * 1.25);
            description = { ...description, format: 'I420', stride: null, byteLength: pixels.length,
              color: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: false },
              yuv: { bitDepth: 8, bitShift: 0, subsampleX: 1, subsampleY: 1, semiplanar: false, chromaLocation: null,
                planes: [{ offset: 0, stride: w, width: w, height: h },
                  { offset: luma, stride: w / 2, width: w / 2, height: h / 2 },
                  { offset: luma * 1.25, stride: w / 2, width: w / 2, height: h / 2 }] } };
          }
          const byteLength = pixels.byteLength;
          const source = { description, width: w, height: h, kind: isYuv ? 'yuv' : 'rgba8', rotation: isYuv ? 90 : 0, pixels, byteSize: pixels.byteLength, ptsUs: 0, sourcePtsUs: 0, durationUs: 40000, close() { throw Error('playback frame closed'); } };
          const start = performance.now();
          const offer = offerFirstFrameCandidate({ cacheKey: 'worker-' + n, kind: 'local', sourceGen: n, sourcePtsUs: 0, isFileFirst: true, byteSize: pixels.byteLength }, source);
          if (typeof offer !== 'object') throw Error('offer rejected: ' + offer);
          timings.push(performance.now() - start);
          runThumbnailTask(offer);
          const deadline = performance.now() + 3000;
          while (thumbnailState.inFlight.size && performance.now() < deadline) await new Promise(r => setTimeout(r, 10));
          if (thumbnailState.inFlight.size || thumbnailState.holdingFull) throw Error('resource still held');
          if (pixels.byteLength !== byteLength) throw Error('playback buffer detached');
          if (n === 5 && !await getLocalThumbnail('worker-' + n)) throw Error('local thumbnail was not persisted');
          const url = getLiveObjectUrl('worker-' + n);
          if (url && isYuv) {
            const image = new Image(); image.src = url; await image.decode();
            if (image.naturalWidth !== 216 || image.naturalHeight !== 384) throw Error('rotation geometry');
            const canvas = new OffscreenCanvas(1, 1), ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0, 1, 1);
            const actual = ctx.getImageData(0, 0, 1, 1).data;
            if ([255, 24, 0].some((value, i) => Math.abs(value - actual[i]) > 5)) throw Error('YUV color: ' + actual);
          }
          if (n === 5 && !url) throw Error('warm YUV worker did not complete: ' + JSON.stringify(thumbnailState.snapshot()));

        }
        // Concurrent multi-track burst: all three YUV first frames offered back-to-back must succeed.
        const burstKeys = ['burst-A', 'burst-B', 'burst-C'];
        const bw = 448, bh = 256, bluma = bw * bh;
        for (let i = 0; i < burstKeys.length; i++) {
          const pixels = new Uint8ClampedArray(bluma * 1.5);
          pixels.fill(60 + i * 50, 0, bluma); pixels.fill(128, bluma);
          const description = { ...rgbaDescription(bw, bh), format: 'I420', stride: null, byteLength: pixels.length,
            color: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: false },
            yuv: { bitDepth: 8, bitShift: 0, subsampleX: 1, subsampleY: 1, semiplanar: false, chromaLocation: null,
              planes: [{ offset: 0, stride: bw, width: bw, height: bh },
                { offset: bluma, stride: bw / 2, width: bw / 2, height: bh / 2 },
                { offset: bluma * 1.25, stride: bw / 2, width: bw / 2, height: bh / 2 }] } };
          const offer = offerFirstFrameCandidate({ cacheKey: burstKeys[i], sourceGen: 20 + i, sourcePtsUs: 0, isFileFirst: true, byteSize: pixels.byteLength },
            { description, width: bw, height: bh, kind: 'yuv', rotation: 0, pixels, byteSize: pixels.byteLength, ptsUs: 0, sourcePtsUs: 0, durationUs: 41667, close() {} });
          if (typeof offer !== 'object') throw Error(`concurrent burst offer ${burstKeys[i]} rejected: ${offer}`);
          runThumbnailTask(offer);
        }
        const burstDeadline = performance.now() + 3000;
        while (thumbnailState.inFlight.size && performance.now() < burstDeadline) await new Promise(r => setTimeout(r, 10));
        if (thumbnailState.inFlight.size || thumbnailState.holdingFull) throw Error('burst resource still held');
        for (const key of burstKeys) {
          if (!getLiveObjectUrl(key) || !await getLocalThumbnail(key)) throw Error('concurrent burst thumbnail missing: ' + key);
        }
        // Equivalent SDR content through software YUV (Worker) and browser sample (main).
        // This checks that execution location/input adaptation does not change the thumbnail result.
        const parityW = 16, parityH = 8, parityLuma = parityW * parityH;
        const parityPixels = new Uint8ClampedArray(parityLuma * 1.5);
        const yValues = [16, 81, 145, 235];
        for (let y = 0; y < parityH; y++) for (let x = 0; x < parityW; x++) {
          parityPixels[y * parityW + x] = yValues[(Math.floor(y / 2) * 4 + Math.floor(x / 2)) % yValues.length];
        }
        parityPixels.fill(128, parityLuma);
        const parityDescription = { ...rgbaDescription(parityW, parityH), format: 'I420', stride: null,
          byteLength: parityPixels.length,
          color: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: false },
          yuv: { bitDepth: 8, bitShift: 0, subsampleX: 1, subsampleY: 1, semiplanar: false, chromaLocation: null,
            planes: [{ offset: 0, stride: parityW, width: parityW, height: parityH },
              { offset: parityLuma, stride: parityW / 2, width: parityW / 2, height: parityH / 2 },
              { offset: parityLuma * 1.25, stride: parityW / 2, width: parityW / 2, height: parityH / 2 }] } };
        const equivalentRgba = yuvToRgba(parityDescription, parityPixels);
        const sampleCanvas = new OffscreenCanvas(parityW, parityH);
        sampleCanvas.getContext('2d').putImageData(new ImageData(equivalentRgba, parityW, parityH), 0, 0);
        const sample = () => ({ rotation: 0,
          draw(ctx, x, y, width, height) { ctx.drawImage(sampleCanvas, x, y, width, height); },
          clone() { return sample(); }, close() {} });
        async function runParityThumbnail(key, frame) {
          const offer = offerFirstFrameCandidate({ cacheKey: key, kind: 'local', sourceGen: 99,
            sourcePtsUs: 0, isFileFirst: true, byteSize: frame.byteSize }, frame);
          if (typeof offer !== 'object') throw Error('parity offer rejected: ' + offer);
          runThumbnailTask(offer);
          const deadline = performance.now() + 3000;
          while (thumbnailState.inFlight.has(key) && performance.now() < deadline) await new Promise(r => setTimeout(r, 10));
          const url = getLiveObjectUrl(key);
          if (!url) throw Error('parity thumbnail missing: ' + key);
          const image = new Image(); image.src = url; await image.decode();
          const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
          const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
          return { width: image.naturalWidth, height: image.naturalHeight,
            pixels: Array.from(ctx.getImageData(0, 0, image.naturalWidth, image.naturalHeight).data) };
        }
        const parityYuv = await runParityThumbnail('parity-yuv', { kind: 'yuv', width: parityW, height: parityH,
          description: parityDescription, pixels: parityPixels, byteSize: parityPixels.byteLength, ptsUs: 0, sourcePtsUs: 0,
          durationUs: 40000, close() {} });
        const paritySample = await runParityThumbnail('parity-sample', { kind: 'video-sample', width: parityW, height: parityH,
          description: parityDescription, sample: sample(), byteSize: parityW * parityH * 4,
          ptsUs: 0, sourcePtsUs: 0, durationUs: 40000, close() {} });
        if (parityYuv.width !== paritySample.width || parityYuv.height !== paritySample.height) throw Error('thumbnail input kinds changed output geometry');
        const parityMaxDiff = Math.max(...parityYuv.pixels.map((value, i) => Math.abs(value - paritySample.pixels[i])));
        if (parityMaxDiff > 3) throw Error('YUV/sample thumbnail output mismatch: max channel delta ' + parityMaxDiff);
        await new Promise(r => setTimeout(r, 50));
        observer?.disconnect();
        return { timings, longTasks, parityMaxDiff, state: thumbnailState.snapshot() };
      });
      assert.ok(result.state.rendered > 0, JSON.stringify(result));
      assert.deepEqual(ranges, [], 'thumbnail executor performs no media requests');
      console.log(JSON.stringify({ engine: name, ...result }));
    } finally { await browser.close(); }
  }
} finally { await web.close(); }
