import { requireElement as $ } from './require-element.ts';
import { cssDurationMs } from './css-time.ts';
import { analysisRetryButton } from './analysis/retry.ts';
import { SLOTS } from '../../shared/review/model.ts';
import type { Slot } from '../../shared/review/model.ts';
import type { ReadonlyAnalysisResult, PresentedFrameToken } from '../../shared/analysis/bitstream/contract.ts';
import { pictureId } from '../../shared/analysis/bitstream/contract.ts';
import type { ReviewSession } from '../session.ts';
import { t, msg, getLocaleRevision } from '../i18n.ts';
import { AnalysisFailure, failureInfo, canRetryAnalysis } from '../../shared/analysis/bitstream/failure.ts';
import { bitstreamReasonText } from './bitstream-reasons.ts';
import { installNumericChoice } from './numeric-choice.ts';
import { analysisTrackBadge } from './analysis/card.ts';
import { icon } from './icons.ts';
import { progressRingMarkup } from './progress-ring.ts';
import { installFilterGestures } from './analysis/filter-gestures.ts';
import { installFloatingPanelAvoidance } from './floating-panels.ts';
import { depthLabel, installFrameInspector, predictionLabel } from './analysis/picture-overlay/frame-inspector.ts';
import { installBlockHoverCard, type BlockHoverTrack } from './analysis/picture-overlay/hover-card.ts';
import { readInterFrame, type InterFrame } from './analysis/picture-overlay/inter-prediction.ts';
import { activePredictionRect, type PredictionOverlayOptions } from './analysis/picture-overlay/prediction-canvas.ts';
import {
  describeInterRecord,
  describeIntraRecord,
  interCategoryColor,
  intraCategoryColor,
  readIntraFrame,
  type IntraFrame,
  type PredictionPlane,
} from './analysis/picture-overlay/prediction-model.ts';
import { analyzeBlockQuality, blockQualityAt } from '../../shared/analysis/bitstream/quality.ts';
import { bitBandColors, blockColor, qpGradient, qualityGradient } from './analysis/picture-overlay/block-display.ts';
import type { BlockFilter, Dimension, FillMode } from './analysis/picture-overlay/block-display.ts';
import './bitstream-controls.css';

