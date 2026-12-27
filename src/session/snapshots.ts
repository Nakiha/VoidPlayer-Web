import type { PresentedFrameToken } from '../../shared/analysis/bitstream/contract.ts';
import type { MediaInfo } from '../../shared/media/types.ts';
import type { MediaLoadStatus } from '../media/progress.ts';
import { sameData } from '../../shared/utils/values.ts';

/** Only call on plain session-owned data, never on a caller's mutable source. */
export function freezeSnapshot(value: unknown) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeSnapshot(child);
}

/** Sources can update metadata in place. Compare to the last detached value,
 * including provider updates that do not carry a metadata revision. */
export class MediaSnapshots {
  private readonly previous = new WeakMap<MediaInfo, MediaInfo>();

  read(info: MediaInfo) {
    const last = this.previous.get(info);
    if (last && sameData(info, last)) return last;
    const next = structuredClone(info);
    freezeSnapshot(next);
    this.previous.set(info, next);
    return next;
  }
}

export function loadSnapshot(status: MediaLoadStatus | null) {
  if (!status) return null;
  return { ...status, ...(status.indexProgress && { indexProgress: { ...status.indexProgress } }) };
}

export function copyPresentedToken(token: PresentedFrameToken, generation = token.generation): PresentedFrameToken {
  return {
    ...token, generation, picture: token.picture && { ...token.picture },
    geometry: { ...token.geometry, visibleRect: { ...token.geometry.visibleRect } },
  };
}
