import { Worker as NodeWorker } from 'node:worker_threads';
import type { EventEmitter } from 'node:events';

type Listener = (event: any) => void;
type ThreadCallback = { type: string; listener: Listener; forward: (data: unknown) => void; exit?: (code: number) => void };

/** Keep Node's error listener until physical termination. A late unhandled
 * EventEmitter error would otherwise escape the browser-style test host. */
class ThreadEvents {
  private owner: EventEmitter;
  private stopping = false;
  private callbacks = new Set<ThreadCallback>();
  constructor(owner: EventEmitter) { this.owner = owner; }
  add(type: string, listener: Listener) {
    const forward = (data: unknown) => {
      if (type === 'message') listener({ data });
      else listener({ message: data instanceof Error ? data.message : String(data), error: data });
    };
    const exit = type === 'error' ? (code: number) => {
      if (!this.stopping) listener({ message: `Worker exited unexpectedly: exit ${code}` });
    } : undefined;
    this.callbacks.add({ type, listener, forward, exit });
    this.owner.on(type, forward);
    if (exit) this.owner.on('exit', exit);
  }
  remove(type: string, listener: Listener) {
    if (this.stopping) return;
    for (const item of this.callbacks) {
      if (item.type === type && item.listener === listener) this.detach(item);
    }
  }
  private detach(item: ThreadCallback) {
    this.owner.off(item.type, item.forward);
    if (item.exit) this.owner.off('exit', item.exit);
    this.callbacks.delete(item);
  }
  stop<T>(terminate: () => Promise<T>) {
    this.stopping = true;
    const release = () => { for (const item of this.callbacks) this.detach(item); };
    try {
      const ended = terminate();
      void ended.then(release, release);
      return ended;
    } catch (error) { release(); throw error; }
  }
}

export function asBrowserWorker(worker: EventEmitter & Pick<NodeWorker, 'postMessage'> & { terminate(): Promise<unknown> }): Worker {
  const events = new ThreadEvents(worker);
  return {
    postMessage: worker.postMessage.bind(worker),
    addEventListener: events.add.bind(events),
    removeEventListener: events.remove.bind(events),
    terminate: () => events.stop(() => worker.terminate()),
  } as unknown as Worker;
}

/** Node-only host for the actual browser Worker entrypoints, including WASM.
 * Production modules use the browser surface; tests own Node compatibility. */
export class BrowserWorker extends NodeWorker {
  #events = new ThreadEvents(this);
  constructor(entry: URL, options: import('node:worker_threads').WorkerOptions = {}) {
    super(new URL('./browser-worker-entry.mjs', import.meta.url), {
      ...options,
      workerData: { entry: String(entry), input: options.workerData },
    });
  }
  addEventListener(type: string, listener: Listener) { this.#events.add(type, listener); }
  removeEventListener(type: string, listener: Listener) { this.#events.remove(type, listener); }
  #properties = new Map<string, (event: any) => void>();
  private setHandler(type: string, listener: ((event: any) => void) | null) {
    const previous = this.#properties.get(type);
    if (previous) this.removeEventListener(type, previous);
    this.#properties.delete(type);
    if (listener) {
      this.#properties.set(type, listener);
      this.addEventListener(type, listener);
    }
  }
  get onmessage() { return this.#properties.get('message') ?? null; }
  set onmessage(listener: ((event: any) => void) | null) {
    this.setHandler('message', listener);
  }
  get onerror() { return this.#properties.get('error') ?? null; }
  set onerror(listener: ((event: any) => void) | null) {
    this.setHandler('error', listener);
  }
  get onmessageerror() { return this.#properties.get('messageerror') ?? null; }
  set onmessageerror(listener: ((event: any) => void) | null) {
    this.setHandler('messageerror', listener);
  }
  override terminate() {
    return this.#events.stop(() => super.terminate());
  }
}
// The test process can also exercise a client's default browser factory.
if (typeof globalThis.Worker === 'undefined') globalThis.Worker = BrowserWorker as unknown as typeof globalThis.Worker;
