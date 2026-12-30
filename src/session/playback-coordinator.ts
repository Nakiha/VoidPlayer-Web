import type { FrameInfo } from '../../shared/media/types.ts';
import type { Slot } from '../../shared/review/model.ts';
import type { DecodedFrame, MediaSource, VvcTuningAxis, VvcTuningState } from '../media/contract.ts';
import { contextLog, log } from '../logging/log.ts';
import { schedulePresentationTick } from '../presentation/presentation-tick.ts';
import { wasmThreadMode } from '../media/policy/wasm-threads.ts';
import { nativeReadbackReserve } from '../media/policy/frame-resources.ts';
import type { SessionResources } from './resources.ts';
import { decoderPressureKind, type DecoderPressure, FrameQueue, PlaybackMeasurements, PlaybackStarvationMonitor,
  VvcGrowthPolicy, vvcInputLimited } from './playback.ts';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export type Track = {
  visible?: boolean;
  source: MediaSource;
  frame: FrameInfo | null;
  offsetUs: number;
  failure?: { message: string; positionUs: number; reason?: string };
  syncState?: 'index-wait' | 'catching-up';
  /** source 实例 generation：每次打开/重建（含色彩模式切换）递增，
   * 与稳定 mediaId 分离——mediaId 供标注/工作区引用，generation 隔离旧实例的异步结果。 */
  sourceGen: number;
};

interface PlaybackRun {
  entries: [Slot, Track][];
  durationUs(): number;
  trackCount(): number;
  active(): boolean;
  failTrack(slot: Slot, track: Track, failure: unknown): void;
  presentFrame(slot: Slot, track: Track, frame: DecodedFrame): void;
  advance(target: number, advancing: boolean): void;
  progress(): void;
  emit(): void;
  onDecoderPressure?: (kind: DecoderPressure) => void;
}

/** Owns per-source readers, the common playback clock, pressure observations
 * and decoder tuning. A paused session keeps unseen frames for stepping. */
export class PlaybackCoordinator {
  private readonly resources: SessionResources;
  private stopPlayback: (() => void) | undefined;
  // Playback state belongs to a source, not to its position in a track array.
  private readonly readers = new Map<MediaSource, FrameQueue>();
  release(reason: string, sources: Iterable<MediaSource> = this.readers.keys()) {
    for (const source of sources) {
      const reader = this.readers.get(source);
      if (!reader) continue;
      reader.stop(); this.readers.delete(source);
      log.debug('session', '释放播放队列', { mediaId: source.info.id, reason });
    }
  }
  private measurements: PlaybackMeasurements | null = null;
  private readonly vvcGrowth = new WeakMap<MediaSource, { policy: VvcGrowthPolicy; blocked: Set<VvcTuningAxis>; pending: boolean }>();
  private readonly reportedPressure = new Set<DecoderPressure>();

  constructor(resources: SessionResources) { this.resources = resources; }

  snapshot() { return this.measurements?.snapshot() ?? null; }
  resetMeasurements() { this.measurements = null; }
  queueSnapshot(source: MediaSource) { return this.readers.get(source)?.snapshot() ?? null; }
  pause() {
    this.stopPlayback?.();
    this.stopPlayback = undefined;
  }
  reader(track: Track) {
    let reader = this.readers.get(track.source);
    if (!reader) {
      const pts = track.frame!.ptsUs;
      let frames: AsyncGenerator<DecodedFrame>;
      try { frames = track.source.framesFollowing?.(pts) ?? track.source.framesFrom(pts); }
      catch (error) {
        // Route a synchronous adapter error through the same per-track
        // diagnostics and release path as a rejected first next().
        frames = (async function* () { throw error; })();
      }
      const { decoder, output, width, height } = track.source.info;
      const reserve = decoder === 'webcodecs' ? nativeReadbackReserve(output, track.frame!.durationUs) : 0;
      const limit = reserve ? { capacity: 4, readbackReserve: reserve } : 4;
      reader = new FrameQueue(frames, limit, undefined, this.resources, width * height * 4);
      this.readers.set(track.source, reader);
    }
    return reader;
  }

