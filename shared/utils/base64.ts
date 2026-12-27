// Non-final chunks end on a triple so their Base64 text can be concatenated.
// Bound the binary string for large indexes on hosts without typed-array codecs.
const BINARY_CHUNK = 24 * 1024;
const TEXT_CHUNK = BINARY_CHUNK / 3 * 4;

export function encodeBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += BINARY_CHUNK) {
    const chunk = bytes.subarray(start, start + BINARY_CHUNK);
    parts.push(btoa(String.fromCharCode(...chunk)));
  }
  return parts.join('');
}

export function isBase64(value: unknown): value is string {
  if (typeof value !== 'string' || value.length % 4 !== 0) return false;
  // Native decoders accept whitespace. The index protocol permits only the
  // standard alphabet and one or two final padding characters.
  const end = value.search(/[^A-Za-z0-9+/]/);
  return end === -1 || (end === value.length - 1 && value.endsWith('=')) || (end === value.length - 2 && value.endsWith('=='));
}

export function decodeBase64(value: unknown, expectedBytes?: number): Uint8Array<ArrayBuffer> | null {
  if (!isBase64(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const length = value.length / 4 * 3 - padding;
  if (expectedBytes !== undefined && length !== expectedBytes) return null;
  const native = (Uint8Array as Uint8ArrayConstructor & { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof native === 'function') {
    const bytes = native.call(Uint8Array, value);
    return bytes.length === length ? bytes : null;
  }
  const bytes = new Uint8Array(length);
  for (let start = 0, offset = 0; start < value.length; start += TEXT_CHUNK) {
    const binary = atob(value.slice(start, start + TEXT_CHUNK));
    for (let i = 0; i < binary.length; i++) bytes[offset++] = binary.charCodeAt(i);
  }
  return bytes;
}
