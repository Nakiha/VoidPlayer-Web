import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openIndexDatabase } from './sqlite.ts';
import type { IndexDatabase } from './sqlite.ts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ProviderConfig } from './media-provider.ts';

function normalizeProvider(config: ProviderConfig): ProviderConfig {
  if (!config || typeof config.endpoint !== 'string' || Object.keys(config).some(k => !['endpoint','tokenEnv'].includes(k))
    || (config.tokenEnv !== undefined && (typeof config.tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.tokenEnv))))
    throw new Error('媒体适配器配置无效。');
  const url = new URL(config.endpoint);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('媒体适配器需要 HTTP(S) 服务地址。');
  return {...config, endpoint:url.href.replace(/\/+$/, '')};
}

export type MediaRoot = string | { id: string; path: string; name?: string } | { id: string; provider: ProviderConfig; name?: string };
export const isProviderRoot = (r: MediaRoot): r is Extract<MediaRoot,{provider:ProviderConfig}> => typeof r === 'object' && r !== null && 'provider' in r;
export interface RootRecord { id: string; path: string; name: string; index: number; provider?: ProviderConfig }
export function mediaId(root: string, relative: string) { return createHash('sha256').update(`${root}\n${relative}`).digest('hex').slice(0, 24); }
export function normalizeRoots(roots: MediaRoot[]): RootRecord[] {
  const normalized = roots.map((root, index) => {
    if (isProviderRoot(root)) {
      const provider = normalizeProvider(root.provider);
      return { id:root.id, name:root.name || root.id, index, path:'provider:' + root.id, provider };
    }
    const directory = path.resolve(typeof root === 'string' ? root : root.path);
    return { id: typeof root === 'string' ? mediaId('root', directory) : root.id, path: directory, name: typeof root === 'string' ? path.basename(directory) : root.name || path.basename(directory), index };
  });
  if (new Set(normalized.map(r => r.id)).size !== normalized.length || new Set(normalized.map(r => r.path)).size !== normalized.length) throw new Error('媒体根目录的 ID 和路径不能重复。');
  return normalized;
}
export interface StoredMedia { id: string; root_id: string; path: string; size: number; modified: number; version: string; fingerprint: string; state: string; generation: number; observed_at: number }
// A separate SQLite transaction is a crash-released OS file lock. It avoids
// stale PID files and never blocks readers of the actual metadata database.
export function lockDatabase(file: string): () => void {
  if (file === ':memory:') return () => {};
  const lock = openIndexDatabase(file + '.lock');
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;'); }
  catch (error) { lock.close(); if (/locked|busy/i.test((error as Error).message)) throw new Error('另一个实例正在使用媒体索引，请使用不同的数据目录。'); throw error; }
  return () => { try { lock.exec('ROLLBACK'); } finally { lock.close(); } };
}
export class LibraryStore {
  readonly db: IndexDatabase;
  readonly file: string;
  private temporary?: string;
  private unlock: () => void;
  constructor(file = ':memory:') {
    if (file === ':memory:') { this.temporary = mkdtempSync(path.join(tmpdir(), 'vp-library-')); file = path.join(this.temporary, 'library.sqlite'); }
    this.file = path.resolve(file);
    this.unlock = lockDatabase(file);
    let connection: IndexDatabase | undefined;
    try {
      this.db = connection = openIndexDatabase(file);
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
      const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version.user_version > 9) { throw new Error('媒体索引来自更新的程序版本，请使用匹配版本或恢复升级前备份。'); }
      const mediaColumns = this.db.prepare('PRAGMA table_info(media)').all() as {name:string}[];
      const addFingerprint = mediaColumns.length > 0 && !mediaColumns.some(column => column.name === 'fingerprint');
      const mediaIndexColumns = this.db.prepare('PRAGMA table_info(media_index_manifests)').all() as { name: string }[];
      const addMediaIndexBuildIdColumn = !mediaIndexColumns.some(column => column.name === 'build_id');
      const addMediaIndexMetadataColumn = !mediaIndexColumns.some(column => column.name === 'metadata_json');
      const addMediaIndexProducerColumn = !mediaIndexColumns.some(column => column.name === 'producer_json');
      const addPacketStorageColumn = !mediaIndexColumns.some(column => column.name === 'packet_storage');
      const addMediaIndexSemanticColumn = !mediaIndexColumns.some(column => column.name === 'semantic_json');
      const addMediaIndexPacketsColumn = !mediaIndexColumns.some(column => column.name === 'packets');
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS roots (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'unscanned', error TEXT, scanned_at INTEGER);
        CREATE TABLE IF NOT EXISTS directories (root_id TEXT NOT NULL REFERENCES roots(id), path TEXT NOT NULL, parent TEXT NOT NULL, name TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(root_id,path));
        CREATE INDEX IF NOT EXISTS directory_parent ON directories(root_id,parent,name);
        CREATE TABLE IF NOT EXISTS library_directory_checks (root_id TEXT NOT NULL REFERENCES roots(id), path TEXT NOT NULL,
          checked_at INTEGER, attempted_at INTEGER, failed INTEGER NOT NULL DEFAULT 0,
          next_check_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(root_id,path));
        CREATE INDEX IF NOT EXISTS library_directory_due ON library_directory_checks(next_check_at,root_id,path);
        CREATE INDEX IF NOT EXISTS library_directory_unchecked ON library_directory_checks(next_check_at,root_id,path) WHERE checked_at IS NULL;
        CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id), path TEXT NOT NULL, parent TEXT NOT NULL, size INTEGER NOT NULL, modified INTEGER NOT NULL, version TEXT NOT NULL, fingerprint TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, generation INTEGER NOT NULL, observed_at INTEGER NOT NULL, UNIQUE(root_id,path));
        CREATE INDEX IF NOT EXISTS media_parent ON media(root_id,parent,path);
        CREATE INDEX IF NOT EXISTS media_browse_order ON media(root_id,parent,path COLLATE NOCASE,path) WHERE state!='missing';
        CREATE INDEX IF NOT EXISTS directory_browse_order ON directories(root_id,parent,name COLLATE NOCASE,path) WHERE path!='';
        CREATE INDEX IF NOT EXISTS media_pending ON media(root_id,parent,observed_at) WHERE state='pending';
        ${addFingerprint ? "ALTER TABLE media ADD COLUMN fingerprint TEXT NOT NULL DEFAULT '';" : ''}
        UPDATE media SET fingerprint=version WHERE fingerprint='';
        DROP TABLE IF EXISTS aliases;
        CREATE TABLE IF NOT EXISTS scan_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, visited INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, current_root TEXT, current_path TEXT);
        CREATE TABLE IF NOT EXISTS scan_errors (job_id INTEGER NOT NULL REFERENCES scan_jobs(id), root_id TEXT NOT NULL, path TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS library_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS root_storage (root_id TEXT PRIMARY KEY REFERENCES roots(id), path TEXT NOT NULL, platform TEXT NOT NULL, fs_type TEXT NOT NULL);
        ${version.user_version < 2 ? "INSERT OR IGNORE INTO root_storage(root_id,path,platform,fs_type) SELECT id,path,'','' FROM roots;" : ''}
        INSERT OR IGNORE INTO library_revision VALUES(1,0);
        CREATE TRIGGER IF NOT EXISTS media_added AFTER INSERT ON media BEGIN UPDATE library_revision SET revision=revision+1; END;
        DROP TRIGGER IF EXISTS media_changed;
        CREATE TRIGGER media_changed AFTER UPDATE ON media WHEN old.version!=new.version OR old.state!=new.state OR old.root_id!=new.root_id OR old.path!=new.path BEGIN UPDATE library_revision SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS directory_added AFTER INSERT ON directories BEGIN UPDATE library_revision SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS directory_removed AFTER DELETE ON directories BEGIN UPDATE library_revision SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS root_changed AFTER UPDATE ON roots WHEN old.active!=new.active OR old.path!=new.path OR old.name!=new.name BEGIN UPDATE library_revision SET revision=revision+1; END;
        CREATE TABLE IF NOT EXISTS frame_indexes (media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, version TEXT NOT NULL, document TEXT NOT NULL, bytes INTEGER NOT NULL, frames INTEGER NOT NULL, created_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS frame_index_epoch (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL);
        INSERT OR IGNORE INTO frame_index_epoch VALUES(1,0);
        CREATE TABLE IF NOT EXISTS media_index_manifests (
          media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
          media_version TEXT NOT NULL,
          kind TEXT NOT NULL,
          stream_key TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          indexer_build TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('building','streaming','complete','failed')),
          last_seq INTEGER NOT NULL DEFAULT -1,
          complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1)),
          scanned_bytes INTEGER NOT NULL DEFAULT 0,
          stable_presentation_us INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          frames INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL,
          PRIMARY KEY(media_id,media_version,kind,stream_key,schema_version,indexer_build)
        );
        CREATE INDEX IF NOT EXISTS media_index_lru ON media_index_manifests(accessed_at,media_id);
        CREATE TABLE IF NOT EXISTS media_index_batches (
          media_id TEXT NOT NULL,
          media_version TEXT NOT NULL,
          kind TEXT NOT NULL,
          stream_key TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          indexer_build TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK(seq >= 0),
          payload TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          frames INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(media_id,media_version,kind,stream_key,schema_version,indexer_build,seq),
          FOREIGN KEY(media_id,media_version,kind,stream_key,schema_version,indexer_build)
            REFERENCES media_index_manifests(media_id,media_version,kind,stream_key,schema_version,indexer_build)
            ON DELETE CASCADE
        );
        ${addMediaIndexBuildIdColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN build_id TEXT;' : ''}
        ${addMediaIndexMetadataColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN metadata_json TEXT;' : ''}
        ${addMediaIndexProducerColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN producer_json TEXT;' : ''}
        ${addMediaIndexPacketsColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN packets INTEGER NOT NULL DEFAULT 0;' : ''}
        ${addMediaIndexSemanticColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN semantic_json TEXT;' : ''}
        ${addPacketStorageColumn ? 'ALTER TABLE media_index_manifests ADD COLUMN packet_storage TEXT;' : ''}
        -- A payload mutation invalidates its commit-time projection without reading it.
        ${['INSERT', 'UPDATE', 'DELETE'].map(event => `CREATE TRIGGER IF NOT EXISTS semantic_batch_${event.toLowerCase()} AFTER ${event} ON media_index_batches WHEN ${event === 'DELETE' ? 'old' : 'new'}.kind IN ('flv','js-ts')
          BEGIN UPDATE media_index_manifests SET semantic_json=NULL WHERE media_id=${event === 'DELETE' ? 'old' : 'new'}.media_id
            AND media_version=${event === 'DELETE' ? 'old' : 'new'}.media_version AND kind=${event === 'DELETE' ? 'old' : 'new'}.kind
            AND stream_key=${event === 'DELETE' ? 'old' : 'new'}.stream_key AND schema_version=${event === 'DELETE' ? 'old' : 'new'}.schema_version
            AND indexer_build=${event === 'DELETE' ? 'old' : 'new'}.indexer_build; END;`).join('\n')}
        CREATE TRIGGER IF NOT EXISTS semantic_batch_update_old AFTER UPDATE ON media_index_batches WHEN old.kind IN ('flv','js-ts')
          BEGIN UPDATE media_index_manifests SET semantic_json=NULL WHERE media_id=old.media_id AND media_version=old.media_version
            AND kind=old.kind AND stream_key=old.stream_key AND schema_version=old.schema_version AND indexer_build=old.indexer_build; END;
        ${['INSERT', 'UPDATE', 'DELETE'].map(event => `CREATE TRIGGER IF NOT EXISTS packet_batch_${event.toLowerCase()} AFTER ${event} ON media_index_batches
          BEGIN UPDATE media_index_manifests SET packet_storage=NULL WHERE media_id=${event === 'DELETE' ? 'old' : 'new'}.media_id
            AND media_version=${event === 'DELETE' ? 'old' : 'new'}.media_version AND kind=${event === 'DELETE' ? 'old' : 'new'}.kind
            AND stream_key=${event === 'DELETE' ? 'old' : 'new'}.stream_key AND schema_version=${event === 'DELETE' ? 'old' : 'new'}.schema_version
            AND indexer_build=${event === 'DELETE' ? 'old' : 'new'}.indexer_build; END;`).join('\n')}
        CREATE TRIGGER IF NOT EXISTS packet_batch_update_old AFTER UPDATE ON media_index_batches
          BEGIN UPDATE media_index_manifests SET packet_storage=NULL WHERE media_id=old.media_id AND media_version=old.media_version
            AND kind=old.kind AND stream_key=old.stream_key AND schema_version=old.schema_version AND indexer_build=old.indexer_build; END;
        -- Preserve valid FLV cache rows during the one-time identity migration.
        INSERT OR IGNORE INTO media_index_manifests(
          media_id,media_version,kind,stream_key,schema_version,indexer_build,state,last_seq,complete,
          scanned_bytes,stable_presentation_us,bytes,frames,created_at,accessed_at
        )
        SELECT media_id,version,'flv','video:0',2,'flv-demux-v2','complete',0,1,0,0,bytes,frames,created_at,accessed_at
        FROM frame_indexes
        WHERE CASE WHEN json_valid(document) THEN json_extract(document,'$.schema')=2
          AND json_type(document,'$.packets')='array' ELSE 0 END;
        INSERT OR IGNORE INTO media_index_batches(
          media_id,media_version,kind,stream_key,schema_version,indexer_build,seq,payload,bytes,frames,created_at
        )
        SELECT media_id,version,'flv','video:0',2,'flv-demux-v2',0,document,bytes,frames,created_at
        FROM frame_indexes
        WHERE CASE WHEN json_valid(document) THEN json_extract(document,'$.schema')=2
          AND json_type(document,'$.packets')='array' ELSE 0 END;
        DROP TRIGGER IF EXISTS frame_index_changed;
        DROP TRIGGER IF EXISTS frame_index_root_changed;
        DELETE FROM frame_indexes;
        CREATE TRIGGER IF NOT EXISTS media_index_changed AFTER UPDATE ON media WHEN old.version!=new.version OR new.state='missing'
          BEGIN DELETE FROM media_index_manifests WHERE media_id=new.id; END;
        CREATE TRIGGER IF NOT EXISTS media_index_root_changed AFTER UPDATE ON roots WHEN old.path!=new.path
          BEGIN DELETE FROM media_index_manifests WHERE media_id IN (SELECT id FROM media WHERE root_id=new.id); END;
        CREATE TABLE IF NOT EXISTS media_thumbnails (media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE, media_version TEXT NOT NULL, stream_selector TEXT NOT NULL, recipe_version TEXT NOT NULL, source_pts_us INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL, PRIMARY KEY (media_id, media_version, stream_selector, recipe_version));
        CREATE TABLE IF NOT EXISTS thumbnail_epoch (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL);
        INSERT OR IGNORE INTO thumbnail_epoch VALUES(1,0);
        CREATE TRIGGER IF NOT EXISTS thumbnail_changed AFTER UPDATE ON media WHEN old.version!=new.version OR new.state='missing' BEGIN DELETE FROM media_thumbnails WHERE media_id=new.id; END;
        CREATE TRIGGER IF NOT EXISTS thumbnail_root_changed AFTER UPDATE ON roots WHEN old.path!=new.path BEGIN DELETE FROM media_thumbnails WHERE media_id IN (SELECT id FROM media WHERE root_id=new.id); END;
        PRAGMA user_version=9;
        COMMIT;
      `);
      this.db.prepare("UPDATE scan_jobs SET state='interrupted', finished_at=? WHERE state='running'").run(Date.now());
    } catch (error) { try { connection?.close(); } catch {} this.unlock(); throw error; }
  }
  configure(roots: RootRecord[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('UPDATE roots SET active=0');
      const statement = this.db.prepare('INSERT INTO roots(id,path,name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,name=excluded.name,active=1');
      for (const root of roots) {
        const prior = this.db.prepare('SELECT path,active FROM roots WHERE id=?').get(root.id);
        if (prior && prior.path !== root.path)
          this.db.prepare('DELETE FROM library_directory_checks WHERE root_id=?').run(root.id);
        statement.run(root.id, root.path, root.name);
        this.db.prepare('INSERT OR IGNORE INTO library_directory_checks(root_id,path) VALUES(?,?)').run(root.id, '');
      }
      this.db.exec(`DELETE FROM library_directory_checks WHERE root_id IN (SELECT id FROM roots WHERE active=0);
        INSERT OR IGNORE INTO library_directory_checks(root_id,path)
          SELECT d.root_id,d.path FROM directories d JOIN roots r ON r.id=d.root_id WHERE r.active=1;`);
      this.db.exec('DELETE FROM media_index_manifests WHERE media_id IN (SELECT media.id FROM media JOIN roots ON media.root_id=roots.id WHERE roots.active=0)');
      this.db.exec('DELETE FROM media_thumbnails WHERE media_id IN (SELECT media.id FROM media JOIN roots ON media.root_id=roots.id WHERE roots.active=0)');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  find(id: string) { return this.db.prepare('SELECT media.* FROM media JOIN roots ON roots.id=media.root_id WHERE roots.active=1 AND media.id=?').get(id) as unknown as StoredMedia | undefined; }
  close() { try { this.db.close(); } finally { this.unlock(); if (this.temporary) rmSync(this.temporary, { recursive: true, force: true }); } }
}
