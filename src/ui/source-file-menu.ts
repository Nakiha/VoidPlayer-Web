import { t, msg } from '../i18n.ts';
import type { LibraryEntry } from '../services/library.ts';
import { installContextMenu } from './context-menu.ts';
import type { ContextMenuAction } from './context-menu.ts';
export type LibraryMenuAction = (action: () => unknown | Promise<unknown>, name?: string, data?: unknown) => Promise<void>;
type LocalMenuFile = { name: string; file?: File; remove(): void; disabled(): boolean };

export async function writeClipboardText(value:string|Promise<string>) {
  if (typeof value==='string') return navigator.clipboard.writeText(value);
  const blob=value.then(text=>new Blob([text],{type:'text/plain'}));
  return navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]);
}

type SourceRecord = { entry?: LibraryEntry; playback: () => ContextMenuAction | undefined; local?: LocalMenuFile } | { rootId: string };
export type LibraryActions = (row: HTMLElement, record: SourceRecord | undefined,
  copy: (value: string | Promise<string>) => void, signal: AbortSignal) => ContextMenuAction[];

/** Keep file playback and local actions independent of the optional media library. */
export function installSourceFileMenu(host: HTMLElement, act: LibraryMenuAction, notify: (message: string) => void, signal: AbortSignal,
  libraryActions?: LibraryActions) {
  const entries = new WeakMap<HTMLElement, SourceRecord>();
  const copy = (value: string | Promise<string>) => {
    // Safari requires clipboard.write in the click task. A promised ClipboardItem
    // preserves that activation while the server resolves the absolute path.
    void act(async () => {
      await writeClipboardText(value); notify(t(msg('libraryFileMenu.copied', '已拷贝')));
    }, 'ui.library-copy');
  };
  const menu = installContextMenu(host, {
    id: libraryActions ? 'library-file-menu' : 'local-file-menu', selector: '.source-row', signal, popover: 'manual',
    focusTarget: row => row.querySelector<HTMLElement>('button.source-open') ?? row,
    actions(row) {
      const record = entries.get(row);
      if (!record || 'rootId' in record || !record.local) return libraryActions?.(row, record, copy, signal) ?? [];
      const { local } = record, playback = record.playback();
      const path=(local.file as (File & {path?:string})|undefined)?.path;
      const absolute=typeof path==='string' && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) && !/^[A-Za-z]:[\\/]fakepath[\\/]/i.test(path);
      return [
        ...(playback ? [playback] : []),
        { id: 'copy-name', label: t(msg('libraryFileMenu.copyName', '拷贝文件名')), glyph: 'copy', run: () => copy(local.name) },
        { id:'copy-path',label:t(msg('sourceActions.copyAbsolutePath','拷贝绝对路径')),glyph:'copy',disabled:!absolute,
          hint:absolute?undefined:t(msg('sourceActions.noAbsolutePath','浏览器未提供本地绝对路径；从本机媒体库打开可使用路径和定位')),
          run:()=>{if (absolute) copy(path);} },
        { id: 'remove-file', label: t(msg('sources.removeFile', '移除文件')), glyph: 'trash', disabled: local.disabled(), run: local.remove },
      ];
    },
  });
  return { register(row: HTMLElement, entry: LibraryEntry | undefined, playback: () => ContextMenuAction | undefined, local?: LocalMenuFile) {
    entries.set(row, {entry, playback, local}); row.tabIndex = -1; row.setAttribute('aria-haspopup', 'menu');
  }, registerMount(row: HTMLElement, rootId: string) {
    if (!libraryActions) return;
    entries.set(row, {rootId}); row.setAttribute('aria-haspopup', 'menu');
  }, close: menu.close };
}
