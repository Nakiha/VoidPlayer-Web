import { ANNOTATION_COUNT_LIMIT } from '../../shared/review/annotation-target.ts';
import { msg, onLanguageChange, t } from '../i18n.ts';

function showCount(node: HTMLElement, count: number | undefined) {
  const opener = node.closest('.source-open');
  if (count === undefined) {
    delete node.dataset.count;
    delete node.dataset.tooltip;
    opener?.removeAttribute('aria-description');
    return;
  }
  const value = String(count);
  const label = t(msg('sources.annotationCount', '{count, plural, other {# 条标注}}'), { count });
  if (node.dataset.tooltip !== label) node.dataset.tooltip = label;
  if (opener && opener.getAttribute('aria-description') !== label) opener.setAttribute('aria-description', label);
  if (node.dataset.count !== value) {
    node.dataset.count = value;
    node.lastElementChild!.textContent = value;
  }
}

/** Visible detail rows across list, columns and recents share a batch. The
 * count slot itself disappears in compact mode, including on loaded rows. */
export function installLibraryAnnotationCounts(lists: HTMLElement[], signal: AbortSignal) {
  if (signal.aborted) return;
  const interval = 10_000, maximum = 60_000;
  const visible = new Set<HTMLElement>();
  const recent = new Map<string, { count: number; due: number; interval: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity, blockedUntil = 0, retry = interval;
  let active: AbortController | undefined;
  const keys = () => new Set([...visible].map(node => node.dataset.annotationSource!));

  function cancel() {
    clearTimeout(timer);
    scheduledAt = Infinity;
    active?.abort();
    active = undefined;
  }
  function schedule() {
    if (document.hidden || !visible.size || signal.aborted) { cancel(); return; }
    if (active) return;
    let due = Infinity;
    for (const key of keys()) due = Math.min(due, recent.get(key)?.due ?? 0);
    const now = performance.now();
    // Keep the first deadline during continuous scrolling. Batch new rows for 50 ms.
    const at = Math.max(blockedUntil, due <= now ? now + 50 : due);
    if (scheduledAt <= at) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(refresh, Math.ceil(at - now));
  }
  function trim() {
    if (recent.size <= 256) return;
    const live = keys();
    for (const key of recent.keys()) {
      if (!live.has(key)) recent.delete(key);
      if (recent.size <= 256) break;
    }
  }
  async function refresh() {
    scheduledAt = Infinity;
    if (document.hidden || !visible.size || signal.aborted || active) return;
    const now = performance.now();
    const sources = [...keys()].filter(key => (recent.get(key)?.due ?? 0) <= now).sort();
    const request = active = new AbortController();
    try {
      for (let i = 0; i < sources.length; i += ANNOTATION_COUNT_LIMIT) {
        const live = keys();
        const batch = sources.slice(i, i + ANNOTATION_COUNT_LIMIT).filter(key => live.has(key));
        if (!batch.length) continue;
        const params = new URLSearchParams();
        for (const key of batch) params.append('source', key);
        const response = await fetch('/api/annotations/counts?' + params, {
          cache: 'no-cache', signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) throw new Error('Annotation counts HTTP ' + response.status);
        const { counts } = await response.json() as { counts: Record<string, number> };
        if (request.signal.aborted) return;
        if (!counts || batch.some(key => !Number.isSafeInteger(counts[key]) || counts[key] < 0)) throw new Error('Invalid annotation counts');
        for (const key of batch) {
          const previous = recent.get(key), count = counts[key];
          const delay = previous?.count === count && previous.due ? Math.min(maximum, previous.interval * 2) : interval;
          recent.delete(key);
          recent.set(key, { count, due: performance.now() + delay, interval: delay });
        }
        const requested = new Set(batch);
        for (const row of visible) {
          const key = row.dataset.annotationSource!;
          if (requested.has(key)) showCount(row, counts[key]);
        }
        trim();
      }
      retry = interval;
      blockedUntil = 0;
    } catch {
      if (request.signal.aborted) return;
      // A transient failure never turns a known count into zero or a blank.
      retry = Math.min(maximum, retry * 2);
      blockedUntil = performance.now() + retry;
    } finally {
      if (active === request) { active = undefined; schedule(); }
    }
  }
  const observer = new IntersectionObserver(entries => {
    if (signal.aborted) return;
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (entry.isIntersecting && node.isConnected) {
        visible.add(node);
        const cached = recent.get(node.dataset.annotationSource!);
        if (cached) showCount(node, cached.count);
      } else {
        visible.delete(node);
      }
    }
    trim();
    schedule();
  });
  const selector = '[data-annotation-source]';
  function observeTree(node: Node, added: boolean) {
    if (!(node instanceof HTMLElement)) return;
    const visit = (item: HTMLElement) => {
      if (added) {
        const cached = recent.get(item.dataset.annotationSource!);
        if (cached) showCount(item, cached.count);
        observer.observe(item);
      } else if (!item.isConnected) {
        observer.unobserve(item);
        visible.delete(item);
      }
    };
    if (node.matches(selector)) visit(node);
    node.querySelectorAll<HTMLElement>(selector).forEach(visit);
  }
  const changes = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) observeTree(node, false);
      for (const node of record.addedNodes) observeTree(node, true);
    }
    if (!visible.size) cancel();
  });
  for (const list of lists) {
    changes.observe(list, { childList: true, subtree: true });
    list.querySelectorAll<HTMLElement>(selector).forEach(item => observer.observe(item));
  }
  function invalidate(source?: string) {
    for (const [key, cached] of recent) if (!source || source === key) cached.due = 0;
    if (source && !keys().has(source)) return;
    cancel();
    blockedUntil = 0;
    retry = interval;
    schedule();
  }
  window.addEventListener('voidplayer:annotation-committed', event => invalidate((event as CustomEvent<string>).detail), { signal });
  document.addEventListener('visibilitychange', () => document.hidden ? cancel() : invalidate(), { signal });
  onLanguageChange(() => {
    for (const row of visible) if (row.dataset.count) showCount(row, Number(row.dataset.count));
  }, signal);
  signal.addEventListener('abort', () => {
    cancel();
    observer.disconnect();
    changes.disconnect();
    visible.clear();
    recent.clear();
  }, { once: true });
}
