import type { Configuration } from './configuration.ts';
import { type ColorMode, type ReferenceDecode } from '../../shared/color/decode-policy-types.ts';
import { type ColorOutput } from '../../shared/color/color-output.ts';
import type { ComparisonConditions } from '../../shared/review/workspace-file.ts';

export const currentColorEvidence = ({ colorMode, colorOutput }: Configuration) =>
  colorMode === 'reference'
    ? (colorOutput.target === 'hdr' ? 'reference-hdr-requested' : 'reference-sdr')
    : 'browser-match-approximate';

export function currentComparisonConditions({ colorMode, referenceDecode, colorOutput: output }: Configuration): ComparisonConditions {
  return {
    version: 2,
    colorMode: colorMode ?? 'browser',
    referenceDecode,
    presentation: 'voidplayer-color-v2',
    outputColorSpace: output.target === 'hdr' ? 'display-p3' : 'srgb',
    colorOutput: output,
  };
}

export function isSameColorConfiguration(current: Configuration, requested: Configuration): boolean {
  return current.colorMode === requested.colorMode &&
    current.referenceDecode.decoder === requested.referenceDecode.decoder &&
    current.referenceDecode.depth === requested.referenceDecode.depth &&
    JSON.stringify(current.colorOutput) === JSON.stringify(requested.colorOutput);
}

export function persistColorConfiguration(mode: ColorMode, decode: ReferenceDecode, output: ColorOutput) {
  try {
    globalThis.localStorage?.setItem('voidplayer.color-mode', mode);
    globalThis.localStorage?.setItem('voidplayer.reference-decode', JSON.stringify({ depth: decode.depth }));
    globalThis.localStorage?.setItem('voidplayer.color-output', JSON.stringify(output));
  } catch {}
}
