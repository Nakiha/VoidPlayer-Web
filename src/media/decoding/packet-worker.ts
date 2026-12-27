import { serveAudioCache } from '../audio/cache-port.ts';
import { serializeFlvIndex } from '../../../shared/media/indexing/flv-index-cache.ts';
import { workerReply } from '../workers/worker-protocol.ts';
import type { IndexProgress, PacketCommands, WorkerRequest, WorkerMessage } from '../workers/worker-protocol.ts';

import { observeCoreStartup } from './core-loader.ts';
import {JsContainerEngine} from './js-container-engine.ts';
import { TsEngine } from './ts-engine.ts';
import { TsCombinationNotMigrated } from '../../../shared/media/containers/ts-packet-source.ts';
import { randomUUID } from '../../../shared/utils/uuid.ts';
import { Mp4Engine } from './mp4-engine.ts';
import { FlvEngine } from './flv-engine.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import { createSourceQuerier, locateSampleById } from '../../../shared/analysis/metadata/adapters.ts';

async function start() {
  const reply = workerReply<PacketCommands>();
  const send = (value: WorkerMessage<PacketCommands>, transfer: Transferable[] = []) =>
    (globalThis as unknown as { postMessage(v: unknown, t: Transferable[]): void }).postMessage(value, transfer);
  observeCoreStartup(data => send({ type: 'core-ready', data }));
  let engine: FlvEngine | Mp4Engine | JsContainerEngine | undefined;
  let tsSession: string | undefined;
  let chain = Promise.resolve();
  let audioPort: MessagePort | undefined;
  let audioTimer: ReturnType<typeof setTimeout> | undefined;
  let audioRequest: { pts: number; generation: number } | undefined;
  function stopAudio() {
    clearTimeout(audioTimer);
    audioTimer = undefined;
    audioRequest = undefined;
    if (audioPort) {
      audioPort.onmessage = null;
      audioPort.close();
      audioPort = undefined;
    }
  }
  function closeEngine() {
    stopAudio();
    tsSession = undefined;
    const current = engine;
    engine = undefined;
    current?.close();
  }

  // 轴排序缓存：同一包表只付一次排序成本，hover/缩放只做区间二分与有界物化。
  // 首个大索引的同步排序仍会短暂占用本 worker 线程（与解码同线程），因此
  // 主线程只在视口需要时查询，且结果按像素宽度聚合，不逐帧全量索取。
  const querier = createSourceQuerier();
  const receive = (message: WorkerRequest<PacketCommands>) => {
    if (message.type === 'peek-audio') {
      try {
        const data = engine instanceof FlvEngine ? engine.reader.peek(message.offset, message.length)
          : engine?.peekCachedBytes(message.offset, message.length);
        const windows = message.windows ? engine instanceof FlvEngine ? engine.reader.cachedWindows() : engine instanceof JsContainerEngine ? engine.cachedWindows(message.ptsUs) : engine?.cachedWindows() : undefined;
        send({ id: message.id, type: 'cached-bytes', data, windows }, data ? [data.buffer as ArrayBuffer] : []);
      } catch { send({ id: message.id, type: 'cached-bytes' }); }
      return;
    }
    if (message.type === 'observe-audio') {
      if (!message.enabled || message.port) stopAudio();
      if (message.port && message.enabled && engine && !(engine instanceof FlvEngine)) {
        audioPort = message.port;
        serveAudioCache(audioPort, engine);
      } else message.port?.close();
      if (engine instanceof FlvEngine) engine.reader.setAudioObservation(message.enabled);
      else engine?.setAudioObservation(message.enabled);
      return;
    }
    if (message.type === 'cached-audio') {
      // Never enter the video extraction chain. Coalesce and defer the bounded
      // cache walk; no network access, IO queue, or decoder is involved here.
      audioRequest = message;
      if (audioTimer === undefined) audioTimer = setTimeout(() => {
        audioTimer = undefined;
        const request = audioRequest; audioRequest = undefined;
        if (!request) return;
        try {
          const data = engine instanceof FlvEngine && engine.index
            ? engine.cachedAudio.read(engine.index, request.pts) : { packets: [] };
          send({ id: 0, type: 'cached-audio', generation: request.generation, data }, data.packets.map(p => p.data.buffer as ArrayBuffer));
        } catch {
          /* Optional audio cannot fail the video command chain. */
        }
      }, 0);
      return;
    }
    if (message.type === 'analysis-flv-index') {
      if(!(engine instanceof FlvEngine)){send({id:message.id,ok:false,error:'FLV index is not ready (worker 未初始化)',stage:'container'});return;}
      if (!engine.indexComplete) { send({ id: message.id, ok: false, error: 'FLV index is incomplete' }); return; }
      send(reply(message, serializeFlvIndex(engine.index, engine.reader.size)));
      return;
    }
    if(message.type==='analysis-js-index'){const index=engine instanceof JsContainerEngine&&engine.indexComplete?engine.packetIndex:undefined;if(!index){send({id:message.id,ok:false,error:'JS packet index unavailable',stage:'container'});return;}send(reply(message,index));return;}
    if (message.type === 'analysis-ts-index') {
      const index=engine instanceof JsContainerEngine&&engine.indexComplete?engine.packetIndex:undefined;
      if(!index||index.kind!=='js-ts-packets'){send({id:message.id,ok:false,error:'TS packet index is not ready (worker 未初始化 or closed)',stage:'container'});return;}
      send(reply(message,index));
      return;
    }
    if (message.type === 'analysis-index') {
      const packets = engine instanceof FlvEngine ? engine.index?.packets : engine?.analysisIndex?.packets;
      if (!packets) { send({id:message.id,ok:false,error:'Packet index is not ready (worker 未初始化 or closed)',stage:'container'});return; }
      send(reply(message, { packets: packets.length, complete: engine instanceof FlvEngine || engine instanceof JsContainerEngine ? engine.indexComplete : true }));
      return;
    }
    if (message.type === 'complete-index' && engine instanceof JsContainerEngine) {
      const current = engine, id = message.id;
      current.onIndexWaiting = waiting => send({ id, type: 'index-waiting', data: waiting });
      void current.completeIndex(data => send({ id, type: 'index-progress', data }))
        .then(data => send(reply(message, data)), error => send({ id, ok: false, error: error instanceof Error ? error.message : String(error), stack: workerStack(error), stage: error instanceof MediaOpenError ? error.stage : 'container' }));
      return;
    }
    if (message.type === 'complete-index' && engine instanceof FlvEngine) {
      const current = engine, id = message.id;
      // Incremental commits never await the extraction chain: an extract may
      // itself be waiting for the next index publication.
      chain = chain.then(() => {
      current.onIndexWaiting = waiting => send({ id, type: 'index-waiting', data: waiting });
      void current.completeIndex(progress => send({ id, type: 'progress', progress }), undefined, data => send({ id, type: 'index-progress', data }))
        .then(data => send(reply(message, data)), error => send({ id, ok: false, error: error instanceof Error ? error.message : String(error), stack: workerStack(error), stage: error instanceof MediaOpenError ? error.stage : 'container' }));
      });
      return;
    }
    chain = chain.then(async () => {
      const { id, type } = message;
      try {
        if (type === 'prepare-ts'||type==='prepare-js') {
          closeEngine();
          const candidate = type==='prepare-ts'?new TsEngine(message.input,message.sourceVersion):new JsContainerEngine(message.input,message.sourceVersion,{persistent:message.persistent},message.format);
          try {
            const progress = (data: IndexProgress) => send({ id, type: 'index-progress', data });
            tsSession = randomUUID();
            if (type === 'prepare-ts') {
              const index = await candidate.prepare(progress);
              if (index.kind !== 'js-ts-packets') throw new MediaOpenError('input', 'TS index kind changed');
              send(reply(message, { admitted: true, session: tsSession, index }));
            } else {
              const admission = await candidate.preparePlayback(progress);
              send(reply(message, { admitted: true, session: tsSession, ...admission }));
            }
            engine = candidate;
          } catch (error) {
            candidate.close();
            if (!(error instanceof TsCombinationNotMigrated)) throw error;
            send(reply(message, {admitted:false, reason:error.message}));
          }
        } else if (type === 'prepare') {
          closeEngine();
          engine = new FlvEngine(message.input);
          send(reply(message, await engine.prepare(progress => send({ id, type: 'progress', progress }))));
        } else if (type === 'native' && engine instanceof FlvEngine) {
          const data = await engine.open('', undefined, false, message.threads, progress => send({ id, type: 'progress', progress }), true);
          send(reply(message, data, engine.nativeDiagnostics));
        } else if (type === 'init') {
          const preparedTs = 'sourceVersion' in message && message.preparedTsSession !== undefined;
          if (preparedTs && (!(engine instanceof JsContainerEngine) || message.preparedTsSession !== tsSession
            || engine.playbackSourceVersion !== message.sourceVersion || message.container !== engine.format)) throw new MediaOpenError('input','JS TS admission session changed');
          if (!(engine instanceof FlvEngine && message.container === 'flv') && !preparedTs) {
            closeEngine();
            engine = message.container === 'mp4' ? new Mp4Engine(message.input) : 'sourceVersion' in message?new JsContainerEngine(message.input,message.sourceVersion,{persistent:message.persistent},message.container): new FlvEngine(message.input, 'prepared' in message?message.prepared:undefined);
          }
          tsSession = undefined;
          if (!engine) throw new MediaOpenError('input','Packet engine is not initialized');
          const progress = (progress: import('../progress.ts').MediaLoadStage) => send({id,type:'progress',progress});
          const data = engine instanceof JsContainerEngine
            ? await engine.open(message.glueURL,message.wasmBinary,message.forceWasm,message.threads,progress,data=>send({id,type:'index-progress',data}))
            : await engine.open(message.glueURL,message.wasmBinary,message.forceWasm,message.threads,progress);
          if (!data) throw new MediaOpenError('decode', '压缩包 worker 未能初始化解码器。');
          send(reply(message, data));
        } else if (type === 'tune-vvc') {
          send(reply(message, engine?.tuneVvc(message.axis) ?? null));
        } else if (type === 'reference-witness' && (engine instanceof FlvEngine || engine instanceof Mp4Engine || engine instanceof JsContainerEngine)) {
          const frame = await engine.referenceWitness(message.glueURL, message.wasmBinary, message.threads);
          try { send(reply(message, frame), frame.frame ? [frame.frame] : [frame.pixels!]); }
          finally { frame.frame?.close(); }
        } else if (type === 'switch-software' && (engine instanceof FlvEngine || engine instanceof Mp4Engine || engine instanceof JsContainerEngine)) {
          send(reply(message, await engine.switchToSoftware(message.glueURL, message.wasmBinary, message.threads, message.replace, message.pts)));
        } else if (type === 'switch-native' && (engine instanceof FlvEngine || engine instanceof Mp4Engine || engine instanceof JsContainerEngine)) {
          send(reply(message, await engine.switchToNative()));
        } else if (type === 'dispose') {
          closeEngine();
          send(reply(message, null));
        } else if ((type === 'extract' || type === 'at' || type === 'next') && engine) {          const result = type==='at'?await engine.at(message.pts,message.recycle):type==='next'?await engine.next(message.pts,message.recycle):await engine.extract(message.position, message.recycle);
          if(!result){send(reply(message, null));return;}
          if (engine instanceof FlvEngine) {
          const { index } = engine;
          let lo = 0, hi = index.order.length;
          while (lo < hi) { const mid = (lo + hi) >> 1; if (index.packets[index.order[mid]].pts <= result.pts) lo = mid + 1; else hi = mid; }
          result.durationUs = index.durations[Math.max(0, lo - 1)];
          }
          try { send(reply(message, result), result.frame ? [result.frame] : [result.pixels!]); }
          finally { result.frame?.close(); }
        } else if (type === 'analysis' && engine) {
          // 只读统计：复用当前 demux 包表，不启动第二套扫描、不转移底层缓冲。
          // 查询走同一串行 chain 保序，但只做区间二分与有界物化，不重算全片。
          const packets = engine instanceof FlvEngine ? engine.index?.packets : engine?.analysisIndex?.packets;
          if (!packets?.length) throw new MediaOpenError('container', '索引尚未建立，暂无分析数据。');
          const complete = engine instanceof FlvEngine || engine instanceof JsContainerEngine ? engine.indexComplete : true;
          const mediaId = message.mediaId ?? '';
          const annexb = engine instanceof JsContainerEngine && engine.format === 'annexb';
          const data = querier(packets, {
            mediaId, sourceVersion: `${mediaId}@${packets.length}${complete ? '' : '+'}`, indexRevision: packets.length,
            firstPtsUs: message.firstPtsUs ?? 0, durationUs: message.durationUs ?? 0,
            capability: {
              hasSize: true, hasDts: engine instanceof JsContainerEngine ? annexb || packets.some(p=>p.dts!==null) : true, keySource: engine instanceof JsContainerEngine ? 'verified' : 'container',
              ...(annexb ? { dtsSource:'annex-b-derived' as const } : {}),
              pictureType: 'key-only', qp: 'unsupported',
              indexState: complete ? 'complete' : 'building',
            },
            coverageUs: message.coverageUs ?? null,
          }, {
            requestId: id, axis: message.axis ?? 'pts',
            startUs: message.startUs ?? 0, endUs: message.endUs ?? 0,
            pixelWidth: message.pixelWidth ?? 320, bitrateWindowUs: message.bitrateWindowUs ?? 1_000_000,
            maxSamples: message.maxSamples ?? 5000,
            ...(message.bucketsOnly ? { bucketsOnly: true } : {}),
            ...(message.bucketOriginUs !== undefined ? { bucketOriginUs: message.bucketOriginUs } : {}),
            ...(message.curveStartUs !== undefined ? { curveStartUs: message.curveStartUs } : {}),
            ...(message.curveEndUs !== undefined ? { curveEndUs: message.curveEndUs } : {}),
            ...(message.curvePixelWidth !== undefined ? { curvePixelWidth: message.curvePixelWidth } : {}),
          });
          send(reply(message, data));
        } else if (type === 'analysis-locate' && engine) {
          // 按样本身份的有界定位：O(1) 反查包表，不扫描、不新建索引。
          const packets = engine instanceof FlvEngine ? engine.index?.packets : engine?.analysisIndex?.packets;
          if (!packets?.length) throw new MediaOpenError('container', '索引尚未建立，暂无分析数据。');
          const data = locateSampleById(packets, message.mediaId ?? '', message.firstPtsUs ?? 0, message.sampleId ?? '');
          send(reply(message, data));
        } else if (type === 'analysis-rank' && engine) {
          // 展示序排名：与 analysis 分支共用同一份有序轴缓存，O(log N) 二分，
          // 不物化样本数组、不解码。complete 由主线程按索引状态判定。
          const packets = engine instanceof FlvEngine ? engine.index?.packets : engine?.analysisIndex?.packets;
          if (!packets?.length) throw new MediaOpenError('container', '索引尚未建立，暂无分析数据。');
          const axis = message.axis === 'dts' ? 'dts' : 'pts';
          const tUs = Number(message.tUs);
          if (!Number.isFinite(tUs)) throw new MediaOpenError('input', '排名时间无效。');
          const data = querier.rank(packets, message.firstPtsUs ?? 0, axis, tUs);
          send(reply(message, data));
        } else if (type === 'analysis-number' && engine) {
          const packets = engine instanceof FlvEngine ? engine.index?.packets : engine?.analysisIndex?.packets;
          if (!packets?.length) throw new MediaOpenError('container', '索引尚未建立，暂无分析数据。');
          const data = querier.sampleAtNumber(packets, message.firstPtsUs ?? 0, message.axis === 'dts' ? 'dts' : 'pts', Number(message.number));
          send(reply(message, data));
        } else throw new MediaOpenError('input', '压缩包 worker 未初始化。');
      } catch (error) {
        send({ id, ok: false, error: error instanceof Error ? error.message : String(error), stack: workerStack(error), stage: error instanceof MediaOpenError ? error.stage : undefined, code: error instanceof MediaOpenError ? error.code : undefined });
      }
    });
  };
  globalThis.onmessage = (e) => receive(e.data);
}
void start();

function workerStack(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return [error.stack, error.cause instanceof Error ? error.cause.stack : undefined].filter(Boolean).join('\nCaused by: ').slice(0, 16000);
}
