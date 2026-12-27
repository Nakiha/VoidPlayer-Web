import type { InspectionState } from '../../../shared/analysis/metadata/inspection.ts';
import type { AnalysisAxis, AnalysisDiagram, AnalysisRank } from '../../../shared/analysis/metadata/types.ts';
import { msg, t } from '../../i18n.ts';
import type { Slot } from '../../../shared/review/model.ts';
import { computeLayout, formatAxis, plotGeometry } from './canvas.ts';
import type { CanvasModel } from './canvas.ts';
import { layoutAnalysisCards } from './geometry.ts';
import { chartHoverStyle, CHART_HOVER_STYLE_EVENT } from '../chart-hover-style.ts';
import type { BitstreamDiagram, installBitstreamDiagrams } from './bitstream-diagrams.ts';
import { ANALYSIS_CARD_SIDE_GAP, placeAnalysisCard, analysisTrackBadge, installAnalysisCard, installFloatingAnalysisCard } from './card.ts';
import type { ChartHover } from './shared.ts';

export interface DeepDiagramEntry {
  abort: AbortController;
  mode: BitstreamDiagram;
  slot: Slot;
  host: HTMLElement;
  panel: ReturnType<typeof installBitstreamDiagrams>;
}

export interface AnalysisHoverCardsDeps {
  signal: AbortSignal;
  section: HTMLElement;
  charts: HTMLElement;
  canvas: HTMLCanvasElement;
  slotColors: () => Map<Slot, string>;
  pinned: () => boolean;
  visibleRows: () => { bitrate: boolean; size: boolean; qp: boolean };
  qpAt: (slot: Slot, time: number) => number | null;
  avoid: () => DOMRect | undefined;
  overviewVisible: () => boolean;
  lastModel: () => CanvasModel | null;
  naluGroup: (slot: Slot) => HTMLElement | undefined;
  deepFor: (mode: BitstreamDiagram, slot: Slot) => DeepDiagramEntry | undefined;
  deepPanels: () => Iterable<DeepDiagramEntry>;
  deepPanelCount: () => number;
  diagrams: () => ReadonlySet<AnalysisDiagram>;
  tracks: () => readonly { slot: Slot; name: string; mediaId: string; sourceGen: number; offsetUs: number }[];
  rankFrame(slot: Slot, timeUs: number, axis: AnalysisAxis): Promise<AnalysisRank | { reason: string }>;
  viewRange: () => { start: number; end: number };
  sharedHover: () => ChartHover | null;
  sharedPointerY: () => number | null;
  hoverUs: () => number | null;
  activeInspection: () => InspectionState | null;
  lastClientX: () => number | null;
  fracToPx: (t: number) => number;
  trackHover: (slot: Slot, value: ChartHover, snapshot?: InspectionState | null) => ChartHover;
  clearSharedHover: () => void;
}

