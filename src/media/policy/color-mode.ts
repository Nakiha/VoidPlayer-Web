import type { DecodeConfiguration } from '../../../shared/color/decode-policy-types.ts';
export type { ColorMode, ReferenceDecode, DecodeConfiguration } from '../../../shared/color/decode-policy-types.ts';

// Null preserves explicit pipeline selection for low-level diagnostics.
export function captureDecodeConfiguration(value?: DecodeConfiguration): DecodeConfiguration {
  const { colorMode, referenceDecode } = value ?? { colorMode: null, referenceDecode: { decoder: 'hardware', depth: 2 } };
  if (colorMode !== null && colorMode !== 'reference' && colorMode !== 'browser') throw new Error('未知色彩模式。');
  if (!['hardware', 'software'].includes(referenceDecode?.decoder) || ![1, 2, 4, 8].includes(referenceDecode.depth)) {
    throw new Error('无效的解码路径或缓冲深度。');
  }
  return Object.freeze({ colorMode, referenceDecode: Object.freeze({ decoder: referenceDecode.decoder, depth: referenceDecode.depth }) });
}
