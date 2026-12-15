// Async thumbnail pipeline. Detached from playback: failures only skip the
// thumbnail, never the load. Full-frame candidates are bounded by total bytes
// and count in offer.ts; pixel jobs run serially through a single warm Worker
// that disposes on idle or immediately on any error/expiry.

import { THUMB_HOLD_MS, THUMB_MAX_BYTES, THUMB_MAX_EDGE, THUMB_MAX_HELD_FRAMES } from '../../shared/thumbnails/contract.ts';
import { thumbnailState } from './state.ts';
import { settleOffer } from './offer.ts';
import type { AcceptedOffer } from './offer.ts';
import { renderThumbnailCanvas } from '../presentation/presenter.ts';
import { putLocalThumbnail } from './local-store.ts';
import { publishLocalThumbnail } from './client.ts';
import { log } from '../logging/log.ts';
import { encodeThumbnailCanvas } from './encode.ts';

type PixelResult = { width: number; height: number; bytes: ArrayBuffer } | null;

interface PixelJob {
  accepted: AcceptedOffer;
  resolve: (result: PixelResult) => void;
  done: boolean;
}

let queueDepth = 0;
const MAX_QUEUE_DEPTH = THUMB_MAX_HELD_FRAMES + 4;
export const PIXEL_WORKER_IDLE_MS = 4000;

let sharedWorker: Worker | undefined;
let sharedWorkerCtor: typeof Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let activePixelJob: PixelJob | undefined;
const pixelQueue: PixelJob[] = [];

function clearIdleTimer() {
  if (idleTimer === undefined) return;
  clearTimeout(idleTimer);
  idleTimer = undefined;
}

function scheduleIdleDispose() {
  clearIdleTimer();
  if (!sharedWorker || activePixelJob || pixelQueue.length > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (!activePixelJob && pixelQueue.length === 0) disposePixelWorker();
  }, PIXEL_WORKER_IDLE_MS);
  if (typeof idleTimer === 'object' && idleTimer && 'unref' in idleTimer) {
    (idleTimer as { unref?: () => void }).unref?.();
  }
}

export function disposePixelWorker() {
  clearIdleTimer();
  const worker = sharedWorker;
  sharedWorker = undefined;
  sharedWorkerCtor = undefined;
  if (!worker) return;
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  try { worker.terminate(); } catch {}
}

function resetPixelPipeline() {
  const active = activePixelJob;
  activePixelJob = undefined;
  const queued = pixelQueue.splice(0);
  disposePixelWorker();
  if (active && !active.done) {
    active.done = true;
    active.accepted.onExpire = undefined;
    active.resolve(null);
  }
  for (const job of queued) {
    if (job.done) continue;
    job.done = true;
    job.accepted.onExpire = undefined;
    job.resolve(null);
  }
}

thumbnailState.onReset(resetPixelPipeline);

/** Fire-and-forget from the session hook; never rejects. */
export function runThumbnailTask(accepted: AcceptedOffer): void {
  if (queueDepth >= MAX_QUEUE_DEPTH) {
    thumbnailState.skip('budget:queue-depth');
    accepted.release();
    settleOffer(accepted.context.cacheKey, false);
    return;
  }
  queueDepth++;
  // Independent bounded jobs: a stalled write cannot retain the next frame.
  setTimeout(() => { void execute(accepted).catch(() => {}).finally(() => { queueDepth = Math.max(0, queueDepth - 1); }); }, 0);
}

