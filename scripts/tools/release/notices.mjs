import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

export const frontendPackages = ['@messageformat/runtime', '@phosphor-icons/core', 'make-plural', 'mediabunny'];

// Keep the list explicit for raw icons and generated catalogs too. A nested
// installation may carry a different version even if the package name matches.
export function checkFrontendNotices(bundle) {
  const missing = new Set();
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') continue;
    for (const [id, module] of Object.entries(item.modules)) {
      if (module.renderedLength === 0) continue;
      const parts = ('/' + id.split(/[?#]/, 1)[0].replaceAll('\\', '/')).split('/node_modules/').slice(1);
      if (!parts.length) continue;
      const packages = parts.map(part => part.split('/').slice(0, part.startsWith('@') ? 2 : 1).join('/'));
      if (packages.length !== 1 || !frontendPackages.includes(packages[0])) missing.add(packages.join('/node_modules/'));
    }
  }
  if (missing.size) throw new Error('Missing frontend notice for ' + [...missing].sort().join(', '));
}

// Browser-only build dependencies ship in the frontend even when they are
// excluded from the server's production install.
export async function javascriptNotices(root, { server = false } = {}) {
  const { packages } = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const directories = new Set(frontendPackages.map(name => 'node_modules/' + name));
  if (server) {
    for (const [directory, dependency] of Object.entries(packages)) {
      if (directory && !dependency.dev) directories.add(directory);
    }
  }
  let notices = '';
  for (const directory of [...directories].sort()) {
    const dependency = packages[directory];
    const folder = path.join(root, directory);
    const installed = JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8'));
    if (!dependency || installed.version !== dependency.version) throw new Error('Dependency differs from lock: ' + directory);
    const entries = await readdir(folder);
    const licenses = entries.filter(name => /^(licen[cs]e(?:\..*)?|copyrightnotice\.txt)$/i.test(name)).sort();
    if (!licenses.length) throw new Error('Missing dependency license: ' + directory);
    notices += '\n' + directory + ' ' + dependency.version + ' (' + dependency.license + ')\n' + '='.repeat(60) + '\n';
    for (const license of licenses) notices += await readFile(path.join(folder, license), 'utf8') + '\n';
  }
  return notices;
}

export function sitesSources(identity, playback, analysis) {
  const github = (repo, revision) => 'https://github.com/' + repo + '/tree/' + revision;
  return [
    '# VoidPlayer Sites build sources', '',
    'The application uses LGPL-2.1-or-later. See [the license](dist/licenses/voidplayer-web.txt).',
    identity.dirty ? 'This preview includes local changes beyond the linked revision.' : '',
    '', '## Application and dependencies', '',
    '- [Application source](' + github('Nakiha/VoidPlayer-Web', identity.revision) + ')',
    '- [Bundled JavaScript and icon notices](dist/licenses/javascript.txt)',
    '- [Mediabunny license](dist/licenses/mediabunny.txt)',
    '', '## Playback', '',
    '- [Build scripts](' + github(playback.repository, playback.revision) + ')',
    '- [FFmpeg](' + github(playback.ffmpegRepository, playback.ffmpegRevision) + ')',
    '- [dav1d](' + github(playback.dav1dRepository, playback.dav1dRevision) + ')',
    '- [Provenance](dist/vendor/voidplayer-core/provenance.json) and [licenses](dist/vendor/voidplayer-core/LICENSES/)',
    '', '## Analysis', '',
    '- [Build scripts](' + github(analysis.repository, analysis.revision) + ')',
    '- [FFmpeg](' + github(analysis.ffmpegRepository, analysis.ffmpegRevision) + ')',
    '- [Threaded FFmpeg](' + github(analysis.ffmpegRepository, analysis.threadedFfmpegRevision) + ')',
    '- [Provenance](dist/vendor/voidplayer-analysis/provenance.json) and [license](dist/vendor/voidplayer-analysis/LICENSE)',
    '- [libvmaf](dist/vendor/voidplayer-analysis/LICENSE.libvmaf) and [libsvm](dist/vendor/voidplayer-analysis/LICENSE.libsvm)',
    '', '## Rebuild', '',
    'Check out the application revision, run `npm ci` with Node 24 or later and sync both cores using the',
    'scripts described in the application README. The release locks record the selected core and toolchain versions.',
    'Run `npm run package:sites` to rebuild the static package.', '',
  ].join('\n');
}
