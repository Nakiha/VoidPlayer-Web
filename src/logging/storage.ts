import { LocalDatabase } from '../storage/local-database.ts';
import { buildInfo } from '../build-info.ts';
import { contextLog, log, sessionLog, logSummary } from './log.ts';
import type { LogDocument, LogStorage, LogSummary } from './log.ts';
import { supportsFileHandles } from '../services/file-handles.ts';

export const LOG_RETENTION = { sessions: 3, days: 7 };
export function retainLogs<T extends Pick<LogDocument, 'sessionId' | 'startedAt' | 'updatedAt'>>(documents: T[], current: T, now = Date.now()) {
  return [current, ...documents.filter(d => d.sessionId !== current.sessionId && Date.parse(d.updatedAt) >= now - LOG_RETENTION.days * 86400000)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, LOG_RETENTION.sessions - 1)];
}
const BLOCK_SIZE = 64;
const STORES = ['sessions', 'summaries', 'blocks'];
type StoredSummary = LogSummary & { chunked?: boolean };
type Header = Omit<LogDocument, 'events'> & { eventCount: number };
const recent = (value: { updatedAt: string }) => Date.parse(value.updatedAt) >= Date.now() - LOG_RETENTION.days * 86400000;
const range = (id: string, end = Number.MAX_SAFE_INTEGER) => IDBKeyRange.bound([id, 0], [id, end]);

// Absolute block numbers stay fixed when the bounded log drops its oldest event.
// A one-event append rewrites at most the two partial blocks, regardless of capacity.
function saveBlocks(store: IDBObjectStore, document: LogDocument, previous?: StoredSummary) {
  const { sessionId: id, droppedEvents: start, events } = document;
  const end = start + events.length;
  const reuse = previous?.chunked && previous.droppedEvents <= start && previous.droppedEvents + previous.events <= end;
  const oldEnd = reuse ? previous.droppedEvents + previous.events : 0;
  const first = Math.floor(start / BLOCK_SIZE);
  if (!reuse) store.delete(range(id));
  else if (first > Math.floor(previous.droppedEvents / BLOCK_SIZE)) store.delete(range(id, first - 1));
  for (let index = first; index * BLOCK_SIZE < end; index++) {
    const offset = index * BLOCK_SIZE, next = offset + BLOCK_SIZE;
    if (reuse && next <= oldEnd && (index !== first || start === previous.droppedEvents)) continue;
    store.put(events.slice(Math.max(0, offset - start), next - start), [id, index]);
  }
}

