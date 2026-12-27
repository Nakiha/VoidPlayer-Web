import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

export type IndexDatabase = Pick<DatabaseSync, 'exec' | 'prepare' | 'close'>;
type BunDatabase = Pick<DatabaseSync, 'exec' | 'prepare'> & { close(force?: boolean): void };

/** Bun's node:sqlite close defers statement finalization to GC, which can keep
 * Windows files open. Its native close(true) finalizes all outstanding statements.
 * https://github.com/oven-sh/bun/blob/bun-v1.4.2/src/jsc/bindings/sqlite/JSSQLStatement.cpp
 */
export function openIndexDatabase(file: string, options: { readOnly?: boolean } = {}): IndexDatabase {
  if (!process.versions.bun) return new DatabaseSync(file, options);
  const { Database } = createRequire(import.meta.url)('bun:sqlite') as { Database: new (file: string, options: { readonly: boolean; create: boolean }) => BunDatabase };
  const db = new Database(file, { readonly: options.readOnly ?? false, create: !options.readOnly });
  return { exec: sql => db.exec(sql), prepare: sql => db.prepare(sql), close: () => db.close(true) };
}

/** Use a separate empty database so readers stay independent and the OS
 * drops ownership even if the writer exits without running its finally. */
export function exclusiveFileLock(file: string, busy: (cause: unknown) => Error): () => void {
  const lock = openIndexDatabase(file);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;'); }
  catch (error) {
    lock.close();
    if (/locked|busy/i.test((error as Error).message)) throw busy(error);
    throw error;
  }
  return () => { try { lock.exec('ROLLBACK'); } finally { lock.close(); } };
}
