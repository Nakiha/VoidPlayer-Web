import type { ColorMode } from '../../shared/color/decode-policy-types.ts';
import { defaultColorOutput, type ColorOutput } from '../../shared/color/color-output.ts';
import type { ChannelMode } from '../../shared/presentation/viewport.ts';

export type PresentationChannel = ChannelMode;
export interface PresentationSettings {
  readonly colorMode: ColorMode | null;
  readonly colorOutput: ColorOutput;
  readonly channel: PresentationChannel;
}

export function defaultPresentationSettings(): PresentationSettings {
  return { colorMode: null, colorOutput: defaultColorOutput(), channel: 'rgb' };
}

/** Shader code: 0 = RGB, 1 = Y, 2 = U, 3 = V. */
export const presentationChannelCode = (channel: PresentationChannel): number =>
  channel === 'y' ? 1 : channel === 'u' ? 2 : channel === 'v' ? 3 : 0;
