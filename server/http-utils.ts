import type { IncomingMessage, ServerResponse } from './http.ts';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileVersion } from './library.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.h264': 'video/h264', '.avc': 'video/h264', '.h265': 'video/h265', '.hevc': 'video/h265',
  '.h266': 'video/h266', '.vvc': 'video/h266',
  '.md': 'text/markdown; charset=utf-8', '.flv': 'video/x-flv', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

// Cross-origin isolation headers enable SharedArrayBuffer for the
// multi-threaded WASM decoder core. Everything we serve is same-origin, so
// require-corp is safe here.
export const ISOLATION_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
};

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'unsatisfiable';
  let start: number, end: number;
  if (match[1] === '') { // suffix: last N bytes
    const n = Number(match[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return 'unsatisfiable';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return 'unsatisfiable';
    if (start >= size) return 'unsatisfiable';
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

export async function serveFile(req: IncomingMessage, res: ServerResponse, absPath: string, contentType?: string, expectedVersion?: string,
  asset?: { file?: string; etag?: string; cacheControl: string; encoding?: string }) {
  if (res.destroyed || res.writableEnded) return;
  const handle = await fs.open(asset?.file ?? absPath, 'r').catch(() => null);
  try {
    // Navigation or a cancelled Range can close the response during either I/O operation.
    if (res.destroyed || res.writableEnded) return;
    if (!handle) { sendJson(res, 404, { error: 'not found' }); return; }
    const stat = await handle.stat().catch(() => null);
    if (res.destroyed || res.writableEnded) return;
    if (!stat?.isFile()) { sendJson(res, 404, { error: 'not found' }); return; }
    if (expectedVersion && fileVersion(stat) !== expectedVersion) { sendJson(res, 409, { error: '媒体内容已改变，请重新载入。' }); return; }
    const size = stat.size;
    const type = contentType ?? MIME[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream';
    const base = { etag: asset?.etag ?? `"${fileVersion(stat)}"`, 'content-type': type, 'accept-ranges': 'bytes',
      'cache-control': asset?.cacheControl ?? 'no-store', ...(asset ? { vary: 'Accept-Encoding' } : {}),
      ...(asset?.encoding ? { 'content-encoding': asset.encoding } : {}) };
    if (asset && req.headers['if-none-match']?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === base.etag)) {
      res.writeHead(304, base); res.end(); return;
    }
    const range = parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...base, 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.writeHead(range ? 206 : 200, {
      ...base,
      'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    if (size === 0) { res.end(); return; }
    try { await pipeline(handle.createReadStream({ start, end, autoClose: false }), res); }
    catch (error) {
      // A client can close a Range or static-file response as soon as it has enough bytes.
      if (!res.destroyed || (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
    }
  } finally { await handle?.close(); }
}