async function execute(accepted: AcceptedOffer): Promise<void> {
  const { owned, context, acceptedAt } = accepted;
  const key = context.cacheKey;
  let settled = false;
  const releaseOwned = accepted.release;
  const settle = (completed: boolean) => {
    if (settled) return;
    settled = true;
    releaseOwned();
    settleOffer(key, completed);
  };
  try {
    if (accepted.expired || Date.now() - acceptedAt >= THUMB_HOLD_MS) {
      thumbnailState.skip('budget:hold-timeout');
      settle(false);
      return;
    }
    const renderStart = performance.now();
    const rendered = owned.kind === 'video-sample'
      ? await encodeSample(accepted)
      : await encodePixels(accepted);
    releaseOwned();
    if (!rendered) {
      thumbnailState.skip('unsupported:render');
      log.debug('media', '首帧缩图未渲染', { kind: owned.kind, width: owned.width, height: owned.height, sourcePtsUs: context.sourcePtsUs });
      settle(false);
      return;
    }
    thumbnailState.rendered++;
    log.debug('media', '首帧缩图渲染完成', {
      key: key.slice(0, 48), width: rendered.width, height: rendered.height,
      renderMs: Math.round((performance.now() - renderStart) * 10) / 10,
    });
    const bytes='bytes' in rendered?rendered.bytes:undefined;
    const encodedBlob='blob' in rendered?rendered.blob:null;
    const byteLength=bytes?.byteLength??encodedBlob?.size??0;
    if (byteLength === 0 || byteLength > THUMB_MAX_BYTES) {
      thumbnailState.skip(byteLength === 0 ? 'encode:failed' : 'budget:encode-bytes');
      settle(false);
      return;
    }
    const record = {
      key, width: rendered.width, height: rendered.height,
      sourcePtsUs: context.sourcePtsUs, updatedAt: Date.now(),
    };
    // Local artifact first: instant display even when the server is slow,
    // offline or refusing writes. A late encode still cleans up its own
    // resources here; nothing is left for a timeout to forget.
    // Preserve the Worker-transferred JPEG allocation through persistence;
    // rebuilding a Blob and reading it back introduces an internal URL load.
    await putLocalThumbnail(bytes?{...record,bytes}:{...record,blob:encodedBlob!});
    const blob=encodedBlob??new Blob([bytes!],{type:'image/jpeg'});
    publishLocalThumbnail(key, blob);
    settle(true);
  } catch (error) {
    log.debug('media', '缩略图任务跳过', { key: key.slice(0, 48), error: error instanceof Error ? error.message : String(error) });
    settle(false);
  }
}

async function encodeSample(accepted: AcceptedOffer) {
  const rendered = renderThumbnailCanvas(accepted.owned, THUMB_MAX_EDGE);
  accepted.release();
  if (!rendered) return null;
  const blob = await encodeThumbnailCanvas(rendered.canvas);
  return { ...rendered, blob };
}

function acquirePixelWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (sharedWorker && sharedWorkerCtor !== Worker) disposePixelWorker();
  if (!sharedWorker) {
    try {
      sharedWorkerCtor = Worker;
      sharedWorker = new Worker(new URL('./pixel-worker.ts', import.meta.url), { type: 'module' });
    } catch {
      sharedWorker = undefined;
      sharedWorkerCtor = undefined;
      return null;
    }
  }
  return sharedWorker;
}

function pumpPixelQueue() {
  if (activePixelJob) return;
  while (pixelQueue.length > 0) {
    const job = pixelQueue.shift()!;
    if (job.done) continue;
    if (job.accepted.expired || !job.accepted.owned.pixels) {
      job.done = true;
      job.accepted.onExpire = undefined;
      job.resolve(null);
      continue;
    }
    const worker = acquirePixelWorker();
    if (!worker) {
      job.done = true;
      job.accepted.onExpire = undefined;
      job.resolve(null);
      continue;
    }
    clearIdleTimer();
    activePixelJob = job;
    const finish = (result: PixelResult, recycleWorker: boolean) => {
      if (job.done) return;
      job.done = true;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      job.accepted.onExpire = undefined;
      if (activePixelJob === job) activePixelJob = undefined;
      if (!recycleWorker) {
        if (sharedWorker === worker) {
          sharedWorker = undefined;
          sharedWorkerCtor = undefined;
        }
        clearIdleTimer();
        try { worker.terminate(); } catch {}
      }
      job.accepted.release();
      job.resolve(result);
      pumpPixelQueue();
    };
    job.accepted.onExpire = () => finish(null, false);
    worker.onerror = () => finish(null, false);
    worker.onmessageerror = () => finish(null, false);
    worker.onmessage = event => {
      const value = event.data;
      finish(value ? { width: value.width, height: value.height, bytes: value.bytes } : null, true);
    };
    const { description, kind, width, height, rotation, pixels } = job.accepted.owned;
    try {
      worker.postMessage({ description, kind, width, height, rotation, pixels }, [pixels.buffer as ArrayBuffer]);
    } catch {
      finish(null, false);
    }
    return;
  }
  scheduleIdleDispose();
}

function encodePixels(accepted: AcceptedOffer): Promise<PixelResult> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    const job: PixelJob = { accepted, resolve, done: false };
    accepted.onExpire = () => {
      if (job.done) return;
      job.done = true;
      accepted.onExpire = undefined;
      const idx = pixelQueue.indexOf(job);
      if (idx >= 0) pixelQueue.splice(idx, 1);
      resolve(null);
    };
    pixelQueue.push(job);
    pumpPixelQueue();
  });
}
