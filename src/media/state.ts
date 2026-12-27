import { sameData } from '../../shared/utils/values.ts';
import type { MediaInfo } from '../../shared/media/types.ts';
import type { DecodedFrame, MediaInfoChange, MediaSource } from './contract.ts';
import { contextLog } from '../logging/log.ts';
export type { MediaInfoChange } from './contract.ts';
/** Single update boundary for source metadata. Stable info identity preserves
 * catalog references; events carry detached snapshots of exactly this change. */
export function updateMediaInfo(source: Pick<MediaSource, 'info' | 'onInfoChange'>, patch: Partial<MediaInfo>,
  reason: MediaInfoChange['reason'], notify = true): boolean {
  const changed = (Object.keys(patch) as (keyof MediaInfo)[]).filter(key =>
    key !== 'metadataRevision' && !sameData(source.info[key], patch[key]));
  if (!changed.length) return false;
  const before = notify && source.onInfoChange ? structuredClone(source.info) : undefined;
  const values: Record<string, unknown> = {};
  for (const key of changed) values[key] = structuredClone(patch[key]);
  Object.assign(source.info, values);
  const revision = source.info.metadataRevision = (source.info.metadataRevision ?? 0) + 1;
  contextLog().info('media', '元数据变更', { mediaId: source.info.id, revision, reason, changed, values });
  if (before) source.onInfoChange?.({ revision, reason, changed, before, after: structuredClone(source.info) });
  return true;
}
/** Called only by session when a frame is actually presented, never by prefetch. */
export function recordPresentedFrame(source: MediaSource, frame: DecodedFrame): boolean {
  const d = frame.description, info = source.info;
  // No patch, diagnostics or observer snapshots for another frame with the
  // same layout. Inputs are independently owned, and some decoders reuse them.
  if (info.width === frame.width && info.height === frame.height && info.decodedPixelFormat === d.format &&
      (d.sourcePixelFormat === undefined || info.pixelFormat === d.sourcePixelFormat) &&
      (!d.sourceColor || (info.colorSource === (d.sourceColorOrigin ?? 'decoder') && sameData(info.color, d.sourceColor))) &&
      sameData(info.output, d) && sameData(info.presentation, frame.presentation)) return false;
  return updateMediaInfo(source,{width:frame.width,height:frame.height,output:d,decodedPixelFormat:d.format,
    presentation:frame.presentation,
    ...(d.sourcePixelFormat!==undefined?{pixelFormat:d.sourcePixelFormat}:{}),
    ...(d.sourceColor?{color:d.sourceColor,colorSource:d.sourceColorOrigin??'decoder'}:{})},'presented-frame',false);
}
