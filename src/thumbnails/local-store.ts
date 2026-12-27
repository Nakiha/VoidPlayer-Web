import { LocalDatabase } from '../storage/local-database.ts';

// Regenerable JPEGs only. Annotation drafts and file handles use other DBs.
export interface StoredThumbnail {
  key: string; blob: Blob; width: number; height: number; sourcePtsUs: number; updatedAt: number;
}
export const LOCAL_THUMB_BYTES = 32 * 1024 * 1024;
export const LOCAL_THUMB_COUNT = 512;
const DB_NAME = 'voidplayer-thumbnails', STORE = 'thumbs', META = 'lru';
type Meta = { key: string; bytes: number; accessedAt: number };
const database = new LocalDatabase(DB_NAME, 2, (connection, tx) => {
  const thumbs = connection.objectStoreNames.contains(STORE) ? tx.objectStore(STORE) : connection.createObjectStore(STORE, { keyPath: 'key' });
  const meta = connection.createObjectStore(META, { keyPath: 'key' });
  // Migrate old Blob and byte records one at a time, never getAll() JPEGs.
  const cursor = thumbs.openCursor();
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    const v = c.value;
    meta.put({ key: v.key, bytes: v.blob?.size ?? v.bytes?.byteLength ?? 0, accessedAt: v.updatedAt ?? 0 });
    c.continue();
  };
}, '缩略图存储被其他页面阻塞。');

// Enforce the budget once per connection, including on reopen after an upgrade.
const trimmed = new WeakMap<IDBDatabase, Promise<void>>();
async function db() {
  const connection = await database.open();
  let ready = trimmed.get(connection);
  if (!ready) {
    ready = new Promise<void>((resolve, reject) => {
      const check = connection.transaction(META, 'readonly');
      const meta = check.objectStore(META).getAll();
      check.onabort = () => reject(check.error);
      check.oncomplete = () => {
        if (!thumbnailEvictions(meta.result).length) { resolve(); return; }
        try {
          // Recheck the budget under the write lock before deleting any keys.
          const tx = connection.transaction([STORE, META], 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          trim(tx);
        } catch (error) { reject(error); }
      };
    });
    trimmed.set(connection, ready);
    void ready.catch(() => trimmed.delete(connection));
  }
  await ready;
  return connection;
}
export function thumbnailEvictions(records: Meta[], maxBytes = LOCAL_THUMB_BYTES, maxCount = LOCAL_THUMB_COUNT): string[] {
  let bytes = records.reduce((sum, record) => sum + record.bytes, 0), count = records.length;
  const removed: string[] = [];
  for (const record of records.sort((a, b) => a.accessedAt - b.accessedAt || a.key.localeCompare(b.key))) {
    if (bytes <= maxBytes && count <= maxCount) break;
    removed.push(record.key); bytes -= record.bytes; count--;
  }
  return removed;
}
function trim(tx: IDBTransaction) {
  const request = tx.objectStore(META).getAll();
  request.onsuccess = () => {
    for (const key of thumbnailEvictions(request.result)) {
      tx.objectStore(STORE).delete(key); tx.objectStore(META).delete(key);
    }
  };
}
const touches = new Map<string, number>();
let touchTimer: ReturnType<typeof setTimeout> | undefined;

function flushTouches() {
  clearTimeout(touchTimer);
  touchTimer = undefined;
  const connection = database.current;
  if (!connection || !touches.size) { touches.clear(); return; }
  try {
    const meta = connection.transaction(META, 'readwrite').objectStore(META);
    for (const [key, at] of touches) {
      const get = meta.get(key);
      get.onsuccess = () => {
        // Another tab may have removed or replaced the entry since the hit.
        const current: Meta | undefined = get.result;
        if (current && current.accessedAt < at) meta.put({ ...current, accessedAt: at });
      };
    }
  } catch { /* Optional LRU update on a closing database. */ }
  finally { touches.clear(); }
}

function touch(key: string) {
  if (!database.current) return;
  touches.set(key, Date.now());
  if (touches.size >= 128) flushTouches();
  else touchTimer ??= setTimeout(flushTouches, 200);
}

async function transact<T>(work: (tx: IDBTransaction, result: (value: T) => void) => void, readStore?: string): Promise<T> {
  const connection = await db();
  return new Promise((resolve, reject) => {
    if (!readStore) flushTouches();
    const tx = readStore ? connection.transaction(readStore, 'readonly') : connection.transaction([STORE, META], 'readwrite');
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error ?? new Error('缩略图事务中断。'));
    work(tx, result => { value = result; });
  });
}
export async function getLocalThumbnail(key: string): Promise<StoredThumbnail | undefined> {
  try {
    const stored = await transact<StoredThumbnail | undefined>((tx, result) => {
      const request = tx.objectStore(STORE).get(key);
      request.onsuccess = () => {
        const entry = request.result; if (!entry) return result(undefined);
        const blob = entry.blob instanceof Blob ? entry.blob : entry.bytes instanceof ArrayBuffer ? new Blob([entry.bytes], { type: 'image/jpeg' }) : undefined;
        if (!blob) return result(undefined);
        const { bytes: _, ...metadata } = entry; result({ ...metadata, blob });
      };
    }, STORE);
    if (stored) touch(key);
    return stored;
  } catch { return undefined; }
}
/** Worker JPEG bytes stay owned by the task until IndexedDB clones them.
 * Legacy callers may still provide a Blob; that conversion is kept separate. */
export async function putLocalThumbnail(entry: StoredThumbnail | (Omit<StoredThumbnail,'blob'> & {bytes:ArrayBuffer})): Promise<boolean> {
  try {
    let bytes:ArrayBuffer;
    if('bytes' in entry){
      if(entry.bytes.byteLength>LOCAL_THUMB_BYTES)return false;
      bytes=entry.bytes;
    }else{
      if(entry.blob.size>LOCAL_THUMB_BYTES)return false;
      bytes=await entry.blob.arrayBuffer();
    }
    const {key,width,height,sourcePtsUs,updatedAt}=entry;
    const metadata={key,width,height,sourcePtsUs,updatedAt};
    await transact<void>(tx => {
      tx.objectStore(STORE).put({ ...metadata, bytes });
      tx.objectStore(META).put({ key: entry.key, bytes: bytes.byteLength, accessedAt: Date.now() }); trim(tx);
    });
    return true;
  } catch { return false; }
}
export async function deleteLocalThumbnail(key: string): Promise<void> {
  try { await transact<void>(tx => { tx.objectStore(STORE).delete(key); tx.objectStore(META).delete(key); }); } catch {}
}
export async function localThumbnailCacheEntries(): Promise<{ key: string; bytes: number; updatedAt: number }[]> {
  return transact((tx, result) => {
    const request = tx.objectStore(META).getAll();
    request.onsuccess = () => result(request.result.map((entry: Meta) => ({
      key: entry.key, bytes: entry.bytes, updatedAt: Math.max(entry.accessedAt, touches.get(entry.key) ?? 0),
    })));
  }, META);
}
export async function clearLocalThumbnailCache(keys?: string[]): Promise<void> {
  await transact<void>(tx => {
    for (const name of [STORE, META]) {
      const store = tx.objectStore(name);
      if (keys) for (const key of keys) store.delete(key); else store.clear();
    }
  });
}
export function closeThumbnailDatabase() { flushTouches(); database.close(); }
