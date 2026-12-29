import { t, msg, onLanguageChange } from '../i18n.ts';
import { icon } from './icons.ts';
import { cssDurationMs } from './css-time.ts';

export type ToastKind = 'info' | 'warning' | 'error';

export type ToastAction = { label: string | (() => string); onClick: () => void };

export type ToastOptions = {
  /** 'info' auto-dismisses; 'warning' and 'error' stay until closed unless durationMs is set. */
  kind?: ToastKind;
  /** Auto-dismiss delay. 0 or negative disables it. Defaults: info 5000, warning/error 0. */
  durationMs?: number;
  action?: ToastAction;
  actions?: ToastAction[];
};

const DEFAULT_DURATION: Record<ToastKind, number> = { info: 5000, warning: 0, error: 0 };

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const exitDuration = (stack: HTMLElement) =>
  reducedMotion() ? 0 : cssDurationMs(getComputedStyle(stack).getPropertyValue('--toast-exit-duration'));

/** Shared toast stack handle (owned once, reused by notifiers). */
export type ToastStack = Pick<ReturnType<typeof installToasts>, 'show' | 'stack'>;

/** Liquid-glass toast stack. Vertical layout, never overlapping; fast enter,
 *  animated exit. Returns a controller; each show() returns its dismiss. */
export function installToasts(signal?: AbortSignal) {
  const stack = document.createElement('div');
  stack.className = 'toast-stack';
  stack.popover = 'manual';
  stack.setAttribute('aria-live', 'polite');
  document.body.append(stack);
  let disposed = false;
  // A top-layer popover escapes the dialog backdrop. It must also belong to
  // the active modal so its buttons are not made inert by showModal().
  function raise() {
    if (disposed) return;
    const modal = [...document.querySelectorAll<HTMLDialogElement>('dialog:modal')].filter(dialog => dialog.open).at(-1);
    const parent = modal ?? document.body;
    const focused = stack.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    if (stack.matches(':popover-open')) stack.hidePopover();
    if (stack.parentElement !== parent) parent.append(stack);
    if (stack.childElementCount) stack.showPopover();
    focused?.focus({ preventScroll: true });
  }
  const dialogs = new MutationObserver(records => {
    if (records.some(record => record.target instanceof HTMLDialogElement)) raise();
  });
  dialogs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  const onToggle = (event: Event) => {
    // Closing a modal can dismiss its descendant popovers in a later task,
    // even after the stack has moved back to body. Restore pending notices.
    if (event.target === stack && stack.childElementCount && !stack.matches(':popover-open')) raise();
    if (event.target !== stack && event.target instanceof HTMLElement && event.target.matches(':popover-open')) raise();
  };
  document.addEventListener('toggle', onToggle, true);
  const onClose = (event: Event) => { if (event.target instanceof HTMLDialogElement) raise(); };
  document.addEventListener('close', onClose, true);
  function remove(el: HTMLElement) {
    el.dispatchEvent(new Event('toast-remove'));
    el.remove();
    if (!stack.childElementCount && stack.matches(':popover-open')) stack.hidePopover();
  }

  function dismiss(el: HTMLElement, timer: ReturnType<typeof setTimeout> | undefined) {
    if (disposed || el.dataset.leaving) return;
    el.dataset.leaving = '';
    clearTimeout(timer);
    const ms = exitDuration(stack);
    el.classList.remove('toast-enter');
    if (!ms) { remove(el); return; }
    // Collapse in place so the toasts below glide up instead of jumping:
    // the leaving toast keeps its height explicitly, then shrinks to zero
    // (absorbing its flex gap via a negative margin) before removal.
    const gap = Number.parseFloat(getComputedStyle(stack).gap) || 0;
    const last = !el.nextElementSibling;
    el.style.height = `${el.offsetHeight}px`;
    el.style.overflow = 'hidden';
    void el.offsetHeight;
    el.classList.add('toast-leaving');
    el.style.height = '0px';
    el.style.paddingTop = '0px';
    el.style.paddingBottom = '0px';
    el.style.borderTopWidth = '0px';
    el.style.borderBottomWidth = '0px';
    if (stack.childElementCount > 1 && gap > 0) {
      if (last) el.style.marginTop = `${-gap}px`;
      else el.style.marginBottom = `${-gap}px`;
    }
    setTimeout(() => remove(el), ms);
  }

  function show(message: string | (() => string), options: ToastOptions = {}) {
    const actions = options.actions ?? (options.action ? [options.action] : []);
    const kind = options.kind ?? 'info';
    const duration = options.durationMs ?? DEFAULT_DURATION[kind];
    const el = document.createElement('div');
    el.className = `toast${kind === 'info' ? '' : ` toast-${kind}`}${actions.length > 1 ? ' toast-multiple-actions' : ''} toast-enter`;
    el.setAttribute('role', kind === 'info' ? 'status' : 'alert');
    const label = document.createElement('span');
    label.className = 'toast-message';
    label.textContent = typeof message === 'function' ? message() : message;
    el.append(label);
    const stopLanguage = onLanguageChange(() => {
      if(!el.isConnected) return;
      if(typeof message === 'function')label.textContent = message();
      for (const [index, button] of [...el.querySelectorAll('.toast-action')].entries()) {
        const label = actions[index].label;
        if (typeof label === 'function') button.textContent = label();
      }
      el.querySelector('.toast-close')?.setAttribute('aria-label',t(msg("toast.dismissNotification", "关闭通知")));
    });
    el.addEventListener('toast-remove', stopLanguage, {once:true});
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-action';
      button.textContent = typeof action.label === 'function' ? action.label() : action.label;
      button.onclick = () => { action.onClick(); dismiss(el, timer); };
      el.append(button);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close icon-button remove-track';
    close.setAttribute('aria-label', t(msg("toast.dismissNotification", "关闭通知")));
    close.innerHTML = icon('close');
    close.onclick = () => dismiss(el, timer);
    el.append(close);
    const entered = (event: AnimationEvent) => {
      if (event.target !== el || event.animationName !== 'toast-appear') return;
      el.classList.remove('toast-enter');
      el.removeEventListener('animationend', entered); el.removeEventListener('animationcancel', entered);
    };
    el.addEventListener('animationend', entered);
    el.addEventListener('animationcancel', entered);
    // A keyframe entrance also runs when the popover becomes visible in WebKit.
    stack.append(el);
    raise();
    if (reducedMotion()) el.classList.remove('toast-enter');
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (duration > 0) {
      timer = setTimeout(() => dismiss(el, timer), duration);
      el.addEventListener('pointerenter', () => clearTimeout(timer));
      el.addEventListener('pointerleave', () => {
        clearTimeout(timer);
        timer = setTimeout(() => dismiss(el, timer), duration);
      });
    }
    return () => dismiss(el, timer);
  }

  signal?.addEventListener('abort', dispose, { once: true });
  function dispose() {
    disposed = true;
    dialogs.disconnect();
    document.removeEventListener('toggle', onToggle, true);
    document.removeEventListener('close', onClose, true);
    for(const child of stack.children)child.dispatchEvent(new Event('toast-remove'));
    stack.remove();
  }
  return { show, dispose, stack };
}
