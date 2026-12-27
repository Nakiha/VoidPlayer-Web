import { localOnly } from '../services/build-profile.ts';
import type { SourceItem } from './source-catalog.ts';
import { localCacheKey, serverCacheKey, thumbnailImageUrl } from '../../shared/thumbnails/contract.ts';
import { installThumbnailImages } from '../thumbnails/client.ts';

export function installLibraryThumbnails(lists: HTMLElement[], signal: AbortSignal) {
  const watch = installThumbnailImages(lists, signal);

  function attach(row: HTMLElement, item: SourceItem) {
    const id = item.library?.id ?? item.libraryId;
    const version = item.library?.version ?? item.version;
    if (id && localOnly) return;
    let key: string, url: string | undefined;
    if (!localOnly && id) {
      if (item.library?.storage === 'provider' || !version || (item.library?.state && item.library.state !== 'ready')) return;
      key = serverCacheKey({ mediaId: id, mediaVersion: version });
      url = thumbnailImageUrl(id, version);
    } else key = localCacheKey(item.name, item.size, item.lastModified);
    row.dataset.thumbnailKey = key;
    // No layout space until an image has decoded. A miss remains invisible.
    const box = document.createElement('div');
    box.className = 'source-thumb';
    box.setAttribute('aria-hidden', 'true');
    box.dataset.thumbPending = '';
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    box.append(img);
    row.prepend(box);
    watch(box, img, key, url);
  }

  return { attach };
}
