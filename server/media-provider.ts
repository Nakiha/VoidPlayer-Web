import { createHash } from 'node:crypto';
import { AdminError } from './admin-error.ts';

export interface ProviderConfig { endpoint: string; tokenEnv?: string }
export interface ProviderFile { objectId: string; revision: string; size: number; lastModified: number }
export type ProviderEntry = {kind:'directory'; name:string} | ({kind:'file'; name:string} & ProviderFile);
export interface ProviderSource extends ProviderFile { provider: ProviderConfig }
const invalid = () => new AdminError(502, '媒体适配器响应不符合 v1 协议。', 'provider-invalid-response');
export const PROVIDER_BLOCK = 1024 * 1024;

function validFile(f: ProviderFile) {
  return f && typeof f.objectId === 'string' && f.objectId.length > 0 && f.objectId.length <= 4096
    && typeof f.revision === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(f.revision)
    && Number.isSafeInteger(f.size) && f.size >= 0 && Number.isSafeInteger(f.lastModified) && f.lastModified >= 0;
}
export function providerVersion(provider: ProviderConfig, file: ProviderFile) {
  return createHash('sha256').update(JSON.stringify([provider.endpoint,file.objectId,file.revision,file.size])).digest('hex').slice(0,24);
}

async function request(config: ProviderConfig, operation: string, params: Record<string,string>, headers: Record<string,string>,
  signal: AbortSignal | undefined, consume: (response: Response) => Promise<Uint8Array>) {
  signal?.throwIfAborted();
  const url = new URL(config.endpoint + '/v1/' + operation);
  url.search = new URLSearchParams(params).toString();
  if (config.tokenEnv) {
    const token = process.env[config.tokenEnv];
    if (!token) throw new AdminError(503, '媒体适配器凭据未配置。', 'provider-auth');
    headers.authorization = 'Bearer ' + token;
  }
  const timeout = AbortSignal.timeout(15000);
  try {
    const response = await fetch(url, {headers, redirect:'error', signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
    try {
      if (response.status === 404 || response.status === 412)
        throw new AdminError(response.status === 404 ? 404 : 409, '媒体对象不存在或版本已改变。', 'media-version-changed');
      if ([401,403].includes(response.status)) throw new AdminError(503, '媒体适配器拒绝读取。', 'provider-auth');
      if (!response.ok) throw new AdminError(503, '媒体适配器暂时不可用。', 'provider-unavailable');
      const bytes = await consume(response);
      signal?.throwIfAborted();
      return bytes;
    } finally { await response.body?.cancel().catch(() => {}); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AdminError) throw error;
    throw new AdminError(503, '媒体适配器读取失败。', 'provider-unavailable');
  }
}

/** Stream into the caller's exact range, or grow a bounded JSON buffer.
 * Content-Length describes encoded bytes for a compressed JSON response. */
async function boundedBody(response: Response, limit: number, target?: Uint8Array) {
  const header = response.headers.get('content-length');
  if (!response.body || header !== null && (!/^[0-9]+$/.test(header) || Number(header) > limit)) throw invalid();
  const encoding = response.headers.get('content-encoding');
  const expected = header !== null && (!encoding || encoding === 'identity') ? Number(header) : undefined;
  if (target && expected !== undefined && expected !== target.length) throw invalid();
  let bytes = target ?? new Uint8Array(expected ?? 0), length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const end = length + part.value.length;
      if (end > (expected ?? limit)) throw invalid();
      if (end > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(4096, 2 * bytes.length, end)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(part.value, length);
      length = end;
    }
  } finally { reader.releaseLock(); }
  if (expected !== undefined && length !== expected || target && length !== target.length) throw invalid();
  return bytes.subarray(0, length);
}

async function json(config: ProviderConfig, operation: string, params: Record<string,string>, signal?: AbortSignal) {
  const bytes = await request(config,operation,params,{},signal,async response => {
    if (response.status !== 200) throw invalid();
    return boundedBody(response,1024 * 1024);
  });
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw invalid(); }
}
export class ProviderScanLimit extends AdminError {
  constructor() { super(502, '媒体适配器目录超过扫描上限。', 'provider-scan-limit'); }
}

