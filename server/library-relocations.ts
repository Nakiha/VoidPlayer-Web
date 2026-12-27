import {promises as fs} from 'node:fs';
import path from 'node:path';
import {fileVersion} from './file-stat.ts';
import type {IndexDatabase} from './sqlite.ts';
import type { LibraryFileResult } from '../shared/service/library-files.ts';
import type { mutateLibraryFiles, RelocationPlan } from './library-files.ts';

/** Witnessed application moves retain asset identity and content version.
 * Physical file fingerprints remain independent and are checked before each handoff. */
export class LibraryRelocations {
  private db:IndexDatabase;
  constructor(db: IndexDatabase, planned: readonly RelocationPlan[]) {
    this.db=db;
    db.exec(`CREATE TEMP TABLE library_relocations(
      owner INTEGER,root_id TEXT,path TEXT,source_id TEXT,source_root TEXT,source_path TEXT,source_version TEXT,source_fingerprint TEXT,version TEXT,
      PRIMARY KEY(root_id,path))`);
    try {
      planned.forEach(({ canonical: source, destination }, owner) => {
        if (!destination) return;
        const { rootId, path: target } = destination;
        db.prepare(`INSERT INTO library_relocations(owner,root_id,path,source_id,source_root,source_path,source_version,source_fingerprint)
          SELECT ?,?,?||substr(path,length(?)+1),id,root_id,path,version,fingerprint FROM media WHERE root_id=? AND state='ready'
          AND (path=? OR (?='directory' AND instr(path,?)=1)) AND (?='directory' OR version=?)`)
          .run(owner,rootId,target,source.path,source.rootId,source.path,source.kind,
            source.path+'/',source.kind,source.version??'');
      });
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  async approve(result:Awaited<ReturnType<typeof mutateLibraryFiles>>, roots:readonly {id:string;path:string}[]) {
    const proofs = new Map(result.relocatedFiles.map(file => [file.source, file]));
    result.results.forEach((item:LibraryFileResult['results'][number],owner) => {
      if (!item.ok||!item.destination) return;
      if (item.source.kind==='directory') {
        // Renaming a directory does not change its children's stat versions.
        this.db.prepare('UPDATE library_relocations SET version=source_fingerprint WHERE owner=?').run(owner);
      } else {
        const proof = proofs.get(item.source);
        if (proof) this.db.prepare('UPDATE library_relocations SET version=? WHERE owner=? AND source_fingerprint=?')
          .run(proof.version,owner,proof.sourceVersion);
      }
    });
    // Finish each SQLite read before awaiting storage. The temporary table is
    // stable during verification, so a rowid cursor needs no growing OFFSET.
    const page = this.db.prepare('SELECT rowid,* FROM library_relocations WHERE version IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 128');
    const discard = this.db.prepare('DELETE FROM library_relocations WHERE rowid=?');
    // The destination was vacant before the operation and now matches its
    // witness. An external removal may not have been observed by a scan yet.
    const clearPrevious = this.db.prepare('DELETE FROM media WHERE root_id=? AND path=? AND id!=?');
    const move = this.db.prepare(`UPDATE media SET root_id=?,path=?,parent=?,fingerprint=?
      WHERE id=? AND root_id=? AND path=? AND version=? AND fingerprint=? AND state='ready'`);
    let cursor = 0;
    for (;;) {
      const rows = page.all(cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = Number(row.rowid);
        const root = roots.find(root => root.id === row.root_id);
        const stat = root && await fs.lstat(path.join(root.path, String(row.path))).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || fileVersion(stat) !== row.version) {
          discard.run(cursor);
          continue;
        }
        let moved = false;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          clearPrevious.run(row.root_id,row.path,row.source_id);
          const name = String(row.path), parent = path.posix.dirname(name).replace(/^\.$/,'');
          const result = move.run(row.root_id, name, parent, row.version, row.source_id, row.source_root, row.source_path,
            row.source_version, row.source_fingerprint);
          moved = Number(result.changes) === 1;
          // Never lose the previous row (or its cascading indexes) if the source changed after planning.
          this.db.exec(moved ? 'COMMIT' : 'ROLLBACK');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
        if (!moved) discard.run(cursor);
      }
    }
  }
  find(rootId:string, path:string, version:string) {
    return this.db.prepare('SELECT source_id AS id,source_version AS version FROM library_relocations WHERE root_id=? AND path=? AND version=?')
      .get(rootId,path,version) as {id:string;version:string}|undefined;
  }
  dispose() {this.db.exec('DROP TABLE library_relocations');}
}
