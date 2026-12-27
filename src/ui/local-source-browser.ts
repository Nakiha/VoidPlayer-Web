import { th, msg } from '../i18n.ts';
import { installSearch, mountSourceSearch } from './list-controls.ts';
import type { LibraryBrowserElements } from './library-browser.ts';
import type { LibraryEntry, LibraryPage } from '../services/library.ts';

/** Local source filtering has no directory navigation, service probes or polling. */
export function installLocalSourceBrowser(elements: LibraryBrowserElements, change: (page: LibraryPage | null) => void, signal: AbortSignal) {
  let search = '';
  const input = mountSourceSearch(elements.tools, signal, 'local-source-search', () => th(msg('sites.searchLocal', '搜索本地片源')));
  if (elements.trailing) elements.tools.append(elements.trailing);
  const publish = () => { input.value = search; change(null); };
  installSearch(input, signal, value => { search = value; change(null); });
  return {
    snapshot: () => ({ root: '', directory: '', search, all: false }),
    async restore(state: { root: string; directory: string; search: string; all: boolean; recent?: boolean; query?: string }) { search = state.search; publish(); },
    async reveal(_entry: LibraryEntry) { return false; },
    navigate(_root: string, _directory: string) {},
    page: (): LibraryPage | null => null, filter: () => search, isRoot: () => true,
    async load() { publish(); },
    clearSearch() { search = ''; publish(); },
  };
}
