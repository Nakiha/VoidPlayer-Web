import { decodeBase64 } from '../../../shared/utils/base64.ts';

export function decodeIndexBase64(value: unknown): Uint8Array {
  const bytes = decodeBase64(value);
  if (!bytes) throw new Error('索引流分块编码无效。');
  return bytes;
}
