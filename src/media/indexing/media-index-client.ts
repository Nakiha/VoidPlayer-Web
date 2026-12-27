import { FLV_MEDIA_INDEX_IDENTITY } from '../../../shared/media/indexing/media-index-identity.ts';
import type { MediaIndexIdentity, MediaIndexKind } from '../../../shared/media/indexing/media-index-identity.ts';
import { decodeIndexBase64 } from './index-stream-encoding.ts';
import { IndexStreamTransport } from './index-stream-transport.ts';
import type { IndexStreamEventResult, IndexStreamFailure } from './index-stream-transport.ts';
import { FfmpegIndexConsumer } from './ffmpeg-index-consumer.ts';
import type { MediaIndexClientTrace, MediaIndexRecordBatch, MediaIndexRecordManifest, MediaIndexScanProgress, ServerIndexResult } from '../../../shared/media/indexing/media-index-types.ts';
import { indexInteger, isIndexStreamEvent } from '../../../shared/media/indexing/index-stream-events.ts';
import type { BuildingManifest, TransferManifest } from '../../../shared/media/indexing/index-stream-events.ts';
import { isRecord } from '../../../shared/utils/values.ts';
export type { MediaIndexClientTrace, MediaIndexRecordBatch, MediaIndexRecordManifest, MediaIndexScanProgress, ServerIndexResult } from '../../../shared/media/indexing/media-index-types.ts';

function indexDocument(bytes: Uint8Array, manifest?: TransferManifest): ServerIndexResult | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isRecord(value) || !indexInteger(value.epoch) || !Object.hasOwn(value, 'index')) return null;
    if (manifest && value.epoch !== manifest.epoch) return null;
    return { epoch: value.epoch, index: value.index };
  } catch { return null; }
}

function sameManifest(a: TransferManifest, b: TransferManifest): boolean {
  return a.protocol === b.protocol && a.epoch === b.epoch && a.kind === b.kind
    && a.encoding === b.encoding && a.totalBytes === b.totalBytes
    && a.batchBytes === b.batchBytes && a.lastSeq === b.lastSeq;
}

export class MediaIndexClient {
  private controller = new AbortController();
  private endpoint?: string;
  private requestBuild = false;
  private lookup: Promise<ServerIndexResult | null>;
  private serverFailure?: IndexStreamFailure;
  private transport: IndexStreamTransport;
  private ffmpegConsumer?: FfmpegIndexConsumer;
  private readonly kind: MediaIndexKind;
  private readonly maxBytes: number;
  onTsBatch?: (value: unknown, buildId: string, size: number) => void;
  private readonly onScanProgress?: (progress: MediaIndexScanProgress) => void;
  private readonly traceStartedAt = performance.now();
  private trace: Partial<MediaIndexClientTrace> = {};
  constructor(url: string | undefined, kind: MediaIndexKind, maxBytes: number, idleTimeoutMs = 120000, requestBuild = false, identity?: MediaIndexIdentity, onScanProgress?: (progress: MediaIndexScanProgress) => void, onRecordManifest?: (manifest: MediaIndexRecordManifest) => void, onRecordBatch?: (batch: MediaIndexRecordBatch) => void, onRecordComplete?: (manifest: MediaIndexRecordManifest, frames: number) => void) {
    this.kind = kind;
    this.maxBytes = maxBytes;
    this.onScanProgress = onScanProgress;
    this.ffmpegConsumer = kind === 'ffmpeg' ? new FfmpegIndexConsumer({
      identity, maxBytes, startedAt: this.traceStartedAt, onScanProgress,
      onRecordManifest, onRecordBatch, onRecordComplete,
    }) : undefined;
    if (url) {
      try {
        const source = new URL(url, globalThis.location?.href);
        if (/^\/api\/media\/[0-9a-f]{24}\/content$/.test(source.pathname) && source.searchParams.has('v')) {
          source.pathname = source.pathname.replace(/\/content$/, '/frame-index');
          source.searchParams.set('kind', kind);
          const resolvedIdentity = identity ?? (kind === 'flv' ? FLV_MEDIA_INDEX_IDENTITY : undefined);
          if (resolvedIdentity) {
            source.searchParams.set('stream', resolvedIdentity.streamKey);
            source.searchParams.set('schema', String(resolvedIdentity.schemaVersion));
            source.searchParams.set('indexer', resolvedIdentity.indexerBuild);
          }
          this.requestBuild = requestBuild;
          this.endpoint = source.href;
        }
      } catch { /* local files and arbitrary URLs have no cache API */ }
    }
    this.transport = new IndexStreamTransport({ idleTimeoutMs, maxBytes, signal: this.controller.signal });
    this.lookup = this.load().catch(() => null).finally(() => this.ffmpegConsumer?.releaseValidation());
  }

