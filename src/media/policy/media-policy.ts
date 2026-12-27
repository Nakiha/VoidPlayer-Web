import type { MediaSource, MediaMeta } from '../contract.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';
import type { MediaOpenProgress } from '../progress.ts';
import { MediaOpenError } from '../../../shared/media/io/media-errors.ts';
import { abortableLoad, loadAborted } from '../../../shared/media/io/media-abort.ts';
import { contextLog } from '../../logging/log.ts';
import { explainMediaFailure } from '../diagnostics.ts';
import { admitReferenceSource } from './reference-source.ts';
import type { ReferenceDecode } from '../../../shared/color/decode-policy-types.ts';

export interface MediaOpenPlan {
  meta: MediaMeta; input: RandomAccessInput; reference: boolean;
  softwareOnly: boolean; depth: number;
  native(): Promise<MediaSource>; software(): Promise<MediaSource>;
  /** The selected container session owns its decoder fallback in place. */
  nativeOwnsFallback?: boolean;
  onProgress?: MediaOpenProgress; signal?: AbortSignal;
}
/** All containers share preference, admission, failure-stage and ownership
 * rules. Adding a demuxer must not add a second native/color fallback policy. */
export function openMediaPlan(plan: MediaOpenPlan): Promise<MediaSource> {
  const log = contextLog();
  return abortableLoad((async () => {
    loadAborted(plan.signal);
    const admitOwned = async (source: MediaSource): Promise<MediaSource> => {
      if (!plan.reference) return source;
      // Generic reference admission owns its witness and disposes rejected
      // candidates. Adapter hooks borrow the source until they succeed.
      if (!source.admitReference && !source.reconfigureColorMode) return admitReferenceSource(source, plan.software, plan.depth);
      try {
        if (source.admitReference) return await source.admitReference(plan.depth);
        await source.reconfigureColorMode!('reference', {
          decoder: source.info.decoder === 'webcodecs' ? 'hardware' : 'software',
          depth: plan.depth as ReferenceDecode['depth'],
        }, plan.signal);
        return source;
      } catch (error) {
        source.dispose();
        loadAborted(plan.signal);
        throw error;
      }
    };
    if (plan.softwareOnly) return admitOwned(await plan.software());

    plan.onProgress?.('decode');
    let source: MediaSource;
    try {
      source = await plan.native();
    } catch (nativeError) {
      loadAborted(plan.signal);
      if (plan.nativeOwnsFallback || !(nativeError instanceof MediaOpenError) ||
        !['container', 'codec', 'decode'].includes(nativeError.stage)) throw nativeError;
      log.info('media', 'WebCodecs 路径不可用，尝试 WASM 回退', {
        name: plan.meta.name, stage: nativeError.stage, reason: nativeError.message,
      });
      plan.onProgress?.('decode');
      try {
        source = await plan.software();
      } catch (fallbackError) {
        loadAborted(plan.signal);
        if (!(fallbackError instanceof MediaOpenError)) throw fallbackError;
        log.warn('media', 'WASM 回退也不支持', { name: plan.meta.name, error: String(fallbackError) });
        throw await explainMediaFailure(plan.input, nativeError, fallbackError, plan.signal);
      }
    }
    // Reference admission may itself open a software witness. Its error must
    // not initiate an additional open of the same container.
    const selected = await admitOwned(source);
    log.info('media', selected.info.decoder === 'webcodecs' ? '使用 WebCodecs 解码路径' : 'WASM 回退解码已启用', {
      name: plan.meta.name, codec: selected.info.codec,
    });
    return selected;
  })(), plan.signal, source => source.dispose());
}
