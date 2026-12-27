import type { Viewport, WheelBehavior } from '../../shared/presentation/viewport.ts';
import type { ReviewSession } from '../session.ts';
import type { ToastStack } from './toast.ts';
import type { installSettings } from './settings.ts';
import { requireElement as $ } from './require-element.ts';
import { matchesShortcut } from './shortcuts.ts';

const wheelKey = 'voidplayer.viewport-wheel-behavior';
function readWheelBehavior(): WheelBehavior {
  try {
    const value = localStorage.getItem(wheelKey);
    if (value === 'pan' || value === 'vertical-zoom') return value;
  } catch { /* Use the default when browser storage is unavailable. */ }
  return 'auto';
}

type Settings = ReturnType<typeof installSettings>;

/** Wheel gestures work before the first visit. Only a current request may take focus. */
export function installSettingsLauncher(toasts: ToastStack, session: ReviewSession, viewport: Viewport, signal: AbortSignal,
  act: (action: () => unknown) => Promise<void>, showError: (error: unknown) => void) {
  const trigger = $<HTMLButtonElement>('settings-open');
  const dialog = $<HTMLDialogElement>('settings');
  let wheel = readWheelBehavior();
  let revision = 0;
  let settings: Settings | undefined;
  const wheelBehavior = () => wheel;
  const setWheel = (value: WheelBehavior) => {
    wheel = value;
    try { localStorage.setItem(wheelKey, value); } catch { /* Still applies in this window. */ }
  };
  window.addEventListener('storage', event => {
    if (event.key !== wheelKey && event.key !== null) return;
    wheel = readWheelBehavior();
    settings?.syncWheelMenu();
  }, { signal });

  function cancelOpen() {
    ++revision;
    trigger.removeAttribute('aria-busy');
  }
  async function openPane(pane?: string, invoker: HTMLElement | null = trigger) {
    const request = ++revision;
    try {
      if (!settings) {
        trigger.setAttribute('aria-busy', 'true');
        const module = await import('./settings.ts');
        if (signal.aborted || request !== revision || document.querySelector('dialog[open]')) return;
        settings = module.installSettings({ toasts, session, viewport, act, showError, wheelBehavior, setWheel });
      }
      if (pane) settings.openPane(pane, invoker);
      else settings.open(invoker);
    } catch (error) {
      if (!signal.aborted && request === revision) showError(error);
    } finally {
      if (request === revision) trigger.removeAttribute('aria-busy');
    }
  }
  trigger.addEventListener('click', () => void openPane(), { signal });
  document.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !settings) cancelOpen();
    if (!matchesShortcut(event, 'settings')) return;
    event.preventDefault();
    if (!document.querySelector('dialog[open]') || dialog.open) {
      void openPane(undefined, document.activeElement instanceof HTMLElement ? document.activeElement : trigger);
    }
  }, { signal });
  signal.addEventListener('abort', () => {
    cancelOpen();
    settings?.dispose();
  }, { once: true });
  return {
    openPane, wheelBehavior,
    get trace() { return settings?.trace; },
    async close() { cancelOpen(); await settings?.close(); },
  };
}
