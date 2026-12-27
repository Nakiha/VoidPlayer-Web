import type { DecodedFrame } from '../media/contract.ts';
import type { FrameDescription } from '../../shared/media/frame-description.ts';

export interface PresentationResources {
  reserve(kind: 'frames' | 'readback', bytes: number, essential: boolean): (() => void) | null;
}

/** Detach the mutable parts that can be recycled or relabelled by an adapter. */
export function snapshotDescription(d: FrameDescription): FrameDescription {
  const copy = { ...d, visibleRect: { ...d.visibleRect }, color: { ...d.color } };
  if (d.sourceColor) copy.sourceColor = { ...d.sourceColor };
  if (d.yuv) copy.yuv = { ...d.yuv, planes: d.yuv.planes.map(plane => ({ ...plane })) };
  return copy;
}

/** One independently owned frame per displayed canvas; never reads GPU pixels. */
export function retainPresentationFrame(frame: DecodedFrame, resources?: PresentationResources): DecodedFrame {
  const bytes = frame.pixels?.byteLength ?? frame.byteSize ?? frame.width * frame.height * 4;
  const release = resources?.reserve('frames', bytes, true);
  let sample: DecodedFrame['sample'], closed = false;
  let shared: DecodedFrame | undefined;
  try {
    if (frame.pixels && frame.retain) {
      shared = frame.retain();
      return {...shared, description: snapshotDescription(frame.description),
        rotation: frame.rotation ?? frame.sample?.rotation ?? 0,
        close() {
          if (closed) return;
          closed = true;
          try { shared!.close(); } finally { release?.(); }
        },
      };
    }
    sample = frame.kind === 'video-sample' ? frame.sample?.clone() : undefined;
    return {
      ...frame, description: snapshotDescription(frame.description), sample, pixels: frame.pixels?.slice(), byteSize: bytes,
      rotation: frame.rotation ?? frame.sample?.rotation ?? 0,
      close() {
        if (closed) return;
        closed = true;
        try { sample?.close(); } finally { release?.(); }
      },
    };
  } catch (error) {
    shared?.close(); sample?.close(); release?.(); throw error;
  }
}