export function installAnalysisHoverCards(deps: AnalysisHoverCardsDeps) {
  const {
    signal, section, charts, canvas, slotColors, pinned, visibleRows, qpAt, avoid,
    overviewVisible, lastModel, naluGroup, deepFor, deepPanels, deepPanelCount, diagrams,
    tracks, viewRange, sharedHover, sharedPointerY, hoverUs, activeInspection,
    lastClientX, fracToPx, trackHover, clearSharedHover,
  } = deps;

  // 悬浮卡片挂在 body 顶层（fixed），彻底脱离分析面板的 overflow 裁剪；
  // 层本身透明于输入，只有卡片接收指针。
  const card = installAnalysisCard(canvas, {
    signal, colors: slotColors, pinned, visibleRows,
    qpValue: (slot, time) => qpAt(slot, time), avoid,
    panelBounds: () => section.getBoundingClientRect(),
  });
  const cardEl = card.element;
  cardEl.classList.add('analysis-linked-card');
  const frameNumbers = new Map<Slot, { key: string; text: string; pending: boolean; complete: boolean; ready: Promise<void> }>();
  function showTrackTime(element: HTMLElement, slot: Slot, timeUs: number | undefined, axis: AnalysisAxis) {
    element.dataset.hitTime = timeUs === undefined ? '' : String(timeUs);
    if (timeUs === undefined) { element.textContent = '—'; return; }
    const track = tracks().find(entry => entry.slot === slot);
    if (!track) { element.textContent = '—'; return; }
    const key = `${track.mediaId}:${track.sourceGen}:${track.offsetUs}:${axis}:${timeUs}`;
    let cached = frameNumbers.get(slot);
    if (cached?.key !== key || (!cached.pending && !cached.complete)) {
      cached = { key, text: '—', pending: true, complete: false, ready: Promise.resolve() };
      frameNumbers.set(slot, cached);
      const entry = cached;
      entry.ready = deps.rankFrame(slot, timeUs, axis).then(result => {
        // A number belongs to an exact indexed frame, never an estimated time/fps product.
        if ('rank' in result && result.ordinal !== null) {
          entry.text = `${result.complete ? '' : '~'}${axis === 'pts' ? result.rank : result.ordinal}`;
          entry.complete = result.complete;
        }
      }).catch(() => { /* Missing index evidence keeps the explicit unknown number. */ }).finally(() => { entry.pending = false; });
    }
    const entry = cached;
    const update = () => { element.textContent = `${formatAxis(timeUs)} #${entry.text} ${axis.toUpperCase()}`; };
    update();
    void entry.ready.then(() => {
      if (signal.aborted || !element.isConnected || frameNumbers.get(slot) !== entry) return;
      const before = element.textContent;
      update();
      if (element.textContent !== before && !holdingCard())
        card.position(pointerX ?? canvas.getBoundingClientRect().left + fracToPx(timeUs));
    });
  }
  type CardGroup = 'overview' | `quality:${Slot}` | `nalu:${Slot}` | `references:${Slot}`;
  const individualLayer = document.createElement('div'); individualLayer.className = 'analysis-float-layer analysis-individual-layer';
  individualLayer.setAttribute('aria-hidden', 'true'); document.body.append(individualLayer);
  signal.addEventListener('abort', () => individualLayer.remove(), { once: true });
  const individualCards = new Map<CardGroup, { element: HTMLElement; position(x: number, y?: number): void; managePosition(parent: HTMLElement): void }>();
  const individualAnchors = new WeakMap<HTMLElement, number>();

  function cardGroupBounds(group: CardGroup): DOMRect | undefined {
    if (group === 'overview') {
      if (!overviewVisible()) return;
      const rect = canvas.getBoundingClientRect();
      const model = lastModel();
      const plotHeight = model ? computeLayout(model).axisY : rect.height;
      return new DOMRect(rect.left, rect.top, rect.width, plotHeight);
    }
    const [kind, slot] = group.split(':') as ['quality' | 'nalu' | 'references', Slot];
    if (kind === 'quality') return deepFor('quality', slot)?.host.getBoundingClientRect();
    if (kind === 'nalu') return (naluGroup(slot) ?? deepFor('nalu-size', slot)?.host ?? deepFor('nalu-types', slot)?.host)?.getBoundingClientRect();
    return deepFor('references', slot)?.host.getBoundingClientRect();
  }

  const overviewCard = installAnalysisCard(canvas, {
    signal, colors: slotColors, pinned, visibleRows,
    qpValue: (slot, time) => qpAt(slot, time), avoid,
    panelBounds: () => cardGroupBounds('overview') ?? canvas.getBoundingClientRect(), beside: true,
  });
  overviewCard.element.classList.add('analysis-view-card'); overviewCard.element.dataset.diagram = 'overview';
  overviewCard.managePosition(individualLayer);
  individualCards.set('overview', overviewCard);

  const cards = () => [cardEl, ...Array.from(individualCards.values(), card => card.element)];
  function hoverCardsContain(node: EventTarget | null) {
    return node instanceof Node && cards().some(card => card.contains(node));
  }
  function inGap({clientX: x, clientY: y}: PointerEvent) {
    if (!sharedHover()) return false;
    const surface = section.getBoundingClientRect();
    // Hit testing may leave a bordered element before its fractional box edge.
    const between = (value: number, start: number, end: number) => start <= end && value >= start - 1 && value <= end + 1;
    return cards().some(card => {
      if (card.hidden) return false;
      const box = card.getBoundingClientRect();
      const overlapsX = between(x, Math.max(surface.left, box.left), Math.min(surface.right, box.right));
      const overlapsY = between(y, Math.max(surface.top, box.top), Math.min(surface.bottom, box.bottom));
      return (overlapsX && (between(y, surface.bottom, box.top) || between(y, box.bottom, surface.top))) ||
        (overlapsY && (between(x, surface.right, box.left) || between(x, box.right, surface.left)));
    });
  }
  function inSurface(node: EventTarget | null) {
    return node instanceof Node && (section.contains(node) || hoverCardsContain(node));
  }
  let crossing = false, hoveredCard: HTMLElement | null = null, pointerX: number | null = null;
  const holdingCard = () => crossing || (hoveredCard !== null && !hoveredCard.hidden);
  function watchCard(element: HTMLElement, owner = signal) {
    element.addEventListener('pointerenter', () => { hoveredCard = element; }, { signal: owner });
    element.addEventListener('pointerleave', event => {
      if (hoveredCard === element) hoveredCard = null;
      leaveInspection(event);
    }, { signal: owner });
  }
  function leaveInspection(event: PointerEvent) {
    const staysInside = inSurface(event.relatedTarget);
    crossing = !staysInside && inGap(event);
    if (!crossing && !staysInside) clearSharedHover();
  }
  section.addEventListener('pointerleave', leaveInspection, { signal });
  document.addEventListener('pointermove', event => {
    if (!crossing) return;
    if (inSurface(event.target)) crossing = false;
    else if (!inGap(event)) { crossing = false; clearSharedHover(); }
  }, { signal });
  window.addEventListener('blur', clearSharedHover, { signal });
  for (const element of cards()) watchCard(element);
  function hideIndividualCards() { for (const { element } of individualCards.values()) element.hidden = true; }
  function cardText() { return cardEl.hidden ? [...individualCards.values()].filter(c => !c.element.hidden).map(c => c.element.textContent).join(' · ') : cardEl.textContent ?? ''; }
  function visibleCard() { return cardEl.hidden ? [...individualCards.values()].find(c => !c.element.hidden)?.element : cardEl; }

  function detailPanels() {
    return [...deepPanels()].filter(entry => entry.mode !== 'nalu-types' || !deepFor('nalu-size', entry.slot));
  }

  function positionIndividualCards(clientX = pointerX) {
    const hover = sharedHover();
    if (holdingCard() || !hover || chartHoverStyle() !== 'separate') return;
    const clip = charts.getBoundingClientRect();
    const viewportWidth = innerWidth, viewportHeight = innerHeight;
    const parentTop = individualLayer.getBoundingClientRect().top;
    const peer = avoid(), range = viewRange();
    const stack = Number(overviewVisible()) + deepPanelCount() > 1;
    const hide: HTMLElement[] = [];
    const pending: { element: HTMLElement; x: number; height: number; width: number; preferredTop: number;
      order: number; top: number; bottom: number; centerY: number }[] = [];
    const widths = new Map<string, number>();
    const pointerY = sharedPointerY();
    for (const [mode, c] of individualCards) {
      const rect = cardGroupBounds(mode);
      if (!rect) { hide.push(c.element); continue; }
      const top = Math.max(8, clip.top, rect.top) + 2;
      const bottom = Math.min(viewportHeight - 8, clip.bottom, rect.bottom) - 2;
      if (bottom - top < 24) { hide.push(c.element); continue; }
      const time = mode === 'overview' ? hoverUs() ?? hover.timeUs : hover.cursorTimeUs ?? hover.timeUs;
      const geometry = plotGeometry(rect.width);
      let x = rect.left + geometry.gutter + (time - range.start) / Math.max(1, range.end - range.start) * geometry.plotW;
      const anchor = individualAnchors.get(c.element);
      // Keep the card within reach while the pointer crosses the space beside it.
      if (!c.element.hidden && anchor !== undefined && clientX !== null && pointerY !== null && Math.abs(clientX - anchor) <= ANALYSIS_CARD_SIDE_GAP) {
        const box = c.element.getBoundingClientRect();
        if (pointerY >= box.top && pointerY <= box.bottom &&
            (clientX >= anchor && clientX < box.left || clientX <= anchor && clientX > box.right)) x = anchor;
      }
      individualAnchors.set(c.element, x);
      const centerY = stack || pointerY == null ? (top + bottom) / 2 : pointerY;
      pending.push({ element: c.element, x, height: 0, width: 0, preferredTop: 0, order: rect.top, top, bottom, centerY });
    }
    // Read all natural widths in one pass, then all wrapped heights in a
    // second pass. The number of forced layouts is independent of card count.
    for (const element of hide) element.hidden = true;
    for (const { element } of pending) { element.hidden = false; element.style.width = ''; }
    for (const { element } of pending) {
      const kind = element.dataset.diagram!;
      widths.set(kind, Math.max(widths.get(kind) ?? 0, element.offsetWidth));
    }
    for (const item of pending) {
      item.width = widths.get(item.element.dataset.diagram!)!;
      item.element.style.width = item.width + 'px';
    }
    for (const item of pending) {
      item.height = item.element.offsetHeight;
      const preferred = item.centerY - item.height / 2;
      item.preferredTop = item.height <= item.bottom - item.top ? Math.max(item.top, Math.min(item.bottom - item.height, preferred)) : preferred;
    }
    pending.sort((a, b) => a.order - b.order);
    const layout = layoutAnalysisCards(pending, 8, viewportHeight - 8);
    const wasScrollable = individualLayer.classList.contains('is-scrollable');
    individualLayer.classList.toggle('is-scrollable', layout.scroll);
    if (!layout.scroll || !wasScrollable) individualLayer.scrollTop = 0;
    for (const [i, item] of pending.entries()) {
      placeAnalysisCard(item.element, item.x, layout.tops[i] - parentTop, item.width, item.height, parentTop, peer, viewportWidth, viewportHeight);
    }
  }

  function positionFloat(x: number) {
    if (holdingCard()) return;
    if (chartHoverStyle() === 'separate') positionIndividualCards(x);
    else card.position(x);
  }

  /** 区间编辑器开合或移动后重算卡片避让：与视口两个拖拽面板同一契约。 */
  function refreshCardAvoidance() {
    const x = lastClientX() ?? canvas.getBoundingClientRect().left + fracToPx(hoverUs() ?? 0);
    positionFloat(x);
  }

  function renderIndividual(snapshot: InspectionState, x: number | null) {
    const hover = sharedHover()!;
    const activeDiagrams = diagrams();
    cardEl.hidden = true;
    if (overviewVisible()) { overviewCard.render(snapshot, null); overviewCard.element.dataset.hoverTime = String(hover.timeUs); }
    for (const { mode, slot, host, panel, abort } of detailPanels()) {
      const kind = mode === 'quality' ? 'quality' : mode === 'references' ? 'references' : 'nalu';
      const group: CardGroup = `${kind}:${slot}`;
      let floating = individualCards.get(group);
      if (!floating) {
        floating = installFloatingAnalysisCard(host.querySelector('canvas')!, abort.signal, () => cardGroupBounds(group) ?? host.getBoundingClientRect(), true, avoid);
        floating.element.classList.add('analysis-view-card'); floating.element.dataset.diagram = kind; floating.element.dataset.slot = slot;
        floating.managePosition(individualLayer);
        individualCards.set(group, floating);
        const element = floating.element;
        watchCard(element, abort.signal);
        abort.signal.addEventListener('abort', () => {
          if (hoveredCard === element) { hoveredCard = null; crossing = false; }
          individualCards.delete(group);
        }, { once: true });
      }
      floating.element.replaceChildren(panel.details(trackHover(slot, hover, snapshot), { size: activeDiagrams.has('nalu-size'), types: activeDiagrams.has('nalu-types') }).element);
      floating.element.dataset.hoverTime = String(hover.timeUs);
    }
    positionIndividualCards(x);
  }

  function renderCombined(snapshot: InspectionState, x: number | null) {
    if (holdingCard()) return;
    pointerX = x;
    if (chartHoverStyle() === 'separate') { renderIndividual(snapshot, x); return; }
    hideIndividualCards();
    const hover = sharedHover()!;
    const activeDiagrams = diagrams();
    const currentTracks = tracks();
    // Reuse canonical metric formatting, but keep each track's readouts together.
    overviewCard.render(snapshot, null); overviewCard.element.hidden = true;
    const overview = overviewCard.element.querySelector<HTMLTableElement>('.analysis-overview-grid')!;
    cardEl.replaceChildren(); cardEl.hidden = false;
    const modes: BitstreamDiagram[] = [];
    if (activeDiagrams.has('quality')) modes.push('quality');
    if (activeDiagrams.has('nalu-size')) modes.push('nalu-size'); else if (activeDiagrams.has('nalu-types')) modes.push('nalu-types');
    if (activeDiagrams.has('references')) modes.push('references');
    const widths = [...(overviewVisible() ? [180] : []), ...modes.map(mode => mode === 'quality' ? 268 : mode === 'references' ? 240 : 250)];
    for (const [index, track] of snapshot.tracks.entries()) {
      const row = document.createElement('article'); row.className = 'analysis-track-details'; row.dataset.slot = track.slot;
      const heading = document.createElement('div'); heading.className = 'analysis-card-track';
      const badge = analysisTrackBadge(track.slot);
      const name = document.createElement('span'); name.textContent = currentTracks.find(entry => entry.slot === track.slot)?.name ?? ''; name.className = 'analysis-card-track-name';
      const time = document.createElement('span'); time.className = 'analysis-card-track-time';
      let hitTimeUs = overviewVisible() ? track.reference?.axisUs : undefined;
      let hitTimeRange: { startUs: number; endUs: number } | undefined;
      heading.append(badge, name, time); row.append(heading);
      const grid = document.createElement('div'); grid.className = 'analysis-combined-grid'; row.append(grid);
      if (overviewVisible()) {
        const part = document.createElement('section'); part.className = 'analysis-card-section'; part.dataset.diagram = 'overview';
        const title = document.createElement('strong'); title.textContent = t(msg('analysis.streamSection', '码流'));
        const table = document.createElement('table'); table.className = 'fl-grid analysis-stream-grid';
        const cols = document.createElement('colgroup'); cols.append(document.createElement('col'), document.createElement('col')); cols.firstElementChild!.className = 'analysis-card-label-col'; table.append(cols);
        const body = table.createTBody();
        for (const metric of overview.tBodies[0].rows) {
          const clone = metric.cloneNode(true) as HTMLTableRowElement;
          for (let i = clone.cells.length - 1; i > 0; i--) if (i !== index + 1) clone.deleteCell(i);
          body.append(clone);
        }
        part.append(title, table); grid.append(part);
      }
      for (const mode of modes) {
        const entry = deepFor(mode, track.slot); if (!entry) continue;
        const part = document.createElement('section'); part.className = 'analysis-card-section'; part.dataset.diagram = mode; part.dataset.slot = track.slot;
        const title = document.createElement('strong');
        title.textContent = mode === 'quality' ? t(msg('analysis.subjectiveQuality', '主观质量'))
          : mode === 'references' ? t(msg('analysis.referenceSection', '帧参考')) : 'NALU';
        const { element: contents, timeUs, timeRange } = entry.panel.details(trackHover(track.slot, hover, snapshot), {
          size: activeDiagrams.has('nalu-size'), types: activeDiagrams.has('nalu-types'), header: false,
        });
        if (timeUs !== undefined) hitTimeUs = timeUs;
        if (timeRange) hitTimeRange = timeRange;
        part.append(title, contents); grid.append(part);
      }
      if (hitTimeUs === undefined && hitTimeRange) {
        time.dataset.hitTime = '';
        time.dataset.hitRange = `${hitTimeRange.startUs}:${hitTimeRange.endUs}`;
        time.classList.add('is-range');
        time.textContent = `${formatAxis(hitTimeRange.startUs)}–${formatAxis(hitTimeRange.endUs)} ${snapshot.axis.toUpperCase()}`;
      } else {
        showTrackTime(time, track.slot, hitTimeUs, snapshot.axis);
      }
      cardEl.append(row);
    }
    cardEl.style.setProperty('--combined-card-width', `${widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * 14 + 24}px`);
    cardEl.dataset.hoverTime = String(hover.timeUs);
    card.position(x ?? canvas.getBoundingClientRect().left + fracToPx(hoverUs() ?? snapshot.inspectionTimeUs));
  }

  window.addEventListener(CHART_HOVER_STYLE_EVENT, () => {
    hideIndividualCards(); cardEl.hidden = true;
    const active = activeInspection();
    if (sharedHover() && active) renderCombined(active, lastClientX());
  }, { signal });
  let positionFrame = 0;
  function requestPosition() {
    if (positionFrame || !sharedHover() || chartHoverStyle() !== 'separate') return;
    positionFrame = requestAnimationFrame(() => { positionFrame = 0; positionIndividualCards(); });
  }
  signal.addEventListener('abort', () => cancelAnimationFrame(positionFrame), { once: true });
  charts.addEventListener('scroll', requestPosition, { signal, capture: true });
  section.addEventListener('keydown', event => { if (event.key === 'Escape' && !pinned()) clearSharedHover(); }, { signal });

  return {
    cardEl,
    reset: () => { frameNumbers.clear(); card.reset(); },
    hideAll: () => { crossing = false; hoveredCard = null; pointerX = null; cardEl.hidden = true; hideIndividualCards(); },
    contains: hoverCardsContain,
    inGap,
    text: cardText,
    visibleCard,
    positionIndividual: requestPosition,
    positionFloat,
    refreshAvoidance: refreshCardAvoidance,
    renderCombined,
  };
}
