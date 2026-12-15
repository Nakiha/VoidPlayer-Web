import { decodeThreadsForCodec, wasmThreadMode } from '../policy/wasm-threads.ts';
import { sharePixelFrame } from './pixel-frame.ts';
import { attachCachedTrackMetadata } from '../indexing/cached-track-metadata-client.ts';
import { abortableWait } from '../../../shared/media/io/media-abort.ts';
import type { AnalysisAxis, AnalysisQuery } from '../../../shared/analysis/metadata/types.ts';
import type { FfmpegAnalysisSummary } from '../../../shared/analysis/metadata/ffmpeg-adapter.ts';
import { WorkerRpc } from '../workers/worker-rpc.ts';
export { WorkerRpc } from '../workers/worker-rpc.ts';
import type { FfmpegInitResult as InitResult, FfmpegCommands } from '../workers/worker-protocol.ts';
import type { WasmFrameOutput } from './wasm-frame.ts';
import { validateDescription } from '../../../shared/media/frame-description.ts';
import { loadAborted, onLoadAbort } from '../../../shared/media/io/media-abort.ts';
import { createRangeBridge } from '../io/range-bridge.ts';
import { attachCachedContainerAudio } from '../audio/cached-audio-client.ts';
import type { AudioPeek } from '../../../shared/media/audio-types.ts';
import { randomUUID } from '../../../shared/utils/uuid.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import type { OpenStage } from '../../../shared/media/io/media-errors.ts';
import type { VvcTuningAxis } from '../contract.ts';
import type { DecodedFrame, MediaSource, MediaMeta } from '../contract.ts';
import type { MediaInfo } from '../../../shared/media/types.ts';
import { MAX_FALLBACK_FILE_BYTES } from '../policy/fallback-budget.ts';
import { contextLog } from '../../logging/log.ts';
import { indexRecoveryWarning } from '../../../shared/media/indexing/index-integrity.ts';
import { updateMediaInfo } from '../state.ts';
import { ffmpegColorInfo } from '../metadata.ts';
import { hdrTransfer } from '../../../shared/color/hdr-policy.ts';
const isHdrTransfer = (transfer: string | null | undefined) => hdrTransfer(transfer) !== null;
import { resolveYuvColor } from '../../../shared/color/yuv-color.ts';
import { createVerifiedFrameHandoff } from './verified-frame-handoff.ts';
import { referenceVersion } from '../../../shared/media/io/media-reference.ts';
import type { MediaIndexIdentity } from '../../../shared/media/indexing/media-index-identity.ts';
import type { MediaIndexClientTrace } from '../../../shared/media/indexing/media-index-types.ts';
import { FfmpegContainerSession, FfmpegMediaIndexSession } from '../indexing/media-index-session.ts';
import type { FfmpegIndexRecordSink } from '../indexing/media-index-session.ts';

// FFmpeg-WASM fallback media source for tracks mediabunny/WebCodecs cannot
// demux or decode (FFV1, MPEG-2 TS, H.266/VVC, H.264 4:2:2, ...). The
// self-built core runs inside a Web Worker (`src/media/decoding/ffmpeg-worker.ts`): decode is
// synchronous CPU work and must stay off the UI thread. Pixels come back as
// transferred buffers; the frame index travels once at open.


export interface WasmDecodedFrame extends DecodedFrame {
  pixels: Uint8ClampedArray;
}

import {floorIndex,nextIndex,reserveFallbackThreads,fallbackCoreCandidates,fallbackCoreVariant,fallbackDecodeThreads} from './fallback-runtime.ts';
import type {FallbackDeps} from './fallback-runtime.ts';
async function createWorker(): Promise<Worker> {
  return new Worker(new URL('./ffmpeg-worker.ts', import.meta.url), { type: 'module' });
}

type FallbackInput = File | (MediaMeta & { url: string });

function ffmpegIndexMediaUrl(url: string): string | undefined {
  try {
    const source = new URL(url, globalThis.location?.href);
    if (!/^\/api\/media\/[0-9a-f]{24}\/content$/.test(source.pathname) || !source.searchParams.has('v')) return undefined;
    source.searchParams.set('kind', 'ffmpeg');
    return source.href;
  } catch { return undefined; }
}

/** Raw container adapter; higher layers select it through the shared router. */
export function openFFmpegContainerFromUrl(url: string, meta: MediaMeta, deps: FallbackDeps = {}): Promise<MediaSource> {
  return openFallbackInput({ ...meta, url }, deps);
}

