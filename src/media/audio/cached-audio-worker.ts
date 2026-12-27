import { CachedContainerAudio } from './cached-container-audio.ts';
import { audioCacheClient } from './cache-port.ts';
let parser: CachedContainerAudio | undefined;
let busy = false;
let latest: { ptsUs: number; generation: number } | undefined;
let cache: ReturnType<typeof audioCacheClient>;
const send = (message: unknown, transfer: Transferable[] = []) => (globalThis as unknown as { postMessage(message: unknown, transfer: Transferable[]): void }).postMessage(message, transfer);
async function run() {
  if (busy || !parser) return;
  busy = true;
  try {
    while (latest) {
      const query = latest; latest = undefined;
      const batch = await parser.read(query.ptsUs);
      send({ type: 'audio', generation: query.generation, batch }, batch.packets.map(p => p.data.buffer as ArrayBuffer));
      // Allow cancellation and incoming query coalescing between cache queries.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  } finally { busy = false; }
}
onmessage = event => {
  const message = event.data;
  if (message.type === 'init') {
    const port: MessagePort | undefined = message.port;
    cache = audioCacheClient(port ? probe => port.postMessage(probe) : send);
    if (port) port.onmessage = event => cache.receive(event.data);
    parser = new CachedContainerAudio(message.size, cache.peek, cache.windows, message.container, port ? 8 : 4);
  } else if (message.type === 'windows' || message.type === 'bytes') cache.receive(message);
  else if (message.type === 'query') { latest = message; void run(); }
};
