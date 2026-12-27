import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { moduleEdges } from './module-boundaries.mjs';

// Worker URL edges are explicit roots. Traverse relative runtime imports,
// re-exports and literal dynamic imports; type-only and package edges are excluded.
// Computed imports and arbitrary new Worker URLs are outside this check.
export const MEDIA_ROOTS = ['src/media/source.ts', 'src/presentation/presenter.ts', 'src/media/decoding/ffmpeg-worker.ts', 'src/media/decoding/packet-worker.ts', 'src/thumbnails/pixel-worker.ts'];

export function checkMediaTranslationBoundary(root) {
  const visited = new Set();
  function scan(file) {
    const label = relative(root, file).replaceAll('\\', '/');
    assert.ok(!label.startsWith('src/i18n'), `Translation dependency in media graph: ${label}`);
    assert.ok(existsSync(file), `Missing media dependency: ${label}`);
    if (visited.has(file)) return;
    visited.add(file);
    const code = readFileSync(file, 'utf8');
    for (const { specifier, kind } of moduleEdges(code, file)) {
      if ((kind === 'module' || kind === 'load') && specifier?.startsWith('.')) scan(join(dirname(file), specifier));
    }
  }
  for (const file of MEDIA_ROOTS) assert.ok(existsSync(join(root, file)), `Missing required media root: ${file}`);
  for (const file of MEDIA_ROOTS) scan(join(root, file));
}
