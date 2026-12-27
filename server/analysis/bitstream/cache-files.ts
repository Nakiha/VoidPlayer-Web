import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FileAccess, retryBusyFile } from '../../file-access.ts';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';
import { PRODUCT_LIMIT } from '../../../shared/analysis/bitstream/products.ts';

const cachedName = /^[a-f0-9]{64}\.json(?:\.manifest|\.page|\.product|\.quality)?$/;
export const ANALYSIS_CACHE_FILES = 1024;
const temporaryId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function scratchFile(name: string) {
  if (!name.endsWith('.tmp')) return false;
  const stem = name.slice(0, -4), dot = stem.lastIndexOf('.');
  return temporaryId.test(stem) || cachedName.test(stem) ||
    (dot > 0 && temporaryId.test(stem.slice(dot + 1)) && cachedName.test(stem.slice(0, dot)));
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
type Entry = { bytes: number; touched: number; scratch?: boolean };
export type PageRevision = { bytes: number; stamp: string | null };
function revision(info: BigIntStats): PageRevision | undefined {
  if (!info.isFile() || info.nlink !== 1n) return;
  return { bytes: Number(info.size), stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') };
}

// A completed rename or append is authoritative. Failure to inspect its new
// timestamp only disables the next fast append. Never repeat a committed write.
async function committedRevision(file: string, bytes: number): Promise<PageRevision> {
  const info = await retryBusyFile(() => lstat(file, { bigint: true })).catch(() => undefined);
  const current = info && revision(info);
  return current?.bytes === bytes ? current : { bytes, stamp: null };
}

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

/** Single writer owned by AnalysisStore. Bootstrap from disk once, then
 * account only committed renames and successful evictions in LRU order. */
export class AnalysisCacheFiles {
  private directory: string;
  private quota: number;
  private protectedFiles: () => Set<string>;
  private indexed = false;
  private recheckScratchAt = Infinity;
  private scratchBytes = 0;
  private scratchCount = 0;
  private evicted: (file: string) => void;
  private entries = new Map<string, Entry>();
  private total = 0;
  private access = new FileAccess();

  constructor(directory: string, quota: number, protectedFiles: () => Set<string>, evicted: (file: string) => void = () => {}) {
    this.evicted = evicted;
    this.directory = directory;
    this.quota = quota;
    this.protectedFiles = protectedFiles;
  }

  read(file: string, max: number, product = false) {
    return this.access.run(file, () => readBoundedFile(file, max, product));
  }

  private async load() {
    if (this.indexed && Date.now() < this.recheckScratchAt) return;
    await mkdir(this.directory, { recursive: true });
    const names = (await readdir(this.directory)).filter(name => cachedName.test(name) || scratchFile(name));
    const now = Date.now();
    let recheck = Infinity;
    const files: [string, Entry][] = [];
    for (let i = 0; i < names.length; i += 16) {
      await Promise.all(names.slice(i, i + 16).map(async name => {
        const file = path.join(this.directory, name);
        try {
          const info = await lstat(file);
          if (!info.isFile()) return;
          if (name.endsWith('.tmp')) {
            const expires = Math.min(info.mtimeMs, now) + 24 * 60 * 60 * 1000;
            if (expires <= now && !this.protectedFiles().has(file)) {
              const removed = await retryBusyFile(() => unlink(file)).then(() => true, missing);
              if (removed) return;
            }
            // Do not unlink potentially live temporary files under pressure.
            // Charge their bytes and recheck ownership when they age out.
            recheck = Math.min(recheck, Math.max(expires, now + 60_000));
            files.push([file, { bytes: info.size, touched: info.mtimeMs, scratch: true }]);
            return;
          }
          files.push([file, { bytes: info.size, touched: info.mtimeMs }]);
        } catch (error) { if (!missing(error)) throw error; }
      }));
    }
    this.recheckScratchAt = recheck;
    const scratch = files.filter(([, entry]) => entry.scratch);
    this.scratchBytes = scratch.reduce((sum, [, entry]) => sum + entry.bytes, 0);
    this.scratchCount = scratch.length;
    for (const file of this.entries.keys()) this.evicted(file);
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
    await this.access.run(file, () => utimes(file, new Date(now), new Date(now))).catch(() => {});
  }

  private async reserve(target: string, bytes: number, protectedFiles: Set<string>) {
    if (bytes > this.quota) throw new AnalysisFailure('resource-limit', 'Analysis cache quota exceeded');
    await this.load();
    if (bytes + this.scratchBytes > this.quota || this.scratchCount >= ANALYSIS_CACHE_FILES) {
      throw new AnalysisFailure('resource-limit', 'Analysis cache quota reserved by temporary files');
    }
    const prior = this.entries.get(target)?.bytes ?? 0;
    while (this.total - prior + bytes > this.quota || this.entries.size + Number(!this.entries.has(target)) > ANALYSIS_CACHE_FILES) {
      // Protection can change across an await, but not during this search.
      const active = this.protectedFiles();
      let victim: string | undefined;
      for (const [file, entry] of this.entries) {
        if (!entry.scratch && file !== target && !protectedFiles.has(file) && !active.has(file)) { victim = file; break; }
      }
      if (!victim) throw new AnalysisFailure('resource-limit', 'Analysis cache quota cannot retain pending results');
      try { await this.access.run(victim, () => retryBusyFile(() => unlink(victim))); }
      catch (error) { if (!missing(error)) throw error; }
      this.total -= this.entries.get(victim)!.bytes;
      this.entries.delete(victim);
      this.evicted(victim);
    }
  }

  private commit(target: string, bytes: number) {
    this.total += bytes - (this.entries.get(target)?.bytes ?? 0);
    this.entries.delete(target);
    this.entries.set(target, { bytes, touched: Date.now() });
  }

  async replace(target: string, data: string | Uint8Array, protectedFiles = new Set<string>(), trackPage = false) {
    const bytes = Buffer.byteLength(data);
    await this.reserve(target, bytes, protectedFiles);
    const temp = path.join(this.directory, randomUUID() + '.tmp');
    try {
      await writeFile(temp, data, { flag: 'wx' });
      return await this.access.run(target, async () => {
        await retryBusyFile(() => rename(temp, target));
        this.commit(target, bytes);
        if (trackPage) return committedRevision(target, bytes);
      });
    } catch (error) {
      if (missing(error)) this.indexed = false;
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        await unlink(temp).catch(failure => { if (!missing(failure)) this.indexed = false; });
      }
      throw error;
    }
  }

  /** A stale revision means re-read and replace. IO errors propagate: never
   * retry an append that might already have reached disk. */
  async append(target: string, previous: PageRevision, data: Buffer, protectedFiles: Set<string>, admit?: () => void) {
    const size = previous.bytes + data.length;
    if (!previous.stamp || !this.indexed || this.entries.get(target)?.bytes !== previous.bytes || size > this.quota) return;
    return this.access.run(target, async () => {
      const handle = await retryBusyFile(() => open(target, 'r+')).catch(error => {
        if (!missing(error)) throw error;
      });
      if (!handle) return;
      try {
        if (revision(await handle.stat({ bigint: true }))?.stamp !== previous.stamp) return;
        admit?.();
        await this.reserve(target, size, protectedFiles);
        try {
          let offset = 0;
          while (offset < data.length) {
            const { bytesWritten } = await handle.write(data, offset, data.length - offset, previous.bytes + offset);
            if (!bytesWritten) throw Error('Short analysis page write');
            offset += bytesWritten;
          }
        } catch (error) {
          await handle.truncate(previous.bytes).catch(() => { this.indexed = false; });
          throw error;
        }
        this.commit(target, size);
      } finally { await handle.close(); }
      // On Windows write times can change when the last writer closes.
      return committedRevision(target, size);
    });
  }
}
