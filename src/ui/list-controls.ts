import { msg, t, th } from '../i18n.ts';
import { iconButton } from './controls.ts';
import { icon } from './icons.ts';
import { mountLocalizedShell } from './localized-shell.ts';
import './list-controls.css';

interface SearchOptions {
  /** Static IDs and escaped labels from the localized shell. */
  id: string;
  label: string;
  placeholder?: string;
  limit?: number;
  live?: boolean;
}

export function searchField({ id, label, placeholder = label, limit, live }: SearchOptions) {
  const search = th(msg('admin.search', '搜索'));
  return `<form id="${id}-form" role="search" aria-label="${label}" class="list-search">
    ${icon('search')}
    <input id="${id}" type="search" aria-label="${label}" placeholder="${placeholder}" autocomplete="off" spellcheck="false"
      ${limit ? `maxlength="${limit}"` : ''} enterkeyhint="search">
    ${iconButton({ glyph: 'close', label: t(msg('list.clearSearch', '清空搜索')), className: 'list-search-clear' })}
    ${live ? '' : `<button id="${id}-button" class="list-search-submit" type="submit">${search}</button>`}
  </form>`;
}

/** The source toolbar uses the same search field for its local and mounted lists. */
export function mountSourceSearch(host: HTMLElement, signal: AbortSignal, id: string, label: () => string) {
  mountLocalizedShell(host, () => searchField({ id, label: label(), live: true }), signal);
  const input = host.querySelector<HTMLInputElement>('input')!;
  input.classList.add('library-location');
  input.form!.classList.add('library-navigation');
  return input;
}

/** Data owners decide when a result is committed. Typing in a remote search
 * leaves the existing list intact until submit. Clearing always restores it. */
export function installSearch(input: HTMLInputElement, signal: AbortSignal, apply: (value: string) => void,
  navigation?: { enter(): void; escape(): void }) {
  const form = input.form!;
  const clear = form.querySelector<HTMLButtonElement>('.list-search-clear')!;
  const live = !form.querySelector('[type=submit]');
  let composing = false;
  let compositionResult: string | undefined;
  const blocked = () => input.disabled || clear.disabled || clear.getAttribute('aria-disabled') === 'true';
  const submit = () => { if (!blocked() && !composing) apply(input.value.trim()); };
  const reset = () => {
    if (blocked()) return;
    input.focus({ preventScroll: true });
    input.value = '';
    compositionResult = undefined;
    submit();
  };
  input.addEventListener('compositionstart', () => { composing = true; }, { signal });
  input.addEventListener('compositionend', () => {
    composing = false;
    if (!live) return;
    compositionResult = input.value;
    submit();
  }, { signal });
  input.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    if (event.key === 'Escape' && (input.value || navigation)) {
      event.preventDefault();
      event.stopPropagation();
      reset();
      navigation?.escape();
    }
  }, { signal });
  if (live) input.addEventListener('input', event => {
    // Some engines send the last input again after compositionend.
    const duplicate = input.value === compositionResult;
    compositionResult = undefined;
    if (!duplicate && !(event as InputEvent).isComposing) submit();
  }, { signal });
  clear.addEventListener('pointerdown', event => event.preventDefault(), { signal });
  clear.addEventListener('click', reset, { signal });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (blocked() || composing) return;
    if (navigation) navigation.enter();
    else submit();
  }, { signal });
}

export function loadMoreButton(id: string) {
  return `<button type="button" class="list-more" id="${id}" hidden>${th(msg('admin.loadMore', '加载更多'))}${icon('down')}</button>`;
}

/** Arrow keys move within a segmented group without replacing focused controls. */
export function installListSwitch(group: HTMLElement, signal: AbortSignal) {
  group.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const choices = [...group.querySelectorAll<HTMLButtonElement>('button:not(:disabled):not([aria-disabled=true])')];
    const index = choices.findIndex(item => item === event.target);
    if (index < 0) return;
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (index + delta + choices.length) % choices.length;
    event.preventDefault();
    choices[next].focus({ preventScroll: true });
    choices[next].click();
  }, { signal });
}
