import { msg, onLanguageChange, t, th } from '../i18n.ts';
import { installChoiceMenu } from './choice-menu.ts';
import { iconButton } from './controls.ts';
import { icon } from './icons.ts';
import './list-controls.css';

type PageState = {
  page: number; pages: number; total?: number; pageSize?: number;
  busy?: boolean; disabled?: boolean;
};

/** All UI pages are one-based. Only the owner knows how to translate to an
 * offset or cursor and when the next page has really been committed. */
export function pagerShell(id: string, label: string, variant: 'plain' | 'editable' | 'sized' | 'arrows' = 'plain') {
  const sized = variant === 'sized';
  const arrow = (forward: boolean) => iconButton({
    glyph: forward ? 'caretRight' : 'caretLeft',
    label: forward ? t(msg('admin.nextPage', '下一页')) : t(msg('admin.prevPage', '上一页')),
    attributes: { id: id + (forward ? '-next' : '-prev'), 'data-page': forward ? 'next' : 'previous' },
  });
  const position = variant === 'arrows' ? '' : variant === 'plain' ? '<span class="list-page-readout"></span>' :
    `<div class="list-page-position">
      <input type="text" id="${id}-page" aria-label="${th(msg('admin.pageNumber', '页码'))}" value="1"
        inputmode="numeric" maxlength="10" autocomplete="off" enterkeyhint="go" spellcheck="false"
        data-tooltip="${th(msg('list.pageHelp', '输入页码，按回车跳转'))}">
      <span id="${id}-page-count" class="list-page-count"></span>
      ${iconButton({ glyph: 'check', label: t(msg('admin.goToPage', '跳转')), className: 'list-page-go' })}
    </div>`;
  return `<div id="${id}-pager" class="list-pager" role="group" aria-label="${label}">
    ${sized ? `<button type="button" id="${id}-page-size" class="choice-trigger" aria-label="${th(msg('admin.pageSize', '每页条目数'))}"></button>` : ''}
    <div class="list-page-step">${arrow(false)}${position}${arrow(true)}</div>
  </div>`;
}

export function installPager(root: HTMLElement, signal: AbortSignal, move: (page: number, size?: number) => void, sizes?: number[]) {
  const previous = root.querySelector<HTMLButtonElement>('[data-page=previous]')!;
  const next = root.querySelector<HTMLButtonElement>('[data-page=next]')!;
  const input = root.querySelector<HTMLInputElement>('input');
  const count = root.querySelector<HTMLElement>('.list-page-count, .list-page-readout');
  const go = root.querySelector<HTMLButtonElement>('.list-page-go');
  const size = root.querySelector<HTMLButtonElement>('.choice-trigger');
  let current: PageState = { page: 1, pages: 1 };
  const blocked = () => !!current.disabled || !!current.busy;
  const perPage = (n: number) => t(msg('admin.itemsPerPage', '每页 {count} 条'), { count: n });
  const menu = size && sizes ? installChoiceMenu(size.id, () => sizes.map(n => ({ value: String(n), label: perPage(n) })),
    value => { if (!blocked() && Number(value) !== current.pageSize) move(1, Number(value)); },
    undefined, undefined, undefined, () => !blocked()) : null;
  if (menu) signal.addEventListener('abort', menu.dispose, { once: true });

  function reset() {
    if (input) input.value = String(current.page);
    root.removeAttribute('data-editing');
  }
  function sync(state: PageState) {
    const changed = current.page !== state.page || current.pageSize !== state.pageSize;
    current = { ...state };
    const { page, pages, total, pageSize } = current;
    root.setAttribute('aria-busy', String(!!state.busy));
    previous.disabled = !!state.disabled || page <= 1;
    next.disabled = !!state.disabled || page >= pages;
    if (input) {
      input.readOnly = blocked();
      input.disabled = !!state.disabled;
      if (changed || state.disabled || document.activeElement !== input && document.activeElement !== go) reset();
      root.style.setProperty('--page-digits', String(Math.max(2, String(pages).length)));
    }
    const position = input ? `/ ${pages}` : `${page} / ${pages}`;
    if (count && count.textContent !== position) count.textContent = position;
    if (total !== undefined) root.setAttribute('aria-label', t(msg('admin.paginationSummary',
      '第 {page} / {pages} 页，共 {total, plural, other {# 条}}'), { page, pages, total }));
    if (menu && size && pageSize) {
      menu.sync(String(pageSize), perPage(pageSize), !state.disabled);
      size.dataset.tooltip = perPage(pageSize);
    }
  }
  function request(page: number) {
    if (blocked()) return;
    reset();
    const target = Math.min(current.pages, Math.max(1, page));
    if (target !== current.page) move(target, current.pageSize);
  }
  previous.addEventListener('click', () => request(current.page - 1), { signal });
  next.addEventListener('click', () => request(current.page + 1), { signal });
  if (input && go) {
    const commit = () => {
      const value = input.value.trim();
      if (/^\d+$/.test(value)) request(Number(value));
      else reset();
      input.focus({ preventScroll: true });
      input.select();
    };
    input.addEventListener('focus', () => input.select(), { signal });
    input.addEventListener('input', () => root.toggleAttribute('data-editing', input.value !== String(current.page)), { signal });
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Escape' && event.key !== 'Enter') return;
      event.stopPropagation();
      event.preventDefault();
      if (event.key === 'Enter') commit();
      else { reset(); input.select(); }
    }, { signal });
    go.addEventListener('pointerdown', event => event.preventDefault(), { signal });
    go.addEventListener('click', commit, { signal });
    root.addEventListener('focusout', event => {
      if (event.relatedTarget !== go && event.relatedTarget !== input) reset();
    }, { signal });
  }
  onLanguageChange(() => sync(current), signal);
  return { sync, reset };
}