type State = ReturnType<ReviewSession['getState']>;
const modes = ['sizes', 'modes', 'qp', 'depth', 'bits', 'quality'] as const;
const modeIcons = { sizes: 'analysisOverlay', modes: 'shareNetwork', qp: 'gauge', depth: 'stack', bits: 'storage', quality: 'diagnostics' } as const;
type InterRequest = { key: string; controller: AbortController; pending: Promise<InterFrame>; frame?: InterFrame; failed?: boolean };
type IntraRequest = { key: string; controller: AbortController; pending: Promise<IntraFrame>; frame?: IntraFrame; failed?: boolean; reason?: string };
type Entry = {
  sourceId: string;
  overlay?: import('./analysis/picture-overlay/controller.ts').ReturnOverlay;
  loading?: Promise<void>;
  request?: AbortController;
  intra?: IntraRequest;
  inter?: InterRequest;
  enabled: boolean;
  requestedKey?: string;
  result?: ReadonlyAnalysisResult;
  resultKey?: string;
  capabilities?: ReadonlyAnalysisResult['capabilities'];
  blockDepth?: ReadonlyAnalysisResult['blockDepth'];
  message?: string;
};
const tokenKey = (token: PresentedFrameToken | null) => token?.picture ? JSON.stringify([token.generation, token.picture]) : null;
const inspectionKey = (token: PresentedFrameToken | null) => tokenKey(token) ?? (token ? `${token.generation}:${token.commit}` : null);
function interKey(frame: Pick<ReadonlyAnalysisResult, 'buildId' | 'picture' | 'sourcePtsUs'>) {
  return JSON.stringify([frame.buildId, pictureId(frame.picture), frame.sourcePtsUs]);
}
/** Shared automatic analysis, with viewport-only overlay controls. */
export function installBitstreamControls(session: ReviewSession, canvases: Record<Slot, HTMLCanvasElement>, hooks: {
  selected(): Slot;
}) {
  const host = document.getElementById('bitstream-inspector')!;
  const panel = $('analysis-overlay-panel'), trigger = $('toggle-analysis-overlay');
  let open = false, initialized = false, mode: Dimension = 'sizes', sizeFill = false, boundaries = true, labels = false, opacity = 75;
  let predPlane: PredictionPlane = 'Y', predIntraDir = false, predMvL0 = false, predMvL1 = false, predInterTools = false;
  let filter: BlockFilter | null = null;
  let pendingDegradedFilter: { slot: Slot } | null = null;
  let hoverPointer: {slot: Slot; x: number; y: number} | null = null, hoverFrame = 0;
  const stages = new Map(SLOTS.map(slot => [slot, canvases[slot].closest<HTMLElement>('.frame-stage')!]));
  const drawingLayers = new Map(SLOTS.map(slot => [slot, stages.get(slot)!.querySelector('.drawing-layer')!]));
  const viewport = panel.closest<HTMLElement>('.viewport-surface')!;
  const fill = (): FillMode => mode === 'sizes' && !sizeFill ? 'none' : mode;
  host.innerHTML = `
    <div class="viewport-tool-head">
      <button id="bitstream-grip" class="icon-button viewport-tool-grip" data-floating-grip type="button">${icon('grip')}</button>
      <div id="bitstream-tracks" class="viewport-tool-tracks" role="group"></div>
      <button id="bitstream-close" class="icon-button viewport-tool-close" type="button">${icon('close')}</button>
    </div>
    <div id="bitstream-retries"></div>
    <div id="bitstream-mode" role="group">${modes.map(value =>
      `<button type="button" data-mode="${value}" aria-pressed="false">${icon(modeIcons[value])}<span></span></button>`).join('')}</div>
    <div class="bitstream-fold-section">
      <button id="bitstream-show-display" type="button" class="bitstream-fold" aria-controls="bitstream-display-region" aria-expanded="true">
        <span></span>${icon('down')}</button>
      <div id="bitstream-display-region" class="bitstream-fold-region"><div class="bitstream-fold-clip"><div id="bitstream-display">
      <div id="bitstream-prediction-key" class="bitstream-legend" hidden></div>
      <div id="bitstream-prediction-controls" class="bitstream-pred-controls" hidden>
        <div class="bitstream-pred-row">
          <span id="bitstream-pred-plane-label"></span>
          <div id="bitstream-pred-plane" class="bitstream-pred-segment" role="group">
            <button id="bitstream-pred-plane-y" type="button" data-plane="Y" aria-pressed="true"></button>
            <button id="bitstream-pred-plane-c" type="button" data-plane="CbCr" aria-pressed="false"></button>
          </div>
        </div>
        <div id="bitstream-pred-layers" class="bitstream-pred-layers" role="group">
          <button id="bitstream-pred-intra" type="button" aria-pressed="false"><span></span></button>
          <button id="bitstream-pred-inter" type="button" aria-pressed="false"><span></span></button>
          <button id="bitstream-pred-l0" type="button" aria-pressed="false"><i class="bitstream-mv-dot is-l0" aria-hidden="true"></i><span></span></button>
          <button id="bitstream-pred-l1" type="button" aria-pressed="false"><i class="bitstream-mv-dot is-l1" aria-hidden="true"></i><span></span></button>
        </div>
        <div id="bitstream-pred-legend" class="bitstream-pred-legend" hidden></div>
        <div id="bitstream-pred-status" class="bitstream-pred-status" hidden></div>
      </div>
      <div id="bitstream-qp-key" class="bitstream-legend" hidden><span></span><i></i><span></span></div>
      <div id="bitstream-bits-key" class="bitstream-legend" hidden><span></span><i></i><span></span></div>
      <div id="bitstream-quality-key" class="bitstream-legend" hidden><span></span><i></i><span></span></div>
      <div class="bitstream-layer-buttons">
        <button id="bitstream-size-fill" type="button" aria-pressed="false">${icon('grid')}<span></span></button>
        <button id="bitstream-boundaries" type="button" aria-pressed="true">${icon('analysisOverlay')}<span></span></button>
        <button id="bitstream-labels" type="button" aria-pressed="false">${icon('text')}<span></span></button>
      </div>
      <div class="bitstream-field"><span id="bitstream-opacity-label"></span>
        <button id="bitstream-opacity" class="choice-trigger" type="button"></button></div>
      </div></div></div>
    </div>
    <div class="bitstream-fold-section">
      <button id="bitstream-inspect-frame" type="button" class="bitstream-fold" aria-controls="bitstream-frame-region" aria-expanded="false">
        <span></span>${icon('down')}</button>
      <div id="bitstream-frame-region" class="bitstream-fold-region" inert><div class="bitstream-fold-clip"><div id="bitstream-frame-inspector"></div></div></div>
    </div>`;
  const entries = new Map<Slot, Entry>();
  let lastState = session.getViewState();
  const life = new AbortController();
  const hoverCard = installBlockHoverCard(viewport, life.signal);
  const opacityChoice = installNumericChoice('bitstream-opacity', { glyph: 'opacity', presets: [0, 10, 25, 50, 75, 100], suffix: '%', min: 0, max: 100,
    editLabel: () => t(msg('bitstream.editOpacity', '编辑不透明度')),
    choose(value) {
      opacity = value;
      for (const entry of entries.values()) entry.overlay?.setOpacity(opacity / 100);
      render();
    },
  });
  const inspector = installFrameInspector($('bitstream-frame-inspector'), () => render(), value => {
    filter = value; updateDisplay();
  }, (slot, frame) => requestInter(slot, frame, true)?.pending, life.signal, (slot, frame) => {
    const req = entries.get(slot)?.intra;
    return req?.frame && req.key === interKey(frame) ? req.frame : undefined;
  });
  const modeButtons = [...$('bitstream-mode').querySelectorAll<HTMLButtonElement>('button')];
  const sizeStyle = $<HTMLButtonElement>('bitstream-size-fill');
  const displayToggle = $('bitstream-show-display'), frameToggle = $('bitstream-inspect-frame');
  const displayRegion = $('bitstream-display-region'), frameRegion = $('bitstream-frame-region');
  const sections = new Map(modes.map(key => [key, { display: true, frame: false }]));
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let modeResize: Animation | undefined;
  function showSections() {
    const { display, frame } = sections.get(mode)!;
    displayToggle.setAttribute('aria-expanded', String(display));
    frameToggle.setAttribute('aria-expanded', String(frame));
    displayRegion.inert = !display;
    frameRegion.inert = !frame;
    inspector.setVisible(open && frame);
    sizeStyle.hidden = mode !== 'sizes';
    $('bitstream-prediction-key').hidden = mode !== 'modes';
    $('bitstream-prediction-controls').hidden = mode !== 'modes';
    $('bitstream-qp-key').hidden = mode !== 'qp';
    $('bitstream-bits-key').hidden = mode !== 'bits';
    $('bitstream-quality-key').hidden = mode !== 'quality';
    frameToggle.querySelector('span')!.textContent = t(msg('bitstream.frameDistribution', '当前帧 · {metric}分布'), {
      metric: mode === 'sizes' ? t(msg('bitstream.blockSize', '块尺寸')) : mode === 'qp' ? 'QP' : modeTitle(mode),
    });
  }
  function selectMode(next: Dimension) {
    if (mode === next) return;
    opacityChoice.close();
    mode = next;
    if (next !== 'quality') pendingDegradedFilter = null;
    inspector.setDimension(next);
    showSections(); updateDisplay();
  }
  function stopModeResize() {
    modeResize?.cancel();
    modeResize = undefined;
    host.removeAttribute('data-mode-resize');
  }
  for (const button of modeButtons) button.onclick = () => {
    const next = button.dataset.mode as Dimension;
    if (mode === next) return;
    const animate = open && !reducedMotion.matches;
    const before = animate ? host.getBoundingClientRect().height : 0;
    stopModeResize();
    // Measure the destination with the new mode's folds already in their final state.
    host.toggleAttribute('data-mode-resize', animate);
    selectMode(next);
    render();
    if (!animate) return;
    const after = host.getBoundingClientRect().height;
    if (Math.abs(before - after) < 1) { stopModeResize(); return; }
    const style = getComputedStyle(host);
    const duration = cssDurationMs(style.getPropertyValue('--panel-motion-duration'));
    const easing = style.getPropertyValue('--panel-motion-easing').trim();
    const animation = host.animate({ height: [`${before}px`, `${after}px`] }, { duration, easing, fill: 'both' });
    modeResize = animation;
    animation.addEventListener('finish', () => { if (modeResize === animation) stopModeResize(); }, { once:true });
  };
  displayToggle.onclick = () => {
    stopModeResize();
    opacityChoice.close();
    const current = sections.get(mode)!; current.display = !current.display;
    showSections(); render();
  };
  frameToggle.onclick = () => {
    stopModeResize();
    const current = sections.get(mode)!; current.frame = !current.frame;
    showSections(); render();
  };
  sizeStyle.onclick = () => { sizeFill = !sizeFill; updateDisplay(); render(); };
  const retryButtons = new Map<Slot, ReturnType<typeof analysisRetryButton>>();
  installFilterGestures($('bitstream-tracks'), life.signal, (button, solo) => {
    const slot = button.dataset.slot as Slot;
    const tracks = lastState.tracks.filter(track => !track.failure);
    if (!tracks.some(track => track.slot === slot)) return;
    if (solo) {
      const restoreAll = tracks.every(track => !!entryFor(track.slot)?.enabled === (track.slot === slot));
      for (const track of tracks) setVisibility(track.slot, restoreAll || track.slot === slot);
    } else setVisibility(slot, !entryFor(slot)?.enabled);
  }, '.bitstream-track-control');
  const floating = installFloatingPanelAvoidance(panel, host, $('annotation-toolbar'), life.signal);
  function setOpen(value: boolean) {
    const wasOpen = open;
    open = value && lastState.tracks.some(track=>!track.failure);
    panel.hidden = !open; trigger.setAttribute('aria-expanded', String(open));
    if (!open) { stopModeResize(); opacityChoice.close(); inspector.clearFilter(); }
    showSections();
    if (open && !initialized) { initialized = true; setVisibility(hooks.selected(), true); }
    render();
    if (open && !wasOpen) floating.place();
    else floating.update();
  }
  trigger.onclick = () => setOpen(!open);
  $('bitstream-close').onclick = () => { setOpen(false); trigger.focus(); };
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || (event.target as Element).closest('[popover]')) return;
    event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.focus();
  }, {signal:life.signal});
  function automatic(slot: Slot, entry: Entry) {
    if (!entry.enabled || lastState.busy || lastState.playing || cached(slot)) return;
    const state = session.getBitstreamAnalysisState(slot);
    if ((state.state === 'pending' && state.stream?.product !== 'summary') || state.state === 'paused' || state.state === 'unsupported' || entry.request) return;
    // The picture provider plans bounded preroll from a verified closed anchor.
    // Opening an overlay must never turn a paused-frame inspection into a full scan.
    const key = inspectionKey(session.getPresentedFrame(slot));
    if (key && key !== entry.requestedKey) {
      entry.requestedKey = key;
      queueMicrotask(() => {
        if (!entry.enabled || entries.get(slot) !== entry) return;
        if (lastState.busy || lastState.playing || inspectionKey(session.getPresentedFrame(slot)) !== key ||
            (session.getBitstreamAnalysisState(slot).state === 'pending' && session.getBitstreamAnalysisState(slot).stream?.product !== 'summary')) {
          if (entry.requestedKey === key) entry.requestedKey = undefined;
          return;
        }
        void run(slot);
      });
    }
  }

  function entryFor(slot: Slot): Entry | undefined {
    const track = lastState.tracks.find(track => track.slot === slot);
    if (!track) return undefined;
    let entry = entries.get(slot);
    if (!entry || entry.sourceId !== `${track.id}:${track.sourceGen}`) {
      destroy(slot);
      entry = { sourceId: `${track.id}:${track.sourceGen}`, enabled: false };
      entries.set(slot, entry);
    }
    return entry;
  }
  function destroy(slot: Slot) {
    const entry = entries.get(slot);
    if (hoverPointer?.slot === slot) clearHover();
    if (entry) { stopIntra(entry); stopInter(entry); }
    entry?.request?.abort(); entry?.overlay?.dispose(); entries.delete(slot);
  }
  function cached(slot: Slot) {
    const token = session.getPresentedFrame(slot);
    return session.cachedBitstreamAnalysis(slot, token ?? undefined);
  }
  function stopIntra(entry: Entry) {
    const request = entry.intra;
    entry.intra = undefined;
    request?.controller.abort();
  }
  function stopInter(entry: Entry) {
    const request = entry.inter;
    entry.inter = undefined;
    request?.controller.abort();
  }
  function wantsIntraLayer() { return mode === 'modes' && (predIntraDir || predPlane === 'CbCr'); }
  function wantsInterLayer() { return mode === 'modes' && (predInterTools || predMvL0 || predMvL1); }
  function predictionOptionsFor(entry: Entry, frame?: ReadonlyAnalysisResult | null): PredictionOverlayOptions | null {
    if (mode !== 'modes') return null;
    const key = frame ? interKey(frame) : null;
    const intraFrame = key && entry.intra?.key === key ? entry.intra.frame ?? null : null;
    const interFrame = key && entry.inter?.key === key ? entry.inter.frame ?? null : null;
    return {
      plane: predPlane,
      intraDirections: predIntraDir,
      mvL0: predMvL0,
      mvL1: predMvL1,
      interTools: predInterTools,
      intraFrame,
      interFrame,
    };
  }
  function requestIntra(slot: Slot, frame: ReadonlyAnalysisResult, retry = false): IntraRequest | undefined {
    const entry = entries.get(slot);
    if (!entry?.enabled || lastState.busy || lastState.playing) return;
    const key = interKey(frame);
    if (entry.intra?.key === key && (!retry || !entry.intra.failed)) return entry.intra;
    const analysis = session.getBitstreamAnalysisState(slot);
    const current = cached(slot);
    if (entry.request || analysis.state === 'pending' || analysis.state === 'paused' || !current || interKey(current) !== key) return;
    const controller = new AbortController();
    const pending = session.requestBitstreamAnalysis(slot, controller.signal, 'prediction-intra').then(result => {
      controller.signal.throwIfAborted();
      const shown = cached(slot);
      if (interKey(result) !== key || result.width !== frame.width || result.height !== frame.height || !shown || interKey(shown) !== key)
        throw new AnalysisFailure('source-changed', 'Intra prediction picture changed');
      if (result.confidence !== 'exact') throw new AnalysisFailure('unsupported-picture-layout', 'Exact intra prediction is unavailable');
      return request.frame = readIntraFrame(result);
    }).catch(error => {
      request.failed = true;
      if (!controller.signal.aborted) request.reason = bitstreamReasonText(failureInfo(error).code);
      throw error;
    }).finally(() => {
      updateDisplay();
      render();
      scheduleHover();
    });
    const request: IntraRequest = { key, controller, pending };
    entry.intra = request;
    void pending.catch(() => {});
    return request;
  }
  function requestInter(slot: Slot, frame: ReadonlyAnalysisResult, retry = false): InterRequest | undefined {
    const entry = entries.get(slot);
    if (!entry?.enabled || lastState.busy || lastState.playing || frame.codec === 'h264') return;
    const key = interKey(frame);
    if (entry.inter?.key === key && (!retry || !entry.inter.failed)) return entry.inter;
    const analysis = session.getBitstreamAnalysisState(slot);
    // A hover must never interrupt a chart scan or an explicit analysis job.
    const current = cached(slot);
    if (entry.request || analysis.state === 'pending' || analysis.state === 'paused' || !current || interKey(current) !== key) return;
    const controller = new AbortController();
    const pending = session.requestBitstreamAnalysis(slot, controller.signal, 'prediction-inter').then(result => {
      controller.signal.throwIfAborted();
      const shown = cached(slot);
      if (interKey(result) !== key || result.width !== frame.width || result.height !== frame.height || !shown || interKey(shown) !== key)
        throw new AnalysisFailure('source-changed', 'Inter prediction picture changed');
      if (result.confidence !== 'exact') throw new AnalysisFailure('unsupported-picture-layout', 'Exact inter prediction is unavailable');
      return request.frame = readInterFrame(result);
    }).catch(error => {
      request.failed = true;
      throw error;
    }).finally(() => {
      updateDisplay();
      render();
      scheduleHover();
    });
    const request: InterRequest = { key, controller, pending };
    entry.inter = request;
    void pending.catch(() => {});
    return request;
  }
  function ensurePredictions(slot: Slot, entry: Entry, frame: ReadonlyAnalysisResult | null) {
    if (!entry.enabled || lastState.busy || lastState.playing || !frame || frame.confidence !== 'exact') return;
    const key = interKey(frame);
    // Serialize per-slot prediction requests so prediction-intra and prediction-inter
    // never cancel each other inside ReviewSession.runBitstreamTask.
    if (wantsIntraLayer() && (!entry.intra || entry.intra.key !== key)) {
      requestIntra(slot, frame);
      return;
    }
    if (entry.intra?.key === key && !entry.intra.frame && !entry.intra.failed) return;
    const wantsHevcMv = (predMvL0 || predMvL1) && frame.codec === 'hevc';
    const wantsTools = predInterTools && frame.codec !== 'h264';
    if (mode === 'modes' && (wantsHevcMv || wantsTools) && (!entry.inter || entry.inter.key !== key)) {
      requestInter(slot, frame);
    }
  }
  async function ensureOverlay(slot: Slot, entry: Entry) {
    if (entry.overlay) return;
    if (!entry.loading) entry.loading = import('./analysis/picture-overlay/controller.ts').then(({ createAnalysisOverlay }) => {
      if (entries.get(slot) !== entry || !entry.enabled || life.signal.aborted) return;
      entry.overlay = createAnalysisOverlay(session, slot, canvases[slot], scheduleHover);
      const result = cached(slot);
      entry.overlay.setDisplay({
        fill: fill(), boundaries, labels, filter: filter?.slot === slot ? filter : null,
        predictions: predictionOptionsFor(entry, result),
      });
      entry.overlay.setOpacity(opacity / 100);
      if (result) entry.overlay.setResult(result);
      scheduleHover();
    }).finally(() => { entry.loading = undefined; });
    await entry.loading;
  }
  function setVisibility(slot: Slot, enabled: boolean) {
    const entry = entryFor(slot); if (!entry) return;
    entry.enabled = enabled;
    if (enabled) void ensureOverlay(slot, entry).catch(error => { entry.message = bitstreamReasonText(failureInfo(error).code); render(); });
    else {
      if (hoverPointer?.slot === slot) clearHover();
      stopIntra(entry);
      stopInter(entry);
      entry.overlay?.dispose(); entry.overlay = undefined;
    }
    render();
  }
  function supports(entry: Entry, value: Dimension) {
    if (value === 'depth') return !!entry.blockDepth;
    if (value === 'quality') return entry.capabilities?.qp === 'ready';
    const key = value === 'sizes' ? 'blocks' : value;
    return entry.capabilities?.[key] === 'ready';
  }
  function updateDisplay() {
    for (const [slot, entry] of entries) {
      const frame = cached(slot);
      ensurePredictions(slot, entry, frame);
      entry.overlay?.setDisplay({
        fill: fill(), boundaries, labels, filter: filter?.slot === slot ? filter : null,
        predictions: predictionOptionsFor(entry, frame),
      });
    }
    scheduleHover();
  }
  let legendSignature = '';
  function updatePredictionControls() {
    const activeFrames = [...entries.entries()].filter(([, e]) => e.enabled).map(([slot]) => cached(slot)).filter((f): f is ReadonlyAnalysisResult => !!f && f.confidence === 'exact');
    const codecs = new Set(activeFrames.map(f => f.codec));
    const hasHevc = codecs.has('hevc');
    const hasNonAvc = codecs.has('hevc') || codecs.has('vvc');
    const hasAny = activeFrames.length > 0;
    const planeY = $<HTMLButtonElement>('bitstream-pred-plane-y');
    const planeC = $<HTMLButtonElement>('bitstream-pred-plane-c');
    const intraBtn = $<HTMLButtonElement>('bitstream-pred-intra');
    const interBtn = $<HTMLButtonElement>('bitstream-pred-inter');
    const l0Btn = $<HTMLButtonElement>('bitstream-pred-l0');
    const l1Btn = $<HTMLButtonElement>('bitstream-pred-l1');
    planeY.setAttribute('aria-pressed', String(predPlane === 'Y'));
    planeC.setAttribute('aria-pressed', String(predPlane === 'CbCr'));
    planeY.disabled = !hasAny;
    planeC.disabled = !hasAny;
    intraBtn.setAttribute('aria-pressed', String(predIntraDir));
    intraBtn.disabled = !hasAny;
    interBtn.setAttribute('aria-pressed', String(predInterTools && hasNonAvc));
    interBtn.disabled = !hasNonAvc;
    interBtn.title = hasNonAvc ? '' : t(msg('bitstream.predInterOnlyHevcVvc', '仅 HEVC / VVC 导出帧间工具与 PU 明细'));
    l0Btn.setAttribute('aria-pressed', String(predMvL0 && hasHevc));
    l0Btn.disabled = !hasHevc;
    l0Btn.title = hasHevc ? '' : t(msg('bitstream.predMvOnlyHevc', '仅 HEVC 导出逐 PU 运动矢量'));
    l1Btn.setAttribute('aria-pressed', String(predMvL1 && hasHevc));
    l1Btn.disabled = !hasHevc;
    l1Btn.title = hasHevc ? '' : t(msg('bitstream.predMvOnlyHevc', '仅 HEVC 导出逐 PU 运动矢量'));

    const signature = [getLocaleRevision(), hasHevc, codecs.has('vvc'), wantsIntraLayer(), predInterTools, predPlane].join('/');
    if (legendSignature !== signature) {
      legendSignature = signature;
      const legend = $('bitstream-pred-legend');
      const items: [string, string][] = [];
      if (wantsIntraLayer()) {
        items.push([intraCategoryColor('angular'), t(msg('bitstream.predDir', '方向'))]);
        items.push([intraCategoryColor('planar'), 'Planar']);
        items.push([intraCategoryColor('dc'), 'DC']);
        if (codecs.has('vvc')) {
          if (predPlane === 'Y') items.push([intraCategoryColor('mip'), 'MIP']);
          if (predPlane === 'CbCr') items.push([intraCategoryColor('cclm'), 'CCLM']);
          items.push([intraCategoryColor('bdpcm'), 'BDPCM']);
        }
      }
      if (predInterTools && hasNonAvc) {
        if (codecs.has('vvc')) {
          items.push([interCategoryColor('gpm'), 'GPM']);
          items.push([interCategoryColor('affine4'), t(msg('bitstream.predAffine', '仿射'))]);
          items.push([interCategoryColor('ciip'), 'CIIP']);
          items.push([interCategoryColor('mmvd'), 'MMVD']);
          items.push([interCategoryColor('sbtmvp'), 'SbTMVP']);
        } else if (hasHevc) {
          items.push([interCategoryColor('l0'), 'L0']);
          items.push([interCategoryColor('l1'), 'L1']);
          items.push([interCategoryColor('bi'), t(msg('bitstream.predBi', '双向'))]);
        }
      }
      legend.hidden = items.length === 0;
      if (items.length) {
        legend.replaceChildren(...items.map(([color, text]) => {
          const span = document.createElement('span'), dot = document.createElement('i');
          dot.style.backgroundColor = color; span.append(dot, text); return span;
        }));
      }
    }

    const status = $('bitstream-pred-status');
    let statusText = '';
    if (wantsIntraLayer() || wantsInterLayer()) {
      if (lastState.playing) statusText = t(msg('bitstream.predPauseHint', '暂停后加载预测明细'));
      else {
        const loadingIntra = [...entries.values()].some(e => e.enabled && e.intra && !e.intra.frame && !e.intra.failed);
        const loadingInter = [...entries.values()].some(e => e.enabled && e.inter && !e.inter.frame && !e.inter.failed);
        const intraReason = [...entries.values()].find(e => e.enabled && e.intra?.failed && e.intra.reason)?.intra?.reason;
        if (loadingIntra) statusText = t(msg('bitstream.predLoadingIntra', '正在读取帧内预测明细…'));
        else if (loadingInter) statusText = t(msg('bitstream.predLoadingInter', '正在读取帧间预测明细…'));
        else if (wantsIntraLayer() && intraReason) statusText = intraReason;
      }
    }
    status.hidden = !statusText;
    if (status.textContent !== statusText) status.textContent = statusText;
  }
  $('bitstream-pred-plane-y').addEventListener('click', () => {
    if (predPlane === 'Y') return;
    predPlane = 'Y'; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-pred-plane-c').addEventListener('click', () => {
    if (predPlane === 'CbCr') return;
    predPlane = 'CbCr'; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-pred-intra').addEventListener('click', () => {
    predIntraDir = !predIntraDir; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-pred-inter').addEventListener('click', () => {
    predInterTools = !predInterTools; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-pred-l0').addEventListener('click', () => {
    predMvL0 = !predMvL0; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-pred-l1').addEventListener('click', () => {
    predMvL1 = !predMvL1; updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-labels').addEventListener('click', () => {
    labels = !labels;
    updateDisplay(); render();
  }, { signal: life.signal });
  $('bitstream-boundaries').addEventListener('click', () => {
    boundaries = !boundaries;
    updateDisplay(); render();
  }, { signal: life.signal });
  function modeTitle(key: Dimension) {
    if (key === 'sizes') return t(msg('bitstream.partitions', '块划分'));
    if (key === 'modes') return t(msg('bitstream.predictionTypes', '预测类型'));
    if (key === 'qp') return t(msg('bitstream.qp', 'QP 热图'));
    if (key === 'bits') return t(msg('bitstream.codedSize', '编码大小'));
    if (key === 'quality') return t(msg('bitstream.qualityDegradation', '质量劣化'));
    return depthLabel();
  }
  function localize() {
    const opacityLabel = t(msg('bitstream.opacity','不透明度')), edges = t(msg('bitstream.boundaries','块边界'));
    $('bitstream-grip').setAttribute('aria-label', t(msg('shell.dragToolbar','拖动工具条')));
    $('bitstream-grip').setAttribute('data-tooltip', t(msg('shell.dragToolbar','拖动工具条')));
    $('bitstream-close').setAttribute('aria-label', t(msg('bitstream.closeOverlay', '关闭分析遮罩')));
    trigger.setAttribute('aria-label', t(msg('bitstream.overlayControls','分析遮罩')));
    $('bitstream-tracks').setAttribute('aria-label', t(msg('analysis.compareTracks','对比轨道')));
    $('bitstream-mode').setAttribute('aria-label', t(msg('bitstream.analysisMode', '分析模式')));
    for (const button of modeButtons) button.querySelector('span')!.textContent = modeTitle(button.dataset.mode as Dimension);
    displayToggle.querySelector('span')!.textContent = t(msg('bitstream.displayTab', '画面显示'));
    const sizeFillLabel = t(msg('bitstream.sizeFill', '按块尺寸填色'));
    sizeStyle.querySelector('span')!.textContent = t(msg('bitstream.sizeFillShort', '尺寸填色'));
    sizeStyle.setAttribute('aria-label', sizeFillLabel);
    sizeStyle.setAttribute('data-tooltip', sizeFillLabel);
    $('bitstream-prediction-key').replaceChildren(...(['intra','inter','skip'] as const).map(key => {
      const item = document.createElement('span'), dot = document.createElement('i');
      dot.style.backgroundColor = blockColor('modes', key); item.append(dot, predictionLabel(key)); return item;
    }));
    $('bitstream-pred-plane-label').textContent = t(msg('bitstream.predComponent', '预测分量'));
    $('bitstream-pred-plane-y').textContent = t(msg('bitstream.predLuma', 'Y 亮度'));
    $('bitstream-pred-plane-c').textContent = t(msg('bitstream.predChroma', 'CbCr 色度'));
    $('bitstream-pred-intra').querySelector('span')!.textContent = t(msg('bitstream.predIntraDir', '帧内方向'));
    $('bitstream-pred-inter').querySelector('span')!.textContent = t(msg('bitstream.predInterTools', '帧间工具'));
    $('bitstream-pred-l0').querySelector('span')!.textContent = t(msg('bitstream.predMvL0', 'L0 矢量'));
    $('bitstream-pred-l1').querySelector('span')!.textContent = t(msg('bitstream.predMvL1', 'L1 矢量'));
    const qpKey = $('bitstream-qp-key'), qpEnds = qpKey.querySelectorAll('span');
    qpEnds[0].textContent = t(msg('bitstream.lowQp', '低 QP')); qpEnds[1].textContent = t(msg('bitstream.highQp', '高 QP'));
    qpKey.querySelector('i')!.style.backgroundImage = qpGradient;
    const bitsKey = $('bitstream-bits-key'), bitsEnds = bitsKey.querySelectorAll('span');
    bitsKey.title = t(msg('bitstream.codedSizeHint', '解码时估算的块码量，共用语法开销不计入单块'));
    bitsEnds[0].textContent = '0 bit';
    bitsEnds[1].textContent = '≥ 4 KiB';
    bitsKey.querySelector('i')!.style.background = `linear-gradient(to right,${bitBandColors.join(',')})`;
    const bitsButton = modeButtons.find(button => button.dataset.mode === 'bits')!;
    bitsButton.title = bitsKey.title;
    const qualityKey = $('bitstream-quality-key'), qualityEnds = qualityKey.querySelectorAll('span');
    qualityKey.title = t(msg('bitstream.qualityHint', '基于块级 QP、邻域块效应与码率分配的无参主观质量劣化热图'));
    qualityEnds[0].textContent = t(msg('bitstream.qualityGood', '良好'));
    qualityEnds[1].textContent = t(msg('bitstream.qualitySevere', '严重劣化'));
    qualityKey.querySelector('i')!.style.background = qualityGradient;
    const qualityButton = modeButtons.find(button => button.dataset.mode === 'quality')!;
    qualityButton.title = qualityKey.title;
    $('bitstream-opacity-label').textContent = opacityLabel;
    $('bitstream-opacity').setAttribute('aria-label', opacityLabel);
    $('bitstream-boundaries').querySelector('span')!.textContent = edges;
    $('bitstream-boundaries').setAttribute('aria-label', edges);
    $('bitstream-labels').querySelector('span')!.textContent = t(msg('bitstream.blockLabels', '块内文字'));
    inspector.localize();
    hoverCard.localize();
    showSections();
    updateDisplay(); render();
  }
  function render(state: State = lastState) {
    lastState = state;
    for (const slot of SLOTS) {
      const track = state.tracks.find(track => track.slot === slot);
      if (!track || entries.get(slot)?.sourceId !== `${track.id}:${track.sourceGen}`) destroy(slot);
    }
    trigger.toggleAttribute('disabled', !state.tracks.some(track=>!track.failure));
    if (!state.tracks.length) { initialized=false; if(open) setOpen(false); }
    for(const [slot,entry] of entries) {
      const result=cached(slot);
      if (entry.intra && (state.playing || state.busy || !result || interKey(result) !== entry.intra.key)) stopIntra(entry);
      if (entry.inter && (state.playing || state.busy || !result || interKey(result) !== entry.inter.key)) stopInter(entry);
      automatic(slot,entry);
      if (result?.confidence === 'exact') { entry.capabilities = result.capabilities; entry.blockDepth = result.blockDepth; }
      if(result && entry.enabled) {
        ensurePredictions(slot, entry, result);
        entry.overlay?.setDisplay({
          fill: fill(), boundaries, labels, filter: filter?.slot === slot ? filter : null,
          predictions: predictionOptionsFor(entry, result),
        });
        entry.overlay?.setResult(result);
      }
      if (pendingDegradedFilter?.slot === slot && mode === 'quality' && result?.confidence === 'exact' && !state.playing && !state.busy) {
        pendingDegradedFilter = null;
        const summary = result.quality ?? analyzeBlockQuality(result).summary;
        if (summary.state === 'ready' && (summary.degradedAreaRatio ?? 0) > 0) {
          inspector.setFilter({ slot, picture: result, dimension: 'quality', key: 'degraded' });
        } else {
          inspector.clearFilter();
        }
      }
    }
    scheduleHover();
    if (!open) return;
    const tracks = $('bitstream-tracks');
    const signature = state.tracks.filter(track=>!track.failure).map(track=>`${track.slot}:${track.id}:${track.sourceGen}`).join(',');
    if (tracks.dataset.tracks !== signature) {
      tracks.dataset.tracks = signature;
      $('bitstream-retries').replaceChildren(); retryButtons.clear();
      tracks.replaceChildren(...state.tracks.filter(track=>!track.failure).map(track=>{
        const button=document.createElement('button'); button.type='button'; button.dataset.slot=track.slot; button.className='viewport-tool-track bitstream-track-control';
        button.append(analysisTrackBadge(track.slot));
        const progress=document.createElement('span'); progress.className='bitstream-track-progress'; progress.setAttribute('role','progressbar'); progress.setAttribute('aria-valuemin','0'); progress.setAttribute('aria-valuemax','100');
        progress.innerHTML=progressRingMarkup;
        button.append(progress);
        const retry = analysisRetryButton(track.slot, async () => {
          const entry = entryFor(track.slot); if (!entry) return;
          entry.requestedKey = undefined; entry.message = undefined; entry.enabled = true;
          await ensureOverlay(track.slot, entry);
          await run(track.slot);
        });
        retry.button.id = `bitstream-retry-${track.slot}`;
        retry.button.append(document.createElement('span'));
        retryButtons.set(track.slot, retry);
        $('bitstream-retries').append(retry.button); return button;
      }));
    }
    for(const button of tracks.querySelectorAll<HTMLButtonElement>('.bitstream-track-control')) {
      const slot=button.dataset.slot as Slot, entry=entryFor(slot)!, track=state.tracks.find(track=>track.slot===slot)!;
      const retry = retryButtons.get(slot)!;
      retry.update(session.getBitstreamAnalysisState(slot), state.playing || state.busy);
      if (!retry.button.hidden) {
        const text = retry.button.getAttribute('aria-label')!, caption = retry.button.lastElementChild!;
        if (caption.textContent !== text) caption.textContent = text;
      }
      const analysis=session.getBitstreamAnalysisState(slot), stream=analysis.stream, pending=analysis.state==='pending' || !!entry.request;
      const percent=!entry.request && !analysis.queued && stream && stream.totalUs>0 ? Math.min(100,Math.floor(stream.checkedUs/stream.totalUs*100)):0;
      const status=pending ? t(msg('analysis.streamProgress','{slot} {percent}% · {count} 帧'),{slot,percent,count:stream?.pictures ?? 0}) : entry.message ?? (analysis.reason ? bitstreamReasonText(analysis.reason.code) : '');
      button.setAttribute('aria-pressed',String(entry.enabled)); button.dataset.state=pending?'pending':analysis.state;
      const label=t(entry.enabled ? msg('bitstream.hideTrackOverlay','隐藏轨道 {slot} 的遮罩') : msg('bitstream.showTrackOverlay','显示轨道 {slot} 的遮罩'),{slot});
      button.setAttribute('aria-label',label); button.title=`${label} · ${track.name}${status?' · '+status:''}\n${t(msg('analysis.trackSoloHint', '右键或长按单选此轨道，再次操作恢复全部'))}`; button.setAttribute('aria-description',status);
      const progress=button.querySelector<HTMLElement>('.bitstream-track-progress')!;
      progress.setAttribute('aria-label',t(msg('bitstream.analysisProgress','分析进度')));progress.setAttribute('aria-valuenow',String(percent));progress.setAttribute('aria-hidden',String(!pending));
      progress.style.setProperty('--inspection-progress',String(100-percent));progress.classList.toggle('is-waiting',percent===0);
    }
    const active = [...entries.values()].filter(entry => entry.enabled && entry.capabilities);
    if (active.length && !active.some(entry => supports(entry, mode))) selectMode('sizes');
    for (const button of modeButtons) {
      const key = button.dataset.mode as Dimension;
      button.disabled = key !== 'sizes' && !active.some(entry => supports(entry, key));
      button.setAttribute('aria-pressed', String(key === mode));
      if (key === 'depth') {
        const kinds = new Set(active.map(entry => entry.blockDepth).filter(Boolean));
        const caption = button.querySelector('span')!, text = depthLabel(kinds.size === 1 ? [...kinds][0] : undefined);
        if (caption.textContent !== text) caption.textContent = text;
      }
    }
    sizeStyle.setAttribute('aria-pressed', String(sizeFill));
    $('bitstream-boundaries').setAttribute('aria-pressed', String(boundaries));
    $('bitstream-labels').setAttribute('aria-pressed', String(labels));
    $('bitstream-labels').toggleAttribute('disabled', entries.size === 0);
    if (mode === 'modes') updatePredictionControls();
    inspector.render(SLOTS.filter(slot => entries.get(slot)?.enabled), hooks.selected(), state.playing || state.busy,
      slot => cached(slot), slot => {
        const reason = session.getBitstreamAnalysisState(slot).reason;
        return entries.get(slot)?.message ?? (reason ? bitstreamReasonText(reason.code) : '');
      }, (slot, frame) => session.bitstreamQualityTemporal(slot, frame.picture));
    opacityChoice.sync(String(opacity), `${+opacity.toFixed(1)}%`, entries.size > 0);
  }
  async function run(slot: Slot) {
    const entry = entryFor(slot); if (!entry) return;
    if (cached(slot)?.confidence === 'exact' && !canRetryAnalysis(session.getBitstreamAnalysisState(slot))) { setVisibility(slot, true); return; }
    if (entry.request) return;
    const requested = session.getPresentedFrame(slot), controller = new AbortController();
    entry.requestedKey = inspectionKey(requested) ?? undefined;
    entry.request = controller; entry.message = undefined;
    render();
    try {
      entry.enabled = true;
      await ensureOverlay(slot, entry);
      controller.signal.throwIfAborted();
      const current = session.getPresentedFrame(slot);
      if (!requested || current?.commit !== requested.commit || current.generation !== requested.generation) {
        return;
      }
      const result = await session.requestBitstreamAnalysis(slot, controller.signal, 'block-view');
      controller.signal.throwIfAborted();
      entry.result = result; entry.resultKey = tokenKey(requested) ?? undefined;
      if (tokenKey(session.getPresentedFrame(slot)) === entry.resultKey) entry.overlay?.setResult(result);
    } catch (error) {
      if (entries.get(slot) === entry) entry.message = bitstreamReasonText(controller.signal.aborted ? 'cancelled' : failureInfo(error).code);
    } finally {
      if (entry.request === controller) entry.request = undefined;
      render();
    }
  }
  function clearHover() {
    if (hoverFrame) cancelAnimationFrame(hoverFrame);
    hoverFrame = 0;
    hoverPointer = null;
    for (const entry of entries.values()) entry.overlay?.setHoveredBlock(null);
    hoverCard.hide();
  }
  function scheduleHover() {
    if (hoverPointer && !hoverFrame && !life.signal.aborted) hoverFrame = requestAnimationFrame(updateHover);
  }
  function updateHover() {
    hoverFrame = 0;
    if (!hoverPointer || life.signal.aborted) return;
    const {slot, x: clientX, y: clientY} = hoverPointer;
    const entry = entries.get(slot);
    const hoveredFrame = entry?.enabled && entry.overlay && drawingLayers.get(slot)!.hasAttribute('hidden') ? cached(slot) : null;
    if (!hoveredFrame) {
      for (const target of entries.values()) target.overlay?.setHoveredBlock(null);
      hoverCard.hide();
      return;
    }
    const stage = stages.get(slot)!.getBoundingClientRect(), bounds = viewport.getBoundingClientRect();
    const hit = stage.width > 0 && stage.height > 0 ?
      entry?.overlay?.hitWithDisplacement(clientX - stage.left, clientY - stage.top) : null;
    const tracks: BlockHoverTrack[] = [];
    for (const track of lastState.tracks) {
      const target = entries.get(track.slot);
      const point = hit && target?.enabled && track.visible ? track.slot === slot ? hit : target.overlay?.hitDisplacement(hit.displacement) : null;
      const frame = point ? track.slot === slot ? hoveredFrame : cached(track.slot) : null;
      const predOpts = point && target ? predictionOptionsFor(target, frame) : null;
      const highlightRect = point ? (activePredictionRect(point.coded, predOpts) ?? point.block) : null;
      target?.overlay?.setHoveredBlock(boundaries ? highlightRect : null);
      if (!point) continue;
      const interFrame = point.block.mode === 'intra' ? null : frame;
      const request = interFrame?.confidence === 'exact' ? requestInter(track.slot, interFrame) : undefined;
      const loadedInter = predOpts?.interFrame ?? request?.frame ?? null;
      const interRec = point.block.mode !== 'intra' && loadedInter ? loadedInter.recordAt(point.coded) : null;
      const intraRec = predOpts?.intraFrame && (predOpts.plane === 'CbCr' || predOpts.intraDirections)
        ? predOpts.intraFrame.recordAt(predOpts.plane, point.coded) : null;
      const intraDetail = intraRec && predOpts?.intraFrame ? (() => {
        const info = describeIntraRecord(predOpts.intraFrame.codec, intraRec);
        return { plane: predOpts.plane, rect: { x: intraRec.x, y: intraRec.y, width: intraRec.width, height: intraRec.height }, ...info };
      })() : null;
      const interDetail = wantsInterLayer() && interRec && loadedInter ? (() => {
        const details = describeInterRecord(loadedInter.codec, interRec);
        return details.length ? { rect: { x: interRec.x, y: interRec.y, width: interRec.width, height: interRec.height }, details } : null;
      })() : null;
      const blockQuality = mode === 'quality' && frame?.confidence === 'exact'
        ? blockQualityAt(frame, point.index, session.bitstreamQualityTemporal(track.slot, frame.picture)) : null;
      tracks.push({ slot: track.slot, name: track.name, block: point.block, depth: target?.blockDepth,
        timeUs: session.getPresentedFrame(track.slot)?.normalizedMediaUs, interTools: request?.frame?.toolsAt(point.coded),
        intraDetail, interDetail,
        quality: blockQuality ? { degradation: blockQuality.degradation, severity: blockQuality.severity, cause: blockQuality.cause } : null });
    }
    hoverCard.show(tracks, clientX, clientY, bounds);
  }

  for (const [slot, stage] of stages) {
    stage.addEventListener('pointermove', event => {
      if (!entries.get(slot)?.enabled || !drawingLayers.get(slot)!.hasAttribute('hidden') ||
          event.pointerType === 'touch' || event.buttons || (event.target as Element).closest('button,input,select')) {
        if (hoverPointer?.slot === slot) clearHover();
        return;
      }
      hoverPointer = {slot, x: event.clientX, y: event.clientY};
      scheduleHover();
    }, {signal:life.signal});
    for (const type of ['pointerdown', 'pointerleave', 'pointercancel']) stage.addEventListener(type, () => {
      if (hoverPointer?.slot === slot) clearHover();
    }, {signal:life.signal});
  }
  window.addEventListener('blur', clearHover, {signal:life.signal});
  const offFrames = session.subscribePresentedFrames(slot => {
    const entry = entries.get(slot);
    if (!entry) return;
    entry.message = undefined;
    // During playback every slot may commit before the next paint. Keep a
    // measured card mounted and refresh all its rows once for that paint.
    if (lastState.playing) {
      if (entry.enabled) scheduleHover();
      return;
    }
    // A paused step must invalidate the previous picture synchronously.
    if (entry.enabled && hoverPointer) hoverCard.hide();
    render();
  });
  function inspectQuality(slot: Slot, options?: { filterDegraded?: boolean }) {
    if (!lastState.tracks.some(track => track.slot === slot && !track.failure)) return;
    initialized = true;
    setVisibility(slot, true);
    sections.get('quality')!.frame = true;
    selectMode('quality');
    inspector.selectSlot(slot);
    pendingDegradedFilter = options?.filterDegraded ? { slot } : null;
    setOpen(true);
    const entry = entryFor(slot);
    if (entry) automatic(slot, entry);
    render();
  }
  localize();
  return {
    render, localize, setOpen, inspectQuality,
    dispose() {
      stopModeResize(); clearHover(); offFrames(); floating.dispose(); life.abort(); opacityChoice.dispose();
      for (const slot of SLOTS) destroy(slot);
    },
  };
}
