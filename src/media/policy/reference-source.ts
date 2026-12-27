import { acceptFrame, acceptFrames, checkedFrames, withFrameAccess } from '../source-view.ts';
import type { MediaSource, DecodedFrame } from '../contract.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import { hdrTransfer } from '../../../shared/color/hdr-policy.ts';
const isHdrTransfer = (transfer: string | null | undefined) => hdrTransfer(transfer) !== null;
import { resolveYuvColor } from '../../../shared/color/yuv-color.ts';
import { contextLog } from '../../logging/log.ts';

/** Give the verified origin frame to the session's first presentation. */
export function offerVerifiedFrame(source: MediaSource, firstFrame: DecodedFrame): MediaSource {
  let pending: DecodedFrame | undefined = firstFrame;
  const release = () => {
    const frame = pending;
    pending = undefined;
    try { frame?.close(); } catch {}
  };
  return withFrameAccess(source, {
    async frameAt(ptsUs) {
      if (pending && ptsUs === 0) {
        const frame = pending;
        pending = undefined;
        return frame;
      }
      release();
      return source.frameAt(ptsUs);
    },
    dispose() { release(); source.dispose(); },
  });
}

/** Common frame contract, independent of container, input location and decoder. */
export function referenceSource(source: MediaSource): MediaSource {
  const verify = (frame: DecodedFrame) => {
    if (frame.kind !== 'yuv' || !resolveYuvColor(frame.description).supported) {
      const hdr = isHdrTransfer(frame.description.color.transfer) || isHdrTransfer(source.info.color?.transfer);
      throw new MediaOpenError('decode', hdr
        ? '自有色彩需要标签明确的高位深 BT.2100 原始平面，无法处理此 HDR 资源。请尝试“浏览器色彩”。'
        : '自有色彩无法处理此视频的像素格式或颜色信息。请在“色彩与解码”中切换为“浏览器色彩”后重试。', hdr ? 'reference-hdr-unsupported' : 'reference-format-unsupported');
    }
    return frame;
  };
  return withFrameAccess(source, {
    frameAt: async pts => acceptFrame(await source.frameAt(pts), verify),
    framesAfter: async (pts, count) => acceptFrames(await source.framesAfter(pts, count), verify),
    framesFrom: pts => checkedFrames(source.framesFrom(pts), verify),
    framesFollowing: source.framesFollowing ? pts => checkedFrames(source.framesFollowing!(pts), verify) : undefined,
  });
}

export async function admitReferenceSource(source: MediaSource, software: () => Promise<MediaSource>, depth: number): Promise<MediaSource> {
  if (source.info.decoder !== 'webcodecs') return referenceSource(source);

  let candidate = source;
  let candidateDisposed = false;
  let witness: MediaSource | undefined;
  let reference: DecodedFrame | undefined;
  let probe: DecodedFrame | undefined;
  let returnWitness = false;
  const disposeCandidate = () => {
    if (candidateDisposed) return;
    candidateDisposed = true;
    candidate.dispose();
  };

  try {
    witness = referenceSource(await software());
    reference = await witness.frameAt(0);
    try {
      const { nativeYuvSource, verifyNativeWitness } = await import('../decoding/native-yuv-source.ts');
      candidate = referenceSource(nativeYuvSource(source, depth, reference.description.yuv?.chromaLocation ?? null));
      probe = await candidate.frameAt(0);
      verifyNativeWitness(probe, reference);
      const firstFrame = probe;
      probe = undefined;
      return offerVerifiedFrame(candidate, firstFrame);
    } catch (error) {
      // A successful software first frame is already the fallback source. If
      // native readback or its witness check fails, keep it instead of opening
      // and indexing the same media a second time.
      if (!(error instanceof MediaOpenError) || error.stage !== 'decode') throw error;
      disposeCandidate();
      returnWitness = true;
      contextLog().warn('media', '硬件首帧核验失败，复用已就绪的软件解码源', {
        error: error instanceof Error ? error.message : String(error),
      });
      const firstFrame = reference!;
      reference = undefined;
      return offerVerifiedFrame(witness!, firstFrame);
    } finally {
      probe?.close();
      reference?.close();
    }
  } catch (error) {
    disposeCandidate();
    throw error;
  } finally {
    if (!returnWitness) witness?.dispose();
  }
}
