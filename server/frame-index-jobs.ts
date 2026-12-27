import { serverLog } from './logging/logger.ts';
import { QUERY_CONCURRENCY_LIMIT } from '../shared/media/indexing/semantic-query.ts';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { AdminError } from './admin-error.ts';
import { closeResources } from './shutdown.ts';
import { mediaIndexIdentityKey } from '../shared/media/indexing/media-index-identity.ts';
import { isRecord } from '../shared/utils/values.ts';
import { indexInteger } from '../shared/media/indexing/index-stream-events.ts';
import type { MediaIndexIdentity } from '../shared/media/indexing/media-index-identity.ts';
import type { FrameIndexOperation, FrameIndexCallArgs, FrameIndexResult, FrameIndexResponse, FrameIndexBuildRequest, FrameIndexBuildInput, FrameIndexBuildResult } from './frame-index-protocol.ts';

type PendingRequest = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
export interface FrameIndexBuildPolicy {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}
export interface FrameIndexBuildOptions {
  policy?: FrameIndexBuildPolicy;
  onUpdate?: BuildUpdateListener;
  onProgress?: ProgressListener;
}
const DEFAULT_BUILD_POLICY: FrameIndexBuildPolicy = { idleTimeoutMs: 120_000, absoluteTimeoutMs: 24 * 60 * 60 * 1000 };

export function frameIndexBuildPolicy(env: NodeJS.ProcessEnv = process.env): FrameIndexBuildPolicy {
  const read = (name: string, fallback: number, max: number) => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1000 || value > max) {
      throw new Error(`${name} must be an integer from 1000 to ${max} milliseconds.`);
    }
    return value;
  };
  const policy = {
    idleTimeoutMs: read('VOIDPLAYER_INDEX_IDLE_TIMEOUT_MS', DEFAULT_BUILD_POLICY.idleTimeoutMs, 24 * 60 * 60 * 1000),
    absoluteTimeoutMs: read('VOIDPLAYER_INDEX_ABSOLUTE_TIMEOUT_MS', DEFAULT_BUILD_POLICY.absoluteTimeoutMs, 7 * 24 * 60 * 60 * 1000),
  };
  if (policy.absoluteTimeoutMs <= policy.idleTimeoutMs) throw new Error('VOIDPLAYER_INDEX_ABSOLUTE_TIMEOUT_MS must exceed the idle timeout.');
  return policy;
}
type IndexBuildProgress = {
  phase: 'scan'; packets: number; scannedBytes: number; totalBytes: number; bytesRead?: number; tsBatch?: unknown;
};
function buildProgress(value: unknown, size: number): value is IndexBuildProgress {
  return isRecord(value) && value.phase === 'scan' && indexInteger(value.packets)
    && value.totalBytes === size && indexInteger(value.scannedBytes) && value.scannedBytes <= size
    && (value.bytesRead === undefined || indexInteger(value.bytesRead));
}

function buildResult(value: unknown, epoch: number): value is FrameIndexBuildResult {
  return isRecord(value) && typeof value.built === 'boolean' && indexInteger(value.epoch)
    && (!value.built || value.epoch === epoch) && (value.profile === undefined || isRecord(value.profile));
}

type ProgressListener = (progress: IndexBuildProgress) => void;
type BuildUpdateListener = () => void;
type QueuedBuild = {
  key: string;
  request: FrameIndexBuildRequest;
  promise: Promise<FrameIndexBuildResult>;
  resolve(value: FrameIndexBuildResult): void;
  reject(error: Error): void;
  listeners: Set<ProgressListener>;
  updateListeners: Set<BuildUpdateListener>;
  buildId: string;
  policy: FrameIndexBuildPolicy;
  latestProgress?: IndexBuildProgress;
  tsStartup?: unknown;
};

/** Cache I/O and bounded, identity-deduplicated media-index builds use separate
 * workers. Packet-budgeted WASM scans report progress without blocking warm lookups. */
export class FrameIndexJobs {
  private worker?: Worker;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private closing?: Promise<void>;
  private stoppingWorkers = new Map<Worker, Promise<void>>();
  private stopFailure: unknown;
  private stopFailed = false;
  private database: string;
  private coreDir: string;
  private createBuildWorker:(data:{database:string;coreDir:string})=>Worker;
  private uploads = 0;
  private builds = new Map<string, QueuedBuild>();
  private buildQueue: QueuedBuild[] = [];
  private buildWorkers = new Set<Worker>();
  private activeBuilds = 0;
  private readonly maxConcurrentBuilds = 1;
  private readonly maxQueuedBuilds = 8;
  private readonly maxUploads = 2;
  private readonly defaultBuildPolicy = frameIndexBuildPolicy();

