import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';
import { PRODUCT_LIMIT } from '../../../shared/analysis/bitstream/products.ts';

const cachedName = /^[a-f0-9]{64}\.json(?:\.manifest|\.page|\.product|\.quality)?$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
type Entry = { bytes: number; touched: number };

/** Only a complete read can establish corruption. A read never removes a
 * pathname: a concurrent rename may already have installed a different file.
 * Invalid entries are cache misses and remain charged until replaced or evicted. */
async function readBoundedFile(file: string, max: number, product: boolean): Promise<Uint8Array | null | undefined> {
  const handle = await open(file, 'r').catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(size) || size <= 0 || size > max) return null;
    if (product) {
      const prefix = new Uint8Array(8);
      const probe = await handle.read(prefix, 0, Math.min(8, size), 0);
      if (probe.bytesRead !== Math.min(8, size)) throw Error('Short analysis header read');
      const header = new DataView(prefix.buffer);
      if (prefix[0] === 123) {
        if (size > PRODUCT_LIMIT.page) return null;
      } else if (size < 8 || header.getUint32(0, true) !== 0x31504156 || header.getUint32(4, true) > PRODUCT_LIMIT.metadata) return null;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const read = await handle.read(bytes, offset, size - offset, offset);
      if (!read.bytesRead) throw Error('Analysis file shrank during read');
      offset += read.bytesRead;
    }
    if ((await handle.read(new Uint8Array(1), 0, 1, offset)).bytesRead) throw Error('Analysis file grew during read');
    return bytes;
  } finally { await handle.close(); }
}

// External Windows readers (such as a file indexer) may temporarily deny
// replacement. Never unlink the valid destination to force a rename.
async function replaceFile(temp: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    try { await rename(temp, target); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      await new Promise(resolve => setTimeout(resolve, 4 << attempt));
    }
  }
}

/** Single writer owned by AnalysisStore. Bootstrap from disk once, then
 * account only committed renames and successful evictions in LRU order. */
export class AnalysisCacheFiles {
  private directory: string;
  private quota: number;
  private protectedFiles: () => Set<string>;
  private indexed = false;
  private entries = new Map<string, Entry>();
  private total = 0;
  private access = new Map<string, Promise<void>>();

  constructor(directory: string, quota: number, protectedFiles: () => Set<string>) {
    this.directory = directory;
    this.quota = quota;
    this.protectedFiles = protectedFiles;
  }

  // Drain handles on this file before rename. Different pages and all CPU
  // validation remain independent of the writer and of each other.
  private async withFile<T>(file: string, action: () => Promise<T>): Promise<T> {
    const result = (this.access.get(file) ?? Promise.resolve()).then(action);
    const drained = result.then(() => {}, () => {});
    this.access.set(file, drained);
    try { return await result; }
    finally { if (this.access.get(file) === drained) this.access.delete(file); }
  }

  read(file: string, max: number, product = false) {
    return this.withFile(file, () => readBoundedFile(file, max, product));
  }

  private async load() {
    if (this.indexed) return;
    await mkdir(this.directory, { recursive: true });
    const names = (await readdir(this.directory)).filter(name => cachedName.test(name));
    const files: [string, Entry][] = [];
    for (let i = 0; i < names.length; i += 16) {
      await Promise.all(names.slice(i, i + 16).map(async name => {
        const file = path.join(this.directory, name);
        try {
          const info = await stat(file);
          files.push([file, { bytes: info.size, touched: info.mtimeMs }]);
        } catch (error) { if (!missing(error)) throw error; }
      }));
    }
    this.entries = new Map(files.sort((a, b) => a[1].touched - b[1].touched || a[0].localeCompare(b[0])));
    this.total = files.reduce((sum, [, entry]) => sum + entry.bytes, 0);
    this.indexed = true;
  }

  async touch(file: string) {
    const entry = this.entries.get(file), now = Date.now();
    if (entry) {
      this.entries.delete(file);
      this.entries.set(file, entry);
      if (now - entry.touched < 30000) return;
      entry.touched = now;
    }
    // Updating persistent recency is advisory, never part of validating data.
    await this.withFile(file, () => utimes(file, new Date(now), new Date(now))).catch(() => {});
  }

  async replace(target: string, data: string | Uint8Array, protectedFiles = new Set<string>()) {
    const bytes = Buffer.byteLength(data);
    if (bytes > this.quota) throw new AnalysisFailure('resource-limit', 'Analysis cache quota exceeded');
    await this.load();
    const prior = this.entries.get(target)?.bytes ?? 0;
    while (this.total - prior + bytes > this.quota || this.entries.size + Number(!this.entries.has(target)) > 1024) {
      // Protection can change across an await, but not during this search.
      const active = this.protectedFiles();
      let victim: string | undefined;
      for (const file of this.entries.keys()) {
        if (file !== target && !protectedFiles.has(file) && !active.has(file)) { victim = file; break; }
      }
      if (!victim) throw new AnalysisFailure('resource-limit', 'Analysis cache quota cannot retain pending results');
      try { await this.withFile(victim, () => unlink(victim)); }
      catch (error) { if (!missing(error)) throw error; }
      this.total -= this.entries.get(victim)!.bytes;
      this.entries.delete(victim);
    }
    const temp = path.join(this.directory, randomUUID() + '.tmp');
    try {
      await writeFile(temp, data, { flag: 'wx' });
      await this.withFile(target, () => replaceFile(temp, target));
    } catch (error) {
      if (missing(error)) this.indexed = false;
      await unlink(temp).catch(() => {});
      throw error;
    }
    this.total += bytes - prior;
    this.entries.delete(target);
    this.entries.set(target, { bytes, touched: Date.now() });
  }
}
