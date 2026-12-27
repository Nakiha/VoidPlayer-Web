import type { JsPacketFormat } from '../../../shared/media/containers/matroska-packet-index.ts';
import { sharePixelFrame } from './pixel-frame.ts';
import { JS_PACKET_IDENTITIES, FLV_MEDIA_INDEX_IDENTITY } from '../../../shared/media/indexing/media-index-identity.ts';
import { decodeThreadsForCodec, lightPlaybackThreads, wasmThreadMode } from '../policy/wasm-threads.ts';
import { referenceVersion } from '../../../shared/media/io/media-reference.ts';
import { attachCachedTrackMetadata } from '../indexing/cached-track-metadata-client.ts';
import { WorkerRpc } from '../workers/worker-rpc.ts';
import { attachCachedContainerAudio } from '../audio/cached-audio-client.ts';
import type { PacketCommands, PacketInitResult } from '../workers/worker-protocol.ts';
import { withFrameAccess } from '../source-view.ts';
import { prepareYuvFrame, createYuvBufferPool } from './yuv-frame.ts';
import { createVerifiedFrameHandoff } from './verified-frame-handoff.ts';
import { updateMediaInfo } from '../state.ts';
import { validateDescription } from '../../../shared/media/frame-description.ts';
import { abortableWait, loadAborted, onLoadAbort } from '../../../shared/media/io/media-abort.ts';
import { randomUUID } from '../../../shared/utils/uuid.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import { VideoSample } from 'mediabunny';
import { floorIndex, fallbackCoreCandidates, fallbackCoreVariant, fallbackDecodeThreads, reserveFallbackThreads } from './fallback-runtime.ts';
import type { FallbackDeps } from './fallback-runtime.ts';
import type { MediaMeta, MediaSource, DecodedFrame, VvcTuningAxis } from '../contract.ts';
import type { PacketInput } from '../../../shared/media/containers/flv-demux.ts';
import type { PreparedFlv } from './flv-engine.ts';
import type { PacketFrame } from './flv-decoder.ts';
import { contextLog } from '../../logging/log.ts';
import type { ColorMode, ReferenceDecode } from '../../../shared/color/decode-policy-types.ts';
import { isHdrTransfer } from '../../../shared/color/hdr-policy.ts';
import { resolveYuvColor } from '../../../shared/color/yuv-color.ts';
import type { MediaInfo } from '../../../shared/media/types.ts';
import type { AnalysisAxis, AnalysisCapability, AnalysisQuery, AnalysisRank, AnalysisResult, AnalysisSample } from '../../../shared/analysis/metadata/types.ts';


