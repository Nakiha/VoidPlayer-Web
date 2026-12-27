// Running services use their own published frontend, independent of this candidate.
import path from 'node:path';
import { build } from 'vite';
import { stageFrontend } from './frontend-build.mjs';

const root = path.resolve(import.meta.dirname, '..');
await stageFrontend(path.join(root, 'dist'), path.join(root, '.run/frontend-build'), async stage => {
  await build({ root, build: { outDir: stage } });
});
