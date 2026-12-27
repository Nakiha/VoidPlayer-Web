import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, utimes, symlink, rm, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('cleanup defaults to dry-run and protects tracked files, user data and documented evidence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vp-clean-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vp-clean-outside-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const clean = (...args) => execFileSync(process.execPath, ['scripts/clean.mjs', ...args], { cwd: root, encoding: 'utf8' });
  try {
    await mkdir(path.join(root, 'scripts'));
    await copyFile(new URL('../../scripts/clean.mjs', import.meta.url), path.join(root, 'scripts/clean.mjs'));
    await mkdir(path.join(root,'shared/service'),{recursive:true});
    await copyFile(new URL('../../shared/service/data-directory.ts',import.meta.url),path.join(root,'shared/service/data-directory.ts'));
    await mkdir(path.join(root,'scripts/testing'),{recursive:true});
    await writeFile(path.join(root,'scripts/testing/manifest.json'),JSON.stringify({cases:[{artifacts:['.run/stale','.run/recent','.run/declared-data','.run/marker-parent','.run/config-parent','.run/report-parent']}]}));
    await writeFile(path.join(root,'voidplayer.config.json'),JSON.stringify({dataDir:'.run/config-parent/custom',logsDir:'.run/report-parent/reports'}));
    await writeFile(path.join(root, '.gitignore'), '.run/\nartifacts/\n');
    git('init', '--quiet');
    const fixtures = ['.run/stale/frame.bin', '.run/tracked/source.ts', '.run/data/workspaces.sqlite', '.run/evidence/report.json', '.run/custom-user-data/workspaces.sqlite', '.run/unknown/user.bin', '.run/declared-data/nested/library.sqlite', '.run/marker-parent/data/.voidplayer-user-data', '.run/config-parent/custom/user.bin', '.run/report-parent/reports/voidplayer-log-legacy.json', '.run/recent/frame.bin', 'artifacts/latest-release.json', 'artifacts/voidplayer-old.tar.gz'];
    for (const file of fixtures) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), 'keep bytes');
    }
    await writeFile(path.join(root, 'report.md'), 'Evidence: [.run/evidence/report.json](.run/evidence/report.json)');
    git('add', 'report.md', '.gitignore');
    git('add', '--force', '.run/tracked/source.ts');
    await writeFile(path.join(root, '.run/tracked/source.ts'), 'uncommitted change');
    await writeFile(path.join(outside, 'user.txt'), 'outside bytes');
    await symlink(outside, path.join(root, '.run/external'), process.platform === 'win32' ? 'junction' : 'dir');
    const old = new Date(Date.now() - 30 * 86400_000);
    for (const file of ['.run/stale/frame.bin', '.run/stale', 'artifacts/voidplayer-old.tar.gz']) await utimes(path.join(root, file), old, old);
    // The parent alone looks old; its fresh child must keep the directory alive.
    await utimes(path.join(root, '.run/recent'), old, old);
    assert.match(clean('--keep-days=14'), /未做任何修改/);
    await access(path.join(root, '.run/stale/frame.bin'));
    assert.match(clean('--apply', '--keep-days=14'), /已删除 2 项/);
    await assert.rejects(access(path.join(root, '.run/stale')));
    await access(path.join(root, '.run/recent/frame.bin'));
    clean('--apply', '--keep-days=0');
    for (const file of ['.run/config-parent/custom/user.bin', '.run/report-parent/reports/voidplayer-log-legacy.json', '.run/custom-user-data/workspaces.sqlite', '.run/unknown/user.bin', '.run/declared-data/nested/library.sqlite', '.run/marker-parent/data/.voidplayer-user-data', '.run/data/workspaces.sqlite', '.run/evidence/report.json', 'artifacts/latest-release.json']) assert.equal(await readFile(path.join(root, file), 'utf8'), 'keep bytes');
    assert.equal(await readFile(path.join(root, '.run/tracked/source.ts'), 'utf8'), 'uncommitted change');
    assert.equal(await readFile(path.join(outside, 'user.txt'), 'utf8'), 'outside bytes');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const alias = path.join(outside, 'logs-alias');
    await symlink(path.join(root, '.run/report-parent'), alias, kind);
    const checkout = path.join(outside, 'checkout');
    await symlink(root, checkout, kind);
    const config = path.join(root, 'voidplayer.config.json');
    await mkdir(path.join(root, '.run/recent'), { recursive: true });
    await writeFile(path.join(root, '.run/recent/temporary'), 'regenerable');
    const preview = () => execFileSync(process.execPath, ['--preserve-symlinks-main', path.join(checkout, 'scripts/clean.mjs'),
      '--keep-days=0', '--verbose'], { cwd: root, encoding: 'utf8' });
    await writeFile(config, JSON.stringify({ dataDir: '.run/config-parent/custom', logsDir: path.join(alias, 'reports', 'future') }));
    assert.doesNotMatch(clean('--keep-days=0', '--verbose'), /\.run\/report-parent/, 'protect the real parent even if the configured leaf is absent');
    assert.match(preview(), /\[evidence\] \.run\/recent/, 'the checkout may have a symlinked parent');
    assert.doesNotMatch(preview(), /\.run\/report-parent/);
    if (process.platform === 'win32') {
      await writeFile(config, JSON.stringify({ dataDir: '.RUN/CONFIG-PARENT/CUSTOM', logsDir: '.RUN/REPORT-parent/reports' }));
      assert.doesNotMatch(clean('--keep-days=0', '--verbose'), /\.run\/(?:report|config)-parent/);
    }
    clean('--apply', '--keep-days=0');
    assert.equal(await readFile(path.join(alias, 'reports/voidplayer-log-legacy.json'), 'utf8'), 'keep bytes');
    assert.throws(() => clean('--only=unknown'), /未知分类/);
    assert.throws(() => clean('--keep-days=-1'), /非负数字/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
