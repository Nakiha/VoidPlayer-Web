import { t, msg, onLanguageChange } from '../i18n.ts';
/** Shared top-layer menu behavior for choices and actions. */
export function installMenu(button: HTMLElement, menu: HTMLElement, options: {
  align?: 'start' | 'end';
  trigger?: 'manual';
  invoker?: () => HTMLElement | undefined;
  anchor?: () => DOMRect;
  columns?: number;
  selected?: () => HTMLButtonElement | undefined;
  bounds?: () => DOMRect | undefined;
  canOpen?: () => boolean;
  closeOnSelect?: boolean;
} = {}) {
  const lifecycle = new AbortController();
  const events = { signal: lifecycle.signal };
  menu.classList.add('popup-menu');
  menu.setAttribute('popover', 'auto');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', button.getAttribute('aria-label') ?? t(msg('menu.actions', '操作')));
  onLanguageChange(() => menu.setAttribute('aria-label', button.getAttribute('aria-label') ?? t(msg('menu.actions', '操作'))), lifecycle.signal);
  if (options.trigger !== 'manual') {
    button.setAttribute('aria-controls', menu.id);
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
  }
  const expanded = (value: boolean) => { if (options.trigger !== 'manual') button.setAttribute('aria-expanded', String(value)); };
  const returnFocus = () => (options.invoker?.() ?? button).focus({ preventScroll: true });
  // Safari versions without discrete top-layer transitions need a visual-only
  // copy while the real popover closes and returns focus immediately.
  const nativeExit = CSS.supports('overlay', 'auto') && CSS.supports('transition-behavior', 'allow-discrete');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let exitSurface: HTMLElement | undefined;
  const clearExit = () => { exitSurface?.remove(); exitSurface = undefined; };
  menu.addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState !== 'closed' || nativeExit || reducedMotion.matches) return;
    clearExit();
    const rect = menu.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scrollTop = menu.scrollTop, scrollLeft = menu.scrollLeft;
    const surface = menu.cloneNode(true) as HTMLElement;
    surface.removeAttribute('id');
    for (const element of surface.querySelectorAll('[id]')) element.removeAttribute('id');
    surface.dataset.menuExitFor = menu.id;
    surface.inert = true; surface.setAttribute('aria-hidden', 'true'); surface.setAttribute('popover', 'manual');
    Object.assign(surface.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, pointerEvents: 'none', transition: 'none' });
    menu.parentElement!.append(surface); exitSurface = surface;
    // Wait for native dismissal to finish, then paint the exit surface in the next frame.
    requestAnimationFrame(() => {
      if (exitSurface !== surface || !menu.isConnected) { surface.remove(); return; }
      surface.showPopover(); surface.scrollTop = scrollTop; surface.scrollLeft = scrollLeft;
      const fade = surface.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'ease-out', fill: 'forwards' });
      void fade.finished.then(() => { surface.remove(); if (exitSurface === surface) exitSurface = undefined; }).catch(() => surface.remove());
    });
  }, events);
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  let positionFrame: number | undefined;
  const cancelPosition = () => { if (positionFrame !== undefined) cancelAnimationFrame(positionFrame); positionFrame = undefined; };
  const close = () => { cancelPosition(); if (menu.matches(':popover-open')) menu.hidePopover(); expanded(false); };
  const position = () => {
    const rect = options.anchor?.() ?? button.getBoundingClientRect();
    const bounds = options.bounds?.() ?? new DOMRect(0, 0, innerWidth, innerHeight);
    const invoker = options.invoker?.() ?? button;
    const source = invoker.getBoundingClientRect();
    let visible = invoker.isConnected && source.width > 0 && source.height > 0
      && source.bottom > bounds.top && source.top < bounds.bottom && source.right > bounds.left && source.left < bounds.right;
    for (let parent = invoker.parentElement; visible && parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), clip = parent.getBoundingClientRect();
      if (/auto|scroll|hidden|clip/.test(style.overflowY) && (source.bottom <= clip.top || source.top >= clip.bottom)) visible = false;
      if (/auto|scroll|hidden|clip/.test(style.overflowX) && (source.right <= clip.left || source.left >= clip.right)) visible = false;
    }
    if (!visible) { close(); return false; }
    menu.style.setProperty('--menu-trigger-width', `${Math.max(0, Math.min(rect.width, bounds.width - 8))}px`);
    const left = options.align === 'end' ? rect.right - menu.offsetWidth : rect.left;
    const top = rect.bottom + menu.offsetHeight + 8 <= bounds.bottom ? rect.bottom + 4 : rect.top - menu.offsetHeight - 4;
    menu.style.left = `${Math.max(bounds.left + 4, Math.min(bounds.right - menu.offsetWidth - 4, left))}px`;
    menu.style.top = `${Math.max(bounds.top + 4, Math.min(bounds.bottom - menu.offsetHeight - 4, top))}px`;
    return true;
  };
  const schedulePosition = () => {
    if (!menu.matches(':popover-open') || positionFrame !== undefined) return;
    positionFrame = requestAnimationFrame(() => { positionFrame = undefined; if (menu.matches(':popover-open')) position(); });
  };
  let openedWidth = 0, openedHeight = 0;
  const open = (last = false) => {
    if (button.matches(':disabled') || options.canOpen?.() === false) return;
    clearExit(); expanded(true);
    openedWidth = innerWidth;
    openedHeight = innerHeight;
    menu.showPopover();
    if (!position()) return;
    const enabled = items();
    (last ? enabled.at(-1) : options.selected?.() ?? enabled[0])?.focus();
  };
  if (options.trigger !== 'manual') bindMenuTrigger(button, menu, open, close, lifecycle.signal);
  menu.addEventListener('keydown', e => {
    const enabled = items();
    const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const columns = options.columns ?? 1;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', ...(columns > 1 ? ['ArrowLeft', 'ArrowRight'] : [])].includes(e.key)) {
      e.preventDefault();
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1 : (index + (e.key === 'ArrowDown' ? columns : e.key === 'ArrowUp' ? -columns : e.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length;
      enabled[next]?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      close(); returnFocus();
    }
  }, events);
  // Close before the action, so a dialog opened by the action keeps its focus.
  menu.addEventListener('click', e => {
    if (options.closeOnSelect !== false && (e.target as Element).closest('button:not(:disabled)')) { close(); returnFocus(); }
  }, { ...events, capture: true });
  menu.addEventListener('toggle', () => { const open = menu.matches(':popover-open'); expanded(open); if (!open) cancelPosition(); }, events);
  document.addEventListener('scroll', event => {
    if (event.target instanceof Node && !menu.contains(event.target)) schedulePosition();
  }, { ...events, capture: true, passive: true });
  const observer = new ResizeObserver(schedulePosition);
  observer.observe(button); observer.observe(menu);
  window.addEventListener('resize', () => {
    // WebKit can report another resize when focus enters a popover, even at the same viewport size.
    if (menu.matches(':popover-open')) {
      if (openedWidth !== innerWidth || openedHeight !== innerHeight) close();
      else schedulePosition();
    }
    clearExit();
  }, events);
  reducedMotion.addEventListener('change', clearExit, events);
  button.closest('dialog')?.addEventListener('close', clearExit, events);
  button.closest('dialog')?.addEventListener('settings-pane-change', clearExit, events);
  return { open, close, dispose() { close(); clearExit(); observer.disconnect(); lifecycle.abort(); } };
}

/** Also used by compact track headers, which keep their inline layout. */
export function bindMenuTrigger(button: HTMLElement, menu: HTMLElement, open: (last?: boolean) => void, close: () => void, signal: AbortSignal) {
  const events = { signal };
  let pressedOpen = false;
  // Auto popovers light-dismiss on pointer release, before click is delivered.
  // Remember the press state so clicking the invoker cannot close then reopen it.
  button.addEventListener('pointerdown', () => { pressedOpen = menu.matches(':popover-open'); }, events);
  button.addEventListener('pointercancel', () => { pressedOpen = false; }, events);
  button.addEventListener('click', e => {
    const wasOpen = (e.detail > 0 && pressedOpen) || menu.matches(':popover-open');
    pressedOpen = false;
    if (wasOpen) close(); else open();
  }, events);
  button.addEventListener('keydown', e => {
    pressedOpen = false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(e.key === 'ArrowUp'); }
  }, events);
}