  async run(base: number, start: number, host: PlaybackRun) {
    const scoped = contextLog();
    const { active, entries } = host;
    let positionUs = base;
    const readers = entries.map(([slot, t]) => {
      const reused = this.readers.has(t.source);
      const reader = this.reader(t);
      scoped.debug('session', '播放队列就绪', { slot, mediaId: t.source.info.id, reused, frameUs: t.frame!.ptsUs, buffer: reader.snapshot() });
      return reader;
    });
    readers.forEach(r => r.resume());
    const trackCoverage = new Array<number>(entries.length);
    const metrics = this.measurements = new PlaybackMeasurements(Object.fromEntries(entries.map(([slot, track]) => [slot, track.sourceGen])));
    const pressureWatches = host.onDecoderPressure && wasmThreadMode() === 'auto' ? entries.flatMap(([, track], i) => {
      const kind = decoderPressureKind(track.source);
      return kind && !this.reportedPressure.has(kind) ? [{ kind, track, i, monitor: new PlaybackStarvationMonitor(), inputWaitMs: track.source.inputWaitMs ?? 0 }] : [];
    }) : [];
    const tuningSource = host.trackCount() === 1 ? entries[0]?.[1].source : undefined;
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
      if (!active() || host.trackCount() !== 1 || globalThis.document?.visibilityState === 'hidden') return;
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
        readers.forEach((reader, i) => { if (reader.error && !entries[i][1].failure) host.failTrack(...entries[i], reader.error); });
        if (!entries.some(([, t]) => !t.failure)) throw new Error('所有轨道均已停用，请重新载入片源。');
        // A future indexed frame proves coverage, including VFR timestamp gaps.
        // Only a drained producer proves that the final frame covers the end.
        const durationUs = host.durationUs();
        let coverage = Infinity;
        for (let i = 0; i < readers.length; i++) {
          const track = entries[i][1], reader = readers[i];
          const tail = (reader.frames.at(-1)?.ptsUs ?? track.frame!.ptsUs) + track.offsetUs;
          if (track.source.info.indexWaiting && reader.frames.length === 0) track.syncState = 'index-wait';
          else if (track.syncState) track.syncState = reader.ended || tail >= positionUs ? undefined : 'catching-up';
          trackCoverage[i] = track.failure || track.syncState ? Infinity : reader.ended ? durationUs - 1 : tail;
          coverage = Math.min(coverage, trackCoverage[i]);
        }
        const target = Math.max(positionUs, Math.min(durationUs - 1,
          positionUs + Math.round(elapsed * 1000), coverage));
        const advance = target - positionUs;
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
          const starved = trackCoverage[i] === coverage && coverage < positionUs + elapsed * 1000
            && (readers[i].frames.length > 0 || readers[i].producing);
          const inputWaitMs = track.source.inputWaitMs ?? 0;
          const sample = watch.monitor.sample(elapsed, advance, starved, eligible, Math.max(0, inputWaitMs - watch.inputWaitMs));
          watch.inputWaitMs = inputWaitMs;
          if (sample?.grow && sample.speed > 0 && wasmThreadMode() === 'auto') {
            this.reportedPressure.add(kind);
            host.onDecoderPressure?.(kind);
          }
        }
        if (monitor && tuneVvc && tuningSource && growth && !growth.pending) {
          const reader = readers[0];
          const eligible = !reader.ended && !reader.error && tuningSource.info.indexState === 'complete'
            && durationUs - target > 2_000_000 && globalThis.document?.visibilityState !== 'hidden';
          const window = monitor.sample(elapsed, advance, coverage <= positionUs && !reader.frames.length, eligible);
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
            if (!track.failure && !track.source.info.indexWaiting && !reader.ended && (reader.frames.at(-1)?.ptsUs ?? track.frame!.ptsUs) + track.offsetUs <= positionUs)
              host.failTrack(slot, track, new Error('解码超过 15 秒没有推进，请重新载入此轨道。'));
          });
          lastProgress = now; continue;
        }
        for (let i = 0; i < entries.length && active(); i++) {
          const [slot, track] = entries[i];
          if (track.failure) continue;
          metrics.buffer(slot, readers[i]);
          if(target < track.offsetUs) metrics.holdBeforeStart(slot,now);
          const { frame, dropped } = readers[i].take(target-track.offsetUs);
          if (!frame) continue;
          try {
            if (frame.ptsUs !== track.frame?.ptsUs) {
              const started = performance.now();
              host.presentFrame(slot, track, frame);
              const presented = performance.now();
              metrics.draw(slot, presented, dropped, presented - started, frame);
            }
          } catch (error) { host.failTrack(slot, track, error); } finally { frame.close(); }
        }
        if (!active()) break;
        positionUs = target;
        host.advance(target, advance > 0);
        metrics.wallMs = performance.now() - start;
        metrics.mediaUs = target - base;
        // Holding a finished track is intentional, not decoder lag or track skew.
        let earliest = target, latest = 0;
        for (let i = 0; i < entries.length; i++) {
          const track = entries[i][1];
          const pts = track.failure || readers[i].ended && target >= track.source.info.durationUs + track.offsetUs
            ? target : Math.min(target, Math.max(0, track.frame!.ptsUs + track.offsetUs));
          earliest = Math.min(earliest, pts);
          latest = Math.max(latest, pts);
        }
        metrics.maxFrameLagUs = Math.max(metrics.maxFrameLagUs, target - earliest);
        metrics.maxFrameSkewUs = Math.max(metrics.maxFrameSkewUs, latest - earliest);
        host.progress();
        // Rich UI/state snapshots remain throttled; progress follows every presentation tick.
        if (now - lastEmit >= 100) { lastEmit = now; host.emit(); }
        if (now - lastSample >= 2000) {
          lastSample = now;
          scoped.debug('session', '播放采样', metrics.snapshot());
        }
        if (target >= durationUs - 1 && !entries.some(([, t]) => !t.failure && t.source.info.indexState === 'building')) {
          scoped.info('session', '播放到末尾结束', { positionUs: target });
          break;
        }
      }
    } finally {
      if (this.stopPlayback === stop) this.stopPlayback = undefined;
      scoped.info('session', '播放统计', metrics.snapshot());
    }
  }
}