export function indexedDBLogStorage(): LogStorage {
  const database = new LocalDatabase('voidplayer-diagnostics', 3, (db, tx) => {
    db.createObjectStore('blocks');
    if (db.objectStoreNames.contains('summaries')) return;
    const sessions = db.objectStoreNames.contains('sessions') ? tx.objectStore('sessions') : db.createObjectStore('sessions', { keyPath: 'sessionId' });
    const summaries = db.createObjectStore('summaries', { keyPath: 'sessionId' });
    // Legacy bodies remain readable in place. Only v1 needs summaries backfilled.
    const cursor = sessions.openCursor();
    cursor.onsuccess = () => {
      if (!cursor.result) return;
      summaries.put(logSummary(cursor.result.value));
      cursor.result.continue();
    };
  }, '日志存储被其他页面阻塞。');

  async function write(document: LogDocument, append: boolean) {
    const db = database.current ?? await database.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORES, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('日志保存事务中断。'));
      const sessions = tx.objectStore('sessions'), summaries = tx.objectStore('summaries'), blocks = tx.objectStore('blocks');
      const read = summaries.getAll();
      read.onsuccess = () => {
        const existing = read.result as StoredSummary[], summary = logSummary(document);
        const retained = new Set(retainLogs(existing, summary).map(d => d.sessionId));
        for (const old of existing) {
          if (retained.has(old.sessionId)) continue;
          sessions.delete(old.sessionId);
          summaries.delete(old.sessionId);
          blocks.delete(range(old.sessionId));
        }
        // Another tab may have evicted this session. Check inside the transaction.
        saveBlocks(blocks, document, append ? existing.find(old => old.sessionId === document.sessionId) : undefined);
        const { events, ...header } = document;
        sessions.put({ ...header, eventCount: events.length } satisfies Header);
        summaries.put({ ...summary, chunked: true });
      };
    });
  }

  async function readReports(id?: string) {
    const db = await database.open();
    return new Promise<LogDocument[]>((resolve, reject) => {
      const tx = db.transaction(['sessions', 'blocks']);
      const reports: LogDocument[] = [];
      tx.oncomplete = () => resolve(reports);
      tx.onabort = () => reject(tx.error ?? new Error('日志读取事务中断。'));
      const request = tx.objectStore('sessions').getAll(id);
      request.onsuccess = () => {
        for (const row of request.result as (LogDocument | Header)[]) {
          if (!recent(row)) continue;
          if ('events' in row) { reports.push(row); continue; }
          const { eventCount, ...header } = row;
          const report: LogDocument = { ...header, events: [] };
          reports.push(report);
          const pages = tx.objectStore('blocks').getAll(range(header.sessionId));
          pages.onsuccess = () => {
            report.events = pages.result.flat();
            if (report.events.length !== eventCount) {
              reject(new Error('本地日志记录不完整。'));
              tx.abort();
            }
          };
        }
      };
    });
  }

  return {
    save: document => write(document, false),
    saveCurrent: document => write(document, true),
    finishCurrent(document) {
      if (!database.current) return undefined;
      // Same-store readwrite transactions execute in creation order. Queue
      // the last delta now, even if an earlier write has not yet completed.
      const saved = document ? write(document, true) : Promise.resolve();
      database.close(); // IDB keeps outstanding transactions alive until they finish.
      return saved;
    },
    async summaries() {
      const db = await database.open();
      return new Promise<LogSummary[]>((resolve, reject) => {
        const request = db.transaction('summaries').objectStore('summaries').getAll();
        request.onsuccess = () => resolve((request.result as StoredSummary[]).filter(recent).map(({ chunked, ...summary }) => summary));
        request.onerror = () => reject(request.error);
      });
    },
    async get(id) { return (await readReports(id))[0]; },
    list: () => readReports(),
    close: () => database.close(),
  };
}
export function environmentInfo() {
  return {
    build: buildInfo ?? 'test',
    userAgent: navigator.userAgent, language: navigator.language,
    secureContext: globalThis.isSecureContext, webCodecs: typeof VideoDecoder !== 'undefined',
    persistentLocalFiles: supportsFileHandles(),
    hardwareConcurrency: navigator.hardwareConcurrency, devicePixelRatio: globalThis.devicePixelRatio,
    colorGamut: matchMedia('(color-gamut: p3)').matches ? 'p3-or-better' : 'srgb',
    page: location.origin + location.pathname,
  };
}
export function startBrowserLogging() {
  const environment = environmentInfo();
  void sessionLog.attach(indexedDBLogStorage(), environment);
  log.info('session', '会话启动', environment);
  const error = (event: ErrorEvent) => {
    log.error('error', '未捕获的异常', { error: event.error ?? event.message, source: event.filename.split(/[?#]/)[0], line: event.lineno });
    void sessionLog.flush();
  };
  const rejection = (event: PromiseRejectionEvent) => { contextLog().error('error', '未处理的 Promise 拒绝', { error: event.reason }); void sessionLog.flush(); };
  const visibility = () => { log.info('ui', '页面可见性变化', { state: document.visibilityState }); if (document.hidden) void sessionLog.flush(); };
  const pagehide = () => { log.info('session', '页面离开'); void sessionLog.flush(); };
  window.addEventListener('error', error); window.addEventListener('unhandledrejection', rejection);
  window.addEventListener('pagehide', pagehide); document.addEventListener('visibilitychange', visibility);
  return () => {
    window.removeEventListener('error', error); window.removeEventListener('unhandledrejection', rejection);
    window.removeEventListener('pagehide', pagehide); document.removeEventListener('visibilitychange', visibility);
    void sessionLog.dispose();
  };
}
