import { log } from '../logging/log.ts';
import type { ReviewSession } from '../session.ts';
import type { Viewport } from '../../shared/presentation/viewport.ts';
import { requireElement as $ } from './require-element.ts';
import { matchesShortcut, PANEL_SHORTCUTS } from './shortcuts.ts';

export function installPlayerInput({ session, viewport, drawingEditor, openMarkDialog, render, signal }: {
  session: ReviewSession;
  viewport: Viewport;
  drawingEditor: { active(): boolean; close(): void };
  openMarkDialog(): void;
  render(): void;
  signal: AbortSignal;
}) {
  let inputTrigger: 'pointer' | 'keyboard' = 'pointer';
  function keyboard(action: () => void) {
    const previous = inputTrigger;
    inputTrigger = 'keyboard';
    try { action(); } finally { inputTrigger = previous; }
  }
  // Space controls playback except while the keyboard is explicitly operating the comparison switch.
  document.addEventListener('keydown', e => {
    if (e.target instanceof Element && e.target.matches('#divider[role=button]')) return;
    if (!matchesShortcut(e, 'play') || e.isComposing || e.keyCode === 229) return;
    const editingText = e.composedPath().some(node => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.isContentEditable) return true;
      if (node instanceof HTMLTextAreaElement) return !node.readOnly && !node.disabled;
      return node instanceof HTMLInputElement && !node.readOnly && !node.disabled &&
        !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'color', 'image', 'hidden'].includes(node.type);
    });
    if (editingText) return;
    e.preventDefault(); e.stopPropagation();
    if (e.repeat || !session.getViewState().tracks.length) return;
    keyboard(() => {
      if (drawingEditor.active()) drawingEditor.close();
      $('play').click();
    });
  }, { capture: true, signal });
  document.addEventListener('keydown', e => {
    if (e.repeat || e.isComposing || document.querySelector('dialog[open]') || drawingEditor.active()) return;
    if (e.target instanceof HTMLElement && (e.target.matches('input,textarea,select') || e.target.isContentEditable)) return;
    if (matchesShortcut(e, 'focusMode')) {
      const button = $<HTMLButtonElement>('toggle-chrome');
      if (!button.hidden && !button.disabled) {
        e.preventDefault();
        keyboard(() => button.click());
      }
      return;
    }
    const panel = (Object.keys(PANEL_SHORTCUTS) as (keyof typeof PANEL_SHORTCUTS)[])
      .find(id => matchesShortcut(e, PANEL_SHORTCUTS[id]));
    if (!panel) return;
    const button = $<HTMLButtonElement>(`toggle-${panel}`);
    if (button.disabled) return;
    e.preventDefault(); keyboard(() => button.click());
  }, { signal });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector('dialog[open]') || drawingEditor.active()) return;
    // Directional widgets keep their own keys. Ordinary focused buttons must not
    // swallow frame stepping or turn the unhandled arrow into focus feedback.
    const frameStep = matchesShortcut(e, 'previous') || matchesShortcut(e, 'next');
    const localKeys = 'input,textarea,select,[role="slider"],[role="separator"],[role="spinbutton"],[role="combobox"],'
      + '[role="menu"],[role="listbox"],[role="tablist"],[role="tree"],[role="grid"],[role="radiogroup"]';
    const path = e.composedPath();
    // The focused playback timeline shares the transport's frame shortcuts.
    if (path.some(node => node instanceof HTMLElement &&
      (node.isContentEditable || node.matches(localKeys) && !(frameStep && node.id === 'timeline')))) {
      // Never let native <input type="range"> micro-step the playback timeline by 1 µs on arrow keys.
      if (e.target instanceof HTMLInputElement && e.target.id === 'timeline' &&
          ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.code) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
      }
      return;
    }
    if (document.querySelector('.popup-menu:popover-open, .header-actions[popover]:popover-open')) return;
    if (!session.getViewState().tracks.length || e.ctrlKey || e.metaKey || e.altKey) return;
    const button = path.find(node => node instanceof HTMLButtonElement);
    if (button && !frameStep && !button.matches('#play,#previous,#next')) return;
    keyboard(() => {
      if (frameStep) { e.preventDefault(); $(matchesShortcut(e, 'previous') ? 'previous' : 'next').click(); }
      else if (matchesShortcut(e, 'annotate')) { e.preventDefault(); openMarkDialog(); }
      else if (matchesShortcut(e, 'layout')) {
        e.preventDefault();
        if (!e.repeat) {
          viewport.setMode(viewport.mode === 'split' || session.getViewState().tracks.filter(t => t.visible).length < 2 ? 'side-by-side' : 'split');
          log.info('ui', '切换布局模式', { mode: viewport.mode, trigger: 'keyboard' });
          render();
        }
      }
    });
  }, { signal });
  // Semantic inputs only: no per-keystroke text capture or pointer-move traffic.
  for (const eventName of ['click', 'change', 'invalid'] as const) document.addEventListener(eventName, event => {
    if (!(event.target instanceof Element)) return;
    const control = event.target.closest<HTMLElement>('button, input, select, textarea, summary, label');
    if (!control) return;
    let value: unknown;
    if (eventName === 'change') {
      if (control instanceof HTMLSelectElement) value = control.value;
      else if (control instanceof HTMLTextAreaElement) value = { length: control.value.length };
      else if (control instanceof HTMLInputElement) {
        if (control.type === 'file') value = { count: control.files?.length ?? 0 };
        else if (control.type === 'checkbox' || control.type === 'radio') value = control.checked;
        else if (['number', 'range', 'color'].includes(control.type)) value = control.value;
      }
    }
    log.info('ui', '界面操作', { event: eventName, control: control.id || control.dataset.action || control.tagName.toLowerCase(), trigger: inputTrigger, value });
  }, { capture: true, signal });
  return () => inputTrigger;
}
