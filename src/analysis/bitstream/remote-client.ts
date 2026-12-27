import { isRecord } from '../../../shared/utils/values.ts';
import { BUDGET } from '../../../shared/analysis/bitstream/contract.ts';
import type { AnalysisGop, AnalysisTarget, AnalysisRangeTarget, AnalysisStreamTarget, SourcePictureKey } from '../../../shared/analysis/bitstream/contract.ts';
import type { AnalysisCounters } from '../../../shared/analysis/bitstream/counters.ts';
import type { DemandPlan } from '../../../shared/analysis/bitstream/demand.ts';
import { AnalysisFailure, restoreFailure } from '../../../shared/analysis/bitstream/failure.ts';
import { validateSummaryPacket, readSummaryStatus, readBoundedResponse, decodeProduct, validateOutput, PRODUCT_LIMIT } from '../../../shared/analysis/bitstream/products.ts';
import type { AnalysisOutput } from '../../../shared/analysis/bitstream/products.ts';
import type { StreamProgress } from '../../../shared/analysis/bitstream/stream.ts';
import { AnalysisPollingBudget } from '../../../shared/analysis/bitstream/task-pool.ts';
import { referenceVersion } from '../../../shared/media/io/media-reference.ts';
import type { MediaSource } from '../../media/contract.ts';

type Range = AnalysisRangeTarget | AnalysisStreamTarget;
type RemoteSink = {
  queued(queued: boolean, counters?: AnalysisCounters): void;
  streamBuildId(): string | undefined;
  acceptPlan(plan: DemandPlan, target: Range): void;
  batch(consume: () => void): void;
  cached(picture: SourcePictureKey, buildId: string, target: Range): AnalysisOutput | null | undefined;
};

const action = { 'x-voidplayer-action': 'bitstream-analysis' };
type Chunk = {
  id: string; url: string; cursor: number; picture?: SourcePictureKey; au?: number; product?: string; gop?: AnalysisGop;
  cachedGop?: unknown; summaryBatch?: unknown; startCursor?: unknown; cached?: unknown;
};
type TaskStatus = {
  state: string; seq: number; reason?: unknown; error?: string; result?: unknown; resultUrl?: string;
  counters?: AnalysisCounters; progress?: StreamProgress; plan?: DemandPlan;
  buildId?: string; published?: number; chunks?: Chunk[];
};

async function taskStatus(response: Response, signal: AbortSignal): Promise<TaskStatus> {
  signal.throwIfAborted();
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) throw new AnalysisFailure('cancelled', 'Analysis lease expired');
    throw new AnalysisFailure('internal-error', `Analysis status failed (${response.status})`);
  }
  const value = await readSummaryStatus(response).catch(error => {
    signal.throwIfAborted();
    if (error instanceof SyntaxError) throw new AnalysisFailure('internal-error', 'Invalid analysis status JSON');
    throw error;
  });
  if (!isRecord(value) || typeof value.state !== 'string' || !Number.isSafeInteger(value.seq)
    || (value.error != null && typeof value.error !== 'string') || (value.plan != null && !isRecord(value.plan))
    || (value.counters != null && !isRecord(value.counters)) || (value.progress != null && !isRecord(value.progress))) {
    throw new AnalysisFailure('internal-error', 'Invalid analysis task status');
  }
  // The poll budget checks transitions. The consumer validates plan, source
  // identity, transport cursor and product contents before publishing them.
  return value as TaskStatus;
}

function unsupportedResult(value: unknown, blocks: boolean): AnalysisOutput {
  if (!isRecord(value)) throw new Error('Invalid unsupported analysis result');
  if (blocks) {
    if (value.product !== 'blocks' || value.confidence !== 'partial' || value.validatedBlockCount !== 0
      || value.payload !== null || value.emptyPayload !== true) throw new Error('Invalid unsupported product framing');
    const { emptyPayload, ...product } = value;
    value = { ...product, payload: new ArrayBuffer(0) };
  }
  const output = value as AnalysisOutput;
  validateOutput(output);
  return output;
}

