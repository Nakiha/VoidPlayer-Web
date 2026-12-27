import { FRONTEND_HTML_INPUTS } from '../frontend-entries.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import path from 'node:path';
import { runBrowserRegressions } from '../run-browser-regressions.mjs';

const receiptPath = '.run/test-suites/build-receipt.json';
// Hash actual bytes, including ignored decoder binaries and uncommitted edits.
// This is an explicit within-job receipt, never an implicit cross-run cache.
async function digest(root, names) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const absolute = path.join(root, relative);
    let entries;
    try { entries = await readdir(absolute, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOTDIR') { hash.update(relative); hash.update(await readFile(absolute)); return; }
      if (error.code === 'ENOENT') { hash.update(`missing:${relative}`); return; }
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error(`Build fingerprint does not follow symlinks: ${relative}/${entry.name}`);
      await visit(path.join(relative, entry.name));
    }
  }
  for (const name of names) await visit(name);
  return hash.digest('hex');
}
export async function buildFingerprint(root) {
  const bytes = await digest(root, ['src', 'shared', 'locales', 'server', 'scripts', 'test', 'public', ...FRONTEND_HTML_INPUTS,
    'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.shared.json', 'tsconfig.browser.json', 'tsconfig.server.json', 'vite.config.ts']);
  let revision = 'archive';
  try { revision = execFileSync('git', ['describe', '--always', '--dirty'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim(); } catch {}
  const configuration = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(VITE_|VOIDPLAYER_RELEASE_TAG$|NODE_ENV$|NODE_OPTIONS$)/.test(key)).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify({ bytes, revision, configuration })).digest('hex');
}

// Running browsers must not serve a mutable dist while another local suite
// rebuilds it. Copy into the owning fixture and fail setup if publication races
// with the copy; both the served assets and build-info then share one identity.
export async function snapshotBuild(source, target, { copy = cp } = {}) {
  const expected = await digest(source, ['.']);
  await copy(source, target, { recursive: true, mode: constants.COPYFILE_FICLONE });
  const [current, snapshot] = await Promise.all([digest(source, ['.']), digest(target, ['.'])]);
  if (current !== expected || snapshot !== expected) throw new Error('Frontend changed while taking a test snapshot; finish the build before starting this case');
  return target;
}
export function buildInvocation(command, platform = process.platform, npm = process.env.npm_execpath) {
  if (platform !== 'win32' || !/^npm(?:\.cmd)?$/i.test(command[0])) return command;
  const bundled = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const cli = [npm, bundled].find(file => file && /[\\/]npm-cli\.js$/i.test(file) && existsSync(file));
  if (!cli) throw new Error('npm-cli.js not found. Run the suite with npm or install npm alongside Node.');
  return [process.execPath, cli, ...command.slice(1)];
}
export async function prepareBuild({ root, directory, output = process.stdout, signal, prepared = false, command = [process.platform === 'win32' ? 'npm.cmd' : 'npm', 'run', 'build'] }) {
  const fingerprint = await buildFingerprint(root);
  const receipt = path.join(root, receiptPath);
  if (prepared) {
    const previous = JSON.parse(await readFile(receipt, 'utf8'));
    if (JSON.stringify(previous.command) !== JSON.stringify(command) || previous.fingerprint !== fingerprint || previous.platform !== process.platform || previous.node !== process.version || previous.output !== await digest(root, ['dist'])) {
      throw new Error('Prepared build is stale or belongs to another configuration. Run --prepare again.');
    }
    output.write('BUILD reused verified preparation receipt\n');
    return;
  }
  await rm(receipt, { force: true });
  const invocation = buildInvocation(command);
  const result = await runBrowserRegressions([{ name: 'build', command: invocation, timeoutMs: 300000 }], { cwd: root, directory: path.join(directory, 'build'), output, signal });
  if (!result.passed) throw new Error('Build preparation failed; see build/results.json');
  if (fingerprint !== await buildFingerprint(root)) throw new Error('Build inputs changed during preparation');
  await mkdir(path.dirname(receipt), { recursive: true });
  await writeFile(receipt, JSON.stringify({ command, fingerprint, output: await digest(root, ['dist']), platform: process.platform, node: process.version, preparedAt: new Date().toISOString() }, null, 2) + '\n');
}
