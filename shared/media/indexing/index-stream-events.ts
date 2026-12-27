import { isRecord, oneOf } from '../../utils/values.ts';
import type { MediaIndexRecordManifest, MediaIndexScanProgress } from './media-index-types.ts';

export const INDEX_STREAM_BATCH_BYTES = 64 * 1024;
export const RECORD_STATES = ['building', 'streaming', 'complete', 'failed'] as const;

type Manifest = { type: 'manifest'; protocol: 1; epoch: number; kind: string; batchBytes: number };
export type BuildingManifest = Manifest & { state: 'building'; buildId?: string };
export type TransferManifest = Manifest & {
  state: 'complete'; encoding: 'json-utf8-base64'; totalBytes: number; lastSeq: number;
};
export type RecordManifest = MediaIndexRecordManifest & {
  type: 'manifest'; protocol: 2; encoding: 'ffmpeg-records-base64';
  frames?: number; scannedBytes?: number; stablePresentationUs?: number;
};
export type RecordBatch = {
  type: 'batch'; seq: number; data: string; buildId: string; safePresentationUs: number; count: number;
};
export type RecordComplete = {
  type: 'complete'; lastSeq: number; buildId: string; frames: number; stablePresentationUs: number;
};
export type IndexStreamEvent = BuildingManifest | TransferManifest | RecordManifest | RecordBatch | RecordComplete
  | { type: 'batch'; seq: number; data: string; buildId?: never; safePresentationUs?: null }
  | { type: 'complete'; lastSeq: number; totalBytes: number; buildId?: never }
  | { type: 'reset'; protocol?: 2; buildId: string }
  | ({ type: 'progress'; phase: 'scan'; tsBatch?: unknown } & MediaIndexScanProgress)
  | { type: 'progress'; phase: 'transfer'; seq: number; bytesSent: number; totalBytes?: number }
  | { type: 'error'; message: string; code?: string; buildId?: string };

export function indexInteger(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

const optionalCount = (value: unknown) => value === undefined || indexInteger(value);
const optionalText = (value: unknown) => value === undefined || typeof value === 'string';

/** Check a single wire event. The consumer separately enforces the active
 * protocol, build identity, sequence, byte budget and presentation watermark. */
export function isIndexStreamEvent(event: unknown): event is IndexStreamEvent {
  if (!isRecord(event)) return false;
  switch (event.type) {
    case 'manifest': {
      if (!indexInteger(event.epoch) || typeof event.kind !== 'string') return false;
      if (event.protocol === 1) {
        if (event.batchBytes !== INDEX_STREAM_BATCH_BYTES) return false;
        if (event.state === 'building') return optionalText(event.buildId);
        return event.state === 'complete' && event.encoding === 'json-utf8-base64'
          && indexInteger(event.totalBytes, 1) && indexInteger(event.lastSeq)
          && event.lastSeq === Math.ceil(event.totalBytes / INDEX_STREAM_BATCH_BYTES) - 1;
      }
      const { identity } = event;
      return event.protocol === 2 && event.kind === 'ffmpeg' && event.encoding === 'ffmpeg-records-base64'
        && oneOf(event.state, RECORD_STATES) && typeof event.buildId === 'string' && indexInteger(event.lastSeq, -1)
        && isRecord(identity) && identity.kind === 'ffmpeg' && typeof identity.streamKey === 'string'
        && indexInteger(identity.schemaVersion) && typeof identity.indexerBuild === 'string' && isRecord(event.metadata)
        && indexInteger(event.recordBytes, 1) && optionalCount(event.frames) && optionalCount(event.scannedBytes)
        && optionalCount(event.stablePresentationUs);
    }
    case 'batch':
      if (!indexInteger(event.seq) || typeof event.data !== 'string') return false;
      if (event.buildId === undefined) return event.count === undefined && event.safePresentationUs == null;
      return typeof event.buildId === 'string' && indexInteger(event.count, 1) && indexInteger(event.safePresentationUs);
    case 'progress':
      if (event.phase === 'scan') return indexInteger(event.packets) && indexInteger(event.scannedBytes)
        && indexInteger(event.totalBytes, event.scannedBytes) && optionalCount(event.bytesRead);
      return event.phase === 'transfer' && indexInteger(event.seq) && indexInteger(event.bytesSent) && optionalCount(event.totalBytes);
    case 'complete':
      if (!indexInteger(event.lastSeq, -1)) return false;
      if (event.buildId === undefined) return indexInteger(event.totalBytes) && event.frames === undefined && event.stablePresentationUs === undefined;
      return typeof event.buildId === 'string' && indexInteger(event.frames) && indexInteger(event.stablePresentationUs);
    case 'reset':
      return (event.protocol === undefined || event.protocol === 2) && typeof event.buildId === 'string';
    case 'error':
      return typeof event.message === 'string' && optionalText(event.code) && optionalText(event.buildId);
    default: return false;
  }
}