async function lease(source: MediaSource, target: AnalysisTarget | Range, signal: AbortSignal) {
  const url = source.info.source!.url;
  const base = new URL(url, location.href);
  base.pathname = base.pathname.replace(/\/content$/, '') + '/bitstream-analysis/requests';
  const response = await fetch(base, {
    method: 'POST', headers: { ...action, 'content-type': 'application/json' }, signal,
    body: JSON.stringify({
      version: referenceVersion(url),
      target: { ...target, ...(source.bitstreamIndexIdentity ? { indexIdentity: source.bitstreamIndexIdentity } : {}) },
    }),
  });
  const body = await readSummaryStatus(response).catch(error => {
    signal.throwIfAborted();
    if (response.ok && error instanceof AnalysisFailure) throw error;
    return null;
  });
  if (!response.ok) throw restoreFailure(isRecord(body) ? body.reason : null, `Server analysis unavailable (${response.status})`);
  if (!isRecord(body) || typeof body.requestId !== 'string' || !/^[\w-]{1,128}$/.test(body.requestId))
    throw new AnalysisFailure('internal-error', 'Invalid analysis request identifier');
  const endpoint = new URL(`/api/bitstream-analysis/requests/${body.requestId}`, base).href;
  return {
    base, status: new URL(endpoint),
    release() { void fetch(new URL(endpoint), { method: 'DELETE', headers: action, keepalive: true }).catch(() => {}); },
  };
}

