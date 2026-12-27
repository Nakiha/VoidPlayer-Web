import type { AnalysisWasmCore } from '../../../shared/analysis/bitstream/core-types.ts';
import { emptyCounters, countCore, countProduct } from '../../../shared/analysis/bitstream/counters.ts';
import { isProduct, isSummary, metadataBudgetBytes, SUMMARY_BATCH_LIMIT } from '../../../shared/analysis/bitstream/products.ts';
import type { AnalysisOutput, AnalysisSummary } from '../../../shared/analysis/bitstream/products.ts';
import {sealJsIndex} from '../../../shared/media/indexing/js-index-proof.ts';
import { validateAnalysisCore } from '../../../shared/analysis/bitstream/core-abi.ts';
import { createThreadedAnalysisCore } from '../../../shared/analysis/bitstream/core-memory.ts';
import { parentPort, workerData } from "node:worker_threads";
import { open, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  AnalysisFailure,
  failureInfo,
  restoreFailure,
} from "../../../shared/analysis/bitstream/failure.ts";
import {
  analyzePicture,
  analyzeRange,
  analyzeStream,
} from "../../../shared/analysis/bitstream/runner.ts";
import { readCodingFeatures, configuredPicturePixels } from '../../../shared/media/codecs/coding-features.ts';
import { decoderForCodec } from '../../../shared/analysis/bitstream/threading.ts';
import type { AnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
const buildId: string = workerData.buildId;
let core: AnalysisWasmCore | undefined;
try {
  const file = await open(workerData.filePath, "r");
  const stat = await file.stat();
  let closed = false;
  const reader = {
    size: stat.size,
    ...(workerData.jsSnapshot?{jsIndex:async()=>sealJsIndex(workerData.jsSnapshot)}:{}),
    ...(workerData.flvSnapshot ? { flvIndex: async () => workerData.flvSnapshot } : {}),
    async read(offset: number, length: number) {
      if (
        !Number.isSafeInteger(offset) ||
        length < 0 ||
        length > 32 * 1024 * 1024 ||
        offset + length > stat.size
      )
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis read budget exceeded",
        );
      const bytes = new Uint8Array(length);
      let count = 0;
      while (count < length) {
        const r = await file.read(bytes, count, length - count, offset + count);
        if (!r.bytesRead)
          throw new AnalysisFailure(
            "source-changed",
            "Analysis source changed",
          );
        count += r.bytesRead;
      }
      return bytes;
    },
    close() {
      if (!closed) {
        closed = true;
        void file.close().catch(() => {});
      }
    },
  };
  try {
    const counters=emptyCounters();const delivered=new Set<number>();
    const loadCore = async (codec: AnalysisResult['codec'], wholeStreamConfig?: Uint8Array) => {
      if (core) return core;
      const initStarted = performance.now();
      const stem = workerData.threaded ? 'voidplayer-analysis-mt' : 'voidplayer-analysis';
      const module = await import(pathToFileURL(path.join(workerData.coreDir, stem + '.js')).href);
      const pixels = codec === 'vvc' && wholeStreamConfig && !workerData.decoder && workerData.threadBudget >= 4
        ? configuredPicturePixels(readCodingFeatures(codec, wholeStreamConfig)) : 0;
      const { threads, contexts } = decoderForCodec(codec, workerData.threadBudget, workerData.decoder, pixels);
      if (threads < workerData.threadBudget) parentPort!.postMessage({ type: 'decoder-threads', threads });
      const wasmBinary = await readFile(path.join(workerData.coreDir, stem + '.wasm'));
      if (workerData.threaded) {
        const threaded = await createThreadedAnalysisCore(module.default, wasmBinary, threads > 1 ? threads : 0);
        core = threaded;
        if (threaded._vpa_configure_threads(threads, contexts) !== 0)
          throw new AnalysisFailure('internal-error', 'Analysis decoder thread settings rejected');
      } else {
        const instance: unknown = await module.default({ wasmBinary });
        validateAnalysisCore(instance);
        core = instance;
      }
      counters.init++;
      counters.initMs += performance.now() - initStarted;
      return countCore(core, counters);
    };
    const cachedResults=new Set<string>();
    let pendingCacheKey="";
    let cacheReply: ((value: AnalysisOutput | null) => void) | undefined;
    let acknowledgement: { resolve(): void; reject(error: unknown): void } | undefined;
    let indexReply: { resolve(value: import('../../../shared/analysis/bitstream/stream.ts').AnalysisIndexFrontier): void; reject(error: unknown): void } | undefined;
    parentPort!.on('message', message => {
      if (message.type === 'cache') {
        const reply = cacheReply; cacheReply = undefined; if(message.result)cachedResults.add(JSON.stringify([message.result.picture,message.result.buildId]));else cachedResults.delete(pendingCacheKey); reply?.(message.result ?? null);
      } else if (message.type === 'index') {
        const reply = indexReply; indexReply = undefined;
        if (message.error) reply?.reject(restoreFailure(message.reason, message.error)); else reply?.resolve(message.index);
      } else {
        const ack = acknowledgement; acknowledgement = undefined;
        if (message.ok) ack?.resolve(); else ack?.reject(restoreFailure(message.reason, message.error ?? 'Analysis consumer stopped'));
      }
    });
    const send = async (message: object, transfer: ArrayBuffer[] = []) => {
      const acknowledged = new Promise<void>((resolve, reject) => { acknowledgement = { resolve, reject }; });
      parentPort!.postMessage(message, transfer);
      await acknowledged;
    };
    let cachedGop: AnalysisSummary[] = [], cachedBytes = 0;
    const flushCachedGop = async () => {
      if (!cachedGop.length) return;
      const results = cachedGop; cachedGop = []; cachedBytes = 0;
      await send({ type: 'cached-gop', results, counters: { ...counters } });
    };
    const publish = async (result: AnalysisOutput) => {
      const cached = cachedResults.has(JSON.stringify([result.picture,result.buildId]));
      if (cached && isSummary(result) && result.gop && workerData.target.mode === 'stream') {
        const bytes = metadataBudgetBytes(result) + 64;
        if (cachedGop.length && (JSON.stringify(cachedGop[0].gop) !== JSON.stringify(result.gop) ||
            cachedGop.length >= SUMMARY_BATCH_LIMIT.pictures || cachedBytes + bytes > SUMMARY_BATCH_LIMIT.bytes)) await flushCachedGop();
        countProduct(result, true, counters); delivered.add(result.picture.au); counters.uniqueDelivered = delivered.size;
        cachedGop.push(result); cachedBytes += bytes;
        if (result.picture.au === result.gop.endAu - 1) await flushCachedGop();
        return;
      }
      // New pictures remain incremental; cached members preceding a hole are
      // delivered together before decoding that missing part of the GOP.
      await flushCachedGop();
      const hit=cachedResults.has(JSON.stringify([result.picture,result.buildId]));countProduct(result,hit,counters);delivered.add(result.picture.au);counters.uniqueDelivered=delivered.size;
      await send({ type: "chunk", result, counters:{...counters}, cacheHit:hit }, isProduct(result) && result.product !== "summary" ? [result.payload] : []);
    };
    if (workerData.target.mode === 'stream')
      await analyzeStream(reader, workerData.target, { forCodec: loadCore }, buildId,
        new AbortController().signal, publish,
        async progress => parentPort!.postMessage({ type: 'progress', progress }),
        workerData.externalIndex ? () => new Promise((resolve, reject) => {
          indexReply = { resolve, reject }; parentPort!.postMessage({ type: 'index' });
        }) : undefined, picture => new Promise<AnalysisOutput | null>(resolve => {
          pendingCacheKey=JSON.stringify([picture,buildId]);cacheReply = resolve; parentPort!.postMessage({ type: 'cache', picture });
        }), plan=>parentPort!.postMessage({type:'plan',plan}));
    else if ("startUs" in workerData.target)
      await analyzeRange(
        reader,
        workerData.target,
        { forCodec: loadCore },
        buildId,
        new AbortController().signal,
        publish,
        picture => new Promise<AnalysisOutput | null>(resolve => {
          pendingCacheKey=JSON.stringify([picture,buildId]);cacheReply = resolve; parentPort!.postMessage({ type: 'cache', picture });
        }),
      );
    else
      await publish(
        await analyzePicture(
          reader,
          workerData.target,
          { forCodec: loadCore },
          buildId,
          new AbortController().signal,
        ),
      );
    await flushCachedGop();
    core?.PThread?.terminateAllThreads();
    core = undefined;
    parentPort!.postMessage({type:"counters",counters});parentPort!.postMessage({ ok: true, type: "complete" });
  } finally {
    reader.close();
  }
} catch (error) {
  core?.PThread?.terminateAllThreads();
  parentPort!.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    reason: failureInfo(error),
  });
}
