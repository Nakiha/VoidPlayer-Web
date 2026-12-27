import type { CachedWindow } from '../../../shared/media/audio-types.ts';

type Probe = { type: 'windows'; id: number; ptsUs: number } | { type: 'peek'; id: number; offset: number; length: number };
type Result = { type: 'windows'; id: number; ranges: CachedWindow[] } | { type: 'bytes'; id: number; bytes?: Uint8Array };

export interface AudioCache {
  cachedWindows(ptsUs: number): CachedWindow[];
  peekCachedBytes(offset: number, length: number): Uint8Array | undefined;
}

/** Dedicated, cache-only IPC. Never dispatch decode commands or enqueue media IO. */
export function serveAudioCache(port: MessagePort, cache: AudioCache) {
  port.onmessage = ({ data }: MessageEvent<Probe>) => {
    try {
      if (data?.type === 'windows' && Number.isFinite(data.ptsUs)) {
        port.postMessage({ type: 'windows', id: data.id, ranges: cache.cachedWindows(data.ptsUs) } satisfies Result);
      } else if (data?.type === 'peek' && Number.isSafeInteger(data.offset) && data.offset >= 0
        && Number.isSafeInteger(data.length) && data.length > 0 && data.length <= 65536) {
        const bytes = cache.peekCachedBytes(data.offset, data.length);
        port.postMessage({ type: 'bytes', id: data.id, bytes } satisfies Result, bytes ? [bytes.buffer as ArrayBuffer] : []);
      }
    } catch { /* Optional observation times out as a cache miss. */ }
  };
}

/** Bounded by the audio parser. A lost port cannot hold a pending read forever. */
export function audioCacheClient(send: (probe: Probe) => void) {
  let nextId = 0;
  const pending = new Map<number, (result?: Result) => void>();
  function query(probe: Probe) {
    return new Promise<Result | undefined>(resolve => {
      const done = (result?: Result) => { clearTimeout(timer); pending.delete(probe.id); resolve(result); };
      const timer = setTimeout(done, 1000);
      pending.set(probe.id, done);
      try { send(probe); } catch { done(); }
    });
  }
  return {
    receive(result: Result) { pending.get(result.id)?.(result); },
    async peek(offset: number, length: number) {
      const result = await query({ type: 'peek', offset, length, id: ++nextId });
      return result?.type === 'bytes' ? result.bytes : undefined;
    },
    async windows(ptsUs: number) {
      const result = await query({ type: 'windows', ptsUs, id: ++nextId });
      return result?.type === 'windows' ? result.ranges : [];
    }
  };
}
