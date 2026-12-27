import { splitPixelGeometry, type Viewport } from '../../shared/presentation/viewport.ts';
import type { Slot } from '../../shared/review/model.ts';
import { msg, onLanguageChange, t } from '../i18n.ts';
import { log } from '../logging/log.ts';

const hoverMs = 2000, dragThreshold = 4;
const wipeWidth = 12, buttonSize = 32, edgeGap = 4;
const gripInset = wipeWidth / 2 + edgeGap, buttonInset = buttonSize / 2 + edgeGap;
type SplitControls = {
  divider: HTMLElement;
  screens: HTMLElement;
  viewport: Viewport;
  slots(): Slot[];
  applyViewTransform(): void;
  signal: AbortSignal;
};

/** The two inclusive ABI endpoints expose one entire frame. The handle keeps
 * its last interior position, so neither a click nor Escape requires a seek. */
export function installSplitDivider({ divider, screens, viewport, slots, applyViewTransform, signal }: SplitControls) {
  const grip = divider.querySelector<HTMLElement>('.divider-grip')!;
  let hover: ReturnType<typeof setTimeout> | undefined;
  // The same border-box sizes drive CSS and pixel alignment. Changing the
  // control's role never needs to synchronously lay out the new shape.
  divider.style.setProperty('--divider-wipe-width', wipeWidth + 'px');
  divider.style.setProperty('--divider-button-size', buttonSize + 'px');
  let armed = false, anchor = .5;
  let pointer: { id: number; x: number; y: number; button: boolean; dragged: boolean } | null = null;
  let frame: number | null = null, pendingX: number | null = null;

  function full() { return !divider.hidden && viewport.mode === 'split' && (viewport.splitPos === 1 || viewport.splitPos === 0); }
  function cancelHover() {
    clearTimeout(hover);
    hover = undefined;
    armed = false;
  }
  function syncLabel() {
    const single = full(), button = single || armed;
    divider.dataset.control = single ? 'compare' : button ? 'ready' : 'wipe';
    divider.setAttribute('role', button ? 'button' : 'slider');
    if (button) {
      const [first, second] = slots();
      const current = viewport.splitPos === 1 ? first : second;
      const next = viewport.splitPos === 1 ? second : first;
      const label = single ? current : `${first}/${second}`;
      if (grip.textContent !== label) grip.textContent = label;
      if (single) grip.style.setProperty('--compare-fill', `var(--slot-${current.toLowerCase()})`);
      else grip.style.removeProperty('--compare-fill');
      divider.setAttribute('aria-label', single
        ? t(msg('split.showing', '正在显示轨道 {current}，点击切换到 {next}，拖动或按 Esc 恢复分屏'), { current, next })
        : t(msg('split.showFirst', '点击显示轨道 {first} 的完整画面，再次点击切换到 {second}'), { first, second }));
      for (const name of ['aria-valuenow', 'aria-valuemin', 'aria-valuemax']) divider.removeAttribute(name);
    } else {
      grip.textContent = '';
      grip.style.removeProperty('--compare-fill');
      divider.setAttribute('aria-label', t(msg('shell.splitPosition', '分割线位置')));
      divider.setAttribute('aria-valuemin', '0');
      divider.setAttribute('aria-valuemax', '100');
      divider.setAttribute('aria-valuenow', String(Math.round(viewport.splitPos * 100)));
    }
  }
  function cancelPaint() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    pendingX = null;
  }
  function syncSplitGeometry(bounds?: DOMRect) {
    if (divider.hidden) {
      cancelHover();
      cancelPaint();
      if (pointer && divider.hasPointerCapture(pointer.id)) divider.releasePointerCapture(pointer.id);
      pointer = null;
      syncLabel();
      return;
    }
    const rect = bounds ?? screens.getBoundingClientRect();
    const single = full();
    if (!single) {
      const min = rect.width > 0 ? Math.min(.5, gripInset / rect.width) : 0;
      if (!armed) viewport.setSplitPos(Math.max(min, Math.min(1 - min, viewport.splitPos)));
      anchor = viewport.splitPos;
    }
    syncLabel();
    const dpr = window.devicePixelRatio;
    const seam = splitPixelGeometry(anchor, rect.width, rect.left, dpr, gripInset);
    const handle = single || armed ? splitPixelGeometry(anchor, rect.width, rect.left, dpr, buttonInset) : seam;
    const cut = single ? (viewport.splitPos === 1 ? '100%' : '0%') : `${seam.x}px`;
    for (const [name, value] of [
      ['--split-x', cut], ['--split-handle-x', `${handle.x}px`],
      ['--split-line-shift', `${seam.x - handle.x}px`], ['--split-stroke-width', `${seam.strokeWidth}px`],
    ]) {
      if (screens.style.getPropertyValue(name) !== value) screens.style.setProperty(name, value);
    }
  }
  function show(position: number) {
    cancelHover();
    viewport.setSplitPos(position);
    syncSplitGeometry();
    applyViewTransform();
  }
  function toggle() { show(viewport.splitPos === 1 ? 0 : 1); }

  grip.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse' || event.buttons || pointer || divider.hidden || full() || armed) return;
    clearTimeout(hover);
    hover = setTimeout(() => {
      hover = undefined;
      if (pointer || divider.hidden || full()) return;
      armed = true;
      syncSplitGeometry();
    }, hoverMs);
  }, { signal });
  function leave() {
    if (pointer) return;
    const wasArmed = armed;
    cancelHover();
    if (wasArmed) syncSplitGeometry();
  }
  grip.addEventListener('pointerleave', leave, { signal });
  window.addEventListener('blur', leave, { signal });

  function paintDrag() {
    const x = pendingX;
    frame = null; pendingX = null;
    if (x === null || divider.hidden) return;
    const rect = screens.getBoundingClientRect();
    if (rect.width <= 0) return;
    // Exact endpoints are reserved for the switch. Normal dragging always
    // leaves a reachable grip, even when the captured pointer exits the view.
    const pos = (x - rect.left) / rect.width;
    viewport.setSplitPos(Math.max(Number.EPSILON, Math.min(1 - Number.EPSILON, pos)));
    syncSplitGeometry(rect);
    applyViewTransform();
  }
  divider.addEventListener('mousedown', event => event.preventDefault(), { signal });
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer) return;
    event.preventDefault();
    if (document.activeElement === divider) divider.blur();
    clearTimeout(hover);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, button: armed || full(), dragged: false };
    divider.setPointerCapture(event.pointerId);
  }, { signal });
  divider.addEventListener('pointermove', event => {
    if (!pointer || pointer.id !== event.pointerId) return;
    if (!pointer.dragged && pointer.button && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < dragThreshold) return;
    if (!pointer.dragged) {
      pointer.dragged = true;
      cancelHover();
      divider.dataset.control = 'wipe';
    }
    pendingX = event.clientX;
    if (frame === null) frame = requestAnimationFrame(paintDrag);
  }, { signal });
  function end(event: PointerEvent) {
    if (!pointer || pointer.id !== event.pointerId) return;
    const { dragged, button } = pointer;
    pointer = null;
    if (document.activeElement === divider) divider.blur();
    if (dragged) {
      if (frame !== null) { cancelAnimationFrame(frame); paintDrag(); }
      log.info('ui', '分割线拖拽结束', { splitPos: Math.round(viewport.splitPos * 1000) / 1000 });
    } else if (button && event.type === 'pointerup') toggle();
    else leave();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) divider.addEventListener(type, end, { signal });
  // Assistive technologies may synthesize a click without pointer events.
  divider.addEventListener('click', event => { if (event.detail === 0 && (armed || full())) toggle(); }, { signal });
  divider.addEventListener('keydown', event => {
    if (pointer) return;
    const key = event.code;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      show(Math.max(.001, Math.min(.999, anchor + (key === 'ArrowRight' ? .05 : -.05))));
    } else if (key === 'Enter' || (key === 'Space' && (armed || full()))) {
      if (!event.repeat) toggle();
    } else if (key === 'Escape' && (armed || full())) show(anchor);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }, { signal });
  onLanguageChange(syncLabel, signal);
  signal.addEventListener('abort', () => {
    cancelHover();
    cancelPaint();
    if (pointer && divider.hasPointerCapture(pointer.id)) divider.releasePointerCapture(pointer.id);
    pointer = null;
  }, { once: true });
  return syncSplitGeometry;
}
