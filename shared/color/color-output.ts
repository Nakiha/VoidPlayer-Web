import { isRecord, oneOf } from '../utils/values.ts';
import { HDR_PREVIEW_POLICY, validateHdrPreviewPolicy } from './hdr-policy.ts';
import type { HdrPreviewPolicy } from './hdr-policy.ts';

export type ColorOutput = { target: 'sdr' | 'hdr'; hdrWhiteNits: number; preview: HdrPreviewPolicy };
export const defaultColorOutput = (): ColorOutput => ({ target: 'sdr', hdrWhiteNits: 203, preview: { ...HDR_PREVIEW_POLICY } });
export function validateColorOutput(value: unknown): asserts value is ColorOutput {
  if (!isRecord(value) || !oneOf(value.target, ['sdr', 'hdr']) || typeof value.hdrWhiteNits !== 'number'
    || !Number.isFinite(value.hdrWhiteNits) || value.hdrWhiteNits < 80 || value.hdrWhiteNits > 400)
    throw new Error('无效的显示目标或 HDR 参考白。');
  validateHdrPreviewPolicy(value.preview);
}
export function captureColorOutput(value: ColorOutput): ColorOutput {
  validateColorOutput(value);
  const { target, hdrWhiteNits, preview } = value;
  return Object.freeze({ target, hdrWhiteNits, preview: Object.freeze({ ...preview }) });
}
