import { analysisRetryButton } from './analysis/retry.ts';
import { SLOTS } from '../../shared/review/model.ts';
import type { Slot } from '../../shared/review/model.ts';
import type { ReadonlyAnalysisResult, PresentedFrameToken } from '../../shared/analysis/bitstream/contract.ts';
import { pictureId } from '../../shared/analysis/bitstream/contract.ts';
import type { ReviewSession } from '../session.ts';
import { t, msg } from '../i18n.ts';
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
import { analyzeBlockQuality, blockQualityAt } from '../../shared/analysis/bitstream/quality.ts';
import { bitBandColors, blockColor, qpGradient, qualityGradient } from './analysis/picture-overlay/block-display.ts';
import type { BlockFilter, Dimension, FillMode } from './analysis/picture-overlay/block-display.ts';
import './bitstream-controls.css';

type State = ReturnType<ReviewSession['getState']>;
const modes = ['sizes', 'modes', 'qp', 'depth', 'bits', 'quality'] as const;
const modeIcons = { sizes: 'analysisOverlay', modes: 'shareNetwork', qp: 'gauge', depth: 'stack', bits: 'storage', quality: 'diagnostics' } as const;
type InterRequest = { key: string; controller: AbortController; pending: Promise<InterFrame>; frame?: InterFrame; failed?: boolean };
type Entry = {
  sourceId: string;
  overlay?: import('./analysis/picture-overlay/controller.ts').ReturnOverlay;
  loading?: Promise<void>;
  request?: AbortController;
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
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = $('analysis-overlay-panel'), trigger = $('toggle-analysis-overlay');
  let open = false, initialized = false, mode: Dimension = 'sizes', sizeFill = false, boundaries = true, labels = false, opacity = 75;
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
  let lastState = session.getState();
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
  }, (slot, frame) => requestInter(slot, frame, true)?.pending, life.signal);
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
    const duration = Number.parseFloat(style.getPropertyValue('--panel-motion-duration'));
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
    if (entry) stopInter(entry);
    entry?.request?.abort(); entry?.overlay?.dispose(); entries.delete(slot);
  }
  function cached(slot: Slot) {
    const token = session.getPresentedFrame(slot);
    return session.cachedBitstreamAnalysis(slot, token ?? undefined);
  }
  function stopInter(entry: Entry) {
    const request = entry.inter;
    entry.inter = undefined;
    request?.controller.abort();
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
    }).finally(scheduleHover);
    const request: InterRequest = { key, controller, pending };
    entry.inter = request;
    void pending.catch(() => {});
    return request;
  }
  async function ensureOverlay(slot: Slot, entry: Entry) {
    if (entry.overlay) return;
    if (!entry.loading) entry.loading = import('./analysis/picture-overlay/controller.ts').then(({ createAnalysisOverlay }) => {
      if (entries.get(slot) !== entry || !entry.enabled || life.signal.aborted) return;
      entry.overlay = createAnalysisOverlay(session, slot, canvases[slot], scheduleHover);
      entry.overlay.setDisplay({ fill: fill(), boundaries, labels, filter: filter?.slot === slot ? filter : null });
      entry.overlay.setOpacity(opacity / 100);
      const result = cached(slot); if (result) entry.overlay.setResult(result);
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
    for (const [slot, entry] of entries) entry.overlay?.setDisplay({ fill: fill(), boundaries, labels, filter: filter?.slot === slot ? filter : null });
    scheduleHover();
  }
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
      if (entry.inter && (state.playing || state.busy || !result || interKey(result) !== entry.inter.key)) stopInter(entry);
      automatic(slot,entry);
      if (result?.confidence === 'exact') { entry.capabilities = result.capabilities; entry.blockDepth = result.blockDepth; }
      if(result && entry.enabled) entry.overlay?.setResult(result);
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
      const result = await session.requestBitstreamAnalysis(slot, controller.signal);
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
    const stage = stages.get(slot)!.getBoundingClientRect();
    const hit = entry?.enabled && stage.width > 0 && stage.height > 0 && drawingLayers.get(slot)!.hasAttribute('hidden') ?
      entry.overlay?.hitWithDisplacement(clientX - stage.left, clientY - stage.top) : null;
    const tracks: BlockHoverTrack[] = [];
    for (const track of lastState.tracks) {
      const target = entries.get(track.slot);
      const point = hit && target?.enabled && track.visible ? track.slot === slot ? hit : target.overlay?.hitDisplacement(hit.displacement) : null;
      target?.overlay?.setHoveredBlock(boundaries ? point?.block ?? null : null);
      if (!point) continue;
      const frame = cached(track.slot);
      const interFrame = point.block.mode === 'intra' ? null : frame;
      const request = interFrame?.confidence === 'exact' ? requestInter(track.slot, interFrame) : undefined;
      const blockQuality = mode === 'quality' && frame?.confidence === 'exact'
        ? blockQualityAt(frame, point.index, session.bitstreamQualityTemporal(track.slot, frame.picture)) : null;
      tracks.push({ slot: track.slot, name: track.name, block: point.block, depth: target?.blockDepth,
        timeUs: session.getPresentedFrame(track.slot)?.normalizedMediaUs, interTools: request?.frame?.toolsAt(point.coded),
        quality: blockQuality ? { degradation: blockQuality.degradation, severity: blockQuality.severity, cause: blockQuality.cause } : null });
    }
    hoverCard.show(tracks, clientX, clientY);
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
  const offFrames=session.subscribePresentedFrames(slot=>{
    const entry=entries.get(slot);if(!entry)return;
    entry.message=undefined;
    if (hoverPointer?.slot === slot) hoverCard.hide();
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
