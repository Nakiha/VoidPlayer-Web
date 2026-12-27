/**
 * The pinned playback glue creates named children before instantiating WASM
 * and does not export PThread. Only dedicated decoder Workers use this adapter.
 * The glue's first message supplies the actual Memory, even for a worker added
 * during later thread growth. Never identify a pool by its shared Module.
 */
type Pool = Set<Worker>;
const owners = new WeakMap<object, Pool>();
let starting: Pool | undefined;
let leases = 0;
let restore: (() => void) | undefined;

function install() {
  const NativeWorker = globalThis.Worker;
  class DecoderChild extends NativeWorker {
    private pthread: boolean;
    private pool?: Pool;
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.pthread = options?.name === 'em-pthread';
      if (this.pthread && starting) {
        this.pool = starting;
        this.pool.add(this);
      }
    }
    override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
      if (this.pthread && message && typeof message === 'object' && 'wasmMemory' in message) {
        const memory = message.wasmMemory;
        const pool = memory && typeof memory === 'object' ? owners.get(memory) : undefined;
        if (!pool) {
          this.terminate();
          throw new Error('Unknown playback pthread memory');
        }
        if (pool !== this.pool) {
          this.pool?.delete(this);
          this.pool = pool;
          pool.add(this);
        }
      }
      if (Array.isArray(options)) super.postMessage(message, options);
      else super.postMessage(message, options);
    }
    override terminate() {
      this.pool?.delete(this);
      this.pool = undefined;
      super.terminate();
    }
  }
  globalThis.Worker = DecoderChild;
  return () => { if (globalThis.Worker === DecoderChild) globalThis.Worker = NativeWorker; };
}

export function playbackPthreads() {
  if (!('WorkerGlobalScope' in globalThis) || typeof Worker === 'undefined' || typeof document !== 'undefined') return;
  const pool: Pool = new Set();
  let memory: object | undefined, closed = false;
  restore ??= install();
  leases++;
  return {
    // Preallocated children belong to this attempt even if instantiation fails.
    // The constructor runs synchronously before the factory's first await.
    start<T>(create: () => T): T {
      const previous = starting;
      starting = pool;
      try { return create(); } finally { starting = previous; }
    },
    bind(value: object) { memory = value; owners.set(value, pool); },
    close() {
      if (closed) return;
      closed = true;
      if (memory) owners.delete(memory);
      memory = undefined;
      for (const worker of pool) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      }
      if (!--leases) { restore?.(); restore = undefined; }
    },
  };
}
