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
  const visible = new Set<HTMLElement>();
  const recent = new Map<string, { count: number; at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, pending = false, revision = 0;
  function schedule(delay = 50) {
    clearTimeout(timer);
    if (document.hidden || !visible.size || signal.aborted) return;
    if (running) { pending = true; return; }
    timer = setTimeout(refresh, delay);
  }
  async function refresh() {
    if (document.hidden || !visible.size || signal.aborted) return;
    running = true;
    pending = false;
    const current = revision;
    const sources = [...new Set([...visible].map(row => row.dataset.annotationSource!))].sort();
    try {
      for (let i = 0; i < sources.length; i += ANNOTATION_COUNT_LIMIT) {
        if (signal.aborted || document.hidden || current !== revision || !visible.size) break;
        const batch = sources.slice(i, i + ANNOTATION_COUNT_LIMIT);
        const params = new URLSearchParams();
        for (const key of batch) params.append('source', key);
        let counts: Record<string, number> = {};
        try {
          const response = await fetch('/api/annotations/counts?' + params, {
            cache: 'no-cache', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          });
          if (response.ok) counts = (await response.json()).counts ?? {};
        } catch { /* A missing or unavailable annotation service is not a zero count. */ }
        if (signal.aborted || current !== revision) break;
        const requested = new Set(batch);
        for (const row of visible) {
          const key = row.dataset.annotationSource!;
          if (!requested.has(key)) continue;
          const count = counts[key];
          recent.delete(key);
          if (Number.isSafeInteger(count) && count >= 0) {
            recent.set(key, { count, at: performance.now() });
            if (recent.size > 256) recent.delete(recent.keys().next().value!);
            showCount(row, count);
          } else showCount(row, undefined);
        }
      }
    } finally {
      running = false;
      schedule(pending ? 50 : 10000);
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (entry.isIntersecting && node.isConnected) {
        visible.add(node);
        const cached = recent.get(node.dataset.annotationSource!);
        if (cached && performance.now() - cached.at < 10000) showCount(node, cached.count);
      }
      else { visible.delete(node); showCount(node, undefined); }
    }
    schedule();
  });
  const selector = '[data-annotation-source]';
  const changes = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) if (node instanceof HTMLElement) {
        for (const item of node.querySelectorAll<HTMLElement>(selector)) {
          observer.unobserve(item);
          visible.delete(item);
        }
      }
      for (const node of record.addedNodes) if (node instanceof HTMLElement) {
        for (const item of node.querySelectorAll(selector)) observer.observe(item);
      }
    }
    if (!visible.size) clearTimeout(timer);
  });
  for (const list of lists) {
    changes.observe(list, { childList: true, subtree: true });
    for (const item of list.querySelectorAll(selector)) observer.observe(item);
  }
  window.addEventListener('voidplayer:annotation-committed', () => { revision++; recent.clear(); schedule(); }, { signal });
  document.addEventListener('visibilitychange', () => schedule(), { signal });
  onLanguageChange(() => {
    for (const row of visible) if (row.dataset.count) showCount(row, Number(row.dataset.count));
  }, signal);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    observer.disconnect();
    changes.disconnect();
    visible.clear();
    recent.clear();
  }, { once: true });
}
