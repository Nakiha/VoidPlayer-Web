import { FFMPEG_INDEX_RECORD_BYTES, FFMPEG_NO_TIMESTAMP } from '../../../shared/media/indexing/ffmpeg-index-cache.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';

/** Called only after core import or export. ABI v3 preserves these two i64s,
 * including duplicate times. Untimed records remain in the analysis index. */
export function ffmpegRecordTiming(records: Uint8Array) {
  if (records.byteLength % FFMPEG_INDEX_RECORD_BYTES) throw new MediaOpenError('resource', 'FFmpeg 索引记录长度无效。');
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  const ticks: number[] = [], durations: number[] = [];
  for (let offset = 0; offset < records.byteLength; offset += FFMPEG_INDEX_RECORD_BYTES) {
    const pts = view.getBigInt64(offset, true);
    if (pts === FFMPEG_NO_TIMESTAMP) continue;
    const tick = Number(pts), duration = Number(view.getBigInt64(offset + 16, true));
    if (!Number.isSafeInteger(tick) || !Number.isSafeInteger(duration)) throw new MediaOpenError('resource', 'FFmpeg 索引时间超出安全范围。');
    ticks.push(tick);
    durations.push(duration);
  }
  return { ticks, durations };
}

/** A missing duration on the previous tail may be resolved by the first
 * timestamp in the next batch. No older entries can change. */
export function fillFrameTimes(ticks: number[], durations: number[], relativeUs: number[], durationsUs: number[],
  firstTick: number, toUs: (tick: number) => number) {
  const start = relativeUs.length, origin = toUs(firstTick);
  for (let i = Math.max(0, start - 1); i < ticks.length; i++) {
    if (i >= start) relativeUs.push(toUs(ticks[i]) - origin);
    const declared = toUs(durations[i]);
    durationsUs[i] = declared > 0 ? declared : i + 1 < ticks.length ? toUs(ticks[i + 1] - ticks[i])
      : i ? toUs(ticks[i] - ticks[i - 1]) : 0;
  }
}