export async function openPacketMedia(container: 'flv' | 'mp4' | JsPacketFormat, input: PacketInput, meta: MediaMeta, deps: FallbackDeps & { forceWasm?: boolean; sourceVersion?: string; preparedTs?: {rpc:WorkerRpc<PacketCommands>; session:string; hasDts:boolean} } = {}): Promise<MediaSource> {
  loadAborted(deps.signal);
  const jsPackets = container !== 'flv' && container !== 'mp4';
  if (jsPackets && !deps.sourceVersion) throw new MediaOpenError('input', 'JS packet source namespace is required');
  const mode = wasmThreadMode();
  let reservation = reserveFallbackThreads(mode);
  let reservationHeld = true, lightweight = false, pendingLightLimit = false;
  const holdReservation = () => {
    if (reservationHeld) return;
    reservation = reserveFallbackThreads(mode);
    if (lightweight) reservation.limitToLightSource();
    reservationHeld = true;
  };
  const releaseReservation = () => { if (reservationHeld) { reservation.release(); reservationHeld = false; } };
  let rpc: WorkerRpc<PacketCommands> | undefined;
  try {
    const libraryPlayback = 'url' in input && !!input.library;
    const candidates = fallbackCoreCandidates(deps, deps.glueURL ?? document.baseURI, mode);
    const single = candidates.at(-1)!;
    const threadsFor = (url: string) => fallbackDecodeThreads(pendingLightLimit ? lightPlaybackThreads(reservation.threads) : reservation.threads, url, lightweight ? 'auto' : mode, !!deps.glueURL);
    const startupThreads = (url: string) => {
      const threads = threadsFor(url);
      return typeof threads === 'object' && (mode === 'auto' || mode === 'auto-grow') ? { ...threads, selectForSource: true } : threads;
    };
    if(deps.preparedTs)rpc=deps.preparedTs.rpc;
    type Init = PacketInitResult;
    let init: Init | null | undefined, selected = single, failure: unknown;
    let prepared: PreparedFlv | undefined;
    let tryPreferredSoftware = false;
    const createRpc = async () => {
      const worker = deps.workerFactory ? deps.workerFactory() : new Worker(new URL('./packet-worker.ts', import.meta.url), { type: 'module' });
      return new WorkerRpc<PacketCommands>(worker, undefined, deps.onProgress);
    };
    // Read the startup packet outside every decoder deadline. Only actual index
    // progress renews the idle deadline; stalled IO and cancellation still stop.
    if (container === 'flv') {
      rpc = await createRpc();
      const currentRpc = rpc;
      const detachAbort = onLoadAbort(deps.signal, () => currentRpc.terminate(deps.signal!.reason));
      try {
        deps.onProgress?.('inspect');
        prepared = await rpc.call('prepare', { input }, [], libraryPlayback ? 120000 : 60000, true);
        if (!deps.forceWasm) {
          init = await rpc.call('native', { threads: startupThreads(candidates[0]) }, [], 60000);
          // Native-only FLV opens have not tried a WASM candidate yet.
          tryPreferredSoftware = !!init && (init.lightweight || init.pendingLightLayout ||
            (mode === 'manual' && init.codec === 'vvc'));
        }
      } finally { detachAbort(); }
    }
    for (const glueURL of candidates) {
      if (init) break;
      loadAborted(deps.signal);
      const restore = rpc ? undefined : prepared;
      rpc ??= await createRpc();
      const currentRpc = rpc;
      const detachAbort = onLoadAbort(deps.signal, () => currentRpc.terminate(deps.signal!.reason));
      try {
        if (container !== 'flv') deps.onProgress?.('inspect');
        init = await rpc.call('init', { input, glueURL, wasmBinary: deps.wasmBinary,
          forceWasm: container === 'flv' || !!deps.forceWasm, threads: startupThreads(glueURL),
          ...(jsPackets?{container,persistent:true,sourceVersion:deps.sourceVersion!,preparedTsSession:rpc===deps.preparedTs?.rpc?deps.preparedTs?.session:undefined}:{container,prepared:restore}) }, [],
          container === 'flv' && fallbackCoreVariant(glueURL) === 'multi-thread' ? 10000 : libraryPlayback ? 120000 : 60000, libraryPlayback || jsPackets,
          // Only FLV has already completed its separate IO/prepare phase.
          container === 'flv' ? 'decode' : undefined);
        selected = glueURL;
      } catch (error) {
        rpc.terminate(); rpc = undefined; failure = error;
        loadAborted(deps.signal);
        if (!(error instanceof MediaOpenError) || error.stage !== 'decode') throw error;
        if (glueURL === single) break;
        contextLog().warn('media', '压缩包解码器初始化失败，尝试下一个 core', {
          coreVariant: fallbackCoreVariant(glueURL),
          indexReused: !!prepared, error: error instanceof Error ? error.message : String(error),
        });
      } finally { detachAbort(); }
    }
    if (!init || !rpc) throw failure;
    const startup = prepared;
    prepared = undefined;
    const activeRpc = rpc;
    lightweight = init.lightweight === true;
    if (lightweight) reservation.limitToLightSource();
    if (init.decoder === 'webcodecs' && !deps.rawNative) releaseReservation();
    let { times, durations, trackMetadata, lightweight: _lightweight, pendingLightLayout: _pendingLightLayout, ...details } = init;
    const info: MediaInfo = { id: jsPackets?deps.sourceVersion!:randomUUID(), name: meta.name, size: meta.size, lastModified: meta.lastModified,
      indexState: 'complete', indexKind: (container==='ts'||container==='matroska')?'packet-locators':'packet-offsets', seekStrategy: 'packet-anchor',
      ...details, ...(init.decoder === 'ffmpeg-wasm' ? { coreVariant: fallbackCoreVariant(selected) } : {}) };
    let presentationMode: ColorMode = deps.rawNative ? 'reference' : deps.nativeColorMode ?? 'browser';
    let nativeWitnessReadback = false;
    let verifiedNativeYuv: MediaSource | undefined;
    const deactivateVerifiedNativeYuv = () => {
      const adapter = verifiedNativeYuv;
      verifiedNativeYuv = undefined;
      adapter?.dispose();
    };
    const selectedThreads = threadsFor(selected);
    contextLog().info('media', `${container.toUpperCase()} 已载入`, { name: meta.name, codec: init.codec, decoder: init.decoder, packets: times.length, io: 'file' in input ? 'blob-chunks' : 'http-range',timelineSource:init.timelineSource,indexWarning:init.indexWarning,hardwareAcceleration:init.hardwareAcceleration, coreVariant: info.coreVariant, requestedThreads: init.decoder === 'ffmpeg-wasm' ? decodeThreadsForCodec(selectedThreads, init.codec) : undefined,
      requestedFrameContexts: init.decoder === 'ffmpeg-wasm' && init.codec === 'vvc'
        ? typeof selectedThreads === 'object' ? selectedThreads.vvcFrameContexts : 1 : undefined,
      startupPacketOffset: startup?.index.packets[0]?.offset, startupNextOffset: startup?.nextOffset, startupIndexComplete: startup?.complete });
    const yuvPool=createYuvBufferPool();
    if (container === 'flv') info.opportunisticAudio = 'flv-aac';
    let disposed = false, spare: ArrayBuffer | undefined;
    const pictureVersion = () => info.source ? `${info.source.id}@${referenceVersion(info.source.url)}` : info.id;
    const verifiedFrame = createVerifiedFrameHandoff(pictureVersion);
    let serial = Promise.resolve();
    let indexing: Promise<void> | undefined;
    const indexWaiters = new Set<() => void>();
    const wakeIndex = () => { for (const resolve of indexWaiters) resolve(); indexWaiters.clear(); };
    activeRpc.onIndexWaiting = indexWaiting => { if (!disposed) updateMediaInfo(source, { indexWaiting }, 'index'); };
    activeRpc.onIndexProgress = ({ durationUs, ...indexProgress }) => {
      if (disposed) return;
      updateMediaInfo(source, { durationUs, indexProgress }, 'index');
      wakeIndex();
    };
    const completeIndex = () => {
      if (indexing) return indexing;
      if (info.indexState === 'complete') return Promise.resolve();
      if (info.indexState === 'error') return Promise.reject(new Error(info.indexError));
      indexing = activeRpc.call('complete-index', {}, [], 60000, true).then(result => {
        if (disposed) return;
        contextLog().info('media', '后台索引完成', { name: meta.name, originPtsUs: result.firstPtsUs,
          earliestRelativePtsUs: result.times[0], packets: result.times.length,
          durationBeforeUs: info.durationUs, durationUs: result.durationUs, indexSource: result.indexSource,
          indexIntegrity:result.indexIntegrity,indexTruncatedAt:result.indexTruncatedAt });
        times = result.times; durations = result.durations;
        if (result.lightweight && !lightweight) {
          lightweight = true;
          // A native-to-software switch may already be opening at the old budget.
          // Keep those threads reserved until its actual decoder can be reconciled.
          pendingLightLimit = reservationHeld;
        }
        updateMediaInfo(source,{firstPtsUs:result.firstPtsUs,durationUs:result.durationUs,indexState:'complete',indexSource:result.indexSource,indexWarning:result.indexWarning,indexIntegrity:result.indexIntegrity,indexTruncatedAt:result.indexTruncatedAt,...('seekAnchorCount' in result?{seekAnchorCount:result.seekAnchorCount,jsIndexPacketsScanned:result.jsIndexPacketsScanned}:{})},'index');
        wakeIndex();
      }, error => {
        if (!disposed) {
          updateMediaInfo(source,{indexState:'error',indexError:error instanceof Error?error.message:String(error)},'index');
          wakeIndex();
          contextLog().warn('media', '后台索引失败', { error: info.indexError });
        }
        throw error;
      });
      // Observed background failures remain visible in metadata and reject
      // subsequent requests beyond the already displayed startup frame.
      void indexing.catch(() => {});
      return indexing;
    };
    let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
    const canUseIndexedPrefix = container === 'ts' || container === 'annexb';
    const ensureIndexed = async (ptsUs = Infinity) => {
      if (disposed) throw new Error('媒体已释放。');
      if (info.indexState === 'error' && (!canUseIndexedPrefix || ptsUs >= info.durationUs)) throw new Error(info.indexError);
      if (info.indexState !== 'building' || (ptsUs === 0 && !indexing)) return;
      void completeIndex().catch(() => {});
      while (!disposed && info.indexState === 'building' && ptsUs >= info.durationUs) await new Promise<void>(resolve => indexWaiters.add(resolve));
      if (disposed) throw new Error('媒体已释放。');
      if ((info.indexState as string) === 'error' && (!canUseIndexedPrefix || ptsUs >= info.durationUs)) throw new Error(info.indexError);
    };
    const toDecodedFrame = async (frame: PacketFrame): Promise<DecodedFrame> => {
      const position = floorIndex(times, frame.pts - info.firstPtsUs);
      if (disposed) { frame.frame?.close(); throw new Error('媒体已释放。'); }
      const sample = frame.frame ? new VideoSample(frame.frame, { rotation: frame.rotation ?? 0 }) : undefined;
      const pixels = frame.pixels ? new Uint8ClampedArray(frame.pixels) : undefined;
      try { validateDescription(frame.description, pixels?.byteLength); } catch (error) { sample?.close(); throw error; }
      let closed = false;
      // Preserve encoded metadata separately from the browser's actual resource
      // tags. A platform may return an SDR-tagged resource for an HDR source.
      const description = info.color && !frame.description.sourceColor
        ? { ...frame.description, sourceColor: { ...info.color }, sourceColorOrigin: 'container' as const } : frame.description;
      const rawFrame = sharePixelFrame({ description, rotation: frame.rotation, kind: sample ? 'video-sample' : frame.description.yuv ? 'yuv' : 'rgba8',
        ...(frame.packetPicture ? { sourcePicture: { ...frame.packetPicture, sourceVersion: pictureVersion(), picture: 0 as const, layer: 0 as const, field: 'frame' as const } } : {}),
        width: frame.width, height: frame.height, ptsUs: frame.pts - info.firstPtsUs, sourcePtsUs: frame.pts,
        durationUs: frame.durationUs ?? durations[position], byteSize: frame.description.byteLength, sample, pixels,
        close() { if (closed) return; closed = true; sample?.close(); if (!disposed && pixels) spare = pixels.buffer as ArrayBuffer; },
      } satisfies DecodedFrame);
      const rawForWitness = nativeWitnessReadback || verifiedNativeYuv !== undefined;
      const decoded = rawForWitness || presentationMode === 'browser' ? rawFrame : await prepareYuvFrame(rawFrame, yuvPool, deps.preserveNativeSample, presentationMode);
      if (disposed) { decoded.close(); throw new Error('媒体已释放。'); }
      if (!rawForWitness && presentationMode === 'reference' && (decoded.kind !== 'yuv' || !resolveYuvColor(decoded.description).supported)) {
        const hdr = isHdrTransfer(decoded.description.color.transfer) || isHdrTransfer(info.color?.transfer);
        decoded.close();
        throw new MediaOpenError('decode', hdr ? '此 HDR 视频未提供可核对的高位深 BT.2100 平面。请在“色彩与解码”中切换为“浏览器色彩”后重试。'
          : '自有色彩无法处理此视频的像素格式或颜色信息。请在“色彩与解码”中切换为“浏览器色彩”后重试。', hdr ? 'reference-hdr-unsupported' : 'reference-format-unsupported');
      }
      return decoded;
    };
    let inputWaitMs = 0;
    const extract = (pts:number,next=false):Promise<DecodedFrame|null> => {
      verifiedFrame.clear();
      const task = serial.then(async () => {
        if (disposed) throw new Error('媒体已释放。');
        await restoreThreadBudget(pts);
        if (disposed) throw new Error('媒体已释放。');
        const recycle = spare; spare = undefined;
        const frame = await activeRpc.call(next?'next':'at', {pts:pts+info.firstPtsUs,recycle}, recycle ? [recycle] : [], 60000, true);
        if(!frame)return null;
        inputWaitMs += frame.inputWaitMs ?? 0;
        if (info.indexState === 'building' && !indexing && backgroundTimer === undefined) backgroundTimer = setTimeout(() => { if (!disposed) void completeIndex().catch(() => {}); }, 0);
        return toDecodedFrame(frame);
      });
      serial = task.then(() => {}, () => {});
      return task;
    };
    let failedGrowth: string | undefined;
    const restoreThreadBudget = async (pts: number) => {
      if (!reservationHeld || info.decoder !== 'ffmpeg-wasm' || info.coreVariant !== 'multi-thread'
        || mode === 'auto-grow' && !lightweight && info.codec === 'vvc') return;
      const limiting = pendingLightLimit;
      const growth = limiting ? undefined : reservation.grow();
      if (!limiting && !growth) return;
      const budget = threadsFor(selected), threads = decodeThreadsForCodec(budget, info.codec);
      const signature = JSON.stringify(budget);
      if (signature === failedGrowth || (!limiting && threads <= (info.decoderThreads ?? 1))) { growth?.rollback(); return; }
      if (limiting && threads === info.decoderThreads && !(mode === 'auto-grow' && info.codec === 'vvc')) {
        reservation.limitToLightSource();
        pendingLightLimit = false;
        return;
      }
      const previousThreads = info.decoderThreads;
      try {
        // Serialized with frame extraction. The Worker primes a candidate over
        // the existing index before replacing its decoder; failed growth keeps
        // the original source and cursor usable.
        const result = await activeRpc.call('switch-software', { glueURL: selected, wasmBinary: deps.wasmBinary,
          threads: budget, replace: true, pts: pts + info.firstPtsUs }, [], 60000);
        if (disposed) return;
        if (limiting) {
          reservation.limitToLightSource();
          pendingLightLimit = false;
        }
        updateMediaInfo(source, { decoderThreads: result.decoderThreads, decoderFrameContexts: result.decoderFrameContexts }, 'decoder');
        contextLog().info('media', '软件解码线程预算已更新', { name: meta.name, previousThreads, threads: info.decoderThreads });
      } catch (error) {
        growth?.rollback();
        if (disposed || error instanceof MediaOpenError && error.stage === 'input') throw error;
        failedGrowth = signature;
        contextLog().warn('media', '软件解码线程调整失败，保留原解码器', { name: meta.name, previousThreads,
          error: error instanceof Error ? error.message : String(error) });
      }
    };
    const switchToSoftware = async () => {
      holdReservation();
      const open = (glueURL: string) => activeRpc.call('switch-software', { glueURL, wasmBinary: deps.wasmBinary, threads: threadsFor(glueURL) }, [], 60000);
      if (tryPreferredSoftware && candidates[0] !== selected) {
        try {
          const result = await open(candidates[0]);
          selected = candidates[0];
          tryPreferredSoftware = false;
          return result;
        } catch (error) {
          if (!(error instanceof MediaOpenError) || error.stage !== 'decode') throw error;
          tryPreferredSoftware = false;
        }
      }
      return open(selected);
    };
    const setDecoder = async (kind: 'software' | 'native') => {
      const result = kind === 'software'
        ? await switchToSoftware()
        : await activeRpc.call('switch-native', {}, [], 60000);
      Object.assign(info, { decoderThreads: undefined, decoderFrameContexts: undefined }, result,
        { ...(kind === 'software' ? { coreVariant: fallbackCoreVariant(selected) } : {}) });
      if (kind === 'native') delete info.coreVariant;
      return result;
    };
    const preferNative = async () => {
      try { await setDecoder('native'); }
      catch (error) {
        if (!(error instanceof MediaOpenError) || error.stage !== 'decode') throw error;
        // The worker has kept the prior software decoder and shared index.
      }
    };
    const reconfigureColorMode = async (mode: ColorMode, decode: ReferenceDecode, signal?: AbortSignal) => {
      if (disposed) throw new Error('媒体已释放。');
      loadAborted(signal);
      verifiedFrame.clear();
      const previousMode = presentationMode;
      const validateFirst = async () => {
        const frame = await selectedSource.frameAt(0);
        try {
          loadAborted(signal);
          if (disposed) throw new Error('媒体已释放。');
          if (info.decoder === 'ffmpeg-wasm') { verifiedFrame.offer(frame); return; }
        } catch (error) { frame.close(); throw error; }
        frame.close();
      };
      if (mode === 'reference') {
        deactivateVerifiedNativeYuv();
        holdReservation();
        if (decode.decoder === 'software' && info.decoder === 'webcodecs') await setDecoder('software');
        if (decode.decoder === 'hardware' && info.decoder === 'ffmpeg-wasm') {
          await preferNative();
        }
        if (decode.decoder === 'hardware' && info.decoder === 'webcodecs') {
          let witness: DecodedFrame | undefined, candidate: MediaSource | undefined, probe: DecodedFrame | undefined;
          try {
            // This temporary decoder produces one frame. Use the single-core
            // candidate without changing the selected playback fallback.
            // An explicit custom glue URL remains the sole candidate.
            const raw = await activeRpc.call('reference-witness', {
              glueURL: single, wasmBinary: deps.wasmBinary, threads: threadsFor(single),
            }, [], 60000);
            witness = await toDecodedFrame(raw);
            const { nativeYuvSource, verifyNativeWitness } = await import('./native-yuv-source.ts');
            presentationMode = 'reference';
            // The candidate must read back the decoder's native VideoFrame in
            // the dedicated raw-plane worker. Converting it here would bypass
            // native-witness validation and make readback faults invisible.
            nativeWitnessReadback = true;
            candidate = nativeYuvSource(source, decode.depth, witness.description.yuv?.chromaLocation ?? null, false);
            probe = await candidate.frameAt(0);
            loadAborted(signal);
            if (disposed) throw new Error('媒体已释放。');
            verifyNativeWitness(probe, witness);
            verifiedFrame.offer(probe);
            probe = undefined;
            verifiedNativeYuv = candidate;
            candidate = undefined;
          } catch (error) {
            probe?.close(); probe = undefined;
            candidate?.dispose(); candidate = undefined;
            if (signal?.aborted || !(error instanceof MediaOpenError) || error.stage !== 'decode') {
              presentationMode = previousMode;
              loadAborted(signal);
              throw error;
            }
            contextLog().warn('media', '硬件首帧核验失败，复用共享容器索引并切换软件解码器', {
              error: error instanceof Error ? error.message : String(error),
            });
            await setDecoder('software');
          } finally {
            nativeWitnessReadback = false;
            probe?.close(); candidate?.dispose(); witness?.close();
          }
        }
        presentationMode = 'reference';
        try { if (!verifiedNativeYuv) await validateFirst(); }
        catch (error) { presentationMode = previousMode; throw error; }
        if (info.decoder === 'webcodecs') releaseReservation();
      } else {
        deactivateVerifiedNativeYuv();
        if (info.decoder === 'ffmpeg-wasm') {
          await preferNative();
        }
        presentationMode = 'browser';
        try { await validateFirst(); }
        catch (error) { presentationMode = previousMode; throw error; }
        if (info.decoder === 'webcodecs') releaseReservation();
      }
    };
    let stopAudio = () => {};
    const source: MediaSource = {
      wasmThreadMode: mode,
      get inputWaitMs() { return inputWaitMs; },
      ...(mode === 'auto-grow' && !lightweight && info.codec === 'vvc' ? {
        async tuneVvc(axis?: VvcTuningAxis) {
          if (disposed || lightweight || info.decoder !== 'ffmpeg-wasm') return null;
          const result = await activeRpc.call('tune-vvc', { axis }, [], 60000);
          if (result && !disposed && info.decoder === 'ffmpeg-wasm') {
            updateMediaInfo(source, { decoderThreads: result.threads, decoderFrameContexts: result.contexts }, 'decoder');
          }
          return result;
        },
      } : {}),
      info, ensureIndexed,
      ...(jsPackets ? { bitstreamIndexIdentity: JS_PACKET_IDENTITIES[container] } : {}),
      ...(container === 'flv' ? {
        setCachedAudioEnabled(enabled: boolean) { if (!disposed) activeRpc.setCachedAudioObservation(0, enabled); },
        requestCachedAudio(ptsUs: number, generation: number) { if (!disposed) activeRpc.requestCachedAudio(ptsUs + info.firstPtsUs, generation); },
      } : {}),
      reconfigureColorMode,
      async admitReference(depth) {
        await reconfigureColorMode('reference', { decoder: info.decoder === 'webcodecs' ? 'hardware' : 'software', depth: depth as ReferenceDecode['depth'] }, deps.signal);
        return selectedSource;
      },
      ...(container === 'flv' ? {
        bitstreamIndexIdentity: FLV_MEDIA_INDEX_IDENTITY,
        async getBitstreamFlvIndex() {
          await completeIndex();
          if (disposed) throw new Error('媒体已释放。');
          return activeRpc.call('analysis-flv-index', {});
        },
      } : {}),
      async getBitstreamIndex() {
        if (disposed) throw new Error('媒体已释放。');
        if (info.indexState === 'error') throw new Error(info.indexError);
        if (info.indexState === 'building') void completeIndex().catch(() => {});
        return activeRpc.call('analysis-index', {});
      },
      getAnalysisCapability(): AnalysisCapability {
        return {
          hasSize: true, hasDts: jsPackets?!!deps.preparedTs?.hasDts:true, keySource: jsPackets?'verified':'container',
          ...(container === 'annexb' ? { dtsSource:'annex-b-derived' as const } : {}),
          pictureType: 'key-only', qp: 'unsupported',
          indexState: info.indexState ?? 'complete',
          ...(info.indexError ? { indexError: info.indexError } : {}),
          ...(info.indexState === 'building' ? { note: '后台索引构建中，数值为暂定。' } : {}),
          ...(info.indexIntegrity&&info.indexIntegrity!=='complete'?{note:info.indexWarning}:{}),
        };
      },
      async queryAnalysis(query: AnalysisQuery & { requestId: number }): Promise<AnalysisResult> {
        if (disposed) throw new Error('媒体已释放。');
        if (query.signal?.aborted) throw query.signal.reason;
        const complete = (info.indexState ?? 'complete') === 'complete';
        const call = activeRpc.call('analysis', {
          mediaId: info.id, axis: query.axis, startUs: query.startUs, endUs: query.endUs,
          pixelWidth: query.pixelWidth, bitrateWindowUs: query.bitrateWindowUs,
          maxSamples: query.maxSamples ?? 5000,
          ...(query.bucketsOnly ? { bucketsOnly: true } : {}),
          ...(query.bucketOriginUs !== undefined ? { bucketOriginUs: query.bucketOriginUs } : {}),
          ...(query.curveStartUs !== undefined ? { curveStartUs: query.curveStartUs } : {}),
          ...(query.curveEndUs !== undefined ? { curveEndUs: query.curveEndUs } : {}),
          ...(query.curvePixelWidth !== undefined ? { curvePixelWidth: query.curvePixelWidth } : {}),
          firstPtsUs: info.firstPtsUs, durationUs: info.durationUs,
          coverageUs: complete && (!info.indexIntegrity||info.indexIntegrity==='complete') ? { start: 0, end: info.durationUs } : null,
        }, [], 60000);
        // signal 仅表示“结果不再消费”（调用方不再等待），worker 侧排队/执行中的
        // 统计不会因此撤销；调用方必须按 requestId/版本丢弃旧结果，不得冒充已取消计算。
        // B3：共用 abortableWait，settled 后清理监听器。
        const result = await abortableWait(call, query.signal ?? undefined);
        // 身份与能力以主线程视图为准；旧异步结果由调用方按 requestId 丢弃。
        return {
          ...result,
          requestId: query.requestId,
          origin: { firstPtsUs: info.firstPtsUs, offsetUs: 0 },
          capability: {
            ...result.capability,
            indexState: (info.indexState ?? 'complete') as AnalysisCapability['indexState'],
            ...(info.indexError ? { indexError: info.indexError } : {}),
            ...(info.indexIntegrity&&info.indexIntegrity!=='complete'?{note:info.indexWarning}:{}),
          },
          coverageUs: result.coverageUs ?? null,
        };
      },
      async locateAnalysisSample(sampleId: string): Promise<AnalysisSample | null> {
        if (disposed) throw new Error('媒体已释放。');
        // 身份解析只在 mint 它的 adapter 层做（worker 内 O(1) 反查），主线程不猜格式。
        return activeRpc.call('analysis-locate', {
          mediaId: info.id, firstPtsUs: info.firstPtsUs, sampleId,
        }, [], 60000);
      },
      async rankAnalysisTime(tUs: number, axis: AnalysisAxis): Promise<AnalysisRank> {
        if (disposed) throw new Error('媒体已释放。');
        if (!Number.isFinite(tUs)) throw new Error('排名时间必须是有限微秒数。');
        // 与 queryAnalysis 同一包表、同一有序轴缓存；complete 以主线程索引状态为准。
        const result = await activeRpc.call('analysis-rank', {
          mediaId: info.id, firstPtsUs: info.firstPtsUs, axis, tUs,
        }, [], 60000);
        return { ...result, complete: (info.indexState ?? 'complete') === 'complete' };
      },
      async analysisSampleAtNumber(number: number, axis: AnalysisAxis): Promise<{ ptsUs: number | null; complete: boolean }> {
        if (disposed) throw new Error('媒体已释放。');
        const ptsUs = await activeRpc.call('analysis-number', {
          mediaId: info.id, firstPtsUs: info.firstPtsUs, axis, number,
        }, [], 60000);
        return { ptsUs, complete: (info.indexState ?? 'complete') === 'complete' };
      },
      async frameAt(pts) {
        await ensureIndexed(pts);
        const frame = await extract(pts);
        if (!frame) throw new MediaOpenError('decode','没有可显示帧。');
        return frame;
      },
      async framesAfter(pts,count){
        if(count<=0)return [];
        if (info.indexState === 'building') void completeIndex().catch(() => {});
        await ensureIndexed(pts);
        const result:DecodedFrame[]=[];
        try{for(let i=0;i<count;i++){const f=await extract(pts,true);if(!f)break;result.push(f);pts=f.ptsUs;}}catch(error){result.forEach(f=>f.close());throw error;}
        return result;
      },
      async *framesFrom(pts){
        await ensureIndexed(pts);let frame=await extract(pts);
        while(frame&&!disposed){
          const after=frame.ptsUs;yield frame;
          if (info.indexState === 'building') void completeIndex().catch(() => {});
          await ensureIndexed(after); // Wait only for the requested prefix; worker waits at its live decode frontier.
          frame=await extract(after,true);
        }
        if(frame&&disposed)frame.close();
      },
      async *framesFollowing(pts){
        // Establish the live frontier before strict next can see startup-prefix EOF.
        // As in framesAfter, start the memoized build without awaiting the full scan.
        if (info.indexState === 'building') void completeIndex().catch(() => {});
        while(!disposed){
          await ensureIndexed(pts);
          const frame=await extract(pts,true);if(!frame)return;
          pts=frame.ptsUs;yield frame;
          if (info.indexState === 'building') void completeIndex().catch(() => {});
        }
      },
      dispose() { if (!disposed) { verifiedFrame.clear(); stopMetadata(); stopAudio(); deactivateVerifiedNativeYuv(); disposed = true; yuvPool.dispose(); wakeIndex(); activeRpc.onIndexProgress = undefined; activeRpc.onIndexWaiting = undefined; clearTimeout(backgroundTimer); source.onInfoChange = undefined; source.onCachedAudio = undefined; activeRpc.onCachedAudio = undefined; spare = undefined; releaseReservation(); activeRpc.terminate(); } },
    };
    const stopMetadata = attachCachedTrackMetadata(source, (offset, length) => activeRpc.requestCachedBytes(offset, length), trackMetadata);
    activeRpc.onCachedAudio = (generation, batch) => { if (!disposed) source.onCachedAudio?.(generation, batch); };
    if (container === 'mp4'||container==='matroska'||container==='ts') stopAudio = attachCachedContainerAudio(source,
      (offset, length) => activeRpc.requestCachedBytes(offset, length),
      enabled => { if (!disposed) activeRpc.setCachedAudioObservation(0, enabled); },
      ptsUs => activeRpc.requestCachedWindows(undefined, ptsUs), () => activeRpc.connectPacketAudio());
    // Keep the raw decoder as the witness adapter's input. Callers retain a
    // stable outer view when a later color transaction changes the active reader.
    const selectedSource = withFrameAccess(source, {
      async frameAt(pts) { return verifiedFrame.take(pts) ?? (verifiedNativeYuv ?? source).frameAt(pts); },
      framesAfter: (pts, count) => (verifiedNativeYuv ?? source).framesAfter(pts, count),
      framesFrom: pts => (verifiedNativeYuv ?? source).framesFrom(pts),
      framesFollowing: pts => (verifiedNativeYuv ?? source).framesFollowing!(pts),
    });
    return selectedSource;
  } catch (error) { releaseReservation(); rpc?.terminate(); throw error; }
}