/** Share these counters across every directory and scope of one provider root.
 * Charge decoded paths before the scanner can stack or persist any part of a page. */
export class ProviderScanBudget {
  private requests = 0;
  private entries = 0;
  private pathUnits = 0;
  private directories = 0;
  request() {
    if (++this.requests > 65536) throw new ProviderScanLimit();
  }
  entry(length: number, directory: boolean) {
    if (directory && ++this.directories >= 65536) throw new ProviderScanLimit();
    this.pathUnits += length;
    if (++this.entries > 1048576 || this.pathUnits > 64 * 1024 * 1024) throw new ProviderScanLimit();
  }
}
export async function* listProvider(config: ProviderConfig, directory: string, signal: AbortSignal, budget = new ProviderScanBudget()) {
  if (directory.length > 4096) throw new ProviderScanLimit();
  const depth = directory ? directory.split('/').length : 0;
  if (depth > 64) throw new ProviderScanLimit();
  const cursors = new Set<string>(), names = new Set<string>();
  let cursor = '';
  do {
    signal.throwIfAborted();
    if (cursors.size >= 1024) throw new ProviderScanLimit();
    budget.request();
    const page = await json(config,'list',{directory,limit:'128',...(cursor ? {cursor} : {})},signal);
    if (!page || !Array.isArray(page.entries) || page.entries.length > 128 || !(page.nextCursor === null
      || (typeof page.nextCursor === 'string' && page.nextCursor.length > 0 && page.nextCursor.length <= 4096))) throw invalid();
    for (const entry of page.entries as ProviderEntry[]) {
      if (!entry || typeof entry.name !== 'string' || !entry.name || entry.name.length > 255
        || /[/\\\x00-\x1f]/.test(entry.name) || ['.','..'].includes(entry.name) || names.has(entry.name)
        || !(entry.kind === 'directory' || (entry.kind === 'file' && validFile(entry)))) throw invalid();
      const length = (directory ? directory.length + 1 : 0) + entry.name.length;
      if (length > 4096 || (depth === 64 && entry.kind === 'directory')) throw new ProviderScanLimit();
      budget.entry(length, entry.kind === 'directory');
      names.add(entry.name);
    }
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || !page.entries.length)) throw invalid();
    if (cursor) cursors.add(cursor);
    yield page.entries as ProviderEntry[];
  } while (cursor);
}
export async function verifyProvider(source: ProviderSource, signal?: AbortSignal) {
  const file = await json(source.provider,'stat',{objectId:source.objectId},signal) as ProviderFile;
  if (!validFile(file)) throw invalid();
  if (file.objectId !== source.objectId || file.revision !== source.revision || file.size !== source.size)
    throw new AdminError(409, '媒体对象的内容版本已改变。', 'media-version-changed');
}
export async function readProvider(source: ProviderSource, offset: number, length: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 64*1024*1024
    || offset > source.size - length) throw new RangeError('Invalid provider byte range');
  signal?.throwIfAborted();
  const bytes = new Uint8Array(length);
  for (let filled = 0; filled < length;) {
    const start = offset + filled, count = Math.min(PROVIDER_BLOCK,length - filled), end = start + count - 1;
    const etag = '"' + source.revision + '"';
    await request(source.provider,'content',{objectId:source.objectId},{range:`bytes=${start}-${end}`,'if-match':etag,'accept-encoding':'identity'},signal,
      async response => {
        const encoding = response.headers.get('content-encoding');
        if (response.status !== 206 || (encoding && encoding !== 'identity') || response.headers.get('etag') !== etag
          || response.headers.get('content-range') !== `bytes ${start}-${end}/${source.size}`) throw invalid();
        return boundedBody(response, count, bytes.subarray(filled, filled + count));
      });
    filled += count;
  }
  return bytes;
}
