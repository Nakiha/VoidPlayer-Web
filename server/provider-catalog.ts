import type { IndexDatabase } from './sqlite.ts';

/** Separate shallow background scans share a durable ceiling. Media rows include
 * missing versions, since replacing names on every poll must not bypass it. */
export class ProviderCatalog {
  private available?: number;
  private db: IndexDatabase;
  private root: string;
  private limit: number;
  constructor(db: IndexDatabase, root: string, limit = 1048576) {
    this.db = db;
    this.root = root;
    this.limit = limit;
  }

  invalidate() { this.available = undefined; }

  reserveDirectory(path: string) {
    return !!this.db.prepare('SELECT 1 FROM directories WHERE root_id=? AND path=?').get(this.root, path) || this.reserve();
  }

  // Call only for new rows, before the first insertion of a batch. The library
  // serializes all mutations. Invalidate after deletes or an interrupted batch.
  reserve() {
    if (this.available === undefined) {
      const row = this.db.prepare(`SELECT (SELECT count(*) FROM media WHERE root_id=?) +
        (SELECT count(*) FROM directories WHERE root_id=?) AS used`).get(this.root, this.root)!;
      this.available = this.limit - Number(row.used);
    }
    if (this.available <= 0) return false;
    this.available--;
    return true;
  }
}