  private async load(): Promise<ServerIndexResult | null> {
    if (!this.endpoint) return null;
    if (this.requestBuild) {
      const command = new URL(this.endpoint); command.pathname += '/build';
      const response = await fetch(command,{method:'POST',headers:{origin:command.origin,'x-voidplayer-action':'frame-index','content-type':'application/json'},body:'{}',
        signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(15000)]),redirect:'error',cache:'no-store'});
      if (!response.ok) {
        this.serverFailure = await this.transport.readFailure(response);
        return null;
      }
      await response.body?.cancel();
    }
    let manifest: TransferManifest | undefined, building: BuildingManifest | undefined;
    let transferBytes = new Uint8Array(0);
    let receivedBytes = 0, lastSeq = -1;
    const consume = (event: unknown): IndexStreamEventResult => {
      if (!isIndexStreamEvent(event)) return 'stop';
      if (event.type === 'error') {
        this.serverFailure = { code: event.code?.slice(0, 100), message: event.message.slice(0, 4096) };
        return 'stop';
      }
      if (!building && !manifest && this.ffmpegConsumer) {
        const result = this.ffmpegConsumer.accept(event);
        if (result !== 'unhandled') return result;
        if (this.ffmpegConsumer.isActive) return 'stop';
      }
      switch (event.type) {
        case 'manifest':
          if (event.protocol !== 1 || event.kind !== this.kind || (building && event.epoch !== building.epoch)) return 'stop';
          if (event.state === 'building') {
            if (manifest || (building && building.buildId !== event.buildId)) return 'stop';
            building = event;
            return 'continue';
          }
          if (event.totalBytes > this.maxBytes || (manifest && !sameManifest(manifest, event))) return 'stop';
          if (!manifest) transferBytes = new Uint8Array(event.totalBytes);
          manifest = event;
          return 'continue';
        case 'batch': {
          if (event.buildId !== undefined || !manifest || event.seq !== lastSeq + 1 || event.seq > manifest.lastSeq) return 'stop';
          const bytes = decodeIndexBase64(event.data);
          const expected = Math.min(manifest.batchBytes, manifest.totalBytes - event.seq * manifest.batchBytes);
          if (bytes.byteLength !== expected || receivedBytes + bytes.byteLength > manifest.totalBytes) return 'stop';
          transferBytes.set(bytes, event.seq * manifest.batchBytes);
          receivedBytes += bytes.byteLength;
          this.trace.firstIndexBatchMs ??= performance.now() - this.traceStartedAt;
          lastSeq = event.seq;
          return 'continue';
        }
        case 'progress':
          if (event.phase === 'transfer') {
            if (!manifest || event.seq > lastSeq || event.bytesSent > receivedBytes ||
              (event.totalBytes !== undefined && event.totalBytes !== manifest.totalBytes)) return 'stop';
            return 'continue';
          }
          if ((!building && !manifest) || (building && !event.totalBytes)) return 'stop';
          if (this.kind === 'js-ts' && event.tsBatch && building?.buildId && !manifest)
            this.onTsBatch?.(event.tsBatch, building.buildId, event.totalBytes);
          try { this.onScanProgress?.({ packets: event.packets, scannedBytes: event.scannedBytes, totalBytes: event.totalBytes }); }
          catch { /* Progress reporting must not interrupt index transfer. */ }
          return 'continue';
        case 'complete':
          if (event.buildId !== undefined || !manifest || event.lastSeq !== manifest.lastSeq || lastSeq !== manifest.lastSeq ||
            event.totalBytes !== manifest.totalBytes || receivedBytes !== manifest.totalBytes) return 'stop';
          this.trace.indexCompleteMs = performance.now() - this.traceStartedAt;
          return 'complete';
        default: return 'stop';
      }
    };

    const transportResult = await this.transport.read(this.endpoint, {
      cursor: () => this.ffmpegConsumer?.isActive ? this.ffmpegConsumer.cursor() : { after: lastSeq },
      onEvent: consume,
    });
    if ('failure' in transportResult && transportResult.failure) this.serverFailure = transportResult.failure;
    if (transportResult.status === 'legacy') {
      if (this.ffmpegConsumer?.isActive || manifest || building) return null;
      return indexDocument(transportResult.bytes);
    }
    if (transportResult.status !== 'complete') return null;
    if (this.ffmpegConsumer?.isActive) return this.ffmpegConsumer.result();
    return manifest ? indexDocument(transferBytes, manifest) : null;
  }

  get hasEndpoint(): boolean { return !!this.endpoint; }
  get failureReason(){return this.serverFailure?{...this.serverFailure}:undefined;}

  async read() {
    const result = await this.lookup;
    return result?.index ?? null;
  }

  diagnostics(): MediaIndexClientTrace {
    const trace = { ...this.transport.diagnostics(), ...this.ffmpegConsumer?.diagnostics(), ...this.trace };
    return { ...trace, ...(trace.indexIdentity ? { indexIdentity: { ...trace.indexIdentity } } : {}) } as MediaIndexClientTrace;
  }

  async save(index: unknown) {
    const result = await this.lookup;
    if (!this.endpoint || !result || this.controller.signal.aborted) return;
    const body = JSON.stringify({ epoch: result.epoch, kind: this.kind, index });
    if (body.length > this.maxBytes) return;
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-voidplayer-action': 'frame-index' },
      body,
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15000)]),
    });
    await response.body?.cancel();
  }

  close() { this.controller.abort(); }
}
