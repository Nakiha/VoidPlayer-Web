import { localOnly } from '../../services/build-profile.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';

export function remoteInputError() { return new MediaOpenError('input', '此版本仅支持本地文件。'); }

// Worker entry points must enforce the same admission rule as the source router.
export function checkPacketInput(input: RandomAccessInput) {
  if (localOnly && 'url' in input) throw remoteInputError();
}
