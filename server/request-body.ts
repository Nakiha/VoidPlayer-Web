import type { IncomingMessage } from './http.ts';
import { AdminError } from './admin-error.ts';

/** A total deadline also bounds trickle uploads. Return an exact, unpooled
 * buffer so a large index can transfer ownership directly to its worker. */
export async function readRequestBody(req: IncomingMessage, max: number,
  tooLarge: () => Error = () => new AdminError(413, '提交内容过大。'), timeoutMs = 30000) {
  const header = req.headers['content-length'];
  if (header !== undefined && (typeof header !== 'string' || !/^[0-9]+$/.test(header))) {
    throw new AdminError(400, '请求正文长度无效。');
  }
  const length = header === undefined ? undefined : Number(header);
  if (length !== undefined && (!Number.isSafeInteger(length) || length > max)) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => req.destroy(new AdminError(408, '接收请求正文超时。')), timeoutMs);
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) throw tooLarge();
      chunks.push(chunk);
    }
    if (req.destroyed && !req.complete || length !== undefined && size !== length) throw new AdminError(400, '请求正文不完整。');
    const result = Buffer.alloc(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  } finally { clearTimeout(timer); }
}
