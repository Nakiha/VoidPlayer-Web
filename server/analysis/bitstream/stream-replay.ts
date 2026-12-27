import { lstat } from 'node:fs/promises';
import { ANALYSIS_CACHE_FILES } from './cache-files.ts';
import type { AnalysisStore, StreamChunkRef } from './store.ts';

/** Acknowledgement releases large outputs to the LRU. Retain the small cursor
 * pages while the stream can still be joined, and pin any prefix a later
 * reader still needs. No frames or per-picture descriptors live here. */
export class StreamReplay {
  readonly id: string;
  private files = new Map<string, number>();
  private available = true;
  private checking = false;

  constructor(id: string) { this.id = id; }

  acknowledge(cursor: number, page: string, output: string) {
    if (!this.available) return;
    this.files.set(page, cursor);
    this.files.set(output, cursor);
    // Even a fully deduplicated summary stream may outgrow the cache. All
    // entries here have been acknowledged by every existing reader.
    if (this.files.size > ANALYSIS_CACHE_FILES) {
      this.available = false;
      this.files.clear();
    }
  }

  evicted(file: string) {
    if (this.files.has(file)) this.available = false;
  }

  protect(files: Set<string>, acknowledged: number) {
    for (const [file, cursor] of this.files) {
      if (this.checking || cursor > acknowledged || this.available && file.endsWith('.page')) files.add(file);
    }
  }

  /** Check the published prefix before exposing a zero cursor. A completed
   * stream has no bounded-range manifest. A missing page or product must
   * produce fresh demand, without rewriting the old readers' cursor pages. */
  async canJoin(store: AnalysisStore, published: number, outputFile: (ref: StreamChunkRef) => string) {
    if (!this.available || !published) return this.available;
    this.checking = true;
    try {
      // A previously selected eviction might still be in flight.
      await store.flush();
      for (let start = 0; start < published; start += 32) {
        if (!this.available) return false;
        const refs = await store.streamPage(this.id, start / 32);
        const count = Math.min(published - start, 32);
        if (refs.length < count) return false;
        const outputs = new Set(refs.slice(0, count).map(outputFile));
        const stats = await Promise.all([...outputs].map(file => lstat(file).catch(() => null)));
        if (stats.some(stat => !stat?.isFile() || !stat.size)) { this.available = false; return false; }
      }
      return this.available;
    } catch { this.available = false; return false; }
    finally { this.checking = false; }
  }
}
