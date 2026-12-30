import type { FrameDescription } from '../../../shared/media/frame-description.ts';

/** The composition root supplies the consumer's current resource demand.
 * Decoders consult it while pulling a frame, inside existing backpressure. */
let nativeDemand = () => false;
export const needsNativeFrameResource = () => nativeDemand();
export function configureFrameResourceDemand(demand: () => boolean) {
  nativeDemand = demand;
}

/** Extra frames for about 100 ms of readback jitter, capped per track. */
export function nativeReadbackReserve(d: FrameDescription | undefined, durationUs: number) {
  if (d?.yuv?.bitDepth !== 8 || (d.format !== 'NV12' && d.format !== 'I420') ||
      d.byteLengthEstimated || !(d.byteLength > 0) || !(durationUs > 0)) return 0;
  const count = Math.min(6, Math.round(100_000 / durationUs), Math.floor(20 * 1024 * 1024 / d.byteLength));
  return count >= 2 ? count : 0;
}
