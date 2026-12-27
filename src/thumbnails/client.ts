import { ThumbnailUrlCache } from './url-cache.ts';
import { getLocalThumbnail } from './local-store.ts';

const objectUrls = new ThumbnailUrlCache();
const listeners = new Set<(key: string) => void>();
let trimQueued = false;
function scheduleTrim() {
  if (trimQueued) return;
  trimQueued = true;
  queueMicrotask(() => { trimQueued = false; objectUrls.trim(); });
}

export function getLiveObjectUrl(key: string): string | undefined { return objectUrls.get(key); }

function trackObjectUrl(key: string, blob: Blob) {
  const url = objectUrls.put(key, blob);
  // Let synchronous consumers acquire the URL before checking unused capacity.
  scheduleTrim();
  return url;
}

export function publishLocalThumbnail(key: string, blob: Blob) {
  const url = trackObjectUrl(key, blob);
  for (const listener of listeners) {
    try { listener(key); } catch { /* A row patch must not break siblings. */ }
  }
  return url;
}

type Cover = {
  img: HTMLImageElement; box: HTMLElement; key: string; serverUrl?: string; url?: string;
  visible: boolean; reading?: boolean; retried?: boolean; retry?: ReturnType<typeof setTimeout>;
};
function conceal(img: HTMLImageElement) {
  img.style.visibility = 'hidden';
  delete img.dataset.thumbDecoded;
}

/** A cover keeps its decoded pixels through folding and moves between lists.
 * Only the owning lists need removal observation, and only while they have covers. */
export function installThumbnailImages(lists: HTMLElement[], signal: AbortSignal) {
  const covers = new Map<Element, Cover>();
  const visibility = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const cover = covers.get(entry.target);
      if (!cover) continue;
      cover.visible = entry.isIntersecting;
      if (cover.visible) fill(cover);
    }
  }, { rootMargin: '100px' });
  const removals = new MutationObserver(records => {
    for (const record of records) for (const node of record.removedNodes) {
      if (!(node instanceof Element) || node.isConnected) continue;
      if (node instanceof HTMLImageElement) release(node);
      else for (const img of node.querySelectorAll<HTMLImageElement>('img[data-thumb-key]')) release(img);
    }
  });
  const images = new WeakMap<HTMLImageElement, Cover>();

  function release(img: HTMLImageElement, force = false) {
    const cover = images.get(img);
    if (!cover || (!force && img.isConnected)) return;
    images.delete(img);
    covers.delete(cover.box);
    visibility?.unobserve(cover.box);
    clearTimeout(cover.retry);
    if (cover.url) {
      objectUrls.release(cover.url, false);
      scheduleTrim();
    }
    img.onload = img.onerror = null;
    conceal(img);
    img.removeAttribute('src');
    if (!covers.size) removals.disconnect();
  }

  function show(cover: Cover, url: string) {
    const { img, box } = cover;
    if (img.getAttribute('src') === url) return;
    if (url !== cover.serverUrl) {
      objectUrls.retain(url);
      if (cover.url) objectUrls.release(cover.url);
      cover.url = url;
    }
    conceal(img);
    img.onload = () => {
      void img.decode().then(() => {
        if (!images.has(img) || img.getAttribute('src') !== url || !img.naturalWidth) return;
        delete box.dataset.thumbPending;
        img.dataset.thumbDecoded = 'true';
        img.style.visibility = '';
      }).catch(() => { if (img.getAttribute('src') === url) conceal(img); });
    };
    img.onerror = () => {
      if (!img.naturalWidth) conceal(img);
      if (url !== cover.serverUrl || !images.has(img)) return;
      img.removeAttribute('src');
      if (cover.retried) return;
      cover.retried = true;
      cover.retry = setTimeout(() => {
        if (img.isConnected && !img.hasAttribute('src')) fill(cover);
      }, 3000);
    };
    img.src = url;
  }

  function fill(cover: Cover) {
    const { img, key, serverUrl } = cover;
    if (!cover.visible || !images.has(img)) return;
    const url = objectUrls.get(key) ?? serverUrl;
    if (url) { show(cover, url); return; }
    if (cover.reading) return;
    cover.reading = true;
    void getLocalThumbnail(key).then(stored => {
      cover.reading = false;
      if (!stored || !img.isConnected || !images.has(img) || !cover.visible) return;
      show(cover, objectUrls.get(key) ?? trackObjectUrl(key, stored.blob));
    });
  }

  function patch(key: string) {
    for (const cover of covers.values()) if (cover.key === key && cover.visible) fill(cover);
  }
  listeners.add(patch);
  signal.addEventListener('abort', () => {
    listeners.delete(patch);
    for (const cover of covers.values()) release(cover.img, true);
    visibility?.disconnect();
    removals.disconnect();
    if (!listeners.size) objectUrls.clear();
  }, { once: true });

  return (box: HTMLElement, img: HTMLImageElement, key: string, serverUrl?: string) => {
    conceal(img);
    img.dataset.thumbKey = key;
    // Reconciliation can replace a freshly created box with an already decoded
    // one in the same turn. Do not observe (or load) the discarded replacement.
    queueMicrotask(() => {
      if (signal.aborted || !img.isConnected || !lists.some(list => list.contains(box))) return;
      if (!covers.size) for (const list of lists) removals.observe(list, { childList: true, subtree: true });
      const cover: Cover = { img, box, key, serverUrl, visible: !visibility };
      covers.set(box, cover);
      images.set(img, cover);
      if (visibility) visibility.observe(box);
      else fill(cover);
    });
  };
}
