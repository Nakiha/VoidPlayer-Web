import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { AdminError } from './admin-error.ts';
import type { CoverImage, CoverInput } from './thumbnail-decode.ts';
import type { ThumbnailReply, ThumbnailRequest } from './thumbnail-worker.ts';
import type { MediaThumbnailStore } from './media-thumbnail-store.ts';
import { THUMB_RECIPE_VERSION } from '../shared/thumbnails/contract.ts';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

type CoverJob = ThumbnailRequest & {
  id: string; version: string; epoch: number; key: string;
  readers: Set<ReturnType<typeof deferred<CoverImage>>>;
};
interface Executor {
  on(event: 'message', listener: (reply: ThumbnailReply) => void): void;
  on(event: 'error', listener: () => void): void;
  once(event: 'exit', listener: () => void): void;
  postMessage(request: ThumbnailRequest): void;
  terminate(): Promise<number>;
}
type Slot = {
  worker: Executor; job?: CoverJob; timer?: NodeJS.Timeout; exited: Promise<void>; stopped?: Promise<unknown>;
};
type CoverStore = Pick<MediaThumbnailStore, 'put'>;

function createWorker(coreDir: string) {
  return new Worker(new URL('./thumbnail-worker.ts', import.meta.url), { workerData: { coreDir },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });
}

const unavailable = () => new AdminError(503, '封面生成进程暂时不可用。', 'thumbnail-worker-unavailable');

/** Workers only read the pinned file. The owner commits once while the epoch is current. */
export class ThumbnailJobs {
  private waiting: CoverJob[] = [];
  private jobs = new Map<string, CoverJob>();
  private slots = new Set<Slot>();
  private failures = new Map<string, number>();
  private serial = 0;
  private closed = false;
  private spawn: () => Executor;
  private store: CoverStore;
  readonly concurrency = Math.min(2, availableParallelism());

  constructor(coreDir: string, store: CoverStore, spawn: () => Executor = () => createWorker(coreDir)) {
    this.spawn = spawn;
    this.store = store;
  }

  async generate(id: string, version: string, epoch: number, input: CoverInput, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw new AdminError(503, '服务正在关闭。');
    const key = [id, version, epoch].join('|');
    if ((this.failures.get(key) ?? 0) > Date.now()) throw new AdminError(422, '暂时无法生成此视频的封面。');
    let job = this.jobs.get(key);
    if (!job) {
      if (this.waiting.length >= 48) throw new AdminError(503, '封面队列已满。');
      job = { id, version, epoch, key, input, serial: ++this.serial, readers: new Set() };
      this.jobs.set(key, job);
      this.waiting.push(job);
    }
    const pending = job, reader = deferred<CoverImage>();
    pending.readers.add(reader);
    const leave = () => {
      if (!pending.readers.delete(reader)) return;
      reader.reject(signal.reason);
      if (pending.readers.size) return;
      // A running job remains owned until its reply, timeout or confirmed exit.
      const index = this.waiting.indexOf(pending);
      if (index >= 0) {
        this.waiting.splice(index, 1);
        this.jobs.delete(key);
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      this.dispatch();
      return await reader.promise;
    } finally { signal.removeEventListener('abort', leave); }
  }

  private finish(job: CoverJob, error?: Error, image?: CoverImage) {
    this.jobs.delete(job.key);
    for (const reader of job.readers) {
      if (error) reader.reject(error);
      else reader.resolve(image!);
    }
    job.readers.clear();
  }

  private dispatch() {
    while (this.waiting.length && !this.closed) {
      let slot = [...this.slots].find(item => !item.job && !item.stopped);
      if (!slot && this.slots.size >= this.concurrency) return;
      const job = this.waiting.shift()!;
      try {
        slot ??= this.createSlot();
        clearTimeout(slot.timer);
        slot.job = job;
        slot.timer = setTimeout(() => {
          this.rememberFailure(job.key);
          this.stopSlot(slot!, new AdminError(504, '封面生成超时。'));
        }, 10000);
        slot.worker.postMessage({ serial: job.serial, input: job.input });
      } catch {
        if (slot) this.stopSlot(slot, unavailable());
        else this.finish(job, unavailable());
      }
    }
  }

  private rememberFailure(key: string) {
    this.failures.delete(key);
    this.failures.set(key, Date.now() + 60000);
    if (this.failures.size > 512) this.failures.delete(this.failures.keys().next().value!);
  }

  private createSlot() {
    const worker = this.spawn(), exit = deferred<void>();
    const slot: Slot = { worker, exited: exit.promise };
    this.slots.add(slot);
    worker.on('message', (reply: ThumbnailReply) => {
      const job = slot.job;
      if (!job || slot.stopped || reply?.serial !== job.serial) return;
      if ('coreUnavailable' in reply) {
        this.stopSlot(slot, new AdminError(503, '封面解码核心暂时不可用。', 'thumbnail-core-unavailable'));
        return;
      }
      clearTimeout(slot.timer);
      slot.job = undefined;
      try {
        if ('error' in reply) {
          this.rememberFailure(job.key);
          throw new AdminError(422, reply.error || '无法解码首帧。');
        }
        const { image } = reply;
        this.store.put(job.id, job.version, THUMB_RECIPE_VERSION, job.epoch, image.bytes, image);
        this.finish(job, undefined, image);
      } catch (failure) { this.finish(job, failure as Error); }
      slot.timer = setTimeout(() => this.stopSlot(slot), 3000);
      this.dispatch();
    });
    worker.on('error', () => this.stopSlot(slot, unavailable()));
    worker.once('exit', () => {
      clearTimeout(slot.timer);
      if (slot.job) this.finish(slot.job, unavailable());
      this.slots.delete(slot);
      exit.resolve();
      this.dispatch();
    });
    return slot;
  }

  private stopSlot(slot: Slot, error?: Error) {
    if (slot.stopped) return;
    clearTimeout(slot.timer);
    if (slot.job) {
      this.finish(slot.job, error ?? new AdminError(503, '服务正在关闭。'));
      slot.job = undefined;
    }
    slot.stopped = Promise.resolve().then(() => slot.worker.terminate());
    // Keep an unconfirmed executor owned. Shutdown must surface the stop failure.
    void slot.stopped.catch(() => {
      this.closed = true;
      for (const job of this.waiting.splice(0)) this.finish(job, unavailable());
    });
  }

  async close() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) this.finish(job, new AdminError(503, '服务正在关闭。'));
    for (const slot of this.slots) this.stopSlot(slot);
    await Promise.all([...this.slots].map(async slot => { await slot.stopped; await slot.exited; }));
  }
}
