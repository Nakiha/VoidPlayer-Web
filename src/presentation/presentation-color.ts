import type { HdrPreviewPolicy } from '../../shared/color/hdr-policy.ts';
import { resolveYuvColor } from '../../shared/color/yuv-color.ts';
import type { ColorInfo } from '../../shared/color/color-info.ts';
import type { FrameDescription } from '../../shared/media/frame-description.ts';

/** HDR transfer identities shared by policy, GPU admission and UI tags.
 * Canonical resources use 'pq'/'hlg'; the 'smpte2084'/'arib-std-b67' spellings
 * are tolerated because ffprobe and some browser color spaces use them. */
export const isHdrTransfer = (transfer: string | null | undefined) =>
  transfer === 'pq' || transfer === 'hlg' || transfer === 'smpte2084' || transfer === 'arib-std-b67';

function sameTags(a?: ColorInfo, b?: ColorInfo): boolean {
  return a === b || !!a && !!b && a.matrix === b.matrix && a.fullRange === b.fullRange &&
    a.transfer === b.transfer && a.primaries === b.primaries;
}

/** Compare all inputs to the diagnostic plan, including inferred matrix and range.
 * The previous description is a detached snapshot, even for reused frame objects. */
export function sameColorPolicy(a: FrameDescription, b: FrameDescription) {
  return a.format === b.format && a.colorFallback === b.colorFallback && a.byteLengthEstimated === b.byteLengthEstimated &&
    a.sourcePixelFormat === b.sourcePixelFormat && a.codedWidth === b.codedWidth && a.codedHeight === b.codedHeight &&
    a.yuv?.bitDepth === b.yuv?.bitDepth && sameTags(a.color, b.color) && sameTags(a.sourceColor, b.sourceColor);
}

/** Color policy uses the delivered resource, never relabels it from the source.
 * See docs/color-pipeline.md before adding any new conversion. */
export function presentationColor(kind: 'video-sample' | 'rgba8' | 'yuv', description: FrameDescription, preview?: HdrPreviewPolicy) {
  const hdr = isHdrTransfer(description.color.transfer);
  const sourceHdr = isHdrTransfer(description.sourceColor?.transfer);
  const canvasConversion = kind === 'video-sample' && hdr;
  const unsupportedHdr = kind === 'rgba8' && (hdr || sourceHdr);
  return { color: description.color, sourceColor: description.sourceColor ?? null, hdr, sourceHdr,
    format: description.format, opaque: kind === 'video-sample' && description.format === null,
    byteLengthEstimated: description.byteLengthEstimated ?? false,
    plan: kind === 'yuv' ? resolveYuvColor(description, preview) : null, fallback: description.colorFallback ?? null,
    target: 'srgb', canvasConversion, unsupportedHdr,
    conversion: kind === 'yuv' ? hdr ? 'unified-yuv-hdr-preview' : 'unified-yuv-sdr' : canvasConversion ? 'canvas2d-srgb' : unsupportedHdr ? 'rgba8-hdr-unmanaged' : kind === 'rgba8' ? 'rgba8-upload' : 'browser-default' };
}
