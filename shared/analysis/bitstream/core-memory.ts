import type * as Wasm from '../../wasm/runtime-types.d.ts';
import { liveHeap } from '../../wasm/core.ts';
import { isRecord } from '../../utils/values.ts';
import { validateAnalysisCore } from './core-abi.ts';
import type { AnalysisWasmCore, ThreadingAbi } from './core-types.ts';

declare const WebAssembly: typeof Wasm;
type ThreadedOptions = {
  wasmBinary: Uint8Array<ArrayBuffer>;
  analysisThreads: number;
  instantiateWasm(imports: Wasm.Imports, receive: (instance: Wasm.Instance, module: Wasm.Module) => void): object;
};

function hasThreadPool(value: unknown): value is Pick<ThreadingAbi, 'PThread'> {
  return isRecord(value) && isRecord(value.PThread) && typeof value.PThread.terminateAllThreads === 'function';
}

/** Pthread growth does not resize the main thread's fixed SharedArrayBuffer view. */
export async function instantiateAnalysisModule<T>(
  factory: (options: ThreadedOptions) => Promise<T>, wasmBinary: Uint8Array<ArrayBuffer>, analysisThreads: number,
) {
  if (typeof WebAssembly === 'undefined') throw new Error('Threaded analysis requires WebAssembly');
  const compiled = await WebAssembly.compile(wasmBinary);
  let memory: Wasm.Memory | undefined;
  const core = await factory({
    wasmBinary, analysisThreads,
    instantiateWasm(imports, receive) {
      memory = Object.values(imports).flatMap(Object.values).find((value): value is Wasm.Memory => value instanceof WebAssembly.Memory);
      if (!memory) throw new Error('Threaded analysis core must import its WASM memory');
      const instance = new WebAssembly.Instance(compiled, imports);
      receive(instance, compiled);
      return instance.exports;
    },
  });
  try {
    if (!memory) throw new Error('Threaded analysis factory did not initialize memory');
    const heap = liveHeap(memory);
    Object.defineProperty(core, 'HEAPU8', {
      configurable: true, enumerable: true, get: heap,
      // Emscripten may assign a new view on growth. Read the actual imported memory instead.
      set() {},
    });
    return core;
  } catch (error) {
    if (hasThreadPool(core)) core.PThread.terminateAllThreads();
    throw error;
  }
}

function validateThreading(core: AnalysisWasmCore): asserts core is AnalysisWasmCore & ThreadingAbi {
  if (!hasThreadPool(core) || typeof core._vpa_configure_threads !== 'function')
    throw new Error('Threaded analysis core does not export pthread cleanup or configuration');
}

export async function createThreadedAnalysisCore(
  factory: (options: ThreadedOptions) => Promise<unknown>, wasmBinary: Uint8Array<ArrayBuffer>, analysisThreads: number,
): Promise<AnalysisWasmCore & ThreadingAbi> {
  const core = await instantiateAnalysisModule(factory, wasmBinary, analysisThreads);
  try {
    validateAnalysisCore(core);
    validateThreading(core);
    return core;
  } catch (error) {
    if (hasThreadPool(core)) core.PThread.terminateAllThreads();
    throw error;
  }
}