  constructor(privateDatabase: string, coreDir: string, createBuildWorker: (data: {database:string;coreDir:string})=>Worker = data=>new Worker(new URL('./frame-index-build-worker.ts',import.meta.url),{workerData:data})) {
    this.database = privateDatabase; this.coreDir = coreDir; this.createBuildWorker=createBuildWorker;
  }

  private available() {
    if (this.closed) throw new AdminError(503, '索引服务已关闭。');
    if (this.stopFailed) throw new AdminError(503, '索引 Worker 尚未确认退出。', 'index-stop-uncertain');
  }

  private rejectQueued(error: Error) {
    for (const job of this.buildQueue.splice(0)) { this.builds.delete(job.key); job.reject(error); }
  }

  /** A worker is forgotten only after physical stop. Failed stops remain owned
   * and observed; neither another call nor close may retry an uncertain stop. */
  private stopWorker(worker: Worker): Promise<void> {
    const prior = this.stoppingWorkers.get(worker);
    if (prior) return prior;
    const stopped = (async () => {
      try {
        await worker.terminate();
        this.buildWorkers.delete(worker);
        if (this.worker === worker) this.worker = undefined;
        this.stoppingWorkers.delete(worker);
      } catch (error) {
        this.stopFailed = true;
        this.stopFailure ??= error;
        this.rejectQueued(new AdminError(503, '索引 Worker 尚未确认退出。', 'index-stop-uncertain'));
        throw error;
      }
    })();
    this.stoppingWorkers.set(worker, stopped);
    return stopped;
  }

  acquireUpload(): () => void {
    this.available();
    if (this.closed || this.uploads >= this.maxUploads) throw new AdminError(503, '索引上传繁忙，请稍后重试。');
    this.uploads++;
    let released = false;
    return () => { if (!released) { released = true; this.uploads--; } };
  }

