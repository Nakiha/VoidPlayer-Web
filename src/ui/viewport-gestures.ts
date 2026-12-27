import type { ViewportTrace } from './viewport-trace.ts';
import { SLOTS } from '../../shared/review/model.ts';
import type { ReviewSession } from '../session.ts';
import { log } from '../logging/log.ts';
import { Viewport, WheelGesture, type WheelBehavior, ZOOM_MIN, ZOOM_MAX, normalizeWheelDelta, wheelZoomFactor } from '../../shared/presentation/viewport.ts';

export type ViewportGestureDeps = {
  $<T extends Element = HTMLElement>(id: string): T;
  signal: AbortSignal;
  screens: HTMLElement;
  trace?: ViewportTrace;
  viewport: Viewport;
  session: ReviewSession;
  getTrigger(): string;
  wheelBehavior(): WheelBehavior;
  applyViewTransform(): void;
  zoomAnchor(target: Element | null, clientX: number, clientY: number): { x: number; y: number };
  syncSplitGeometry(): void;
  syncZoomSelect(loaded: boolean): void;
  render(): void;
  annotationActive?(): boolean;
  cancelAnnotationGesture?(): void;
};

// Viewport gestures (desktop parity): right-drag pans, wheel/pinch zooms at the
// cursor, trackpad two-finger scroll pans. Pan/zoom are shared by both tracks.
export function installViewportGestures(deps: ViewportGestureDeps) {
  const { $, screens, signal, viewport, session, trace, getTrigger, applyViewTransform, zoomAnchor, syncSplitGeometry, syncZoomSelect, render } = deps;

  let gestureLogTimer: ReturnType<typeof setTimeout> | undefined;
  // Safari.app has been observed leaving stale composited tiles ("trails") in the
  // stage area after zoom/pan gestures on a transformed canvas. Not reproducible
  // in Playwright WebKit; as a mitigation, force the view to re-composite once
  // when a gesture settles.
  let flushFrame: number | null = null;
  function flushView() {
    if (flushFrame !== null) return;
    flushFrame = requestAnimationFrame(() => {
      trace?.settle();
      screens.style.transform = 'translateZ(0)';
      flushFrame = requestAnimationFrame(() => { screens.style.transform = ''; flushFrame = null; });
    });
  }
  function logViewSettled(msg: string) {
    clearTimeout(gestureLogTimer);
    gestureLogTimer = setTimeout(() => {
      log.info('ui', msg, { zoom: Math.round(viewport.zoom * 1000) / 1000, offsetX: Math.round(viewport.offsetX), offsetY: Math.round(viewport.offsetY), trigger: getTrigger() });
      flushView();
    }, 400);
  }

  const wheelGesture = new WheelGesture();
  let viewFrame: number | null = null, pendingSplitX: number | null = null;
  let pendingPanX = 0, pendingPanY = 0, zoomChanged = false;
  function paintPendingView() {
    viewFrame = null;
    if (pendingPanX || pendingPanY) viewport.panBy(pendingPanX, pendingPanY);
    pendingPanX = pendingPanY = 0;
    if (pendingSplitX !== null) {
      const rect = screens.getBoundingClientRect();
      if (rect.width > 0) {
        viewport.setSplitPos((pendingSplitX - rect.left) / rect.width);
        syncSplitGeometry();
      }
      pendingSplitX = null;
    }
    applyViewTransform();
    if (zoomChanged && session.trackCount) syncZoomSelect(true);
    zoomChanged = false;
  }
  function scheduleView() {
    if (viewFrame === null) viewFrame = requestAnimationFrame(paintPendingView);
  }
  function flushPendingView() {
    if (viewFrame === null) return;
    cancelAnimationFrame(viewFrame);
    paintPendingView();
  }

  function applyZoom(event: Event & { clientX?: number; clientY?: number; scale?: number }, factor: number) {
    const anchor = zoomAnchor(event.target as Element | null, event.clientX ?? 0, event.clientY ?? 0);
    const changed = viewport.zoomAt(factor, anchor.x, anchor.y);
    trace?.input(event.type === 'wheel' ? 'wheel-zoom' : 'pinch', event, changed ? 'apply' : 'unchanged');
    if (!changed) return false;
    zoomChanged = true;
    scheduleView();
    // At 1× the picture snaps home, including its offscreen recovery control.
    if (viewport.zoom === ZOOM_MIN && !pendingPanX && !pendingPanY) flushPendingView();
    return true;
  }

  // Capture before the drawing SVG: a second finger changes ownership of the
  // whole contact sequence, including a stroke that has already started.
  const touches = new Map<number, { x: number; y: number }>();
  let touchStage: HTMLElement | null = null, touchNavigating = false;
  let touchBase: { x: number; y: number; distance: number; zoom: number; offsetX: number; offsetY: number; anchorX: number; anchorY: number };
  function touchGeometry() {
    const [a, b] = [...touches.values()];
    return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(b.x - a.x, b.y - a.y) }
      : { ...a, distance: 0 };
  }
  function rebaseTouch() {
    if (!touches.size) return;
    const geometry = touchGeometry(), anchor = zoomAnchor(touchStage, geometry.x, geometry.y);
    touchBase = { ...geometry, zoom: viewport.zoom, offsetX: viewport.offsetX, offsetY: viewport.offsetY, anchorX: anchor.x, anchorY: anchor.y };
  }
  screens.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' || !session.trackCount) return;
    const target = e.target as Element;
    const stage = target.closest<HTMLElement>('.frame-stage');
    if (!stage || target.closest('button, input, label, a, select')) return;
    flushPendingView();
    if (!touches.size) { touchStage = stage; touchNavigating = !deps.annotationActive?.(); }
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size > 1) { deps.cancelAnnotationGesture?.(); touchNavigating = true; }
    rebaseTouch();
    if (!touchNavigating) return;
    e.preventDefault(); e.stopPropagation();
    stage.setPointerCapture(e.pointerId);
    trace?.input('touch-start', e, 'boundary');
  }, { capture: true, signal });
  screens.addEventListener('pointermove', e => {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!touchNavigating) return;
    e.preventDefault(); e.stopPropagation();
    // In annotation mode a remaining finger stays reserved until every finger
    // lifts. It must neither draw nor make an unexpected one-finger pan.
    if (touches.size === 1 && deps.annotationActive?.()) return;
    const after = touchGeometry();
    // Absolute distance avoids accumulating clamp error when the browser emits
    // the two pointer movements separately at the minimum/maximum zoom.
    const zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, touchBase.distance > 0 ? touchBase.zoom * after.distance / touchBase.distance : touchBase.zoom));
    const factor = zoom / touchBase.zoom;
    zoomChanged = zoomChanged || zoom !== viewport.zoom;
    viewport.apply({ zoom,
      offsetX: factor * touchBase.offsetX + (1 - factor) * touchBase.anchorX + after.x - touchBase.x,
      offsetY: factor * touchBase.offsetY + (1 - factor) * touchBase.anchorY + after.y - touchBase.y });
    trace?.input('touch-view', e, 'apply');
    scheduleView();
  }, { capture: true, signal });
  function endTouch(e: PointerEvent) {
    if (!touches.has(e.pointerId)) return;
    if (touchNavigating) { e.preventDefault(); e.stopPropagation(); }
    touches.delete(e.pointerId);
    flushPendingView();
    if (touches.size) { rebaseTouch(); return; }
    touchStage = null; touchNavigating = false;
    logViewSettled('Touch viewport adjustment');
  }
  screens.addEventListener('pointerup', endTouch, { capture: true, signal });
  screens.addEventListener('pointercancel', endTouch, { capture: true, signal });
  screens.addEventListener('lostpointercapture', endTouch, { capture: true, signal });

  // `contextmenu` may target the element under the pointer rather than the
  // captured stage in some browser/input sequences. Keep a short, gesture-
  // scoped document guard through pointerup so a release over another part of
  // the page cannot open the browser's page context menu.
  let activePanPointer: number | null = null;
  let suppressPanContextMenu = false;
  let contextMenuExpiry: ReturnType<typeof setTimeout> | undefined;
  function clearPanContextMenuSuppression() {
    suppressPanContextMenu = false;
    clearTimeout(contextMenuExpiry);
    contextMenuExpiry = undefined;
  }
  document.addEventListener('pointerdown', () => {
    if (activePanPointer === null && suppressPanContextMenu) clearPanContextMenuSuppression();
  }, { capture: true, signal });
  document.addEventListener('keydown', () => {
    if (activePanPointer === null && suppressPanContextMenu) clearPanContextMenuSuppression();
  }, { capture: true, signal });
  document.addEventListener('contextmenu', e => {
    if (!suppressPanContextMenu) return;
    e.preventDefault();
    clearPanContextMenuSuppression();
  }, { capture: true, signal });

  for (const slot of SLOTS) {
    const stage = $(`stage-${slot}`);
    stage.addEventListener('contextmenu', e => e.preventDefault(), { signal });
    let pan: { pointer: number; x: number; y: number; moved: boolean } | null = null;
    stage.addEventListener('pointerdown', e => {
      if (e.button === 0 && session.trackCount && !(e.target as Element).closest('button, input, label, a, select, [contenteditable="true"]')) {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused.matches('input[type="range"], [role="slider"], [role="separator"], [role="scrollbar"], #source-activity-tracks [role="tab"], .analysis-charts canvas')) {
          focused.blur();
        }
      }
      if (e.button !== 2 || !session.trackCount) return;
      e.preventDefault();
      pan = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      activePanPointer = e.pointerId;
      document.documentElement.classList.add('panning-viewport');
      suppressPanContextMenu = true;
      clearTimeout(contextMenuExpiry);
      contextMenuExpiry = undefined;
      trace?.input('drag-start', e, 'boundary', slot);
      stage.setPointerCapture(e.pointerId);
    }, { signal });
    signal.addEventListener('abort', () => {
      if (pan && stage.hasPointerCapture(pan.pointer)) stage.releasePointerCapture(pan.pointer);
      pan = null;
    }, { once: true });
    const movePan = (e: PointerEvent) => {
      if (!pan || pan.pointer !== e.pointerId) return;
      const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
      if (!dx && !dy) return;
      trace?.input('drag', e, 'apply', slot);
      pan.x = e.clientX;
      pan.y = e.clientY;
      if (pan.moved) {
        pendingPanX += dx; pendingPanY += dy;
        scheduleView();
      } else {
        pan.moved = true;
        viewport.panBy(dx, dy);
        applyViewTransform();
      }
    };
    stage.addEventListener('pointermove', movePan, { signal });
    const endPan = (e: PointerEvent) => {
      if (!pan || pan.pointer !== e.pointerId) return;
      trace?.input(e.type, e, 'boundary', slot);
      flushPendingView();
      pan = null;
      activePanPointer = null;
      document.documentElement.classList.remove('panning-viewport');
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      if (suppressPanContextMenu) {
        contextMenuExpiry = setTimeout(clearPanContextMenuSuppression, 500);
      }
      log.info('ui', '视口平移', { offsetX: Math.round(viewport.offsetX), offsetY: Math.round(viewport.offsetY) });
      flushView();
    };
    stage.addEventListener('pointerup', endPan, { signal });
    stage.addEventListener('pointercancel', endPan, { signal });
    stage.addEventListener('lostpointercapture', endPan, { signal });
    window.addEventListener('blur', () => { if (pan) endPan({ pointerId: pan.pointer, type: 'blur' } as PointerEvent); }, { signal });
  }

  screens.addEventListener('wheel', e => {
    if (!session.trackCount) return;
    e.preventDefault();
    const intent = wheelGesture.classify(e, deps.wheelBehavior());
    if (intent === 'pan') {
      const dx = -normalizeWheelDelta(e.deltaX, e.deltaMode);
      const dy = -normalizeWheelDelta(e.deltaY, e.deltaMode);
      trace?.input('wheel-pan', e, 'apply');
      viewport.panBy(dx, dy);
      scheduleView();
      logViewSettled('触控板滚动平移');
      return;
    }
    const factor = wheelZoomFactor(e.deltaY, e.deltaMode, e.ctrlKey);
    if (applyZoom(e, factor)) logViewSettled('视口缩放');
  }, { passive: false, signal });

  // Safari delivers trackpad pinch as gesture events instead of ctrl+wheel.
  let gestureScale = 1;
  for (const type of ['gesturestart', 'gesturechange', 'gestureend'] as const) {
    screens.addEventListener(type, e => {
      e.preventDefault();
      if (touches.size) return; // iOS can also emit native pinch events for these contacts.
      const event = e as Event & { scale?: number; clientX?: number; clientY?: number };
      const scale = event.scale ?? 1;
      if (type === 'gesturestart') { gestureScale = scale; return; }
      if (type === 'gestureend') { logViewSettled('视口缩放'); return; }
      if (!session.trackCount) { gestureScale = scale; return; }
      applyZoom(event, scale / gestureScale);
      gestureScale = scale;
    }, { signal });
  }

  // Drag and keyboard updates share the grip bounds in syncSplitGeometry.
  const divider = $<HTMLElement>('divider');
  let dividerDrag: number | null = null;
  divider.addEventListener('mousedown', e => e.preventDefault(), { signal });
  divider.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (document.activeElement === divider) divider.blur();
    dividerDrag = e.pointerId;
    divider.setPointerCapture(e.pointerId);
  }, { signal });
  divider.addEventListener('pointermove', e => {
    if (dividerDrag !== e.pointerId) return;
    pendingSplitX = e.clientX;
    scheduleView();
  }, { signal });
  const endDividerDrag = (e: PointerEvent) => {
    if (dividerDrag !== e.pointerId) return;
    dividerDrag = null;
    flushPendingView();
    if (document.activeElement === divider) divider.blur();
    log.info('ui', '分割线拖拽结束', { splitPos: Math.round(viewport.splitPos * 1000) / 1000 });
  };
  divider.addEventListener('pointerup', endDividerDrag, { signal });
  divider.addEventListener('pointercancel', endDividerDrag, { signal });
  divider.addEventListener('lostpointercapture', endDividerDrag, { signal });
  divider.addEventListener('keydown', e => {
    if (e.code !== 'ArrowLeft' && e.code !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    viewport.setSplitPos(viewport.splitPos + (e.code === 'ArrowRight' ? 0.05 : -0.05), true);
    syncSplitGeometry();
    applyViewTransform();
    log.info('ui', '分割线键盘调整', { splitPos: Math.round(viewport.splitPos * 1000) / 1000, trigger: 'keyboard' });
  }, { signal });

  $('arrangement').addEventListener('click', () => {
    viewport.apply({ arrangement: viewport.arrangement === 'grid' ? 'horizontal' : 'grid', mode: 'side-by-side' });
    render();
  }, { signal });
  for (const button of document.querySelectorAll<HTMLButtonElement>('#layout-mode button')) {
    button.addEventListener('click', () => {
      const mode = button.dataset.mode as Viewport['mode'];
      if (viewport.mode === mode) return;
      viewport.setMode(mode);
      log.info('ui', '切换布局模式', { mode, trigger: getTrigger() });
      render();
    }, { signal });
  }
  signal.addEventListener('abort', () => {
    if (viewFrame !== null) cancelAnimationFrame(viewFrame);
    if (flushFrame !== null) cancelAnimationFrame(flushFrame);
    clearTimeout(gestureLogTimer);
    clearPanContextMenuSuppression();
    screens.style.transform = '';
    document.documentElement.classList.remove('panning-viewport');
    for (const id of touches.keys()) if (touchStage?.hasPointerCapture(id)) touchStage.releasePointerCapture(id);
    touches.clear();
    if (dividerDrag !== null && divider.hasPointerCapture(dividerDrag)) divider.releasePointerCapture(dividerDrag);
  }, { once: true });
}
