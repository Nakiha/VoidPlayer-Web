import { captureConfiguration, SessionConfiguration } from './session/configuration.ts';
import type { PresentedFrameToken } from '../shared/analysis/bitstream/contract.ts';
import type { BitstreamAnalysisService, DeepAnalysisState } from './analysis/bitstream/service.ts';
import { AnalysisFailure } from '../shared/analysis/bitstream/failure.ts';
import { BitstreamSessionCoordinator, trackSourceVersion } from './session/bitstream-analysis.ts';
import { OpportunisticAudio } from './media/audio/opportunistic-audio.ts';
import { mediaDiagnostic } from '../shared/media/io/media-errors.ts';
import type { MediaDiagnostic } from '../shared/media/io/media-errors.ts';
import { SessionResources } from './session/resources.ts';
import { schedulePresentationTick } from './presentation/presentation-tick.ts';
import { wasmThreadMode } from './media/policy/wasm-threads.ts';
import { type ReferenceDecode, type ColorMode, type DecodeConfiguration } from '../shared/color/decode-policy-types.ts';
import { defaultColorOutput } from '../shared/color/color-output.ts';
import type { ColorOutput } from '../shared/color/color-output.ts';
import type { AnnotationDocument } from '../shared/review/annotation-record.ts';
import { recordPresentedFrame, updateMediaInfo } from './media/state.ts';
import { adjacentOffsetFrame } from './session/track-offset.ts';
import { IncomingMedia } from './session/incoming-media.ts';
import type { MediaLoadStatus, MediaOpenProgress } from './media/progress.ts';
import { abortableLoad } from '../shared/media/io/media-abort.ts';
import { parseWorkspace, workspaceUrl } from '../shared/review/workspace-file.ts';
import type { ComparisonConditions, WorkspaceFile } from '../shared/review/workspace-file.ts';
import { Viewport } from '../shared/presentation/viewport.ts';
import { SLOTS } from '../shared/review/model.ts';
import { SessionAnnotations } from './session/annotations.ts';
import { getTrackAnalysisCapabilities, locateTrackAnalysisSample, queryTrackAnalysis, rankTrackAnalysisFrame, resolveTrackAnalysisSeek } from './session/metadata-analysis.ts';
import { currentColorEvidence, currentComparisonConditions, isSameColorConfiguration, persistColorConfiguration } from './session/color.ts';
import { offerSessionThumbnail } from './session/thumbnail.ts';
import { decoderPressureKind, type DecoderPressure, FrameQueue, PlaybackMeasurements, PlaybackStarvationMonitor, VvcGrowthPolicy, vvcInputLimited } from './session/playback.ts';
import { planBackwardStep, planForwardStep, slotValue, timeUs } from '../shared/review/model.ts';
import type { FrameInfo, MediaInfo } from '../shared/media/types.ts';
import type { Slot } from '../shared/review/model.ts';
import type { DecodedFrame, MediaSource, VvcTuningAxis, VvcTuningState } from './media/contract.ts';
import type { AnalysisAxis, AnalysisQuery, AnalysisRank, AnalysisRankOptions, AnalysisResult, AnalysisSample, AnalysisStatus } from '../shared/analysis/metadata/types.ts';
import { contextLog, log, operationContext, traceOperation, withLogContext } from './logging/log.ts';

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

type Track = { visible?: boolean; source: MediaSource; frame: FrameInfo | null; offsetUs:number; failure?: { message: string; positionUs: number; reason?: string }; syncState?: 'index-wait' | 'catching-up';
  /** source 实例 generation：每次打开/重建（含色彩模式切换）递增，
   * 与稳定 mediaId 分离——mediaId 供标注/工作区引用，generation 隔离旧实例的异步结果。 */
  sourceGen: number };