export function openFFmpegMedia(file: File, deps: FallbackDeps = {}): Promise<MediaSource> {
  return openFallbackInput(file, deps);
}

async function openFallbackInput(file: FallbackInput, deps: FallbackDeps): Promise<MediaSource> {
  loadAborted(deps.signal);
  const openStart = performance.now();
  const threadReservation=reserveFallbackThreads();
  try {
    return await openFFmpegMediaInner(file, deps, openStart,threadReservation);
  } catch (error) {
    threadReservation.release();
    throw error;
  }
}

async function openFFmpegMediaInner(file: FallbackInput, deps: FallbackDeps, openStart: number,threadReservation:ReturnType<typeof reserveFallbackThreads>): Promise<MediaSource> {
  // File and URL use the same bounded async reader outside the synchronous
  // decoder worker. Without shared memory, local files retain FileReaderSync
  // (or the capped MEMFS path in environments without FileReaderSync).
  if (typeof SharedArrayBuffer === 'undefined' && !('url' in file) && file.size > MAX_FALLBACK_FILE_BYTES && typeof File === 'undefined') {
    throw new Error(`文件超过 WASM 回退解码的 ${MAX_FALLBACK_FILE_BYTES / 1024 / 1024} MiB 内存上限。`);
  }
  // In a cross-origin-isolated page, SharedArrayBuffer unlocks the
  // multi-threaded core (pthreads); try it first and fall back to the
  // single-threaded core when it is not vendored, cannot start, or hangs
  // (nested pthread workers wedging in some WebKit builds) — a wedged worker
  // is terminated and replaced.
  const mode = wasmThreadMode();
  const candidates = fallbackCoreCandidates(deps, deps.glueURL ?? location.origin, mode);
  const indexUrl = 'url' in file ? ffmpegIndexMediaUrl(file.url) : undefined;
  const scoped = contextLog();
  const readMs = Math.round(performance.now() - openStart);
  let coreVariant: 'single-thread' | 'multi-thread' = 'single-thread';
  let peekAudio: AudioPeek = async () => undefined;
  let audioWindows = async () => [] as import('../../../shared/media/audio-types.ts').CachedWindow[];
  let init: InitResult | null = null;
  let rpc: WorkerRpc | null = null;
  let rangeBridge: ReturnType<typeof createRangeBridge> | undefined;
  let lastError: unknown = null;
  for (const glueURL of candidates) {
    const variant = fallbackCoreVariant(glueURL);
    const threads = fallbackDecodeThreads(threadReservation.threads, glueURL, mode, !!deps.glueURL);
    loadAborted(deps.signal);
    rpc?.terminate();
    const worker = deps.workerFactory?.() ?? await createWorker();
    let bridge: ReturnType<typeof createRangeBridge> | undefined;
    try {
      if ('url' in file || typeof SharedArrayBuffer !== 'undefined') {
        bridge = createRangeBridge(worker, 'url' in file ? { url: file.url, size: file.size } : { file });
      }
    } catch (error) { worker.terminate(); throw error; }
    rpc = new WorkerRpc(worker, () => bridge?.close(), deps.onProgress);
    const activeRpc = rpc;
    audioWindows = () => bridge ? Promise.resolve(bridge.cachedWindows()) : activeRpc.requestCachedWindows(init?.ctx);
    peekAudio = (offset, length) => bridge ? Promise.resolve(bridge.peek(offset, length))
      : activeRpc.requestCachedBytes(offset, length, init?.ctx);
    const detachAbort = onLoadAbort(deps.signal, () => activeRpc.terminate(deps.signal!.reason));
    try {
      const payload: FfmpegCommands['init']['request'] = { glueURL, name: file.name, threads, mediaSize: file.size, externalIndexSession: !!indexUrl,
        ...(bridge ? { range: { shared: bridge.shared, size: file.size, source: 'url' in file ? 'url' as const : 'blob' as const } }
          : { blob: file as File }) };
      const transfer: Transferable[] = [];
      if (deps.wasmBinary) {
        payload.wasmBinary = new Uint8Array(deps.wasmBinary).buffer;
        transfer.push(payload.wasmBinary as ArrayBuffer);
      }
      // Includes fetching/compiling the core and scanning the file's index.
      // Five seconds is not a viable cold-start budget over a LAN.
      deps.onProgress?.('decoder');
      // A legacy core may still build its local index during init. Keep a wide
      // safety cap here; supported cores return after first-frame priming and
      // stream their index through the main-thread session below.
      init = await rpc.call('init', payload, transfer, 24 * 60 * 60 * 1000);
      rangeBridge = bridge;
      coreVariant = variant;
      scoped.info('media', 'WASM core 已就绪', {
        coreVariant, crossOriginIsolated: !!globalThis.crossOriginIsolated,
        ioMode: init.ioMode, indexSource: init.indexSource, localIndexBuildCalls: init.localIndexBuildCalls ?? 0, readMs, initIndexMs: init.indexMs, threads: decodeThreadsForCodec(threads, init.codec),
        requestedFrameContexts: init.codec === 'vvc' ? typeof threads === 'object' ? threads.vvcFrameContexts : 1 : undefined,
      });
      scoped.info('media', '媒体管线追踪', {
        phase: 'first-frame-ready', name: file.name, container: 'ffmpeg', demuxBackend: 'ffmpeg-wasm',
        indexBackend: init.indexSource ?? 'client', indexIdentity: init.indexIdentity,
        indexBuildId: init.indexTrace?.indexBuildId, serverIndexRequests: init.indexTrace?.serverIndexRequests ?? 0,
        firstIndexBatchMs: init.indexTrace?.firstIndexBatchMs, indexCompleteMs: init.indexTrace?.indexCompleteMs,
        recordImportMs: init.indexTrace?.recordImportMs,
        decoderBackend: 'ffmpeg-wasm', firstFrameReadyMs: Math.round(performance.now() - openStart),
        firstPtsUs: Math.round((init.firstPts ?? init.ticks[0]) * 1e6 * init.tbNum / init.tbDen),
      });
      break;
    } catch (error) {
      lastError = error;
      loadAborted(deps.signal);
      if (error instanceof MediaOpenError && ['input', 'resource'].includes(error.stage)) { rpc.terminate(); throw error; }
      scoped.warn('media', 'WASM core 初始化失败，尝试下一个候选', { glueURL, error: error instanceof Error ? error.message : String(error) });
      init = null;
    } finally { detachAbort(); }
  }
  if (!init || !rpc) {
    rpc?.terminate();
    throw lastError ?? new Error('WASM 解码 core 不可用。');
  }

  if (!init.ticks.length || !init.tbNum || !init.tbDen) { rpc.terminate(); throw new Error('WASM 解码器未提供有效的首帧时间基准。'); }
  const firstTick = init.firstPts ?? init.ticks[0];
  const ticksToUs = (t: number) => Math.round(t * 1e6 * init.tbNum / init.tbDen);
  let ticks = init.ticks;
  let durationsTicks = init.durations;
  if (init.firstFrame) {
    ticks = [firstTick];
    durationsTicks = [init.firstFrame.duration];
  }
  let relUs = ticks.map(t => ticksToUs(t) - ticksToUs(firstTick));
  const frameDurationsUs = (times: number[], durations: number[]) => durations.map((d, i) => {
    const declared = ticksToUs(d);
    return declared > 0 ? declared : (i + 1 < times.length ? ticksToUs(times[i + 1] - times[i]) : (i > 0 ? ticksToUs(times[i] - times[i - 1]) : 0));
  });
  let durationsUs = frameDurationsUs(ticks, durationsTicks);
  const firstFrameDurationUs = Math.max(0, durationsUs[0] || 0);
  const initialDurationUs = Math.max(1, firstFrameDurationUs || 40_000);
  const initialStableCoverageUs = init.firstFrame ? Math.max(1, firstFrameDurationUs) : Math.max(1, relUs[relUs.length - 1] + durationsUs[durationsUs.length - 1]);
  const initialDuration = init.firstFrame ? initialDurationUs : initialStableCoverageUs;
  const info: MediaInfo = {
    id: randomUUID(), name: file.name, size: file.size, lastModified: file.lastModified,
    codec: init.codec, decoder: 'ffmpeg-wasm', coreVariant, width: init.width, height: init.height,
    decoderThreads: init.decoderThreads, decoderFrameContexts: init.decoderFrameContexts,
    firstPtsUs: ticksToUs(firstTick), durationUs: initialDuration, stableCoverageUs: initialStableCoverageUs,
    pixelFormat: init.pixelFormat ?? null,
    color: ffmpegColorInfo(init),
    colorSource: 'decoder',
    indexIntegrity: init.indexIntegrity, indexTruncatedAt: init.indexTruncatedAt,
    indexWarning: indexRecoveryWarning(init.indexIntegrity),
    indexSource: init.indexPending ? (indexUrl ? 'server' : 'client') : init.indexSource ?? 'client', indexState: init.indexPending ? 'building' : 'complete',
    indexKind: 'timestamps', seekAnchorCount: init.seekAnchorCount ?? 0,
    seekStrategy: init.seekAnchorCount ? 'demuxer-keyframe' : 'demuxer-timestamp',
  };

  let disposed = false;
  const pictureVersion = () => info.source ? `${info.source.id}@${referenceVersion(info.source.url)}` : info.id;
  const verifiedFrame = createVerifiedFrameHandoff(pictureVersion);
  let spare: ArrayBuffer | null = null;
  let firstFrame = init.firstFrame;
  let previousIndex = -1;
  let referencePresentation = false;
  const indexWaiters = new Set<() => void>();
  const wakeIndex = () => { for (const resolve of indexWaiters) resolve(); indexWaiters.clear(); };
  const waitForIndexUpdate = () => new Promise<void>(resolve => indexWaiters.add(resolve));
  let source: MediaSource;
  let stopAudio = () => {};
  let analysisSummary = init.analysis;
  const activeRpc = rpc;
  let containerSession: FfmpegContainerSession | undefined;
  let firstIndexBatchLogged = false;
  const applyIndexBatch = (result: { analysis?: FfmpegAnalysisSummary; ctx: number; ticks: number[]; durations: number[]; stableCoverageUs: number; seekAnchorCount: number; buildId: string; indexIdentity?: MediaIndexIdentity; indexTrace?: MediaIndexClientTrace }) => {
    if (disposed || result.ctx !== init!.ctx) return;
    analysisSummary = result.analysis ?? analysisSummary;
    if (!firstIndexBatchLogged) {
      firstIndexBatchLogged = true;
      contextLog().info('media', '媒体管线追踪', {
        phase: 'first-index-batch', name: file.name, container: 'ffmpeg', demuxBackend: 'ffmpeg-wasm',
        indexBackend: 'server', indexIdentity: result.indexIdentity ?? init!.indexIdentity,
        indexBuildId: result.buildId, serverIndexRequests: result.indexTrace?.serverIndexRequests ?? init!.indexTrace?.serverIndexRequests ?? 0,
        firstIndexBatchMs: result.indexTrace?.firstIndexBatchMs, recordImportMs: result.indexTrace?.recordImportMs,
        decoderBackend: 'ffmpeg-wasm',
      });
    }
    const lastTick = ticks[ticks.length - 1];
    if (result.ticks.length !== result.durations.length || result.ticks.some(tick => !Number.isSafeInteger(tick))
      || (result.ticks.length && lastTick !== undefined && result.ticks[0] < lastTick)
      || !Number.isFinite(result.stableCoverageUs) || result.stableCoverageUs < 0) {
      activeRpc.terminate(new MediaOpenError('resource', '服务端 FFmpeg 索引 batch 破坏了呈现时间顺序。'));
      return;
    }
    if (result.ticks.length) {
      ticks.push(...result.ticks);
      durationsTicks.push(...result.durations);
      relUs = ticks.map(t => ticksToUs(t) - ticksToUs(firstTick));
      durationsUs = frameDurationsUs(ticks, durationsTicks);
    }
    const stableCoverageUs = Math.max(info.stableCoverageUs ?? 1, Math.floor(result.stableCoverageUs));
    updateMediaInfo(source, {
      stableCoverageUs,
      durationUs: Math.max(info.durationUs, stableCoverageUs),
      indexSource: 'server',
      seekAnchorCount: result.seekAnchorCount,
      seekStrategy: result.seekAnchorCount ? 'demuxer-keyframe' : 'demuxer-timestamp',
    }, 'index');
    containerSession?.index.updateCoverage(stableCoverageUs, info.durationUs);
    wakeIndex();
  };
  const applyIndexComplete = (result: InitResult) => {
    if (disposed) return;
    analysisSummary = result.analysis ?? analysisSummary;
    if (!result.ticks.length || result.ticks[0] !== firstTick) {
      applyIndexError({ error: '完整索引改变了首帧时间轴起点。' });
      return;
    }
    ticks = result.ticks;
    durationsTicks = result.durations;
    relUs = ticks.map(t => ticksToUs(t) - ticksToUs(firstTick));
    durationsUs = frameDurationsUs(ticks, durationsTicks);
    const durationUs = Math.max(1, relUs[relUs.length - 1] + durationsUs[durationsUs.length - 1]);
    contextLog().info('media', 'FFmpeg 索引完成', {
      name: file.name, indexSource: result.indexSource, frames: ticks.length,
      firstPtsUs: info.firstPtsUs, durationUs, indexMs: result.indexMs,
      localIndexBuildCalls: result.localIndexBuildCalls ?? 0, seekAnchorCount: result.seekAnchorCount ?? 0,
    });
    contextLog().info('media', '媒体管线追踪', {
      phase: 'index-complete', name: file.name, container: 'ffmpeg', demuxBackend: 'ffmpeg-wasm',
      indexBackend: result.indexSource ?? info.indexSource, indexIdentity: result.indexIdentity ?? init!.indexIdentity,
      indexBuildId: result.indexTrace?.indexBuildId, serverIndexRequests: result.indexTrace?.serverIndexRequests ?? 0,
      firstIndexBatchMs: result.indexTrace?.firstIndexBatchMs, indexCompleteMs: result.indexTrace?.indexCompleteMs,
      recordImportMs: result.indexTrace?.recordImportMs,
      decoderBackend: 'ffmpeg-wasm', firstPtsUs: info.firstPtsUs, durationUs,
      stableCoverageUs: durationUs, seekAnchorCount: result.seekAnchorCount ?? 0,
    });
    updateMediaInfo(source, {
      durationUs, stableCoverageUs: durationUs, indexState: 'complete', indexSource: result.indexSource ?? info.indexSource,
      indexIntegrity: result.indexIntegrity, indexTruncatedAt: result.indexTruncatedAt,
      indexWarning: indexRecoveryWarning(result.indexIntegrity),
      seekAnchorCount: result.seekAnchorCount ?? info.seekAnchorCount,
      seekStrategy: result.seekAnchorCount ? 'demuxer-keyframe' : 'demuxer-timestamp',
    }, 'index');
    if (result.indexIntegrity === 'prefix') contextLog().warn('media', 'FFmpeg 已保留损坏文件的有效前段', {
      name: file.name, indexTruncatedAt: result.indexTruncatedAt, durationUs, frames: ticks.length,
    });
    containerSession?.index.markComplete(durationUs);
    wakeIndex();
  };
  const applyIndexError = (result: { error: string; stage?: OpenStage }) => {
    if (disposed) return;
    containerSession?.index.fail(result.error, false);
    updateMediaInfo(source, { indexState: 'error', indexError: result.error }, 'index');
    wakeIndex();
  };
  const currentIndexState = (): MediaInfo['indexState'] => info.indexState;
  const ensureIndexed = async (ptsUs = Infinity) => {
    if (disposed) throw new Error('媒体已释放。');
    if (containerSession) {
      await containerSession.index.ensure(ptsUs);
      if (disposed) throw new Error('媒体已释放。');
      return;
    }
    if (currentIndexState() === 'complete') return;
    if (currentIndexState() === 'error') {
      if (ptsUs < (info.stableCoverageUs ?? info.durationUs)) return;
      throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
    }
    while (!disposed && currentIndexState() === 'building' && ptsUs >= (info.stableCoverageUs ?? info.durationUs)) await waitForIndexUpdate();
    if (disposed) throw new Error('媒体已释放。');
    if (currentIndexState() === 'error' && ptsUs >= (info.stableCoverageUs ?? info.durationUs)) throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
  };
  let serial = Promise.resolve(), failedGrowth: string | undefined;
  const restoreThreadBudget = async (index: number) => {
    if (info.indexState !== 'complete' || coreVariant !== 'multi-thread' || mode === 'auto-grow' && info.codec === 'vvc') return;
    const growth = threadReservation.grow();
    if (!growth) return;
    const budget = fallbackDecodeThreads(growth.threads, candidates.find(url => fallbackCoreVariant(url) === coreVariant)!, mode, !!deps.glueURL);
    const signature = JSON.stringify(budget);
    if (signature === failedGrowth || decodeThreadsForCodec(budget, info.codec) <= (info.decoderThreads ?? 1)) { growth.rollback(); return; }
    const previousThreads = info.decoderThreads;
    rangeBridge?.setPlaybackReadAhead(false);
    try {
      const result = await activeRpc.call('restore-threads', { ctx: init.ctx, index, threads: budget }, [], 60000);
      if (disposed) throw new Error('媒体已释放。');
      init.ctx = result.ctx;
      updateMediaInfo(source, { decoderThreads: result.decoderThreads, decoderFrameContexts: result.decoderFrameContexts }, 'decoder');
      scoped.info('media', '软件解码线程预算已恢复', { name: file.name, previousThreads, threads: info.decoderThreads });
      return result.frame;
    } catch (error) {
      growth.rollback();
      if (disposed || error instanceof MediaOpenError && error.stage === 'input') throw error;
      failedGrowth = signature;
      scoped.warn('media', '软件解码线程升级失败，保留原解码器', { name: file.name, previousThreads, error: String(error) });
    }
  };
  const extract = (index: number): Promise<WasmDecodedFrame> => {
    const task = serial.then(() => extractLocked(index));
    serial = task.then(() => {}, () => {});
    return task;
  };
  const extractLocked = async (index: number): Promise<WasmDecodedFrame> => {
    verifiedFrame.clear();
    if (disposed) throw new Error('媒体已释放。');
    if (!Number.isInteger(index) || index < 0 || index >= ticks.length) throw new Error('帧索引无效。');
    const started = performance.now(), randomAccess = index !== previousIndex + 1;
    rangeBridge?.setPlaybackReadAhead(!randomAccess && index > 0);
    let output: WasmFrameOutput & { seek?: { decodedFrames: number; restarts: number } };
    const restored = await restoreThreadBudget(index);
    if (restored) output = restored;
    else if (index === 0 && firstFrame && (firstFrame.picture || info.indexState !== 'complete' || init.codec !== 'h264')) {
      // The primed frame may first be consumed as a native-decoder witness,
      // before the player asks for its initial image. Keep the cache replayable
      // and give each caller a private buffer because returned buffers can be
      // recycled into the worker.
      output = { ...firstFrame, pixels: firstFrame.pixels.slice(0), seek: { decodedFrames: 0, restarts: 0 } };
    } else {
      const payload: FfmpegCommands['extract']['request'] = { ctx: init.ctx, index };
      const transfer: Transferable[] = [];
      if (spare) { payload.recycle = spare; transfer.push(spare); spare = null; }
      try { output = await rpc.call('extract', payload, transfer); }
      catch (error) {
        scoped.warn('media', 'WASM 帧定位失败', { index, targetPtsUs: relUs[index], indexState: info.indexState, indexKind: info.indexKind, seekStrategy: info.seekStrategy, seekAnchorCount: info.seekAnchorCount, elapsedMs: Math.round(performance.now() - started), error: String(error) });
        throw error;
      }
    }
    previousIndex = index;
    if (randomAccess) scoped.info('media', 'WASM 帧定位完成', { index, targetPtsUs: relUs[index], elapsedMs: Math.round(performance.now() - started), seekStrategy: info.seekStrategy, ...output.seek });
    if (disposed) throw new Error('媒体已释放。');
    const pixels = new Uint8ClampedArray(output.pixels);
    validateDescription(output.description,pixels.byteLength);
    let closed = false;
    const decoded: WasmDecodedFrame = {
      kind: output.description.yuv ? 'yuv' : 'rgba8',
      description: output.description,
      width: output.description.width,
      height: output.description.height,
      byteSize: pixels.byteLength,
      pixels,
      ptsUs: ticksToUs(output.pts) - ticksToUs(firstTick),
      sourcePtsUs: ticksToUs(output.pts),
      ...(output.picture ? {sourcePicture: {sourceVersion: pictureVersion(),
        ...output.picture, picture: 0 as const, layer: 0 as const, field: 'frame' as const}} : {}),
      durationUs: ticksToUs(output.duration) || durationsUs[index] || initialDurationUs,
      close() { if (!closed) { closed = true; if (!disposed) spare = pixels.buffer as ArrayBuffer; } },
    };
    if (referencePresentation && (decoded.kind !== 'yuv' || !resolveYuvColor(decoded.description).supported)) {
      const hdr = isHdrTransfer(decoded.description.color.transfer) || isHdrTransfer(info.color?.transfer);
      decoded.close();
      throw new MediaOpenError('decode', hdr ? '此 HDR 视频未提供标签明确的高位深 BT.2100 原始平面。请在“色彩与解码”中切换为“浏览器色彩”后重试。'
        : '自有色彩无法处理此视频的像素格式或颜色信息。请在“色彩与解码”中切换为“浏览器色彩”后重试。', hdr ? 'reference-hdr-unsupported' : 'reference-format-unsupported');
    }
    return sharePixelFrame(decoded);
  };

  // Each iterator owns only its ordinal. Index updates/disposal use the
  // existing source waiters; returned frame buffers remain caller-owned.
  async function* streamFromIndex(idx: number) {
    while (!disposed) {
      while (!disposed && idx >= ticks.length && info.indexState === 'building') await waitForIndexUpdate();
      if (disposed) throw new Error('媒体已释放。');
      if (idx >= ticks.length) {
        if (info.indexState === 'error') throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
        break;
      }
      yield await extract(idx++);
    }
  }

  source = {
    info, ensureIndexed, wasmThreadMode: mode,
    get inputWaitMs() { return rangeBridge?.inputWaitMs; },
    ...(mode === 'auto-grow' && info.codec === 'vvc' ? {
      async tuneVvc(axis?: VvcTuningAxis) {
        if (disposed) return null;
        const result = await activeRpc.call('tune-vvc', { ctx: init!.ctx, axis }, [], 60000);
        if (result && !disposed) updateMediaInfo(source, { decoderThreads: result.threads, decoderFrameContexts: result.contexts }, 'decoder');
        return result;
      },
    } : {}),
    bitstreamIndexIdentity: init.indexIdentity,
    async getBitstreamFfmpegIndex() {
      await ensureIndexed();
      return activeRpc.call('analysis-ffmpeg-index', {ctx: init!.ctx, size: file.size});
    },
    async getBitstreamIndex() {
      if (disposed || info.indexState === 'error') throw new Error(info.indexError ?? '索引不可用。');
      return { packets: analysisSummary?.confirmedPackets ?? (info.indexState === 'complete' ? null : 0), complete: info.indexState === 'complete' };
    },
    getAnalysisCapability: () => ({ hasSize: true, hasDts: analysisSummary?.hasDts ?? false, keySource: 'container',
      pictureType: 'key-only', qp: 'unsupported', indexState: info.indexState ?? 'complete',
      ...(info.indexError ? { indexError: info.indexError } : {}),
      ...(info.indexWarning ? { note: info.indexWarning } : {}),
    }),
    async queryAnalysis(query: AnalysisQuery & { requestId: number }) {
      if (disposed) throw new Error('媒体已释放。');
      if (info.indexState === 'error') throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
      const { signal, ...request } = query;
      if (signal?.aborted) throw signal.reason;
      const promise = activeRpc.call('analysis', { ...request, ctx: init!.ctx,
        mediaId: info.id, firstPtsUs: info.firstPtsUs, durationUs: info.durationUs,
        coverageUs: info.indexState === 'complete' && info.indexIntegrity !== 'prefix' ? { start: 0, end: info.durationUs } : null,
      });
      const result = await (signal ? abortableWait(promise, signal) : promise);
      return { ...result, requestId: query.requestId, ...(info.indexWarning ? { capability: { ...result.capability, note: info.indexWarning } } : {}) };
    },
    async locateAnalysisSample(sampleId: string) {
      return activeRpc.call('analysis-locate', { ctx: init!.ctx, mediaId: info.id, firstPtsUs: info.firstPtsUs, sampleId });
    },
    async rankAnalysisTime(tUs: number, axis: AnalysisAxis) {
      const rank = await activeRpc.call('analysis-rank', { ctx: init!.ctx, firstPtsUs: info.firstPtsUs, axis, tUs });
      return { ...rank, complete: info.indexState === 'complete' };
    },
    async analysisSampleAtNumber(number: number, axis: AnalysisAxis) {
      const ptsUs = await activeRpc.call('analysis-number', { ctx: init!.ctx, firstPtsUs: info.firstPtsUs, axis, number });
      return { ptsUs, complete: info.indexState === 'complete' };
    },
    async reconfigureColorMode(mode, _decode, signal) {
      if (disposed) throw new Error('媒体已释放。');
      loadAborted(signal);
      verifiedFrame.clear();
      const previous = referencePresentation;
      referencePresentation = mode === 'reference';
      if (!referencePresentation) return;
      let frame: DecodedFrame | undefined;
      try {
        frame = await source!.frameAt(0);
        loadAborted(signal);
        if (disposed) throw new Error('媒体已释放。');
        verifiedFrame.offer(frame);
        frame = undefined;
      }
      catch (error) { referencePresentation = previous; throw error; }
      finally { frame?.close(); }
    },
    async admitReference() { await source!.reconfigureColorMode?.('reference', { decoder: 'software', depth: 1 }, deps.signal); return source!; },
    async frameAt(ptsUs) {
      await ensureIndexed(ptsUs);
      return verifiedFrame.take(ptsUs) ?? extract(floorIndex(relUs, ptsUs));
    },
    async framesAfter(ptsUs, count) {
      if (count <= 0) return [];
      await ensureIndexed(ptsUs);
      while (!disposed && info.indexState === 'building' && nextIndex(relUs, ptsUs) < 0) await waitForIndexUpdate();
      if (disposed) throw new Error('媒体已释放。');
      if (info.indexState === 'error' && nextIndex(relUs, ptsUs) < 0) throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
      const start = nextIndex(relUs, ptsUs);
      if (start < 0) return [];
      const frames: WasmDecodedFrame[] = [];
      try {
        for (let i = start; i < Math.min(start + count, ticks.length); i++) frames.push(await extract(i));
        return frames;
      } catch (error) { for (const frame of frames) frame.close(); throw error; }
    },
    async *framesFrom(ptsUs) {
      await ensureIndexed(ptsUs);
      yield* streamFromIndex(floorIndex(relUs, ptsUs));
    },
    async *framesFollowing(ptsUs) {
      await ensureIndexed(ptsUs);
      while (!disposed && info.indexState === 'building' && nextIndex(relUs, ptsUs) < 0) await waitForIndexUpdate();
      if (disposed) throw new Error('媒体已释放。');
      const start = nextIndex(relUs, ptsUs);
      if (start < 0) {
        if (info.indexState === 'error') throw new Error(info.indexError ?? 'FFmpeg 索引失败。');
        return;
      }
      yield* streamFromIndex(start);
    },
    dispose() {
      if (disposed) return;
      verifiedFrame.clear();
      disposed = true;
      stopMetadata(); stopAudio(); source.onCachedAudio = undefined;
      wakeIndex();
      firstFrame = undefined;
      spare = null;
      containerSession?.dispose();
      threadReservation.release();
      activeRpc.setIndexHandlers(undefined);
      activeRpc.setIndexProgressHandler(undefined);
      activeRpc.terminate(undefined, false);
    },
  };
  const stopMetadata = attachCachedTrackMetadata(source, peekAudio);
  stopAudio = attachCachedContainerAudio(source, peekAudio, enabled => {
    rangeBridge?.setAudioObservation(enabled);
    if (!('url' in file)) activeRpc.setCachedAudioObservation(init!.ctx, enabled);
  }, audioWindows);
  activeRpc.setIndexHandlers({ batch: applyIndexBatch, complete: applyIndexComplete, error: applyIndexError });
  activeRpc.setIndexProgressHandler(progress => {
    if (!disposed) updateMediaInfo(source, { indexProgress: progress }, 'index');
  });
  if (init.indexPending && init.indexIdentity) {
    const sink: FfmpegIndexRecordSink = {
      manifest: (manifest, trace) => activeRpc.sendIndexManifest(init!.ctx, manifest, trace),
      batch: (batch, trace) => activeRpc.sendIndexBatch(init!.ctx, batch, trace),
      complete: (manifest, frames, trace) => activeRpc.sendIndexComplete(init!.ctx, manifest, frames, trace),
      legacy: (index, trace) => activeRpc.sendLegacyIndex(init!.ctx, index, trace),
      progress: progress => { if (!disposed) updateMediaInfo(source, { indexProgress: progress }, 'index'); },
      error: message => activeRpc.reportIndexError(message),
    };
    containerSession = new FfmpegContainerSession(new FfmpegMediaIndexSession({
      url: indexUrl,
      identity: init.indexIdentity,
      firstPtsUs: info.firstPtsUs,
      durationUs: initialStableCoverageUs,
      sink,
    }));
  }
  return source;
}
