import path from 'node:path';
import ts from 'typescript-ast';
import { parseSource } from './source-file.mjs';
import { checkFrontendNotices } from '../tools/release/notices.mjs';

const sourcePath = id => id.split(/[?#]/, 1)[0];
const profile = 'src/services/build-profile.ts';
const fullOnly = new Set([
  'media/indexing/media-index-client', 'media/indexing/index-stream-transport', 'media/indexing/library-index-reference',
  'media/indexing/mp4-playback-client', 'media/indexing/js-packet-index-client', 'media/indexing/flv-index-client',
  'services/identity', 'services/library', 'services/library-files', 'services/connection', 'services/frame-index',
  'analysis/bitstream/remote-client', 'review/annotation-client', 'agent/page-bridge', 'ui/identity-settings', 'ui/identity-onboarding', 'ui/connection-guide',
  'ui/library-file-menu', 'ui/source-actions', 'ui/library-browser', 'ui/library-annotation-counts', 'ui/library-columns', 'ui/enhancement',
].map(name => 'src/' + name + '.ts'));

// Inline the profile binding before the bundler discovers dynamic imports.
// Cross-module propagation happens too late to prevent emitting separate chunks.
export function inlineBuildProfile(code, id, root, sites) {
  const filename = sourcePath(id);
  if (!filename.endsWith('.ts') || !code.includes('build-profile.ts')) return;
  const file = parseSource(filename, code);
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    if (path.resolve(path.dirname(filename), sourcePath(node.moduleSpecifier.text)) !== path.resolve(root, profile)) continue;
    const clause = node.importClause, bindings = clause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || clause.name || bindings.elements.length !== 1
      || (bindings.elements[0].propertyName ?? bindings.elements[0].name).text !== 'localOnly') {
      throw new Error('Expected only the localOnly build profile in ' + id);
    }
    const declaration = 'const ' + bindings.elements[0].name.text + ' = ' + Boolean(sites) + ';';
    return { code: code.slice(0, node.getStart(file)) + declaration + code.slice(node.end), map: null };
  }
}

export function checkSitesBundle(bundle, root) {
  const forbidden = new Set();
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== 'chunk') continue;
    for (const [id, mod] of Object.entries(chunk.modules)) {
      if (mod.renderedLength === 0) continue;
      const name = path.relative(root, sourcePath(id)).replaceAll('\\', '/');
      if (fullOnly.has(name) || name.startsWith('src/admin/')) forbidden.add(name);
    }
  }
  if (forbidden.size) throw new Error('Sites includes server clients: ' + [...forbidden].sort().join(', '));
}

export function buildProfilePlugin(root, sites) {
  return {
    name: 'voidplayer-build-profile', enforce: 'pre', apply: 'build',
    transform(code, id) { return inlineBuildProfile(code, id, root, sites); },
    generateBundle(_options, bundle) {
      checkFrontendNotices(bundle);
      if (sites) checkSitesBundle(bundle, root);
    },
  };
}
