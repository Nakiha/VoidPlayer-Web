import { abortableLoad } from '../../shared/media/io/media-abort.ts';
import type { DecodedFrame, MediaSource } from '../media/contract.ts';

/** Return an owned presentation neighbour. Packet timestamps, codec frame
 * rates and duration estimates cannot establish which frame will be shown. */
export async function adjacentOffsetFrame(source: MediaSource, direction: -1 | 1, signal: AbortSignal,
  currentPtsUs: number, draftLocalUs?: number): Promise<DecodedFrame | null> {
  signal.throwIfAborted();
  let ptsUs = currentPtsUs;
  if (draftLocalUs !== undefined) {
    const target = Math.max(0, Math.min(source.info.durationUs - 1, draftLocalUs));
    const base = await abortableLoad(source.frameAt(target), signal, late => late.close());
    try { ptsUs = base.ptsUs; } finally { base.close(); }
    signal.throwIfAborted();
  }
  if (direction < 0) {
    if (ptsUs <= 0) return null;
    const frame = await abortableLoad(source.frameAt(ptsUs - 1), signal, late => late.close());
    if (frame.ptsUs < ptsUs) return frame;
    frame.close();
    return null;
  }
  const frames = await abortableLoad(source.framesAfter(ptsUs, 1), signal, late => {
    for (const frame of late) frame.close();
  });
  const next = frames.find(frame => frame.ptsUs > ptsUs);
  for (const frame of frames) if (frame !== next) frame.close();
  return next ?? null;
}