  private databaseWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.worker = new Worker(new URL('./frame-index-worker.ts', import.meta.url), {
      workerData: { database: this.database },
    });
    const fail = (error: Error) => {
      if (this.worker !== worker) return;
      // RPC generation changes immediately, but the retiring generation stays
      // owned in stoppingWorkers until termination succeeds.
      this.worker = undefined;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
        this.pending.delete(id);
      }
      void this.stopWorker(worker).catch(() => { /* Latched; close reports physical uncertainty. */ });
    };
    worker.on('message', (result: FrameIndexResponse) => {
      if (this.worker !== worker || this.closed) return;
      const entry = this.pending.get(result.rpcId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(result.rpcId);
      if (result.error) entry.reject(new AdminError(result.status ?? 500, result.error, result.code));
      else entry.resolve(result.value);
    });
    worker.on('error', fail);
    worker.on('messageerror', () => fail(new Error('索引数据库 Worker 消息无法反序列化。')));
    worker.on('exit', code => fail(new Error('索引数据库 Worker 已退出 (' + code + ')')));
    return worker;
  }

  async call<K extends FrameIndexOperation>(op: K, ...args: FrameIndexCallArgs<K>): Promise<FrameIndexResult<K>> {
    const [data = {}, transfer = [], timeoutMs = 60000] = args;
    this.available();
    if ((op === 'cached-indexes' || op === 'semantic-query') && this.pending.size >= QUERY_CONCURRENCY_LIMIT) {
      throw new AdminError(503, 'Cached media queries are busy; retry later.', 'media-query-busy');
    }
    const isQuery = op === 'semantic-query' || op === 'cached-indexes';
    const queryData = data as { cancellation?: SharedArrayBuffer };
    if (op === 'semantic-query') queryData.cancellation ??= new SharedArrayBuffer(4);
    let timedOut = false;
    const worker = this.databaseWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (isQuery) {
          // Keep capacity until the worker acknowledges completion/cancellation.
          timedOut = true;
          if (queryData.cancellation) Atomics.store(new Int32Array(queryData.cancellation), 0, 1);
          return;
        }
        this.pending.delete(id);
        reject(new AdminError(503, '索引数据库操作超时，请稍后重试。'));
      }, timeoutMs);
      this.pending.set(id, { resolve: value => timedOut ? reject(new AdminError(503, '索引数据库操作超时，请稍后重试。')) : resolve(value as FrameIndexResult<K>), reject, timer });
      try { worker.postMessage({ rpcId: id, op, ...data }, transfer); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  buildIndex(request: FrameIndexBuildInput, options: FrameIndexBuildOptions = {}): Promise<FrameIndexBuildResult> {
    const handle = this.startBuild(request, options);
    return handle.promise;
  }

  private recentBuilds = new Map<string, QueuedBuild>();
  observeBuild(request: {id:string;version:string;epoch:number;identity:MediaIndexIdentity}, options:FrameIndexBuildOptions = {}) {
    this.available();
    const key = request.id + ':' + request.version + ':' + request.epoch + ':' + mediaIndexIdentityKey(request.identity);
    const job = this.builds.get(key) ?? this.recentBuilds.get(key);
    if (!job) return;
    if (options.onUpdate) job.updateListeners.add(options.onUpdate);
    if (options.onProgress) {
      job.listeners.add(options.onProgress);
      // POST and GET are separate. Preserve the first verified group for a
      // late join even if subsequent progress already replaced the event.
      if (job.latestProgress) options.onProgress(job.tsStartup ? { ...job.latestProgress, tsBatch: job.tsStartup } : job.latestProgress);
    }
    return {buildId:job.buildId,promise:job.promise,unsubscribe:() => {
      if (options.onUpdate) job.updateListeners.delete(options.onUpdate);
      if (options.onProgress) job.listeners.delete(options.onProgress);
    }};
  }

  startBuild(request: FrameIndexBuildInput, options: FrameIndexBuildOptions = {}) {
    this.available();
    const policy = { ...(options.policy ?? this.defaultBuildPolicy) };
    if (!Number.isSafeInteger(policy.idleTimeoutMs) || policy.idleTimeoutMs < 1000
      || !Number.isSafeInteger(policy.absoluteTimeoutMs) || policy.absoluteTimeoutMs <= policy.idleTimeoutMs) {
      throw new AdminError(400, '帧索引构建超时策略无效。');
    }
    const key = request.id + ':' + request.version + ':' + request.epoch + ':' + mediaIndexIdentityKey(request.identity);
    const joined = this.builds.get(key);
    if (joined) {
      if (options.onUpdate) { joined.updateListeners.add(options.onUpdate); try { options.onUpdate(); } catch {} }
      if (options.onProgress) {
        joined.listeners.add(options.onProgress);
        if (joined.latestProgress) {
          try { options.onProgress(joined.latestProgress); } catch {}
        }
      }
      return { buildId: joined.buildId, promise: joined.promise, unsubscribe: () => {
        if (options.onUpdate) joined.updateListeners.delete(options.onUpdate);
        if (options.onProgress) joined.listeners.delete(options.onProgress);
      } };
    }
    if (this.activeBuilds >= this.maxConcurrentBuilds && this.buildQueue.length >= this.maxQueuedBuilds) {
      throw new AdminError(503, '索引构建队列已满，请稍后重试。');
    }
    let resolve!: (value: FrameIndexBuildResult) => void, reject!: (error: Error) => void;
    const promise = new Promise<FrameIndexBuildResult>((res, rej) => { resolve = res; reject = rej; });
    this.recentBuilds.delete(key);
    const buildId = randomUUID();
    const job: QueuedBuild = { key, request: { ...request, buildId }, promise, resolve, reject,
      listeners: new Set(), updateListeners: new Set(), buildId, policy };
    if (options.onProgress) job.listeners.add(options.onProgress);
    if (options.onUpdate) job.updateListeners.add(options.onUpdate);
    this.builds.set(key, job);
    this.buildQueue.push(job);
    this.pumpBuilds();
    return { buildId, promise, unsubscribe: () => {
      if (options.onUpdate) job.updateListeners.delete(options.onUpdate);
      if (options.onProgress) job.listeners.delete(options.onProgress);
    } };
  }

  private notifyBuildUpdate(job: QueuedBuild) {
    for (const listener of job.updateListeners) { try { listener(); } catch {} }
  }

  private notifyBuildProgress(job: QueuedBuild, progress: IndexBuildProgress) {
    // Playback hints stay opaque until the browser validates source identity,
    // packet geometry and continuity against its own accepted prefix.
    const hint = progress.tsBatch;
    if (isRecord(hint) && Array.isArray(hint.packets) && isRecord(hint.packets[0]) && hint.packets[0].au === 0) job.tsStartup = hint;
    job.latestProgress = progress;
    for (const listener of job.listeners) {
      try { listener(progress); } catch {}
    }
  }

  private pumpBuilds() {
    while (!this.closed && !this.stopFailed && this.activeBuilds < this.maxConcurrentBuilds && this.buildQueue.length) {
      const job = this.buildQueue.shift()!;
      this.activeBuilds++;
      void this.runBuild(job.request, job.policy, progress => { this.notifyBuildProgress(job, progress); this.notifyBuildUpdate(job); }, () => this.notifyBuildUpdate(job))
        .then(job.resolve, job.reject).finally(() => {
          this.activeBuilds--;
          if (this.builds.get(job.key) === job) this.builds.delete(job.key);
          this.recentBuilds.set(job.key,job);
          while (this.recentBuilds.size > 32) this.recentBuilds.delete(this.recentBuilds.keys().next().value!);
          this.notifyBuildUpdate(job);
          this.pumpBuilds();
        });
    }
  }

  private runBuild(request: FrameIndexBuildRequest, policy: FrameIndexBuildPolicy, onProgress: ProgressListener, onUpdate: () => void): Promise<FrameIndexBuildResult> {
    let worker: Worker;
    try {
      worker = this.createBuildWorker({database:this.database,coreDir:this.coreDir});
    } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
    this.buildWorkers.add(worker);
    return new Promise((resolve, reject) => {
      let settled = false;
      let idleTimer: ReturnType<typeof setTimeout>;
      let absoluteTimer: ReturnType<typeof setTimeout>;
      let latestPackets = -1, latestScannedBytes = -1, latestBytesRead = -1;
      const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(new AdminError(503, '媒体索引构建进度停滞。')), policy.idleTimeoutMs);
      };
      const finish = (error?: Error, value?: FrameIndexBuildResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(idleTimer);
        clearTimeout(absoluteTimer);
        // Hold both the build slot and index executor ownership until physical exit.
        void this.stopWorker(worker).then(() => {
          if (value) resolve(value);
          else reject(error ?? new Error('索引构建结果无效。'));
        }, stopError => reject(stopError));
      };
      resetIdleTimer();
      absoluteTimer = setTimeout(() => finish(new AdminError(503, '媒体索引构建超过绝对安全期限。')), policy.absoluteTimeoutMs);
      worker.on('message', (result: unknown) => {
        if (settled) return;
        if (!isRecord(result)) return finish(new Error('索引构建消息无效。'));
        if (result.type === 'progress') {
          const progress = result.data;
          if (!buildProgress(progress, request.size)) return finish(new Error('索引构建进度无效。'));
          if (progress.bytesRead !== undefined && (!Number.isSafeInteger(progress.bytesRead) || progress.bytesRead<0
            || progress.bytesRead>Math.min(Number.MAX_SAFE_INTEGER,request.size*4+32*1024*1024))) { finish(new AdminError(503,'JS 索引读取进度预算无效。'));return; }
          if (progress.packets > latestPackets || progress.scannedBytes > latestScannedBytes
            || progress.bytesRead !== undefined && progress.bytesRead>latestBytesRead) {
            latestPackets = progress.packets;
            latestScannedBytes = progress.scannedBytes;
            if(progress.bytesRead !== undefined)latestBytesRead=progress.bytesRead;
            resetIdleTimer();
          }
          try { onProgress(progress); } catch {}
          return;
        }
        if (result.type === 'manifest' || result.type === 'batch' || result.type === 'complete') {
          if (!isRecord(result.data) || result.data.buildId !== request.buildId) return finish(new Error('索引构建任务标识无效。'));
          onUpdate();
          return;
        }
        if (typeof result.error === 'string') {
          const status = indexInteger(result.status, 400) && result.status <= 599 ? result.status : 500;
          return finish(new AdminError(status, result.error, typeof result.code === 'string' ? result.code : undefined));
        }
        const value = result.value;
        if (result.type !== undefined || !buildResult(value, request.epoch)) return finish(new Error('索引构建结果无效。'));
        if (value.built && value.profile) {
          serverLog.info('frame-index-build-profile', { ...value.profile, mediaId: request.id, mediaVersion: request.version,
            buildId: request.buildId, identity: request.identity,
          });
        }
        finish(undefined, value);
      });
      worker.once('error', error => finish(error instanceof Error ? error : new Error(String(error))));
      worker.once('messageerror', () => finish(new Error('媒体索引构建 Worker 消息无法反序列化。')));
      worker.once('exit', code => { if (!settled) finish(new Error('媒体索引构建 Worker 已退出 (' + code + ')')); });
      try { worker.postMessage(request); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  close() { return this.closing ??= this.closeOwned(); }
  private async closeOwned() {
    this.closed = true;
    this.recentBuilds.clear();
    this.rejectQueued(new AdminError(503, '索引服务已关闭。'));
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new AdminError(503, '索引服务已关闭。'));
    }
    this.pending.clear();
    const workers = new Set([...this.buildWorkers, ...this.stoppingWorkers.keys(), ...(this.worker ? [this.worker] : [])]);
    await closeResources('Index workers failed to physically stop', [...workers].map((worker,index) => [`index worker ${index}`, () => this.stopWorker(worker)] as const));
    if (this.stopFailed) throw this.stopFailure;
  }
}
