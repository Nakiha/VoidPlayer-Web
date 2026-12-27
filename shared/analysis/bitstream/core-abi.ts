import { isRecord } from '../../utils/values.ts';
import type { AnalysisWasmCore, BlockBitsAbi } from './core-types.ts';
import { AnalysisFailure } from './failure.ts';

export const REFERENCE_EXPORTS = ['_vpa_reference_abi', '_vpa_ref_count', '_vpa_refs', '_vpa_refs_invalid', '_vpa_picture_type', '_vpa_poc'] as const;

const REQUIRED_EXPORTS = [
  '_malloc', '_free', '_vpa_open', '_vpa_feed', '_vpa_step', '_vpa_drain', '_vpa_take', '_vpa_close',
  '_vpa_ordinal', '_vpa_count', '_vpa_invalid', '_vpa_depth', '_vpa_blocks', '_vpa_width', '_vpa_height', '_vpa_pts', '_vpa_record_bytes',
] as const satisfies readonly (keyof AnalysisWasmCore)[];

/** The shipped analyzer requires both block and reference capabilities. */
export function validateAnalysisCore(core: unknown): asserts core is AnalysisWasmCore {
  if (!isRecord(core) || typeof core._vpa_abi !== 'function' || core._vpa_abi() !== 1 ||
      REFERENCE_EXPORTS.some(name => typeof core[name] !== 'function') || typeof core._vpa_reference_abi !== 'function' || core._vpa_reference_abi() !== 1)
    throw new AnalysisFailure('internal-error', 'Analysis core ABI mismatch: block ABI 1 and reference ABI 1 are required');
  if (typeof core._vpa_feed_known !== 'function')
    throw new AnalysisFailure('internal-error', 'Analysis core ABI mismatch: known timestamp feed is required; update analysis assets to match the player build');
  if (!(core.HEAPU8 instanceof Uint8Array) || REQUIRED_EXPORTS.some(name => typeof core[name] !== 'function'))
    throw new AnalysisFailure('internal-error', 'Analysis core ABI mismatch: missing heap or decoder exports');
}

/** Older cores omit the optional extension and keep the 12-byte records. */
export function hasBlockBitsExtension(core: Partial<BlockBitsAbi>): core is BlockBitsAbi {
  if (core._vpa_block_bits_abi === undefined && core._vpa_block_bits_enable === undefined) return false;
  if (typeof core._vpa_block_bits_abi !== 'function' || core._vpa_block_bits_abi() !== 1 ||
      typeof core._vpa_block_bits_enable !== 'function')
    throw new AnalysisFailure('internal-error', 'Analysis core ABI mismatch: invalid block bits extension');
  return true;
}
