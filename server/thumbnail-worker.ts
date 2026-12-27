import { parentPort, workerData } from 'node:worker_threads';
import { decodeCover } from './thumbnail-decode.ts';
import type { CoverImage, CoverInput } from './thumbnail-decode.ts';
import { loadServerPlaybackCore } from './playback-core.ts';

export type ThumbnailRequest = { serial: number; input: CoverInput };
export type ThumbnailReply = { serial: number } & ({ coreUnavailable: true } | { error: string } | { image: CoverImage });

let runtime: Awaited<ReturnType<typeof loadServerPlaybackCore>> | undefined;
const reply = (message: ThumbnailReply) => parentPort!.postMessage(message);

// Each slot receives a single request at a time. Never cache a rejected loader.
parentPort!.on('message', async ({ serial, input }: ThumbnailRequest) => {
  try { runtime ??= await loadServerPlaybackCore(workerData.coreDir, 256 * 1024 * 1024); }
  catch {
    reply({ serial, coreUnavailable: true });
    return;
  }
  try { reply({ serial, image: await decodeCover(runtime, input) }); }
  catch (error) { reply({ serial, error: (error as Error).message }); }
});