function nextPoll(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 200);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** One HTTP lease per task. The session owns all cached products and progress. */
export class RemoteAnalysisClient {
  private sink: RemoteSink;
  constructor(sink: RemoteSink) { this.sink = sink; }
  async range(
    source: MediaSource,
    target: AnalysisRangeTarget | AnalysisStreamTarget,
    signal: AbortSignal,
    consume: (result: AnalysisOutput, coverage?:boolean) => void,
    onProgress?: (progress: StreamProgress) => void,
  ) {
    const { base, status, release } = await lease(source, target, signal);
    const seen = new Set<string>();
    let cursor = 0;
    const stream = 'mode' in target;
    const budget = new AnalysisPollingBudget(stream);
    if (stream && target.product === 'summary') status.searchParams.set('pack', 'summary');
    try {
      for (;;) {
        if (stream) status.searchParams.set('after', String(cursor));
        signal.throwIfAborted();
        const response = await fetch(status, { signal, cache: 'no-store' });
        const state = await taskStatus(response, signal);
        signal.throwIfAborted();
        budget.observe(state);
        if (stream && (typeof state.buildId !== 'string' || state.buildId !== this.sink.streamBuildId())) throw new Error('Stream status build identity mismatch');
        if (stream && (!Number.isSafeInteger(state.published) || state.published! < cursor)) throw new Error('Invalid stream status cursor');
        if (state.plan) this.sink.acceptPlan(state.plan, target);
        if (state.progress) onProgress?.(state.progress);
        this.sink.queued(state.state === 'queued', state.counters);
        if (!Array.isArray(state.chunks) || state.chunks.length > 32 || !state.chunks.every(isRecord))
          throw new Error('Invalid analysis chunk manifest');
        let restoredGop = false;
        for (const chunk of state.chunks) {
          if (chunk.cachedGop !== undefined || chunk.summaryBatch !== undefined) {
            if (!stream || target.product !== 'summary') throw Error('Unexpected summary transport');
            const packet = validateSummaryPacket(chunk, { cursor, published: state.published!, sourceVersion: target.sourceVersion,
              buildId: state.buildId!, indexIdentity: target.indexIdentity });
            this.sink.batch(() => { for (const output of packet.results) consume(output, packet.cached); });
            cursor = packet.cursor; budget.progress(); restoredGop = true;
            continue;
          }
          if (typeof chunk.id !== 'string' || typeof chunk.url !== 'string') throw new Error('Invalid analysis chunk address');
          if (stream) {
            if (chunk.cursor !== cursor + 1) throw new Error('Invalid stream cursor');
          } else if (seen.has(chunk.id)) continue;
          if (stream && chunk.picture && chunk.picture.au === chunk.au && chunk.picture.sourceVersion === target.sourceVersion
            && chunk.product === target.product && typeof state.buildId === 'string') {
            const hit = this.sink.cached(chunk.picture, state.buildId, target);
            if (hit) {
              consume({ ...hit, ...(chunk.gop ? { gop: chunk.gop } : {}) }, true);
              cursor = chunk.cursor;
              budget.progress();
              continue;
            }
          }
          const url = new URL(chunk.url, base);
          if (url.origin !== base.origin)
            throw new Error('Invalid analysis chunk origin');
          const response = await fetch(url, { signal });
          if (!response.ok) throw new Error(`Analysis chunk failed (${response.status})`);
          const bytes = await readBoundedResponse(response, target.product ? PRODUCT_LIMIT.frame : BUDGET.resultBytes);
          const output = target.product ? await decodeProduct(bytes) : JSON.parse(new TextDecoder().decode(bytes));
          signal.throwIfAborted();
          consume(stream && chunk.gop ? { ...output, gop: chunk.gop } : output);

          if (stream) cursor = chunk.cursor; else seen.add(chunk.id);
          budget.progress();
        }
        if (state.state === 'complete' && (!stream || cursor === state.published)) return;
        if (state.state === 'unsupported' && state.result) {
          consume(unsupportedResult(state.result, target.product === 'blocks'));
          return;
        }
        if (['error', 'cancelled', 'limited', 'unsupported'].includes(state.state)) {
          // Partial analysis can finish with several pages of valid results
          // still waiting to be consumed. Keep them before reporting failure.
          if (stream && cursor < state.published! && state.chunks.length) continue;
          throw restoreFailure(
            state.reason,
            state.error ?? 'Analysis cancelled',
          );
        }
        if (!restoredGop) await nextPoll(signal);
      }
    } finally {
      release();
    }
  }
  async picture(
    source: MediaSource,
    target: AnalysisTarget,
    signal: AbortSignal,
  ): Promise<AnalysisOutput> {
    const { base, status, release } = await lease(source, target, signal);
    const budget = new AnalysisPollingBudget(false);
    try {
      for (;;) {
        signal.throwIfAborted();
        const response = await fetch(status, { signal, cache: 'no-store' });
        const state = await taskStatus(response, signal);
        signal.throwIfAborted();
        budget.observe(state);
        this.sink.queued(state.state === 'queued', state.counters);
        if (state.state === 'unsupported' && state.result) {
          return unsupportedResult(state.result, target.product === 'blocks');
        }
        if (
          ['error', 'cancelled', 'limited', 'unsupported'].includes(state.state)
        )
          throw restoreFailure(
            state.reason,
            state.error ?? 'Analysis cancelled',
          );
        if (state.state === 'complete') {
          if (typeof state.resultUrl !== 'string') throw new Error('Missing analysis result URL');
          const resultURL = new URL(state.resultUrl, base);
          if (resultURL.origin !== base.origin)
            throw new Error('Invalid analysis result origin');
          const response = await fetch(resultURL, { signal });
          if (!response.ok)
            throw new Error(`Analysis result failed (${response.status})`);
          const bytes = await readBoundedResponse(response, target.product ? PRODUCT_LIMIT.frame : BUDGET.resultBytes);
          signal.throwIfAborted();
          return target.product ? await decodeProduct(bytes) : JSON.parse(new TextDecoder().decode(bytes));
        }
        await nextPoll(signal);
      }
    } finally {
      release();
    }
  }
}
