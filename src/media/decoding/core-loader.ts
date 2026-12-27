import { instantiateCore } from '../../../shared/wasm/core.ts';
import { playbackPthreads } from './pthread-owner.ts';
import { fallbackCoreVariant } from './fallback-runtime.ts';
import { coreAssetUrl } from '../../services/core-url.ts';
import type { MediaInfo } from '../../../shared/media/types.ts';

export function decoderConcurrency(
  core: { _vp_decoder_threads?(ctx: number): number; _vp_decoder_frame_contexts?(ctx: number): number },
  ctx: number,
): Pick<MediaInfo, 'decoderThreads' | 'decoderFrameContexts'> {
  const threads = core._vp_decoder_threads?.(ctx);
  const contexts = core._vp_decoder_frame_contexts?.(ctx);
  return {
    decoderThreads: typeof threads === 'number' && Number.isSafeInteger(threads) && threads > 0 ? threads : undefined,
    decoderFrameContexts: typeof contexts === 'number' && Number.isSafeInteger(contexts) && contexts > 0 ? contexts : undefined,
  };
}

export type CoreStartup = { coreVariant: 'single-thread' | 'multi-thread'; pthreadPoolSize?: number; coreInitMs: number };
let reportStartup: ((startup: CoreStartup) => void) | undefined;
/** Each decoder Worker installs its own diagnostic sink for the lifetime of that Worker. */
export function observeCoreStartup(report: (startup: CoreStartup) => void) { reportStartup = report; }

// A decoder Worker owns one source. Keep at most its two immutable variants,
// sharing compilation and in-flight downloads but never a heap or decoder state.
const compiled = new Map<string, Promise<WebAssembly.Module>>();

async function downloadModule(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`WASM 下载失败：${response.status}`);
  return WebAssembly.compile(await response.arrayBuffer());
}

function moduleFor(glueURL: string) {
  const url = new URL(glueURL);
  url.pathname = url.pathname.replace(/\.js$/, '.wasm');
  const key = coreAssetUrl(url);
  const previous = compiled.get(key);
  if (previous) return previous;
  const loading = downloadModule(key);
  if (compiled.size >= 2) compiled.delete(compiled.keys().next().value!);
  compiled.set(key, loading);
  void loading.catch(() => { if (compiled.get(key) === loading) compiled.delete(key); });
  return loading;
}

export async function loadCore(glueURL: string, binary?: Uint8Array, maxMemoryBytes?: number, pthreadPoolSize?: number) {
  const started = performance.now();
  const mod = await import(/* @vite-ignore */ glueURL);
  // Injected bytes may differ at the same URL and never populate the URL cache.
  const input = binary ?? { module: await moduleFor(glueURL) };
  const variant = fallbackCoreVariant(glueURL);
  const pool = variant === 'multi-thread' ? playbackPthreads() : undefined;
  try {
    const loaded = await instantiateCore(options => pool ? pool.start(() => mod.default(options)) : mod.default(options),
      input, maxMemoryBytes, pthreadPoolSize, pool?.bind);
    reportStartup?.({ coreVariant: variant, pthreadPoolSize: variant === 'multi-thread' ? pthreadPoolSize : 0,
      coreInitMs: Math.round(performance.now() - started) });
    return { ...loaded, release: () => pool?.close() };
  } catch (error) { pool?.close(); throw error; }
}
