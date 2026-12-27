import type { DecodedFrame, MediaSource } from './contract.ts';

type FrameAccess = Pick<MediaSource, 'frameAt' | 'framesAfter' | 'framesFrom' | 'framesFollowing' | 'dispose'>;

/** One frame access policy per layer. The decoder keeps its original methods,
 * mutable metadata, event slots and optional capabilities. Each method runs
 * with its own receiver, including class-based sources. */
export function withFrameAccess(source: MediaSource, access: Partial<FrameAccess>): MediaSource {
  const view = {
    get info() { return source.info; }, set info(value) { source.info = value; },
    get inputWaitMs() { return source.inputWaitMs; },
    get wasmThreadMode() { return source.wasmThreadMode; },
    get bitstreamFile() { return source.bitstreamFile; }, set bitstreamFile(value) { source.bitstreamFile = value; },
    get bitstreamIndexIdentity() { return source.bitstreamIndexIdentity; },
    set bitstreamIndexIdentity(value) { source.bitstreamIndexIdentity = value; },
    get onInfoChange() { return source.onInfoChange; }, set onInfoChange(value) { source.onInfoChange = value; },
    get onCachedAudio() { return source.onCachedAudio; }, set onCachedAudio(value) { source.onCachedAudio = value; },
    get tuneVvc() { return source.tuneVvc?.bind(source); },
    get ensureIndexed() { return source.ensureIndexed?.bind(source); },
    get requestCachedMetadata() { return source.requestCachedMetadata?.bind(source); },
    get setMetadataInspectionEnabled() { return source.setMetadataInspectionEnabled?.bind(source); },
    get requestCachedAudio() { return source.requestCachedAudio?.bind(source); },
    get setCachedAudioEnabled() { return source.setCachedAudioEnabled?.bind(source); },
    get getBitstreamIndex() { return source.getBitstreamIndex?.bind(source); },
    get getBitstreamFfmpegIndex() { return source.getBitstreamFfmpegIndex?.bind(source); },
    get getBitstreamFlvIndex() { return source.getBitstreamFlvIndex?.bind(source); },
    get getAnalysisCapability() { return source.getAnalysisCapability?.bind(source); },
    get queryAnalysis() { return source.queryAnalysis?.bind(source); },
    get rankAnalysisTime() { return source.rankAnalysisTime?.bind(source); },
    get analysisSampleAtNumber() { return source.analysisSampleAtNumber?.bind(source); },
    get locateAnalysisSample() { return source.locateAnalysisSample?.bind(source); },
    get admitReference() { return source.admitReference?.bind(source); },
    get reconfigureColorMode() { return source.reconfigureColorMode?.bind(source); },
    frameAt: access.frameAt ?? (pts => source.frameAt(pts)),
    framesAfter: access.framesAfter ?? ((pts, count) => source.framesAfter(pts, count)),
    framesFrom: access.framesFrom ?? (pts => source.framesFrom(pts)),
    framesFollowing: access.framesFollowing ?? (source.framesFollowing ? (pts => source.framesFollowing!(pts)) : undefined),
    dispose: access.dispose ?? (() => source.dispose()),
  } satisfies MediaSource & Record<keyof MediaSource, unknown>;
  return view;
}

type Accept = (frame: DecodedFrame) => DecodedFrame;

/** Preserve a reader's immediate return/throw even while a next() is pending. */
export function frameIterator(methods: Pick<AsyncGenerator<DecodedFrame>, 'next' | 'return' | 'throw'>): AsyncGenerator<DecodedFrame> {
  // Use a fresh host generator for the iterator protocol, including disposal
  // where supported. The underlying producer is never modified.
  const iterator = (async function* (): AsyncGenerator<DecodedFrame> {})();
  return Object.assign(iterator, methods);
}

export function checkedFrames(input: AsyncGenerator<DecodedFrame>, accept: Accept) {
  const apply = async (pending: Promise<IteratorResult<DecodedFrame>>) => {
    const next = await pending;
    if (next.done) return next;
    try { return { done: false as const, value: acceptFrame(next.value, accept) }; }
    catch (error) { await input.return(undefined).catch(() => {}); throw error; }
  };
  return frameIterator({
    next: (...args) => apply(input.next(...args)),
    return: value => apply(input.return(value)),
    throw: error => apply(input.throw(error)),
  });
}

/** Acceptance transfers ownership on success. An exception leaves the raw
 * frame owned by the caller, including the unvisited tail of a batch. */
export function acceptFrame(frame: DecodedFrame, accept: Accept) {
  try { return accept(frame); }
  catch (error) { frame.close(); throw error; }
}

export function acceptFrames(frames: DecodedFrame[], accept: Accept) {
  const accepted: DecodedFrame[] = [];
  try {
    for (const frame of frames) accepted.push(accept(frame));
    return accepted;
  } catch (error) {
    for (let i = 0; i < frames.length; i++) (accepted[i] ?? frames[i]).close();
    throw error;
  }
}
