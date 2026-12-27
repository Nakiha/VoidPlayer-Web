import { t, msg } from '../i18n.ts';
import { mediaUrl } from '../services/library.ts';
import { mediaActionUrl } from '../../shared/media/io/media-reference.ts';
import { libraryLocationExpression } from './library-link.ts';
import { installSourceFileMenu } from './source-file-menu.ts';
import type { LibraryActions, LibraryMenuAction } from './source-file-menu.ts';
import type { ContextMenuAction } from './context-menu.ts';
export { writeClipboardText } from './source-file-menu.ts';

export async function libraryAbsolutePath(signal:AbortSignal,rootId:string,directory='') {
  const response = await fetch(`/api/library/roots/${encodeURIComponent(rootId)}/location`, {
    cache:'no-store', signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
  });
  const body = await response.json();
  if (!response.ok || typeof body.absolutePath !== 'string') throw new Error(t(msg('libraryFileMenu.mountPathUnavailable', '无法获取挂载路径')));
  if (!directory) return body.absolutePath as string;
  const separator = !body.absolutePath.startsWith('/') ? '\\' : '/';
  return body.absolutePath.replace(/[\\/]+$/, '') + separator + directory.split('/').join(separator);
}

const libraryActions: LibraryActions = (row, record, copy, signal) => {
  const root = row.dataset.rootId;
  const directory = row.dataset.libraryPath ?? '';
  const copyLibraryPath: ContextMenuAction = {
    id:'copy-library-path', label:t(msg('libraryFileMenu.copyLibraryPath', '拷贝媒体库路径')), glyph:'film',
    run:() => copy(libraryLocationExpression({root:root!,directory,all:false})),
  };
  if (root && row.dataset.libraryKind === 'directory') return [
    {id:'copy-path', label:t(msg('sourceActions.copyAbsolutePath', '拷贝绝对路径')), glyph:'copy', disabled:row.dataset.storage === 'provider', run:() => copy(libraryAbsolutePath(signal,root,directory))},
    copyLibraryPath,
  ];
  if (!record) return [];
  if ('rootId' in record) return [
    {id:'copy-mount-path', label:t(msg('libraryFileMenu.copyMountPath', '拷贝挂载路径')), glyph:'copy', disabled:row.dataset.storage === 'provider', run:() => copy(libraryAbsolutePath(signal,record.rootId))},
    copyLibraryPath,
  ];
  const { entry } = record, playback = record.playback();
  if (!entry) return playback ? [playback] : [];
  const source = mediaUrl(entry.id, entry.version);
  return [
    ...(playback ? [playback] : []),
    { id: 'copy-name', label: t(msg('libraryFileMenu.copyName', '拷贝文件名')), glyph: 'copy', run: () => copy(entry.name.split('/').at(-1)!) },
    { id: 'copy-path', label: t(msg('sourceActions.copyAbsolutePath', '拷贝绝对路径')), glyph: 'copy', disabled:entry.storage === 'provider', run: () => copy((async () => {
      const response = await fetch(mediaActionUrl(source, 'location', location.href), { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      const body = await response.json();
      if (!response.ok || typeof body.absolutePath !== 'string') throw new Error(t(msg('libraryFileMenu.pathUnavailable', '无法获取文件绝对路径')));
      return body.absolutePath as string;
    })()) },
    { id: 'copy-library-path', label: t(msg('libraryFileMenu.copyLibraryPath', '拷贝媒体库路径')), glyph: 'film', disabled: !entry.rootId, run: () => copy(libraryLocationExpression({ root: entry.rootId!, directory: entry.name, all: false })) },
    { id: 'download', label: t(msg('sourceActions.downloadFile', '下载文件')), glyph: 'download', disabled: entry.state !== undefined && entry.state !== 'ready', run: () => {
      const link = document.createElement('a');
      link.href = mediaActionUrl(source, 'download', location.href); link.download = entry.name.split('/').at(-1)!;
      link.click();
    } },
  ];
};

export function installLibraryFileMenu(host: HTMLElement, act: LibraryMenuAction, notify: (message: string) => void, signal: AbortSignal) {
  return installSourceFileMenu(host, act, notify, signal, libraryActions);
}