type SourceOpener = (signal: AbortSignal, onProgress: MediaOpenProgress, configuration: DecodeConfiguration) => Promise<MediaSource>;
export class ReviewSession {
  private metadataSource?: MediaSource;
  /** UI and agents share the same source-owned, cache-only query lifecycle. */
  inspectTrackMetadata(slot: Slot | null) {
    if (slot !== null) slotValue(slot);
    const source = slot === null ? undefined : this.tracks.get(slot)?.source;
    if (source !== this.metadataSource) {
      this.metadataSource?.setMetadataInspectionEnabled?.(false);
      this.metadataSource = source;
      source?.setMetadataInspectionEnabled?.(true);
    }
    return source?.requestCachedMetadata?.();
  }
  private audioSlot: Slot | null = null;
  private audioSource?: MediaSource;
  private readonly audioOutput = new OpportunisticAudio(() => this.emit(), undefined, event => {
    const slot = this.audioSlot, mediaId = this.audioSource?.info.id ?? null;
    if (event.type === 'error') log.warn('media', '顺带音频异常', { slot, mediaId, ...event, positionUs: this.positionUs });
    else log.debug('media', '顺带音频状态', { slot, mediaId, status: event.status, ...(event.reason ? { reason: event.reason } : {}), positionUs: this.positionUs });
  });
  /** Explicit speaker action or user-configured default audio behavior. */
  setTrackAudio(slot: Slot, enabled: boolean) {
    slotValue(slot);
    const track = this.tracks.get(slot);
    if (!track || track.failure) throw new Error('轨道尚未载入或已停用。');
    if (!enabled && this.audioSlot !== slot) return this.getState();
    if (enabled && !track.source.requestCachedAudio) throw new Error('此片源暂不支持顺带音频。');
    this.audioSlot = enabled ? slot : null;
    this.audioSource = enabled ? track.source : undefined;
    this.audioOutput.select(this.audioSource);
    this.emit();
    return this.getState();
  }
  readonly resources = new SessionResources();
  private resourceSources = new WeakSet<MediaSource>();
  private trackSourceResources(source: MediaSource) {
    if (this.resourceSources.has(source)) return;
    this.resourceSources.add(source);
    const resources = this.resources;
    const frameAt = source.frameAt.bind(source), framesAfter = source.framesAfter.bind(source);
    source.frameAt = async (...args) => resources.own(await frameAt(...args));
    source.framesAfter = async (...args) => (await framesAfter(...args)).map(frame => frame && resources.own(frame));
    for (const key of ['framesFrom', 'framesFollowing'] as const) {
      const original = source[key]?.bind(source);
      if (original) source[key] = async function* (...args) { for await (const frame of original(...args)) yield resources.own(frame); };
    }
  }
  private async openCandidate(open: SourceOpener, signal: AbortSignal, progress: MediaOpenProgress = () => {}, configuration:DecodeConfiguration=this.configuration.snapshot()) {
    if (this.presentationReady) await abortableLoad(this.presentationReady, signal);
    const source = await abortableLoad(Promise.resolve().then(() => {
      signal.throwIfAborted(); return open(signal, progress, configuration);
    }), signal, late => late.dispose());
    this.trackSourceResources(source);
    this.openers.set(source, open);
    return source;
  }
  private openers=new WeakMap<MediaSource,SourceOpener>();
  private readonly configuration: SessionConfiguration;
  private changingColor=false;
  onColorModeChange?:()=>Promise<void>;
  async setReferenceDecode(options:ReferenceDecode){const base=this.configuration.defaults();return this.setColorMode(base.colorMode??'reference',options,base.colorOutput);}
  async setColorOutput(options:ColorOutput){const base=this.configuration.defaults();return this.setColorMode(base.colorMode??'browser',base.referenceDecode,options);}
  async refreshColorOutput(){const base=this.configuration.defaults();return this.setColorMode(base.colorMode??'browser',base.referenceDecode,base.colorOutput,true);}
  async setColorMode(mode:ColorMode,decode:ReferenceDecode=this.configuration.defaults().referenceDecode,output:ColorOutput=this.configuration.defaults().colorOutput,force=false){
    if (mode !== 'reference' && mode !== 'browser') throw new Error('未知色彩模式。');
    if (this.changingColor) throw new Error('正在切换色彩模式。');
    const requested = captureConfiguration({ colorMode: mode, referenceDecode: decode, colorOutput: output });
    decode = requested.referenceDecode;
    output = requested.colorOutput;
    if (!force && !this.configuration.pending && isSameColorConfiguration(this.configuration.snapshot(), requested)) return this.getState();
    ++this.analysisIntentSeq;
    this.changingColor=true;
    try{await this.run('color-mode',{mode},(current, signal)=>this.configuration.run(async previousConfiguration=>{
      const prepared:{slot:Slot;track:Track;source:MediaSource;frame:DecodedFrame;reusesSession:boolean}[]=[];
      // Failed playback sources are already disposed.
      const entries = [...this.tracks].filter(([, track]) => !track.failure);
      const reconfigured: { slot: Slot; track: Track }[] = [];
      const controller=new AbortController();let committed=false;
      const onAbort=()=>controller.abort(signal.reason ?? new DOMException('切换已取消。','AbortError'));
      if(signal.aborted)controller.abort(signal.reason);
      else signal.addEventListener('abort',onAbort,{once:true});
      try{
        // Buffered frames belong to the old decoder/presentation contract, including
        // when an in-place reconfiguration later has to roll back.
        this.releaseReaders('color-mode', entries.map(([, track]) => track.source));
        this.configuration.apply(requested);
        for(const [slot,track] of entries){
          const reusesSession=!!track.source.reconfigureColorMode;
          let source:MediaSource;
          if(reusesSession){
            source=track.source;
            reconfigured.push({slot,track});
            await source.reconfigureColorMode!(mode,decode,controller.signal);
          }else{
            const open=this.openers.get(track.source);if(!open)throw new Error('当前片源无法重新载入。');
            source=await this.openCandidate(open, controller.signal);
          }
          try{
            if(!reusesSession)source.info.id=track.source.info.id;
            const target=Math.max(0,Math.min(this.positionUs-track.offsetUs,source.info.durationUs-1));
            // 色彩切换的首帧准备同样可随新意图中止；迟到帧 close，不提交。
            const frame=await abortableLoad(source.frameAt(target), signal, late=>late.close());
            prepared.push({slot,track,source,frame,reusesSession});
          }catch(error){if(!reusesSession)source.dispose();throw error;}
          if(!current() || signal.aborted)throw new DOMException('切换已取消。','AbortError');
        }
        await this.onColorModeChange?.();
        if(!current() || signal.aborted)throw new DOMException('切换已取消。','AbortError');
        for(const p of prepared)this.draw(p.slot,p.frame);
        this.releaseReaders('color-mode');
        for(const p of prepared){
          if(!p.reusesSession){p.track.source.onInfoChange=undefined;p.track.source.dispose();}
          recordPresentedFrame(p.source,p.frame);
          this.tracks.set(p.slot,{source:p.source,frame:this.frameInfo(p.frame),offsetUs:p.track.offsetUs,visible:p.track.visible,sourceGen:++this.nextSourceGen});
          this.catalog.set(p.source.info.id,p.source.info);
          p.source.onInfoChange=()=>this.emit();
        }
        committed=true;
        persistColorConfiguration(mode, decode, output);
      }catch(error){
        this.configuration.apply(previousConfiguration);
        const rollbackErrors = await this.rollbackPresentation(entries, current, signal, error, '色彩模式', reconfigured);
        if (rollbackErrors.length && !(error instanceof Error && error.name === 'AbortError'))
          throw new AggregateError([error, ...rollbackErrors], `${errorText(error)}；${rollbackErrors.map(errorText).join('；')}`);
        throw error;
      }
      finally{signal.removeEventListener('abort',onAbort);if(!committed)controller.abort();for(const p of prepared){p.frame.close();if(!committed&&!p.reusesSession)p.source.dispose();}}
    }));return this.getState();}finally{this.changingColor=false;}
  }
  /** Restore presentation independently per retained track; cancellation never commits a late frame. */
  private async rollbackPresentation(entries: [Slot, Track][], current: () => boolean, signal: AbortSignal,
    error: unknown, label: string, restoreSources: { slot: Slot; track: Track }[] = []) {
    const { colorMode: previous, referenceDecode: previousDecode } = this.configuration.snapshot();
    this.releaseReaders('rollback', entries.map(([, track]) => track.source));
    const rollbackErrors: Error[] = [];
    const isolate = (slot: Slot, track: Track, phase: 'source' | 'presentation' | 'redraw', cause: unknown) => {
      const failure = new Error(`${label}回滚失败（${phase}）：${errorText(cause)}`, {cause});
      rollbackErrors.push(failure);
      log.warn('session', `${label}回滚失败`, { slot, mediaId: track.source.info.id, phase,
        colorMode: previous, referenceDecode: previousDecode, error: errorText(cause), originalError: errorText(error) });
      // A restored global preference is not evidence that this source is usable.
      // Retain its identity/annotations, but never decode or present it again.
      track.source.onInfoChange = undefined;
      this.failTrack(slot, track, failure);
    };
    // A presenter rollback error must not prevent decoder restoration or hide
    // the original preparation error. Its affected tracks cannot stay active.
    let presentationError: unknown, presentationFailed = false;
    try { await this.onColorModeChange?.(); }
    catch (cause) { presentationError = cause; presentationFailed = true; }
    for(const {slot,track} of restoreSources){
      try { await track.source.reconfigureColorMode!(previous??'browser',previousDecode); }
      catch (cause) { isolate(slot, track, 'source', cause); }
    }
    if (presentationFailed) {
      for (const [slot, track] of entries) isolate(slot, track, 'presentation', presentationError);
      // There may be no tracks, but a failed presentation rollback is still observable.
      if (!entries.length) {
        rollbackErrors.push(new Error(`${label}回滚失败（presentation）：${errorText(presentationError)}`, { cause: presentationError }));
        log.warn('session', `${label}回滚失败`, { phase: 'presentation', error: errorText(presentationError), originalError: errorText(error) });
      }
    } else {
      const started = performance.now();
      for(const [slot,track] of entries){
        if (!current() || signal.aborted) break;
        if (track.failure) continue;
        try {
          const target = Math.max(0, Math.min(this.positionUs-track.offsetUs, track.source.info.durationUs-1));
          const frame = await abortableLoad(track.source.frameAt(target), signal, late => late.close());
          try {
            if (!current() || signal.aborted) break;
            this.draw(slot, frame);
            recordPresentedFrame(track.source, frame);
            track.frame = this.frameInfo(frame);
            track.syncState = undefined;
          } finally { frame.close(); }
        } catch (cause) {
          // A newer transport intent owns presentation. Cancellation is not a
          // broken source, and its late rollback frame is closed by abortableLoad.
          if (!current() || signal.aborted) break;
          isolate(slot, track, 'redraw', cause);
        }
      }
      if (current() && !signal.aborted) this.decodeMs = Math.round(performance.now() - started);
    }
    return rollbackErrors;
  }
  private order: Slot[] = [...SLOTS];
  private tracks = new Map<Slot, Track>();
  private nextSourceGen = 0;
  private catalog = new Map<string, MediaInfo>();
  private readonly annotations = new SessionAnnotations(() => this.catalog);
  private get marks() { return this.annotations.marks; }
  get marksRevision() { return this.annotations.revision; }
  subscribeMarkChanges(listener: (id: string, document: AnnotationDocument | null) => void) {
    return this.annotations.subscribe(listener);
  }
  /** Persistence ingress only: update annotations without touching decoder/clock state. */
  applyStoredAnnotations(documents: AnnotationDocument[], removeIds: string[]) {
    const loaded = [...this.tracks.values()].map(track => track.source.info);
    if (this.annotations.merge(documents, removeIds, loaded)) this.emit();
  }
  setActor(actor: { id: string; name: string } | null) { this.annotations.setActor(actor); }
  private queue: Promise<unknown> = Promise.resolve();
  private readonly incoming = new IncomingMedia();
  private get mediaLoad() { return this.incoming.status; }
  private abortLoad: (() => void) | undefined;
  // REVIEW-03：定位/解码阶段的可中止生命周期。新操作进入即中止旧解码等待，
  // 旧操作快速释放会话队列；迟到帧经 releaseLate 明确 close，不修改游标。
  private decodeAbort: AbortController | null = null;
  cancelLoad() {
    this.incoming.cancel();
    this.emit();
    return this.getState();
  }
  private revision = 0;
  private stopPlayback: (() => void) | undefined;
  // Playback state belongs to a source, not to its position in a track array.
  private readers = new Map<MediaSource, FrameQueue>();
  private releaseReaders(reason: string, sources: Iterable<MediaSource> = this.readers.keys()) {
    for (const source of sources) {
      const reader = this.readers.get(source);
      if (!reader) continue;
      reader.stop(); this.readers.delete(source);
      log.debug('session', '释放播放队列', { mediaId: source.info.id, reason });
    }
  }
  private measurements: PlaybackMeasurements | null = null;
  private busy = false;
  private playing = false;
  private positionUs = 0;
  private error: string | null = null;
  private errorDiagnostic: MediaDiagnostic | undefined;
  getErrorDiagnostic() { return this.errorDiagnostic; }
  private decodeMs = 0;
  private listeners = new Set<() => void>();
  private progressListeners = new Set<(positionUs: number, durationUs: number) => void>();
  private draw: (slot: Slot, frame: DecodedFrame) => void;
  private presentedFrames = new Map<Slot, PresentedFrameToken>();
  private frameListeners = new Set<(slot:Slot,token:PresentedFrameToken)=>void>();
  private bitstream = new BitstreamSessionCoordinator({
    track: slot => {
      const track = this.tracks.get(slot);
      return track ? { instance: track, generation: track.sourceGen, available: !track.failure } : undefined;
    },
    subscribeInvalidation: listener => this.subscribe(listener),
    changed: () => this.emit(),
  });
  getBitstreamAnalysisConcurrency() { return this.bitstream.concurrency; }
  setBitstreamAnalysisConcurrency(value: number) { this.bitstream.setConcurrency(value); }
  private async runBitstreamTask<T>(slot: Slot, signal: AbortSignal | undefined,
    initial: DeepAnalysisState, run: (service: BitstreamAnalysisService, signal: AbortSignal) => Promise<T>, intent: 'explicit' | 'automatic' = 'explicit', streamTarget?: import('../shared/analysis/bitstream/contract.ts').AnalysisStreamTarget): Promise<T> {
    slotValue(slot);
    return this.bitstream.run(slot, signal, initial, run, intent, streamTarget);
  }
  private readonly presentationReady?: Promise<void>;
  constructor(draw: (slot: Slot, frame: DecodedFrame) => void, presentationReady?: Promise<void>, configuration = new SessionConfiguration()) {
    this.configuration = configuration;
    this.presentationReady = presentationReady;
    this.draw=(slot,frame)=>{
      draw(slot,frame);
      if(frame.presentedCommit===undefined)return;
      const d=frame.description;
      const token:PresentedFrameToken={slot,generation:this.tracks.get(slot)?.sourceGen??this.nextSourceGen+1,commit:frame.presentedCommit,picture:frame.sourcePicture??null,...(!frame.sourcePicture?{identityReason:'unverified-playback-picture'}:{}),sourcePtsUs:frame.sourcePtsUs,normalizedMediaUs:frame.ptsUs,timeMapping:'source-microseconds-minus-first-pts',geometry:{codedWidth:d.codedWidth,codedHeight:d.codedHeight,visibleRect:{...d.visibleRect},displayWidth:d.displayWidth,displayHeight:d.displayHeight,rotation:frame.rotation??frame.sample?.rotation??0}};
      this.presentedFrames.set(slot,token);
      // Listener exceptions are analysis failures, never playback failures.
      for(const listener of this.frameListeners){try{listener(slot,structuredClone(token));}catch{}}
    };
  }
  async requestBitstreamRange(slot: Slot, startUs: number, endUs: number, signal?: AbortSignal) {
    const track = this.tracks.get(slot);
    return this.runBitstreamTask(slot, signal, { state: 'pending' }, (service, taskSignal) => {
      const sourceVersion = trackSourceVersion(track!.source);
      return service.requestRange(track!.source, { sourceVersion, firstPtsUs: track!.source.info.firstPtsUs,
        startUs: startUs - track!.offsetUs, endUs: endUs - track!.offsetUs }, taskSignal);
    });
  }
  subscribePresentedFrames(listener:(slot:Slot,token:PresentedFrameToken)=>void){this.frameListeners.add(listener);return()=>this.frameListeners.delete(listener);}
  private presentedToken(slot: Slot) {
    slotValue(slot);const track=this.tracks.get(slot),token=this.presentedFrames.get(slot);
    if(!track||track.failure||!track.frame||!token||track.frame.sourcePtsUs!==token.sourcePtsUs)return null;
    const version=trackSourceVersion(track.source);if(token.picture&&token.picture.sourceVersion!==version)return null;
    return token;
  }
  presentedChartAu(slot: Slot, sourceVersion: string) {
    const picture = this.presentedToken(slot)?.picture;
    return picture?.sourceVersion === sourceVersion ? picture.au : null;
  }
  getPresentedFrame(slot: Slot): PresentedFrameToken | null {
    const token = this.presentedToken(slot);
    return token ? structuredClone({ ...token, generation: this.tracks.get(slot)!.sourceGen }) : null;
  }
  getBitstreamAnalysisState(slot?: Slot): DeepAnalysisState {
    if (slot !== undefined) slotValue(slot);
    return this.bitstream.state(slot);
  }
  cancelBitstreamAnalysis(slot?: Slot) {
    if (slot !== undefined) slotValue(slot);
    this.bitstream.cancel(slot);
  }
  pauseBitstreamAnalysis(slot: Slot) { slotValue(slot); this.bitstream.pause(slot); }
  resumeBitstreamAnalysis(slot: Slot, window?: import('../shared/analysis/bitstream/contract.ts').AnalysisStreamTarget['window']) {
    slotValue(slot);
    if (this.getBitstreamAnalysisState(slot).state !== 'paused') throw new AnalysisFailure('invalid-request', 'Analysis is not paused');
    return this.requestBitstreamStream(slot, undefined, window ?? this.getBitstreamAnalysisState(slot).stream?.window,'explicit',this.getBitstreamAnalysisState(slot).stream?.product);
  }
  requestBitstreamViewport(slot: Slot, window: NonNullable<import('../shared/analysis/bitstream/contract.ts').AnalysisStreamTarget['window']>) {
    return this.requestBitstreamStream(slot, undefined, window, 'automatic', 'summary');
  }
  cancelBitstreamViewport(slot: Slot) { slotValue(slot); this.bitstream.cancelAutomatic(slot); }
  async requestBitstreamStream(slot: Slot, signal?: AbortSignal, window?: import('../shared/analysis/bitstream/contract.ts').AnalysisStreamTarget['window'], intent: 'explicit' | 'automatic' = 'explicit', product?:'summary'|'blocks') {
    const track = this.tracks.get(slot);
    const target: import('../shared/analysis/bitstream/contract.ts').AnalysisStreamTarget | undefined = track ? { mode: 'stream', product, sourceVersion: trackSourceVersion(track.source),
      firstPtsUs: track.source.info.firstPtsUs, durationUs: Math.ceil(track.source.info.durationUs),
      ...(window ? { window } : {}), ...(track.source.bitstreamIndexIdentity ? { indexIdentity: track.source.bitstreamIndexIdentity } : {}) } : undefined;
    const progress = await this.runBitstreamTask(slot, signal, { state: 'pending', stream: { slot, product, checkedUs: 0,
      totalUs: window ? window.endUs - window.startUs : Math.ceil(track?.source.info.durationUs ?? 0), pictures: 0, totalPictures: 0, ...(window ? { window } : {}) } }, async (service, taskSignal) => {
      const progress = await service.requestStream(track!.source, target!, slot, taskSignal, intent === 'automatic' && product === 'summary');
      // Publish whole-source completion before releasing admission to waiting automatic windows.
      if (this.tracks.get(slot) === track && !window) {
        const sourceVersion = trackSourceVersion(track!.source);
        this.bitstream.complete(slot, track!.sourceGen, { slot, sourceVersion, ...progress });
      }
      return progress;
    }, intent, target);
    return progress;
  }
  queryBitstreamDiagrams(slot: Slot, startAu?: number, limit = 128) {
    return this.bitstream.queryDiagrams(slot, this.tracks.get(slot), this.getPresentedFrame(slot), startAu, limit);
  }
  get bitstreamChartRevision() { return this.bitstream.queries?.diagramRevision ?? 0; }
  bitstreamChartDomain(slot: Slot, axis: import('../shared/analysis/metadata/types.ts').AnalysisAxis = 'pts') {
    return this.bitstream.chartDomain(slot, this.tracks.get(slot), axis);
  }
  queryBitstreamChart(slot: Slot, startUs?: number, endUs?: number, pixelWidth = 512, axis: import('../shared/analysis/metadata/types.ts').AnalysisAxis = 'pts') {
    return this.bitstream.queryChart(slot, this.tracks.get(slot), this.getPresentedFrame(slot), startUs, endUs, pixelWidth, axis);
  }
  cachedBitstreamAnalysis(slot:Slot,presented?:PresentedFrameToken){const token=presented??this.getPresentedFrame(slot);return token?this.bitstream.queries?.cached(token)??null:null;}
  bitstreamQualityTemporal(slot: Slot, picture?: import('../shared/analysis/bitstream/contract.ts').SourcePictureKey | null) {
    const key = picture ?? this.getPresentedFrame(slot)?.picture;
    return key ? this.bitstream.queries?.qualityTemporalAt(key.sourceVersion, key.au) ?? null : null;
  }
  requestBitstreamAnalysis(slot: Slot, signal?: AbortSignal): Promise<import('../shared/analysis/bitstream/contract.ts').AnalysisResult>;
  requestBitstreamAnalysis(slot: Slot, signal: AbortSignal | undefined, product: import('../shared/analysis/bitstream/predictions.ts').PredictionProduct):
    Promise<import('../shared/analysis/bitstream/products.ts').AnalysisPredictions>;
  async requestBitstreamAnalysis(slot: Slot, signal?: AbortSignal, product?: import('../shared/analysis/bitstream/predictions.ts').PredictionProduct) {
    const track = this.tracks.get(slot), token = this.getPresentedFrame(slot);
    return this.runBitstreamTask<import('../shared/analysis/bitstream/products.ts').AnalysisPredictions | import('../shared/analysis/bitstream/contract.ts').AnalysisResult>(slot, signal, { state: 'pending' }, (service, taskSignal) => {
      if (!token?.picture) return service.fail(new AnalysisFailure(!['isobmff', 'flv', 'annexb'].includes(track!.source.info.container ?? '') ? 'unsupported-container' : 'unsupported-picture-layout', 'This playback picture cannot be precisely identified'));
      if (this.playing) return service.fail(new AnalysisFailure('invalid-request', 'Pause playback before requesting deep analysis'));
      const current = this.getPresentedFrame(slot);
      if (!current || current.commit !== token.commit || current.generation !== token.generation) throw new DOMException('Presented frame changed', 'AbortError');
      return product ? service.request(track!.source, token, taskSignal, product) : service.request(track!.source, token, taskSignal);
    });
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  /** Presentation-clock updates, without cloning the full session or rerendering the workbench. */
  subscribeProgress(listener: (positionUs: number, durationUs: number) => void) {
    this.progressListeners.add(listener); return () => this.progressListeners.delete(listener);
  }
  private emitProgress() {
    const durationUs = this.durationUs;
    for (const listener of this.progressListeners) listener(this.positionUs, durationUs);
  }
  private lastTransition = '';
  private emit() {
    if (this.audioSlot && (this.tracks.get(this.audioSlot)?.source !== this.audioSource || this.tracks.get(this.audioSlot)?.failure)) {
      this.audioSlot = null; this.audioSource = undefined; this.audioOutput.select();
    }
    const state = { busy: this.busy, playing: this.playing, error: this.error, mediaLoad: this.mediaLoad, tracks: [...this.tracks].map(([slot,t])=>({slot,...t.source.info,offsetUs:t.offsetUs,failure:t.failure,syncState:t.syncState})) };
    const signature = JSON.stringify(state);
    if (signature !== this.lastTransition) {
      log.info('session', '状态变化', { before: this.lastTransition ? JSON.parse(this.lastTransition) : null, after: state, positionUs: this.positionUs });
      this.lastTransition = signature;
    }
    for (const listener of this.listeners) listener();
    this.emitProgress();
  }
  /** Capture before teardown; separate events avoid truncating nested tracks.
   * Never include pixels, file contents or annotation bodies. */
  captureDiagnostics(reason: string, failure?: unknown) {
    const context = { reason, positionUs: this.positionUs, playing: this.playing, busy: this.busy };
    log.warn('session', '故障现场：会话', { ...context, durationUs: this.durationUs, error: failure === undefined ? this.error : errorText(failure), mediaLoad: this.mediaLoad, playback: this.measurements?.snapshot() ?? null });
    for (const [slot, track] of this.tracks) {
      const info = track.source.info;
      log.warn('session', '故障现场：轨道', { ...context, slot, mediaId: info.id, name: info.name, decoder: info.decoder,
        width: info.width, height: info.height, durationUs: info.durationUs, offsetUs: track.offsetUs, frame: track.frame,
        // Preserve the playback failure independently of truncated state summaries.
        failure: track.failure ?? null,
        container: info.container, indexKind: info.indexKind, seekStrategy: info.seekStrategy, seekAnchorCount: info.seekAnchorCount,
        indexState: info.indexState, indexError: info.indexError, indexProgress: info.indexProgress, indexWaiting: info.indexWaiting, syncState: track.syncState, color: info.color });
      log.warn('session', '故障现场：播放队列', { reason, slot, mediaId: info.id, queue: this.readers.get(track.source)?.snapshot() ?? null });
    }
  }
  get trackCount() { return this.tracks.size; }
  getViewportTracks() {
    return this.order.flatMap(slot => {
      const track = this.tracks.get(slot);
      if (!track) return [];
      const { width, height } = track.source.info;
      return [{ slot, width, height, visible: track.visible !== false }];
    });
  }
  private stateWithoutMarks() {
    return structuredClone({
      version: 1, busy: this.busy, playing: this.playing, positionUs: this.positionUs,
      durationUs: this.durationUs, error: this.error, lastDecodeMs: this.decodeMs,
      mediaLoad: this.mediaLoad,
      playback: this.measurements?.snapshot() ?? null,
      resources: this.resources.snapshot(),
      frameEvidence: 'decoded-and-drawn-to-canvas', audio: this.audioSlot ? 'opportunistic' : 'muted', audioSlot: this.audioSlot, audioStatus: this.audioOutput.status, audioPacketsPlayed: this.audioOutput.playedPackets,
      color: currentColorEvidence(this.configuration.snapshot()), ...this.configuration.snapshot(),
      tracks: this.order.flatMap(slot => { const t = this.tracks.get(slot); return t ? [{ slot, ...t.source.info, frame: t.frame, visible: t.visible !== false, offsetUs:t.offsetUs, failure:t.failure,syncState:t.syncState, sourceGen:t.sourceGen }] : []; }),
    });
  }
  /** Public state is detached, including annotations editable by API consumers. */
  getState() { return { ...this.stateWithoutMarks(), marks: structuredClone(this.marks) }; }
  /** UI readers share the immutable annotation snapshot across position updates. */
  getViewState() { return { ...this.stateWithoutMarks(), marks: this.marks }; }
  setTrackVisibility(slot: Slot, visible: boolean) {
    const track = this.tracks.get(slot);
    if (!track) throw new Error('轨道尚未载入。');
    if (typeof visible !== 'boolean') throw new Error('轨道显示状态无效。');
    track.visible = visible;
    log.info('session', '调整轨道显示', { slot, visible });
    this.emit();
    return this.getState();
  }
  reorderTracks(order: Slot[]) {
    if (!Array.isArray(order) || order.length !== this.tracks.size || new Set(order).size !== order.length || order.some(slot => !this.tracks.has(slot))) throw new Error('排序必须包含每个已载入轨道且不重复。');
    this.order = [...order, ...SLOTS.filter(slot => !order.includes(slot))];
    log.info('session', '调整轨道顺序', { order });
    this.emit();
    return this.getState();
  }
  /**
   * 码流分析的轻量能力快照（UI 与 Agent 共用）。完整样本/桶数组永远不进
   * getState（structuredClone 全量复制），只走 queryAnalysis 按需范围查询。
   */
  getAnalysisCapabilities(): AnalysisStatus[] {
    return getTrackAnalysisCapabilities(this.tracks);
  }
  private analysisSeq = 0;
  /**
   * 分析定位意图序列：每次发起按样本定位、新一轮 seek/step/换片/改 offset
   * 都递增。await 之后必须校验 token 仍为最新，否则旧定位结果不得覆盖
   * 新的用户意图（R2：查询结果隔离不等于用户动作隔离）。
   */
  private analysisIntentSeq = 0;
  /**
   * 会话时间区间的只读分析查询：转为片内归一化时间下发给后端，结果投影
   * 回会话时间（sessionUs = normalizedMediaUs + offsetUs）。换 offset 只
   * 重投影，不重扫。旧异步结果由调用方按 requestId 丢弃。
   */
  async queryAnalysis(slot: Slot, query: AnalysisQuery): Promise<AnalysisResult> {
    return queryTrackAnalysis(slot, this.tracks.get(slot), query, () => ++this.analysisSeq);
  }
  /**
   * 分析柱点击定位：无论 PTS 还是 DTS 图，一律定位到该样本的展示 PTS；
   * DTS 横坐标本身不是 seek 目标。预滚/无映射样本返回原因，不伪造跳转。
   */
  resolveAnalysisSeek(slot: Slot, sample: { effectivePtsUs: number | null }): { sessionPtsUs: number } | { reason: string } {
    return resolveTrackAnalysisSeek(slot, this.tracks.get(slot), sample);
  }
  /**
   * 按稳定样本身份有界定位（桶峰值定位与 Agent 共用）：不依赖某次视口查询
   * 是否恰好返回了 raw 样本列表。返回的样本时间已投影到会话时间。
   * R2：await 之后重验实例（sourceGen/mediaId/offset）与定位意图 token，
   * 换片、重建、改 offset 或更新的定位/seek 意图使旧结果失效。
   */
  async locateAnalysisSample(slot: Slot, sampleId: string, opts?: { signal?: AbortSignal }): Promise<{ sample: AnalysisSample } | { reason: string }> {
    const located = await locateTrackAnalysisSample(
      slot, s => this.tracks.get(s), () => this.analysisIntentSeq, () => this.analysisIntentSeq, sampleId, opts,
    );
    return 'sample' in located ? { sample: located.sample } : located;
  }
  /**
   * 展示序帧号（面板/Agent 共用，只读不解码）：会话 PTS 对应样本在
   * axis 时间下的排名，即 axis 时间严格小于该帧的样本数（0-based，
   * 重复时间戳共享排名）。排名与 offset 无关（同片内相对顺序），
   * 会话层只做时间平移与实例校验；索引构建中返回暂定值。
   */
  async rankAnalysisFrame(slot: Slot, sessionPtsUs: number, axis: AnalysisAxis = 'pts', options?: AnalysisRankOptions): Promise<AnalysisRank | { reason: string }> {
    return rankTrackAnalysisFrame(slot, s => this.tracks.get(s), sessionPtsUs, axis, options);
  }
  /** Resolve a displayed zero-based frame number through the same packet index as rankAnalysisFrame. */
  async seekAnalysisFrameNumber(slot: Slot, number: number, axis: AnalysisAxis = 'pts'): Promise<{ sessionPtsUs: number } | { reason: string }> {
    slotValue(slot);
    if (!Number.isSafeInteger(number) || number < 0) return { reason: '帧号必须是非负整数。' };
    const track = this.tracks.get(slot);
    if (!track || track.failure) return { reason: '轨道尚未载入或已停用。' };
    const source = track.source;
    if (!source.analysisSampleAtNumber) return { reason: '该片源的解码路径暂不支持按帧号定位。' };
    const gen = track.sourceGen, mediaId = source.info.id, offsetUs = track.offsetUs;
    const token = ++this.analysisIntentSeq;
    let result: { ptsUs: number | null; complete: boolean };
    try { result = await source.analysisSampleAtNumber(number, axis); }
    catch (error) { return { reason: errorText(error) }; }
    if (token !== this.analysisIntentSeq) return { reason: '定位已被更新的请求取代。' };
    const current = this.tracks.get(slot);
    if (!current || current.sourceGen !== gen || current.source.info.id !== mediaId || current.offsetUs !== offsetUs)
      return { reason: '该样本不在当前索引中（可能已换片或索引尚未覆盖）。' };
    if (!result.complete) return { reason: '帧索引仍在构建，请稍后再试。' };
    if (result.ptsUs == null) return { reason: '帧号超出当前视频范围。' };
    const resolved = this.resolveAnalysisSeek(slot, { effectivePtsUs: result.ptsUs + offsetUs });
    if (!('sessionPtsUs' in resolved)) return resolved;
    if (token !== this.analysisIntentSeq) return { reason: '定位已被更新的请求取代。' };
    try { await this.seek(resolved.sessionPtsUs); }
    catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return { reason: '定位已被更新的请求取代。' };
      throw error;
    }
    return resolved;
  }
  /**
   * 按样本身份定位并 seek 的统一动作入口（面板/键盘/Agent 共用）：
   * 捕获 sourceGen/mediaId/offset 与定位意图 token，await 返回后、实际
   * seek 之前再次校验。旧定位结果不得覆盖新点击、拖动 seek、换片、
   * source 重建或 offset 修改之后的用户意图。用可控延迟 Promise 可测，
   * 不依赖随机等待。
   */
  async seekAnalysisSample(slot: Slot, sampleId: string, opts?: { signal?: AbortSignal }): Promise<{ sessionPtsUs: number } | { reason: string }> {
    const located = await locateTrackAnalysisSample(
      slot, s => this.tracks.get(s), () => ++this.analysisIntentSeq, () => this.analysisIntentSeq, sampleId, opts,
    );
    if (!('sample' in located)) return located;
    const resolved = this.resolveAnalysisSeek(slot, { effectivePtsUs: located.sample.effectivePtsUs });
    if (!('sessionPtsUs' in resolved)) return resolved;
    // 再次确认仍为最新意图后才产生 seek 副作用；seek 本身会成为新的意图。
    if (located.token !== this.analysisIntentSeq) return { reason: '定位已被更新的请求取代。' };
    if (opts?.signal?.aborted) throw opts.signal.reason ?? new DOMException('定位已取消。', 'AbortError');
    try {
      await this.seek(resolved.sessionPtsUs);
    } catch (error) {
      // 内部 seek 被更新的播放意图取代（AbortError）：按 stale 静默处理，
      // 不向面板抛错，避免旧定位覆盖新意图的报错噪音。
      if (error instanceof Error && error.name === 'AbortError') {
        return { reason: '定位已被更新的请求取代。' };
      }
      throw error;
    }
    return resolved;
  }
  private get durationUs() { return Math.max(0, ...[...this.tracks.values()].filter(t => !t.failure).map(t => t.source.info.durationUs + t.offsetUs)); }
  pause() {
    this.audioOutput.pause();
    const wasPlaying = this.playing;
    ++this.revision;
    this.abortLoad?.();
    // 中止旧定位的解码等待，使其快速释放会话队列；后台 frameAt 仍在继续时，
    // 其迟到帧由各 drawAt/step 的 releaseLate 负责 close，不提交、不改游标。
    this.decodeAbort?.abort(new DOMException('定位已取消。', 'AbortError'));
    this.stopPlayback?.();
    this.stopPlayback = undefined;
    this.playing = false;
    this.busy = false;
    if (wasPlaying) log.info('session', '暂停播放', { positionUs: this.positionUs });
    this.emit();
    return this.getState();
  }
  private run<T>(name: string, data: unknown, work: (current: () => boolean, signal: AbortSignal) => Promise<T>): Promise<T> {
    return traceOperation('session', name, data, () => {
      const context = operationContext();
      this.cancelLoad(); this.pause();
      const revision = this.revision;
      this.busy = true;
      this.error = null; this.errorDiagnostic = undefined;
      this.emit();
      const current = () => revision === this.revision;
      // 本操作的解码信号：新操作进入（pause）即中止旧信号，旧等待快速失败并让出队列；
      // 新解码与旧后台解码可能短暂重叠，旧结果一律丢弃并 close，游标只由最新提交改写。
      const decodeController = new AbortController();
      this.decodeAbort = decodeController;
      const signal = decodeController.signal;
      const operation = this.queue.catch(() => {}).then(async () => {
        try {
          if (!current() || signal.aborted) throw new DOMException('操作已被更新的请求取代。', 'AbortError');
          const result = await withLogContext(context, () => work(current, signal));
          if (!current() || signal.aborted) throw new DOMException('操作已被更新的请求取代。', 'AbortError');
          return result;
        } catch (e) {
          if (current() && !(e instanceof Error && e.name === 'AbortError')) {
            this.error = errorText(e);
            this.errorDiagnostic = mediaDiagnostic(e);
            this.captureDiagnostics('operation-error', e);
          }
          throw e;
        } finally {
          if (this.decodeAbort === decodeController) this.decodeAbort = null;
          if (current()) { this.busy = false; withLogContext(context, () => this.emit()); }
        }
      });
      this.queue = operation;
      // 队列 settled 后清理监听：abortableLoad 已在 settled 后移除 abort 监听，
      // 这里不长期持有 signal，避免 B3 监听器累积。
      return operation;
    });
  }
  async load(slot: Slot, open: SourceOpener, name = '视频') {
    if(this.changingColor)throw new Error('请等待色彩模式切换完成。');
    slotValue(slot);
    if (this.tracks.has(slot)) throw new Error(`轨道 ${slot} 已有视频，不能覆盖；请使用空轨道。`);
    // 新增轨道使旧的分析定位意图失效。
    ++this.analysisIntentSeq;
    const scoped = contextLog();
    // Preparing a source is independent of the transport. A second load still
    // supersedes the first, but opening/indexing never owns the session queue.
    if (this.busy) this.pause();
    this.cancelLoad();
    const controller = new AbortController();
    const status: MediaLoadStatus = { name, slot, stage: 'queued', state: 'loading', startedAt: Date.now(), targetPtsUs: this.positionUs };
    let source: MediaSource | undefined, committed = false, released = false;
    const release = () => { if (source && !released) { released = true; source.onInfoChange = undefined; source.dispose(); } };
    const abort = () => { controller.abort(new DOMException('载入已取消。', 'AbortError')); if (!committed) release(); };
    const current = () => !controller.signal.aborted && this.mediaLoad === status;
    const check = () => { if (!current()) throw controller.signal.reason ?? new DOMException('载入已被取代。', 'AbortError'); };
    const progress: MediaOpenProgress = stage => { if (current() && status.state === 'loading') { status.stage = stage; this.emit(); } };
    const detach = this.incoming.register(status, controller.signal, abort);
    this.error = null; this.errorDiagnostic = undefined; this.emit();
    try {
      await traceOperation('session', 'load', { slot, targetPtsUs: status.targetPtsUs }, async () => {
        // Keep the queued milestone observable and never call a superseded opener.
        await Promise.resolve(); check(); progress('inspect');
        await abortableLoad(this.configuration.settled(), controller.signal);check();
        const configuration=this.configuration.snapshot();
        const opened = await this.openCandidate(open, controller.signal, progress, configuration);
        source = opened; check();
        if (opened.info.source && [...this.tracks].some(([other, track]) => other !== slot && track.source.info.source?.id === opened.info.source!.id)) throw new Error('该片源已在视图中，不能重复添加。');
        const updatePending = () => {
          if (!current()) return;
          status.indexProgress = opened.info.indexProgress;
          status.indexedDurationUs = opened.info.durationUs;
          this.emit();
        };
        opened.onInfoChange = updatePending;
        let target: number;
        do {
          check(); target = this.positionUs; status.targetPtsUs = target;
          progress(opened.info.indexState === 'building' && target >= opened.info.durationUs ? 'index' : 'synchronize');
          updatePending();
          await abortableLoad(Promise.resolve().then(() => target > 0 ? opened.ensureIndexed?.(target) : undefined), controller.signal);
          check();
          // The playing clock may have moved while this prefix was scanned.
        } while (opened.ensureIndexed && opened.info.indexState === 'building' && this.positionUs >= opened.info.durationUs);
        target = this.positionUs; status.targetPtsUs = target;
        progress(target === 0 ? 'first-frame' : 'synchronize');
        const localTarget = Math.max(0, Math.min(target, opened.info.durationUs - 1));
        const frame = await abortableLoad(Promise.resolve().then(() => opened.frameAt(localTarget)), controller.signal, late => late.close());
        try {
          check();
          if (this.tracks.has(slot)) throw new Error(`轨道 ${slot} 已有视频，不能覆盖；请使用空轨道。`);
          // Draw only the incoming source. Existing canvases, decode cursors,
          // buffered frames, alignment offsets and annotation anchors survive.
          this.draw(slot, frame); recordPresentedFrame(opened, frame);
          const resume = this.playing;
          if (resume) { ++this.revision; this.stopPlayback?.(); this.stopPlayback = undefined; }
          const behind = resume && frame.ptsUs + frame.durationUs <= this.positionUs && opened.info.durationUs > this.positionUs;
          this.tracks.set(slot, { source: opened, frame: this.frameInfo(frame), offsetUs: 0, sourceGen: ++this.nextSourceGen, ...(behind ? { syncState: 'catching-up' as const } : {}) });
          this.catalog.set(opened.info.id, opened.info);
          this.pruneCatalog();
          opened.onInfoChange = () => { if ([...this.tracks.values()].some(t => t.source === opened)) this.emit(); };
          // Adding a short track never clamps the existing playback clock.
          committed = true;
          status.name = opened.info.name; status.state = 'complete'; status.finishedAt = Date.now();
          this.emit();
          // First-frame thumbnail bypass: sync offer only (validate + reference).
          // Render/encode/upload continue off the load promise. A non-zero
          // join position yields no verifiable file-first frame and stays
          // missing; never seeks back for a cover.
          this.offerThumbnail(slot, opened, frame, localTarget);
          if (resume) void this.playbackLoop(this.revision, this.positionUs, performance.now());
        } finally { frame.close(); }
      });
    } catch (error) {
      if (current()) {
        status.state = 'error'; status.error = errorText(error); status.finishedAt = Date.now();
        this.error = errorText(error); this.errorDiagnostic = mediaDiagnostic(error); this.captureDiagnostics('load-error', error);
      }
      scoped[controller.signal.aborted ? 'info' : 'warn']('session', `载入轨道 ${slot} 失败`, { targetPtsUs: status.targetPtsUs, error: errorText(error) });
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      if (!committed) release();
      detach();
      if (this.mediaLoad === status) this.emit();
    }
    scoped.info('media', `轨道 ${slot} 已载入`, { name: source!.info.name, requestedUs: status.targetPtsUs, positionUs: this.positionUs, frame: this.tracks.get(slot)?.frame });
    return this.getState();
  }
  /**
   * catalog 只保留仍被轨道或标注引用的片源：关闭/替换轨道后旧 mediaId
   * 不得留在 catalog，否则 exportWorkspace/exportReview 会携带已关闭轨道
   * 的旧引用。标注（含 comparison）仍引用的片源必须保留。
   */
  private pruneCatalog() {
    const keep = new Set<string>();
    for (const track of this.tracks.values()) keep.add(track.source.info.id);
    for (const mark of this.marks) { keep.add(mark.mediaId); for (const item of mark.comparison) keep.add(item.mediaId); }
    for (const id of [...this.catalog.keys()]) if (!keep.has(id)) this.catalog.delete(id);
  }
  async removeTrack(slot: Slot) {
    slotValue(slot);
    ++this.analysisIntentSeq;
    await this.run('removeTrack', { slot }, async (current, signal) => {
      const track = this.tracks.get(slot);
      if (track) this.releaseReaders('remove', [track.source]);
      this.tracks.delete(slot);
      this.pruneCatalog();
      if (track && !track.failure) track.source.dispose();
      if (!this.tracks.size) { this.positionUs = 0; this.measurements = null; }
      else if (this.positionUs >= this.durationUs) await this.drawAt(this.durationUs - 1, current, this.tracks, undefined, undefined, undefined, signal);
      log.info('session', '关闭轨道', { slot, mediaId: track?.source.info.id });
    });
    return this.getState();
  }
  /** Align the adjacent frame of just one track to the existing playhead. */
  async stepTrackOffset(slot: Slot, direction: -1 | 1, fromOffsetUs?: number, editSignal?: AbortSignal): Promise<number> {
    slotValue(slot);
    if (direction !== -1 && direction !== 1) throw new Error('逐帧方向必须是 -1 或 1。');
    if (fromOffsetUs !== undefined && !Number.isSafeInteger(fromOffsetUs)) throw new Error('偏移必须是整数微秒。');
    editSignal?.throwIfAborted();
    const track = this.tracks.get(slot);
    if (!track?.frame || track.failure) throw new Error('轨道尚未载入或已停用。');
    ++this.analysisIntentSeq;
    return this.run('stepTrackOffset', { slot, direction }, async (current, sessionSignal) => {
      const signal = editSignal ? AbortSignal.any([sessionSignal, editSignal]) : sessionSignal;
      signal.throwIfAborted();
      if (this.tracks.get(slot) !== track || !track.frame) throw new DOMException('轨道已变更。', 'AbortError');
      const started = performance.now(), position = this.positionUs;
      const local = fromOffsetUs === undefined || fromOffsetUs === track.offsetUs ? undefined : position - fromOffsetUs;
      this.releaseReaders('offset-step', [track.source]);
      const frame = await adjacentOffsetFrame(track.source, direction, signal, track.frame.ptsUs, local);
      try {
        signal.throwIfAborted();
        if (!current() || this.tracks.get(slot) !== track) throw new DOMException('轨道已变更。', 'AbortError');
        if (!frame) return track.offsetUs;
        const offset = position - frame.ptsUs;
        const end = track.source.info.durationUs + offset;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || end <= position) throw new Error('偏移超出可用时间范围。');
        const aligned = { ...track, offsetUs: offset, syncState: undefined };
        this.presentFrame(slot, aligned, frame);
        this.tracks.set(slot, aligned);
        this.decodeMs = Math.round(performance.now() - started);
        return offset;
      } finally { frame?.close(); }
    });
  }
  async setTrackOffset(slot:Slot, offsetUs:number) {
    slotValue(slot);
    if(!Number.isSafeInteger(offsetUs)) throw new Error('偏移必须是整数微秒。');
    ++this.analysisIntentSeq;
    await this.run('setTrackOffset',{slot,offsetUs},async (current, signal)=>{
      const old=this.tracks.get(slot); if(!old)throw new Error('轨道尚未载入。');
      if(!Number.isSafeInteger(old.source.info.durationUs+offsetUs))throw new Error('偏移超出可用时间范围。');
      const next=new Map(this.tracks);next.set(slot,{...old,offsetUs});
      const duration=Math.max(...[...next.values()].map(t=>t.source.info.durationUs+t.offsetUs));
      if(old.source.info.durationUs+offsetUs<=0 || !Number.isSafeInteger(duration))throw new Error('偏移后没有可播放的时间范围。');
      await this.drawAt(Math.min(this.positionUs,duration-1),current,next,()=>{this.tracks=next;},undefined,undefined,signal);
    });
    return this.getState();
  }
  private async waitForIndex<T>(pending: Promise<T>) {
    const controller = new AbortController();
    const abort = () => controller.abort(new DOMException('定位已取消。', 'AbortError'));
    this.abortLoad = abort;
    try { return await abortableLoad(pending, controller.signal); }
    finally { if (this.abortLoad === abort) this.abortLoad = undefined; }
  }
  private playableEntries() { return [...this.tracks].filter(([, t]) => !t.failure); }
  private failTrack(slot: Slot, track: Track, error: unknown) {
    if (track.failure || this.tracks.get(slot) !== track) return;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    // 先记录 failure 再拍快照：captureDiagnostics 的轨道事件才能带上失败原因。
    track.failure = { message: errorText(error), positionUs: this.positionUs };
    this.captureDiagnostics(`track-${slot}-failure`, error);
    this.releaseReaders('track-failed', [track.source]);
    try { track.source.dispose(); } catch (cleanup) { log.warn('session', '故障轨道释放失败', { slot, error: errorText(cleanup) }); }
    log.warn('session', '轨道已停用，其余轨道继续', { slot, mediaId: track.source.info.id, ...track.failure });
  }
  private async ensureTrackIndexes(ptsUs: number | undefined, current: () => boolean) {
    const entries = this.playableEntries();
    const results = await this.waitForIndex(Promise.allSettled(entries.map(([, t]) => Promise.resolve().then(() => t.source.ensureIndexed?.(ptsUs === undefined ? undefined : Math.max(0, ptsUs - t.offsetUs))))));
    if (!current()) return;
    results.forEach((r, i) => { if (r.status === 'rejected') this.failTrack(...entries[i], r.reason); });
    if (!this.playableEntries().length) throw new Error('所有轨道均已停用，请重新载入片源。');
  }
  async seek(ptsUs: number) {
    const scoped = contextLog();
    timeUs(ptsUs);
    // 新的播放意图使旧的分析定位意图失效（拖动进度覆盖慢定位）。
    ++this.analysisIntentSeq;
    try {
      await this.run('seek', { ptsUs }, async (current, signal) => {
        if (!this.tracks.size) throw new Error('请先打开视频。');
        await this.ensureTrackIndexes(ptsUs, current);
        if (!current() || signal.aborted) return;
        await this.drawAt(Math.min(ptsUs, Math.max(0, this.durationUs - 1)), current, this.tracks, undefined, undefined, undefined, signal);
      });
    } catch (error) {
      scoped[error instanceof Error && error.name === 'AbortError' ? 'info' : 'warn']('session', '定位失败', { ptsUs, error: errorText(error) });
      throw error;
    }
    scoped.info('session', '定位完成', {
      requestedUs: ptsUs, positionUs: this.positionUs, decodeMs: this.decodeMs,
      frames: Object.fromEntries([...this.tracks].map(([s, t]) => [s, t.frame?.ptsUs ?? null])),
    });
    return this.getState();
  }
  async step(direction: number) {
    const scoped = contextLog();
    if (direction !== -1 && direction !== 1) throw new Error('逐帧方向必须是 -1 或 1。');
    ++this.analysisIntentSeq;
    try {
      await this.run('step', { direction }, async (current, signal) => {
        const entries = this.playableEntries();
        if (!entries.length || entries.some(([, t]) => !t.frame)) throw new Error('请先打开视频。');
        if (direction > 0) await this.stepForward(entries, current, signal);
        else await this.stepBackward(entries, current, signal);
      });
    } catch (error) {
      scoped[error instanceof Error && error.name === 'AbortError' ? 'info' : 'warn']('session', '逐帧失败', { direction, error: errorText(error) });
      throw error;
    }
    scoped.info('session', direction > 0 ? '前进一帧' : '后退一帧', {
      positionUs: this.positionUs, decodeMs: this.decodeMs,
      frames: Object.fromEntries([...this.tracks].map(([s, t]) => [s, t.frame?.ptsUs ?? null])),
    });
    return this.getState();
  }
  // Fair multi-track stepping ported from the native greedy planner: decode each
  // track's successor (or predecessor) frames, let the planner pick the target
  // that steps the most tracks without skipping frames, and keep the current
  // frame on tracks the target does not move.
  private async stepForward(entries: [Slot, Track][], current: () => boolean, signal?: AbortSignal) {
    const start = performance.now();
    const readers = entries.map(([, t]) => this.frameReader(t));
    readers.forEach(reader => reader.suspend());
    const count = entries.length === 1 ? 1 : 2;
    const probed = await Promise.allSettled(readers.map((reader, i) =>
      reader.waitForSuccessors(entries[i][1].frame!.ptsUs, count, signal)));
    if (!current() || signal?.aborted) throw new DOMException('定位已取消。', 'AbortError');
    probed.forEach((result, i) => { if (result.status === 'rejected') this.failTrack(...entries[i], result.reason); });
    const failed = probed.find(result => result.status === 'rejected');
    if (failed && entries.every(([, t]) => t.failure)) throw failed.reason;

    const target = planForwardStep(entries.flatMap(([, t], i) => {
      if (t.failure) return [];
      const [next, nextNext] = readers[i].frames;
      return [{ currentUs: t.frame!.ptsUs + t.offsetUs, durationUs: t.frame!.durationUs,
        nextUs: next ? next.ptsUs + t.offsetUs : null, nextNextUs: nextNext ? nextNext.ptsUs + t.offsetUs : null }];
    }));
    if (target == null || target < 0 || target >= this.durationUs) return;
    entries.forEach(([slot, track], i) => {
      const next = readers[i].frames[0];
      if (track.failure || !next || next.ptsUs + track.offsetUs > target) return;
      const frame = readers[i].takeNext()!;
      try { this.presentFrame(slot, track, frame); track.syncState = undefined; }
      finally { frame.close(); }
    });
    this.positionUs = target;
    this.decodeMs = Math.round(performance.now() - start);
  }
  private async stepBackward(entries: [Slot, Track][], current: () => boolean, signal?: AbortSignal) {
    this.releaseReaders('step', entries.map(([, t]) => t.source));
    const decodeTasks = entries.map(async ([slot, t]) => {
      const currentUs = t.frame!.ptsUs;
      if (currentUs <= 0) return [slot, null] as const;
      const frame = await t.source.frameAt(currentUs - 1);
      if (frame.ptsUs >= currentUs) { frame.close(); return [slot, null] as const; }
      return [slot, frame] as const;
    });
    const probed = await abortableLoad(Promise.allSettled(decodeTasks), signal, late => {
      for (const r of late) if (r.status === 'fulfilled') r.value[1]?.close();
    });
    const gathered = new Map<Slot, DecodedFrame | null>();
    for (const r of probed) if (r.status === 'fulfilled') gathered.set(r.value[0], r.value[1]);
    const closeGathered = () => { for (const f of gathered.values()) f?.close(); };
    const failed = probed.find(r => r.status === 'rejected');
    if (!current() || signal?.aborted) { closeGathered(); throw new DOMException('定位已取消。', 'AbortError'); }
    if (failed?.status === 'rejected') {
      try { probed.forEach((r, i) => { if (r.status === 'rejected') this.failTrack(...entries[i], r.reason); }); } catch (error) { closeGathered(); throw error; }
      entries = entries.filter(([, t]) => !t.failure);
      if (!entries.length) { closeGathered(); throw failed.reason; }
    }
    const target = planBackwardStep(
      entries.map(([slot, t]) => { const previous=gathered.get(slot); return {currentUs:previous ? Math.max(0,t.frame!.ptsUs+t.offsetUs) : 0,previousUs:previous ? Math.max(0,previous.ptsUs+t.offsetUs) : null}; }));
    if (target == null || target < 0 || target >= this.durationUs) { closeGathered(); return; }
    const selected = new Map<Slot, DecodedFrame>();
    for (const [slot, t] of entries) {
      const previous = gathered.get(slot);
      if (previous && target < t.frame!.ptsUs+t.offsetUs) selected.set(slot, previous);
    }
    for (const [slot, f] of gathered) if (f && !selected.has(slot)) f.close();
    const kept = new Set(entries.map(([slot]) => slot).filter(slot => !selected.has(slot)));
    await this.drawAt(target, current, this.tracks, undefined, selected, kept, signal);
  }
  private frameReader(track: Track) {
    let reader = this.readers.get(track.source);
    if (!reader) {
      const pts = track.frame!.ptsUs;
      const frames = track.source.framesFollowing?.(pts) ?? track.source.framesFrom(pts);
      reader = new FrameQueue(frames, 4, undefined, this.resources, track.source.info.width * track.source.info.height * 4);
      this.readers.set(track.source, reader);
    }
    return reader;
  }
  private presentFrame(slot: Slot, track: Track, frame: DecodedFrame) {
    this.draw(slot, frame);
    recordPresentedFrame(track.source, frame);
    track.frame = this.frameInfo(frame);
  }
  /** Presentation-only recovery cannot advance time or publish a stale source's facts. */
  recordRecoveredPresentation(slot: Slot, frame: DecodedFrame) {
    const track = this.tracks.get(slot), token = this.presentedFrames.get(slot);
    if (!track || track.failure || !token || token.commit !== frame.presentedCommit || token.sourcePtsUs !== frame.sourcePtsUs) return;
    if (recordPresentedFrame(track.source, frame)) this.emit();
  }
  private frameInfo(frame: FrameInfo): FrameInfo {
    return { ptsUs: frame.ptsUs, sourcePtsUs: frame.sourcePtsUs, durationUs: frame.durationUs };
  }
  private offerThumbnail(slot: Slot, source: MediaSource, frame: DecodedFrame, localTarget: number) {
    offerSessionThumbnail(source, frame, localTarget, this.nextSourceGen, this.resources, () => this.tracks.get(slot)?.source === source);
  }
  private async drawAt(ptsUs: number, current: () => boolean, tracks = this.tracks, commit?: () => void, selected?: Map<Slot, DecodedFrame>, kept?: Set<Slot>, signal?: AbortSignal) {
    const entries = [...tracks].filter(([, t]) => !t.failure);
    const start = performance.now();
    this.releaseReaders('position', entries.filter(([slot]) => !kept?.has(slot)).map(([, t]) => t.source));
    // Kept tracks hold their current frame (a fair-step target that does not
    // move them); re-resolving them by time could jump past an unseen frame.
    // REVIEW-03：解码等待可随新意图中止；迟到帧在 releaseLate 中 close，不提交。
    const decodeTasks = entries.map(([slot, t]) => {
      if (kept?.has(slot)) return Promise.resolve(null);
      const chosen = selected?.get(slot);
      return chosen ? Promise.resolve(chosen) : t.source.frameAt(Math.max(0,Math.min(t.source.info.durationUs-1,ptsUs-t.offsetUs)));
    });
    const results = await abortableLoad(Promise.allSettled(decodeTasks), signal, late => {
      for (const r of late) if (r.status === 'fulfilled') r.value?.close();
    });
    try {
      if (!current() || signal?.aborted) throw new DOMException('定位已取消。', 'AbortError');
      const failed = results.find(r => r.status === 'rejected');
      if (failed?.status === 'rejected') {
        if (tracks !== this.tracks || commit) throw failed.reason;
        results.forEach((r, i) => { if (r.status === 'rejected') this.failTrack(...entries[i], r.reason); });
        if (!this.playableEntries().length) throw failed.reason;
      }
      for (let i = 0; i < entries.length; i++) {
        const r = results[i];
        if (r.status !== 'fulfilled' || !r.value) continue;
        this.presentFrame(...entries[i], r.value);
        entries[i][1].syncState = undefined;
      }
      commit?.();
      this.positionUs = ptsUs;
      this.decodeMs = Math.round(performance.now() - start);
    } finally {
      for (const result of results) if (result.status === 'fulfilled') result.value?.close();
    }
  }
  async play() {
    const scoped = contextLog();
    if (this.playing) return this.getState();
    if (!this.tracks.size) throw new Error('请先载入视频。');
    if (!this.playableEntries().length) throw new Error('所有轨道均已停用，请重新载入片源。');
    if (this.busy) throw new Error('请等待当前操作完成后再播放。');
    // Keep user activation for auto-enabled audio before any await (including EOF seek).
    if (this.audioSlot) this.audioOutput.unlock();
    if (this.positionUs >= this.durationUs - 1 && !this.playableEntries().some(([, t]) => t.source.info.indexState === 'building')) {
      const seek = this.seek(0), revision = this.revision;
      await seek;
      if (revision !== this.revision) return this.getState();
    }
    if (this.playableEntries().some(([, t]) => !t.frame)) throw new Error('请先完成画面定位。');
    this.error = null; this.errorDiagnostic = undefined;
    ++this.revision;
    this.playing = true;
    this.measurements = null;
    scoped.info('session', '开始播放', { positionUs: this.positionUs });
    const revision = this.revision;
    const base = this.positionUs;
    const start = performance.now();
    this.emit();
    void this.playbackLoop(revision, base, start);
    return this.getState();
  }
  private readonly vvcGrowth = new WeakMap<MediaSource, { policy: VvcGrowthPolicy; blocked: Set<VvcTuningAxis>; pending: boolean }>();
  onDecoderPressure?: (kind: DecoderPressure) => void;
  private readonly reportedPressure = new Set<DecoderPressure>();
  // Decoders run independently. A bounded queue provides backpressure; the
  // common clock waits for both tracks instead of leaving their frames behind.
  private async playbackLoop(revision: number, base: number, start: number) {
    const scoped = contextLog();
    const active = () => this.playing && revision === this.revision;
    const entries = this.playableEntries();
    const readers = entries.map(([slot, t]) => {
      const reused = this.readers.has(t.source);
      const reader = this.frameReader(t);
      scoped.debug('session', '播放队列就绪', { slot, mediaId: t.source.info.id, reused, frameUs: t.frame!.ptsUs, buffer: reader.snapshot() });
      return reader;
    });
    readers.forEach(r => r.resume());
    const metrics = this.measurements = new PlaybackMeasurements(Object.fromEntries(entries.map(([slot, track]) => [slot, track.sourceGen])));
    const pressureWatches = this.onDecoderPressure && wasmThreadMode() === 'auto' ? entries.flatMap(([, track], i) => {
      const kind = decoderPressureKind(track.source);
      return kind && !this.reportedPressure.has(kind) ? [{ kind, track, i, monitor: new PlaybackStarvationMonitor(), inputWaitMs: track.source.inputWaitMs ?? 0 }] : [];
    }) : [];
    const tuningSource = this.tracks.size === 1 ? entries[0]?.[1].source : undefined;
    const tuneVvc = tuningSource?.tuneVvc?.bind(tuningSource);
    const monitor = tuneVvc ? new PlaybackStarvationMonitor() : null;
    let tuning = tuningSource && this.vvcGrowth.get(tuningSource);
    if (tuneVvc && tuningSource && !tuning) {
      const blocked = new Set<VvcTuningAxis>();
      tuning = { blocked, policy: new VvcGrowthPolicy(blocked), pending: false };
      this.vvcGrowth.set(tuningSource, tuning);
    }
    const growth = tuning;
    growth?.policy.restartObservation();
    let deferred: { core: VvcTuningState; window: NonNullable<ReturnType<PlaybackStarvationMonitor['sample']>>; deadline: number } | undefined;
    const grow = async (axis: VvcTuningAxis, core: VvcTuningState, window: NonNullable<ReturnType<PlaybackStarvationMonitor['sample']>>) => {
      if (!active() || this.tracks.size !== 1 || globalThis.document?.visibilityState === 'hidden') return;
      try {
        const result = await tuneVvc!(axis);
        growth?.policy.applied(axis, window, core, result);
        if (!active()) return;
        monitor?.reset();
        scoped.info('media', 'VVC 实时扩容结果', { mediaId: tuningSource?.info.id, axis, observation: window, before: core, result });
      } catch (error) {
        if (active()) scoped.warn('media', 'VVC 实时扩容失败', { mediaId: tuningSource?.info.id, axis, error: errorText(error) });
        growth?.blocked.add(axis);
      }
    };
    let lastTick = start, lastEmit = start, lastSample = start, lastProgress = start;
    let cancelTick: (() => void) | undefined;
    const stop = () => { readers.forEach(r => r.suspend()); cancelTick?.(); };
    this.stopPlayback = stop;
    const tick = () => new Promise<void>(resolve => {
      const finish = () => { cancelTick = undefined; resolve(); };
      cancelTick = schedulePresentationTick(finish);
    });
    try {
      while (active()) {
        await tick();
        if (!active()) break;
        const now = performance.now();
        const elapsed = now - lastTick; lastTick = now;
        readers.forEach((reader, i) => { if (reader.error && !entries[i][1].failure) this.failTrack(...entries[i], reader.error); });
        if (!entries.some(([, t]) => !t.failure)) throw new Error('所有轨道均已停用，请重新载入片源。');
        // A future indexed frame proves coverage, including VFR timestamp gaps.
        // Only a drained producer proves that the final frame covers the end.
        readers.forEach((reader, i) => {
          const track = entries[i][1];
          if (track.source.info.indexWaiting && reader.frames.length === 0) track.syncState = 'index-wait';
          else if (track.syncState) track.syncState = reader.ended || (reader.frames.at(-1)?.ptsUs ?? track.frame!.ptsUs) + track.offsetUs >= this.positionUs ? undefined : 'catching-up';
        });
        const waitingForIndex = (i: number) => !!entries[i][1].syncState;
        const trackCoverage = readers.map((r, i) => entries[i][1].failure || waitingForIndex(i) ? Infinity : r.ended ? this.durationUs - 1
          : (r.frames.at(-1)?.ptsUs ?? entries[i][1].frame!.ptsUs) + entries[i][1].offsetUs);
        const coverage = Math.min(...trackCoverage);
        const target = Math.max(this.positionUs, Math.min(this.durationUs - 1,
          this.positionUs + Math.round(elapsed * 1000), coverage));
        const advance = target - this.positionUs;
        metrics.waitingMs += Math.max(0, elapsed - advance / 1000);
        for (const watch of pressureWatches) {
          const { kind, track, i } = watch;
          if (this.reportedPressure.has(kind)) continue;
          const { info } = track.source;
          const localTime = target - track.offsetUs;
          const eligible = !track.failure && !track.syncState && !readers[i].ended && !readers[i].error && !info.indexWaiting
            && (!info.indexState || info.indexState === 'complete') && localTime >= 0 && localTime < info.durationUs
            && globalThis.document?.visibilityState !== 'hidden' && decoderPressureKind(track.source) === kind;
          // Attribute lost clock time only to a track that actually exhausted its frame coverage.
          const starved = trackCoverage[i] === coverage && coverage < this.positionUs + elapsed * 1000
            && (readers[i].frames.length > 0 || readers[i].producing);
          const inputWaitMs = track.source.inputWaitMs ?? 0;
          const sample = watch.monitor.sample(elapsed, advance, starved, eligible, Math.max(0, inputWaitMs - watch.inputWaitMs));
          watch.inputWaitMs = inputWaitMs;
          if (sample?.grow && sample.speed > 0 && wasmThreadMode() === 'auto') {
            this.reportedPressure.add(kind);
            this.onDecoderPressure?.(kind);
          }
        }
        if (monitor && tuneVvc && tuningSource && growth && !growth.pending) {
          const reader = readers[0];
          const eligible = !reader.ended && !reader.error && tuningSource.info.indexState === 'complete'
            && this.durationUs - target > 2_000_000 && globalThis.document?.visibilityState !== 'hidden';
          const window = monitor.sample(elapsed, advance, coverage <= this.positionUs && !reader.frames.length, eligible);
          if (!eligible) deferred = undefined;
          if (deferred && (reader.frames.length >= 2 || now >= deferred.deadline)) {
            const request = deferred; deferred = undefined;
            growth.pending = true;
            void grow('contexts', request.core, request.window).finally(() => { growth.pending = false; });
          } else if (window && !deferred) {
            growth.pending = true;
            void tuneVvc().then(async core => {
              if (!active() || !core) return;
              scoped.debug('media', 'VVC 扩容采样', { ...window, ...core });
              if (vvcInputLimited(core)) {
                monitor.reset();
                growth.policy.restartObservation();
                return;
              }
              const assessment = growth.policy.assess(window);
              if (assessment) {
                scoped.info('media', 'VVC 实时扩容效果', { mediaId: tuningSource.info.id, ...assessment, heapBytes: core.heapBytes });
                monitor.reset();
                return;
              }
              const axis = growth.policy.choose(window, core);
              if (axis === 'contexts' && reader.frames.length < 2) {
                deferred = { core, window, deadline: performance.now() + 750 };
              } else if (axis) {
                await grow(axis, core, window);
              }
            }).catch(error => {
              if (active()) scoped.debug('media', 'VVC 扩容采样失败', { mediaId: tuningSource.info.id, error: errorText(error) });
            }).finally(() => { growth.pending = false; });
          }
        }
        if (advance > 0) { lastProgress = now; metrics.firstAdvanceMs ??= now - metrics.startedMs; }
        if (now - lastProgress > 15000) {
          readers.forEach((reader, i) => {
            const [slot, track] = entries[i];
            if (!track.failure && !track.source.info.indexWaiting && !reader.ended && (reader.frames.at(-1)?.ptsUs ?? track.frame!.ptsUs) + track.offsetUs <= this.positionUs)
              this.failTrack(slot, track, new Error('解码超过 15 秒没有推进，请重新载入此轨道。'));
          });
          lastProgress = now; continue;
        }
        for (let i = 0; i < entries.length; i++) {
          const [slot, track] = entries[i];
          if (track.failure) continue;
          metrics.buffer(slot, readers[i]);
          if(target < track.offsetUs) metrics.holdBeforeStart(slot,now);
          const { frame, dropped } = readers[i].take(target-track.offsetUs);
          if (!frame) continue;
          try {
            if (frame.ptsUs !== track.frame?.ptsUs) {
              this.presentFrame(slot, track, frame);
              metrics.draw(slot, performance.now(), dropped);
            }
          } catch (error) { this.failTrack(slot, track, error); } finally { frame.close(); }
        }
        this.positionUs = target;
        if (this.audioSlot) {
          const audioTrack = this.tracks.get(this.audioSlot);
          if (audioTrack && audioTrack.source === this.audioSource && !audioTrack.failure) {
            try { this.audioOutput.tick(target, audioTrack.offsetUs, advance > 0); } catch { this.audioOutput.pause(); }
          }
        }
        metrics.wallMs = performance.now() - start;
        metrics.mediaUs = target - base;
        // Holding a finished track is intentional, not decoder lag or track skew.
        const pts = entries.map(([, t], i) => t.failure ? target : readers[i].ended && target >= t.source.info.durationUs+t.offsetUs
          ? target : Math.min(target,Math.max(0,t.frame!.ptsUs+t.offsetUs)));
        metrics.maxFrameLagUs = Math.max(metrics.maxFrameLagUs, target - Math.min(...pts));
        metrics.maxFrameSkewUs = Math.max(metrics.maxFrameSkewUs, Math.max(...pts) - Math.min(...pts));
        this.emitProgress();
        // Rich UI/state snapshots remain throttled; progress follows every presentation tick.
        if (now - lastEmit >= 100) { lastEmit = now; this.emit(); }
        if (now - lastSample >= 2000) {
          lastSample = now;
          scoped.debug('session', '播放采样', metrics.snapshot());
        }
        if (target >= this.durationUs - 1 && !this.playableEntries().some(([, t]) => t.source.info.indexState === 'building')) {
          this.playing = false;
          scoped.info('session', '播放到末尾结束', { positionUs: target });
        }
      }
    } catch (error) {
      if (active()) {
        this.captureDiagnostics('playback-error', error);
        this.playing = false;
        this.error = errorText(error); this.errorDiagnostic = mediaDiagnostic(error);
        scoped.warn('session', '播放中断', { positionUs: this.positionUs, error: this.error });
      }
    } finally {
      // Pause retains the iterator and unseen frames. A seek/replacement has
      // already detached and stopped these readers; an older loop must never
      // stop readers that a rapid resume has adopted.
      if (revision === this.revision) this.releaseReaders('playback-finished');
      scoped.info('session', '播放统计', metrics.snapshot());
      if (revision === this.revision) { this.audioOutput.pause(); this.stopPlayback = undefined; this.emit(); }
    }
  }
  addMark(input: { slot: unknown; text: unknown; severity?: unknown; origin?: unknown; region?: unknown; drawings?: unknown }) {
    if (this.busy || this.playing) throw new Error('请暂停并等待画面定位完成后再标注。');
    const slot = slotValue(input.slot);
    const track = this.tracks.get(slot);
    if (track?.syncState) throw new Error('当前轨道尚未同步，请等待追赶完成或定位后再标注。');
    if (!track?.frame || track.failure) throw new Error('当前轨道没有可标注的有效画面，请重新载入停用的片源。');
    const peers = [...this.tracks].filter(([, t]) => t.frame && !t.failure && !t.syncState)
      .map(([s, t]) => ({ slot: s, mediaId: t.source.info.id, frame: this.frameInfo(t.frame!), offsetUs: t.offsetUs }));
    const mark = this.annotations.add(input, { slot, mediaId: track.source.info.id, frame: this.frameInfo(track.frame), offsetUs: track.offsetUs },
      peers, this.positionUs);
    log.info('session', '添加标注', { id: mark.id, authorId: this.annotations.actor?.id ?? null, slot, severity: mark.severity, origin: mark.origin, frameUs: mark.frame.ptsUs, hasRegion: !!mark.region });
    this.emit();
    return structuredClone(mark);
  }
  updateMark(id: string, input: import('../shared/review/marks.ts').MarkEdit) {
    const mark = this.marks.find(m => m.id === id);
    if (!mark) throw new Error('标注不存在。');
    const editingFrame = input.text !== undefined || input.drawings !== undefined;
    if (this.busy || (editingFrame && this.playing)) throw new Error('请暂停并等待画面定位完成后再编辑标注。');
    const track = [...this.tracks.values()].find(t => t.source.info.id === mark.mediaId);
    if (editingFrame && (!track?.frame || track.failure || track.syncState || track.frame.ptsUs !== mark.frame.ptsUs)) throw new Error('请返回标注对应的画面后再编辑。');
    const updated = this.annotations.update(mark, input);
    log.info('session', '修改标注', { id, frameUs: mark.frame.ptsUs }); this.emit();
    return structuredClone(updated);
  }
  deleteMark(id: string) {
    this.annotations.remove(id);
    this.pruneCatalog();
    log.info('session', '删除标注', { id });
    this.emit();
    return this.getState();
  }
  exportWorkspace(serverUrl: string): WorkspaceFile {
    const media = [...this.catalog.values()].map(info => ({ ...info, ...(info.source ? { source: { ...info.source, url: workspaceUrl(info.source.url, serverUrl) } } : {}) }));
    return structuredClone({ schema: 'voidplayer-workspace', version: 1, generatedAt: new Date().toISOString(), serverUrl: workspaceUrl(serverUrl), positionUs: this.positionUs,
      tracks: this.order.flatMap(slot => { const t = this.tracks.get(slot); return t ? [{ slot, mediaId: t.source.info.id, offsetUs: t.offsetUs, visible: t.visible !== false }] : []; }),
      comparison: this.comparisonConditions(),
      media, marks: this.marks, viewport: new Viewport().snapshot() });
  }
  /** Active scenes swap atomically; an empty linked scene can publish slots
   * and first frames progressively. Both paths belong to this shared facade. */
  async restoreWorkspace(value: unknown, open: (info: MediaInfo, signal: AbortSignal, onProgress: MediaOpenProgress, configuration: DecodeConfiguration) => Promise<MediaSource>, options: { skipUnavailable?: boolean; progressive?: boolean; signal?: AbortSignal; onSkipped?(info: MediaInfo, error: unknown): void } = {}) {
    const document = parseWorkspace(value);
    await this.run('restoreWorkspace', { tracks: document.tracks.length, marks: document.marks.length }, (sessionCurrent, sessionSignal) => this.configuration.run(async previousConfiguration => {
      const progressive = options.progressive && options.skipUnavailable && this.tracks.size === 0;
      const controller = new AbortController();
      const cancel = () => controller.abort(new DOMException('工作区导入已取消。', 'AbortError'));
      const signals = [sessionSignal, controller.signal];
      if (options.signal) signals.push(options.signal);
      const signal = AbortSignal.any(signals);
      const current = () => sessionCurrent() && !signal.aborted;
      signal.throwIfAborted();
      const next = new Map<Slot, Track>(); let committed = false;
      const previousChannel = this.configuration.channel;
      const retained = [...this.tracks].filter(([, track]) => !track.failure);
      const selected = new Map<Slot, DecodedFrame>();
      try {
        if (document.comparison) this.configuration.apply({colorMode:document.comparison.colorMode,referenceDecode:document.comparison.referenceDecode,colorOutput:document.comparison.version===2?document.comparison.colorOutput:defaultColorOutput()});
        this.configuration.setChannel(document.viewport.channel ?? 'rgb');
        if (progressive) {
          // Publish the document without inventing tracks for unopened sources.
          this.catalog = new Map(document.media.map(info => [info.id, info]));
          this.tracks = new Map();
          this.order = [...document.tracks.map(track => track.slot), ...SLOTS.filter(slot => !document.tracks.some(track => track.slot === slot))];
          this.annotations.replace(document.marks); this.measurements = null; this.positionUs = document.positionUs;
          this.emit();
        }
        await this.onColorModeChange?.();
        for (const track of document.tracks) {
          if (!current() || signal.aborted) throw new DOMException('工作区导入已取消。', 'AbortError');
          const info = document.media.find(m => m.id === track.mediaId)!;
          let source: MediaSource | undefined;
          const status: MediaLoadStatus | undefined = progressive ? { name: info.name, slot: track.slot, stage: 'queued', state: 'loading', startedAt: Date.now(), targetPtsUs: Math.max(0, document.positionUs - track.offsetUs) } : undefined;
          const progress: MediaOpenProgress = stage => { if (status && current() && !signal.aborted) { status.stage = stage; this.emit(); } };
          const detach = status && this.incoming.register(status, signal, cancel);
          try {
            if (status) this.emit();
            progress('inspect');
            source = await this.openCandidate((signal, progress, configuration) => open(info, signal, progress, configuration), signal, progress);
            if (status) {
              const opened = source;
              opened.onInfoChange = () => { if (current() && !signal.aborted) { status.indexProgress = opened.info.indexProgress; status.indexedDurationUs = opened.info.durationUs; this.emit(); } };
            }
            progress('index');
            await abortableLoad(Promise.resolve().then(() => source!.ensureIndexed?.(Math.max(0, document.positionUs - track.offsetUs))), signal);
            const end = source.info.durationUs + track.offsetUs;
            if (!Number.isSafeInteger(end) || end <= 0) throw new Error(`片源 ${info.name} 的时长或偏移已不适用。`);
            updateMediaInfo(source, { id: info.id }, 'identity');
            progress('first-frame');
            const frame = await abortableLoad(source.frameAt(Math.max(0, Math.min(source.info.durationUs - 1, document.positionUs - track.offsetUs))), signal, late => late.close());
            selected.set(track.slot, frame);
            next.set(track.slot, { source, frame: null, offsetUs: track.offsetUs, visible: track.visible, sourceGen: ++this.nextSourceGen });
            if (progressive) {
              if (!current() || signal.aborted) throw new DOMException('工作区导入已取消。', 'AbortError');
              this.draw(track.slot, frame);
              signal.throwIfAborted();
              recordPresentedFrame(source, frame);
              this.tracks.get(track.slot)?.source.dispose();
              const restoredTrack = next.get(track.slot)!; restoredTrack.frame = this.frameInfo(frame);
              this.tracks.set(track.slot, restoredTrack);
              this.catalog.set(info.id, source.info);
              const opened = source; opened.onInfoChange = () => { if (this.tracks.get(track.slot)?.source === opened) this.emit(); };
              status!.state = 'complete'; status!.finishedAt = Date.now(); this.emit();
            }
          } catch (error) {
            // A progressive peer already committed to the session is never a failed candidate.
            if (source && this.tracks.get(track.slot)?.source === source) throw error;
            next.delete(track.slot);
            source?.dispose();
            if (!options.skipUnavailable || signal.aborted || !current()) throw error;
            selected.get(track.slot)?.close();
            selected.delete(track.slot);
            log.warn('session', '工作区片源恢复失败，已跳过', { slot: track.slot, name: info.name,
              sourceKind: info.source ? 'library' : 'local', sourceId: info.source?.id, reason: (error as { kind?: string })?.kind,
              httpStatus: (error as { status?: number })?.status, error: errorText(error) });
            options.onSkipped?.(structuredClone(info), error);
            if (progressive) {
              status!.state = 'error'; status!.error = errorText(error); status!.finishedAt = Date.now(); this.emit();
            }
          } finally { detach?.(); }
        }
        const duration = Math.max(0, ...[...next.values()].map(t => t.source.info.durationUs + t.offsetUs));
        await this.drawAt(Math.min(document.positionUs, Math.max(0, duration - 1)), current, next, () => {
          this.releaseReaders('restore');
          for (const track of this.tracks.values()) if (!track.failure && ![...next.values()].some(candidate => candidate.source === track.source)) track.source.dispose();
          this.tracks = next; this.order = [...next.keys(), ...SLOTS.filter(slot => !next.has(slot))];
          this.catalog = new Map(document.media.map(info => [info.id, info]));
          for (const track of next.values()) {
            this.catalog.set(track.source.info.id, track.source.info);
            track.source.onInfoChange = () => { if ([...this.tracks.values()].some(t => t.source === track.source)) this.emit(); };
          }
          this.annotations.replace(document.marks); this.measurements = null; this.pruneCatalog(); committed = true;
          this.incoming.status = null;
          // URI restoration commits the same verified first frame as an open.
          // Offer before drawAt releases it; no extra decode or seek for covers.
          for (const [slot, track] of next) {
            const frame = selected.get(slot);
            if (frame) this.offerThumbnail(slot, track.source, frame, Math.max(0, document.positionUs - track.offsetUs));
          }
        }, selected, undefined, signal);
      } catch (error) {
        if (progressive) throw error; // Successfully presented peers remain usable after cancellation.
        this.configuration.apply(previousConfiguration);this.configuration.setChannel(previousChannel);
        const rollbackErrors = await this.rollbackPresentation(retained, current, signal, error, '工作区');
        if (rollbackErrors.length && !(error instanceof Error && error.name === 'AbortError'))
          throw new AggregateError([error, ...rollbackErrors], `${errorText(error)}；${rollbackErrors.map(errorText).join('；')}`);
        throw error;
      } finally {
        for (const frame of selected.values()) frame.close();
        if (!committed) for (const [slot, track] of next) if (!progressive || this.tracks.get(slot)?.source !== track.source) track.source.dispose();
      }
    }));
    return this.getState();
  }
  private comparisonConditions(): ComparisonConditions {
    return currentComparisonConditions(this.configuration.snapshot());
  }
  exportReview() {
    return structuredClone({ schema: 'voidplayer-web-review', version: 1, generatedAt: new Date().toISOString(),
      mediaIdentity: 'session-uuid-and-file-metadata-not-content-hash',
      frameEvidence: 'decoded-and-drawn-to-canvas', color: currentColorEvidence(this.configuration.snapshot()),
      comparison: this.comparisonConditions(), comparisonScope: 'export-time', markComparisonConditions: 'not-recorded',
      alignment: [...this.tracks].map(([slot,t])=>({slot,mediaId:t.source.info.id,offsetUs:t.offsetUs})),
      timeMapping:'sessionUs = normalizedMediaUs + offsetUs; source PTS retained separately',
      media: [...this.catalog.values()], marks: this.marks });
  }
  async dispose() {
    this.cancelLoad(); this.pause();this.bitstream.dispose();this.frameListeners.clear();this.presentedFrames.clear();
    this.releaseReaders('dispose');
    // pagehide cannot await the session queue. Terminate owned workers and
    // audio synchronously, while the departing document can still run cleanup.
    for (const t of this.tracks.values()) if (!t.failure) t.source.dispose();
    this.inspectTrackMetadata(null);
    this.audioSlot = null; this.audioSource = undefined; this.audioOutput.dispose();
    this.tracks.clear();
    this.annotations.dispose();
    this.listeners.clear();
    this.progressListeners.clear();
    await this.queue.catch(() => {});
  }
}
