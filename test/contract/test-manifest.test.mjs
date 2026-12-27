import { hasAwaitedCall, hasAssignment } from '../helpers/source-contract.mjs';
import {parseOptions} from '../../scripts/testing/options.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectAnalysisMatrixRows } from '../../scripts/testing/analysis-matrix.mjs';
import { testManifest, validateManifest, selectCases, validateCiBrowserCoverage } from '../../scripts/testing/manifest.mjs';

const clone = () => structuredClone(testManifest);
const retired = JSON.parse(readFileSync(new URL('../../docs/evidence/retired-test-entrypoints.json', import.meta.url), 'utf8')).aliases;
const migrated = JSON.parse(readFileSync(new URL('../uri-state-migration.json', import.meta.url), 'utf8')).replacements;
const priorScript = row => retired.find(old => old.caseIds.includes(row.id))?.script ?? row.script;
test('direct media diagnostics may skip missing tools locally but fail in CI', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vp-no-core-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const ci of ['false', 'true']) {
    const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=^JS demux-only',
      'test/media/frame-index-scan-modes.test.ts'], {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, CI: ci, WASM_CORE_DIR: directory }, cwd: path.resolve(import.meta.dirname, '../..'),
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, ci === 'true' ? 1 : 0, result.stdout + result.stderr);
    assert.match(result.stdout, /WASM core is not synced/);
  }
});

test('npm test enumerates the complete unit catalog with no lost or repeated compatibility cases', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const command = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.test.split(' ');
  assert.equal(command[0], 'node');
  const result = spawnSync(process.execPath, [...command.slice(1), '--list'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const selection = JSON.parse(result.stdout);
  assert.deepEqual(selection, selectCases({ suite: 'unit' }));
  const files = readdirSync(path.join(root, 'test'), { recursive: true })
    .filter(file => /\.test\.(ts|mjs)$/.test(file)).map(file => 'test/' + file.split(path.sep).join('/')).sort();
  for (const platform of ['linux', 'darwin', 'win32']) {
    const selected = selectCases({ suite: 'unit', platform });
    assert.deepEqual(selected.excluded, []);
    assert.deepEqual(selected.selected.map(row => row.script).sort(), files);
  }
});
test('every existing test and check has an explicit registration or explained tool classification', () => assert.equal(validateManifest(), true));
test('manifest rejects duplicate IDs, dangling paths, unknown suites/engines and missing gate declarations', () => {
  for (const mutate of [
    m => m.suites.push(m.suites[0]), m => { m.cases[0].script = 'test/../outside.test.ts'; },
    m => m.cases.push(m.cases[0]), m => { m.cases[0].script = 'test/missing.test.ts'; },
    m => { m.cases[0].suites.push('unknown'); }, m => { m.cases[0].engines = ['safari']; },
    m => { delete m.cases[0].required; }, m => { m.cases[0].kind = 'tool'; },
    m => { m.cases[0].implementation = 'scripts/testing/browser/missing.mjs'; },
    m => { m.cases[0].implementation = 'scripts/testing/browser/../outside.mjs'; },
    m => { m.cases.find(row => row.kind === 'diagnostic').restrictions = []; },
    m => { m.cases.find(row => row.suites.includes('fast')).fixtures = ['core']; },
  ]) { const manifest = clone(); mutate(manifest); assert.throws(() => validateManifest(manifest)); }
});
test('new checks cannot silently escape registration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vp-manifest-'));
  try {
    await mkdir(path.join(root, 'test')); await mkdir(path.join(root, 'scripts'));
    await writeFile(path.join(root, 'test/unregistered.test.ts'), '');
    assert.throws(() => validateManifest({ ...testManifest, cases: [] }, root), /Unregistered check/);
    await rm(path.join(root, 'test/unregistered.test.ts'));
    await mkdir(path.join(root, 'scripts/testing/browser/ui'), { recursive: true });
    await writeFile(path.join(root, 'scripts/testing/browser/ui/unregistered.mjs'), '');
    assert.throws(() => validateManifest({ ...testManifest, cases: [] }, root), /Unregistered check: scripts\/testing\/browser/);
    await rm(path.join(root, 'scripts/testing/browser/ui/unregistered.mjs'));
    await mkdir(path.join(root, 'scripts/tools/perf'), { recursive: true });
    await writeFile(path.join(root, 'scripts/tools/perf/unregistered.mjs'), '');
    assert.throws(() => validateManifest({ ...testManifest, cases: [] }, root), /Unregistered check: scripts\/tools\/perf/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Node implementations have one classified owner while every old command remains registered', () => {
  const owners = new Map();
  for (const row of testManifest.cases.filter(row => row.script.startsWith('test/'))) {
    assert.match(row.implementation??row.script, /^test\/(unit|contract|media)\/[^/]+\.test\.(ts|mjs)$/);
    const prior = owners.get(row.implementation??row.script);
    assert.ok(!prior || prior === row.script, `${row.id}: two commands would execute the same implementation twice`);
    owners.set(row.implementation??row.script, row.script);
  }
  assert.ok(owners.size >= 127, 'retain every original Node implementation; new registered cases may be added');
  for (const name of ['flv-fixture.ts', 'http-request.ts', 'packet-fixture.ts', 'range-bridge-worker.ts']) {
    const source = readFileSync(new URL('../' + name, import.meta.url), 'utf8');
    assert.ok(source.includes(`'./helpers/${name}'`), `${name}: old helper or worker URL no longer forwards`);
    assert.ok(readFileSync(new URL('../helpers/' + name, import.meta.url), 'utf8').length > 0);
  }
});
test('coverage floor retains original commands, required cells and CI membership', () => {
  const baseline = JSON.parse(readFileSync(new URL('../testing-coverage-baseline.json', import.meta.url), 'utf8'));
  for (const cell of baseline) {
    const row = testManifest.cases.find(row => row.id === cell.id);
    if (!row) {
      const migration = JSON.parse(readFileSync(new URL('../uri-state-migration.json', import.meta.url), 'utf8'));
      const replacements = migration.replacements[cell.id]?.map(id => testManifest.cases.find(row => row.id === id));
      assert.ok(replacements?.length && replacements.every(Boolean), `lost case ${cell.id}`);
      assert.ok(replacements.some(row => row.required && cell.engines.every(engine => row.engines.includes(engine))), `${cell.id}: replacement engine gate`);
      for (const suite of cell.ci) assert.ok(replacements.some(row => row.suites.includes(suite)), `${cell.id}: replacement CI ${suite}`);
      continue;
    }
    assert.equal(priorScript(row), cell.script, cell.id + ': lost original script mapping');
    for (const key of ['engines', 'platforms', 'inputs', 'required', 'env']) assert.deepEqual(row[key], cell[key], `${cell.id}: changed ${key}`);
    const canonical = row.implementation ?? row.script;
    const expectedCommand = cell.command.map(arg => arg === cell.script ? canonical : arg === './' + cell.script ? './' + canonical : arg);
    assert.deepEqual(row.command, expectedCommand, `${cell.id}: changed command arguments beyond the entry migration`);
    for (const suite of cell.ci) assert.ok(row.suites.includes(suite), `${cell.id}: removed from ${suite}`);
  }
});
test('local and CI select the same applicable matrix; filters cannot fake engine/input support', () => {
  const linux = selectCases({ suite: 'uncovered', platform: 'linux' }).selected;
  for (const engine of ['webkit', 'chromium']) assert.ok(linux.some(row => row.id === `browser-contracts-${engine}`));
  assert.deepEqual(linux.map(row => row.id), selectCases({ suite: 'uncovered', platform: 'darwin' }).selected.map(row => row.id));
  assert.equal(selectCases({ suite: 'browser', engine: 'webkit', input: 'local' }).selected.filter(row => row.id.startsWith('hevc-timeline')).length, 1);
  const multi = selectCases({ suite: 'browser' }).selected.filter(row => row.engines.length > 1);
  assert.ok(multi.length);
  for (const engine of ['chromium', 'webkit']) {
    const focused = selectCases({ suite: 'browser', engine }).selected;
    for (const row of multi) {
      const run = focused.find(entry => entry.id === row.id);
      assert.deepEqual(run?.engines, [engine], row.id);
      assert.deepEqual(run.command, [...row.command, engine], row.id);
    }
  }
  const windows = selectCases({ suite: 'ci-native-console', platform: 'darwin' });
  assert.equal(windows.selected.length, 0); assert.match(windows.excluded[0].reason, /platform darwin/);
  for (const query of [{ suite: 'typo' }, { caseIds: ['missing'] }, { suite: 'browser', engine: 'safari' }, { suite: 'browser', platform: 'unknown' }]) assert.throws(() => selectCases(query));
});
test('CI uses the catalog for required suites and keeps platform/input matrices and informational gates', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release-preview.yml', import.meta.url), 'utf8');
  for (const suite of ['source','ci-node-media','ci-analysis-ui','ci-playback','ci-cache','ci-flv','flv-startup','ci-fate','ci-https','uncovered','ci-native-node','ci-native-bun','ci-native-http','ci-native-https','ci-native-console']) {
    if(suite==='ci-node-media')assert.match(workflow,/scripts\/run-tests\.mjs ci-node-media-\$\{\{ matrix.part \}\}/);
    else assert.match(workflow, new RegExp(`scripts/run-tests\\.mjs ${suite}(?: |\\n)`));
    assert.ok(selectCases({ suite, platform: suite === 'ci-native-console' ? 'win32' : 'linux' }).selected.length);
  }
  assert.doesNotMatch(workflow, /npm run (?:test:|build|release)/);
  assert.match(workflow, /engine: \[chromium, webkit\][\s\S]*input: \[local, remote\]/);
  for (const platform of ['linux-x64','windows-x64','darwin-arm64']) assert.ok(workflow.includes(platform));
  assert.equal(testManifest.cases.find(row => row.id === 'https-playback-benchmark').required, false);
  assert.deepEqual(testManifest.cases.find(row => row.id === 'perf-https-pair').suites, [], 'legacy paired benchmark is never scheduled');
  assert.ok(!testManifest.suites.some(suite => suite.startsWith('ci-perf')));
  assert.equal(testManifest.cases.find(row => row.id === 'https-playback-functional').required, true);
});

test('single-engine scripts cannot be advertised as a different browser matrix', () => {
  for (const row of testManifest.cases) {
    if (!row.script.startsWith('scripts/')) continue;
    const source = readFileSync(new URL('../../' + (row.implementation ?? row.script), import.meta.url), 'utf8');
    const imports = /import\s*\{([^}]+)\}\s*from\s*['"](?:playwright|[^'"]*browser-engines\.mjs)['"]/.exec(source)?.[1].split(',').map(name => name.trim());
    if (!imports) continue;
    for (const engine of row.engines.filter(engine => ['chromium','webkit'].includes(engine))) {
      assert.ok(imports.includes(engine), `${row.id}: does not import ${engine}`);
    }
  }
});

test('retired paths map once to a live owner or the recorded URI replacements', () => {
  const seen = new Set();
  for (const { script, implementation, caseIds } of retired) {
    assert.throws(() => readFileSync(new URL('../../' + script, import.meta.url)), { code: 'ENOENT' });
    for (const id of caseIds) {
      assert.ok(!seen.has(id), id);
      seen.add(id);
      const row = testManifest.cases.find(candidate => candidate.id === id);
      if (row) assert.equal(row.script, implementation, id);
      else assert.ok(migrated[id]?.length && migrated[id].every(name => testManifest.cases.some(c => c.id === name)), id);
    }
  }
});

test('compatibility entries point to registered domain implementations without changing CLI behavior', () => {
  for (const row of testManifest.cases.filter(row => row.implementation)) {
    const entry = readFileSync(new URL('../../' + row.script, import.meta.url), 'utf8').replace(/^\/\/.*$/gm, '').trim();
    const match = /^(?:import|export \* from) ['"]([^'"]+)['"];?$/.exec(entry);
    assert.ok(match, `${row.id}: entry must only load its implementation`);
    assert.equal(new URL(match[1], new URL('../../' + row.script, import.meta.url)).href,
      new URL('../../' + row.implementation, import.meta.url).href);
  }
});

test('identity browser checks retain their lightweight prerequisites', () => {
  // The legacy identity-only selector needs no decoder; daily CI folds it into the core browser profile.
  for (const row of selectCases({suite:'ci-identity-browser',platform:'linux'}).selected) {
    assert.deepEqual(row.engines,['chromium'],`${row.id}: identity job installs Chromium only`);
    assert.deepEqual(row.fixtures,[],`${row.id}: identity job has no downloaded decoder/media`);
  }

});

test('identity source checks require no downloaded core, media or browser build', () => {
  for (const row of selectCases({ suite: 'ci-identity-unit' }).selected) {
    assert.deepEqual(row.fixtures, [], `${row.id}: identity unit job does not download fixtures`);
    assert.equal(row.build, false);
    assert.deepEqual(row.engines, ['node']);
  }
});

test('analysis matrix, streaming diagrams and incremental indexing are independently required in CI with unchanged case budgets', () => {
  for (const engine of ['chromium', 'webkit']) {
    const cases = selectCases({ suite: 'ci-analysis-browser', engine, platform: 'linux' }).selected;
    const parts = cases.filter(row => row.script === 'scripts/check-bitstream-analysis-browser.mjs' && !row.command.includes('--layout-only') && !row.command.includes('--navigation-only'));
    if (engine === 'webkit') {
      const navigation = cases.find(row => row.command.includes('--navigation-only'));
      assert.ok(navigation?.required && navigation.timeoutMs === 120000 && navigation.suites.includes('ci-analysis-ui'));
    }
    assert.equal(parts.length, 7);
    assert.deepEqual(parts.map(row => row.command.at(-1)).sort(), ['--diagrams-only', '--incremental-only', '--matrix-part=flv-enhanced', '--matrix-part=flv-legacy', '--matrix-part=fmp4', '--matrix-part=mp4', '--matrix-part=ts']);
    const matrix = JSON.parse(readFileSync(new URL('../../scripts/bitstream-analysis-matrix.json', import.meta.url), 'utf8'));
    const cells = parts.filter(row => row.command.includes('--matrix-only'));
    const selected = cells.flatMap(row => selectAnalysisMatrixRows(matrix.rows, row.command));
    assert.equal(selected.length, matrix.rows.length, 'CI partitions retain every admitted matrix row');
    assert.equal(new Set(selected.map(row => row.fixture)).size, matrix.rows.length, 'partitions neither overlap nor drop fixtures');
    assert.equal(selected.reduce((count, row) => count + row.inputs.length * 2, 0), 52);
    assert.deepEqual(selectAnalysisMatrixRows(matrix.rows, []), matrix.rows, 'unfiltered CLI still runs the complete matrix');
    assert.throws(() => selectAnalysisMatrixRows(matrix.rows, ['--matrix-part=unknown']), /Unknown/);
    assert.throws(() => selectAnalysisMatrixRows(matrix.rows, ['--matrix-part=mp4', '--matrix-part=flv-legacy']), /Choose one/);
    assert.ok(parts.every(row => row.required && row.timeoutMs === 600000));
    assert.equal(new Set(parts.flatMap(row => row.artifacts)).size, 7, 'each case owns separate evidence');
  }
});

test('parallel analysis CI suites are a disjoint complete partition of the browser umbrella', () => {
  for (const engine of ['chromium', 'webkit']) {
    const umbrella = selectCases({suite:'ci-analysis-browser', engine}).selected;
    const partitions = ['mp4', 'flv-legacy', 'flv-enhanced', 'fmp4', 'ts', 'js-containers'].flatMap(part => {
      const selected = selectCases({suite:`ci-analysis-matrix-${part}`, engine}).selected;
      assert.equal(selected.length, 1, `${engine}/${part}: one 600s matrix case per CI job`);
      if(part==='js-containers')assert.equal(selected[0].implementation??selected[0].script,'scripts/testing/browser/media/js-containers.mjs');else assert.ok(selected[0].command.includes(`--matrix-part=${part}`));
      assert.equal(selected[0].timeoutMs, 600000); assert.equal(selected[0].required, true);
      return selected;
    });
    const app = selectCases({suite:'uncovered', engine}).selected.filter(row => umbrella.some(cell => cell.id === row.id));
    const residual = [...selectCases({suite:'ci-analysis-ui', engine}).selected, ...app];
    assert.ok(residual.every(row => !row.command.includes('--matrix-only')));
    assert.deepEqual([...partitions, ...residual].map(row => row.id).sort(), umbrella.map(row => row.id).sort());
    assert.equal(new Set([...partitions, ...residual].map(row => row.id)).size, umbrella.length);
  }
});

test('FLV analysis prerequisites are locally generated for unit and browser consumers', () => {
  const fixture = testManifest.fixtures['analysis-flv'];
  assert.equal(fixture.prepareOnDemand, true);
  assert.deepEqual(fixture.prepare, ['node', 'scripts/make-analysis-flv-fixtures.ts']);
  const matrix = JSON.parse(readFileSync(new URL('../../scripts/bitstream-analysis-matrix.json', import.meta.url), 'utf8'));
  assert.deepEqual(fixture.inputs, matrix.rows.filter(row => row.container === 'mp4').map(row => `fixtures/video/${row.fixture}`));
  for (const row of matrix.rows.filter(row => row.container === 'flv')) assert.ok(fixture.paths.includes(`fixtures/flv-analysis/${row.fixture}`));
  for (const suffix of ['tail', 'gap', 'sequence']) assert.ok(fixture.paths.includes(`fixtures/flv-analysis/legacy-h264-${suffix}.flv`));
  assert.deepEqual(Object.entries(testManifest.fixtures).filter(([, row]) => row.prepareOnDemand).map(([id]) => id), ['demux-removal', 'analysis-execution', 'analysis-flv', 'js-containers', 'analysis-ts', 'analysis-fmp4', 'hlg']);
  for (const suite of ['unit', 'media']) assert.ok(selectCases({suite}).selected.find(row => row.id === 'node-bitstream-analysis-flv').fixtures.includes('analysis-flv'));
  for (const part of ['mp4', 'flv-legacy', 'flv-enhanced']) for (const row of selectCases({suite:`ci-analysis-matrix-${part}`}).selected) {
    assert.ok(row.fixtures.includes('analysis-flv'));
  }
  const noInputs = clone(); delete noInputs.fixtures['analysis-flv'].inputs;
  assert.throws(() => validateManifest(noInputs), /explicit local inputs/);
  const unsafe = clone(); unsafe.fixtures['analysis-flv'].inputs = ['../source.mp4'];
  assert.throws(() => validateManifest(unsafe), /explicit local inputs/);
});

test('every required browser cell is selected by an actual CI suite or expanded engine/input matrix', () => {
  const workflows = ['release-preview.yml', 'checks.yml'].map(file => readFileSync(new URL('../../.github/workflows/' + file, import.meta.url), 'utf8'));
  assert.equal(validateCiBrowserCoverage(workflows), true);
  const missing = clone(); missing.cases.find(row => row.id === 'browser-library-webkit').suites = ['browser'];
  assert.throws(() => validateCiBrowserCoverage(workflows, missing), /browser-library-webkit/);
  const lostMatrix = workflows.map(source => source.replace('engine: [chromium, webkit]\n        input: [local, remote]', 'engine: [chromium]\n        input: [local, remote]'));
  assert.throws(() => validateCiBrowserCoverage(lostMatrix), /hevc-timeline-webkit/);
  const lostInput = workflows.map(source => source.replace('input: [local, remote]', 'input: [remote]'));
  assert.throws(() => validateCiBrowserCoverage(lostInput), /hevc-timeline-.*-local/);
  for (const part of ['mp4', 'flv-legacy', 'flv-enhanced', 'fmp4', 'ts','js-containers']) {
    const lostPart = workflows.map(source => source.replace('part: [mp4, flv-legacy, flv-enhanced, fmp4, ts, js-containers]',
      `part: [${['mp4', 'flv-legacy', 'flv-enhanced', 'fmp4', 'ts','js-containers'].filter(value => value !== part).join(', ')}]`));
    assert.throws(() => validateCiBrowserCoverage(lostPart), /browser-(?:bitstream-(analysis|fmp4|ts)|js-containers)/);
  }
  const lostAnalysisEngine = workflows.map(source => source.replace('engine: [chromium, webkit]\n        part:', 'engine: [chromium]\n        part:'));
  assert.throws(() => validateCiBrowserCoverage(lostAnalysisEngine), /browser-bitstream-analysis.*webkit/);
});
test('all source-only Node checks run before media dependencies are prepared', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release-preview.yml', import.meta.url), 'utf8');
  const job = workflow.split('  source-logic:\n')[1].split('\n  analysis-browser:')[0];
  assert.doesNotMatch(job, /needs:|playwright install|sync-samples|download-artifact/);
  assert.match(job, /run-tests\.mjs source/);
  const eligible = testManifest.cases.filter(row => row.kind === 'regression' && row.suites.includes('unit') && !row.fixtures.length && !row.tools.length && !row.build && row.engines.join() === 'node');
  assert.deepEqual(selectCases({ suite: 'source' }).selected.map(row => row.id), eligible.map(row => row.id));
  const missing = clone(); missing.cases.find(row => row.id === 'node-uri-state').suites = ['unit'];
  assert.throws(() => validateManifest(missing), /missing from source suite/);
});

test('canonical commands bypass compatibility aliases and reject ambiguous execution paths',()=>{
  for(const row of testManifest.cases){
    const entry=row.implementation??row.script;
    assert.equal(row.command.filter(arg=>arg===entry||arg==='./'+entry).length,1);
    if(row.implementation)assert.ok(!row.command.includes(row.script));
  }
  const owner=testManifest.cases.find(row=>row.implementation);
  for(const command of [owner.command.map(arg=>arg===owner.implementation?owner.script:arg),[...owner.command,owner.implementation]]) {
    const copy=clone();copy.cases.find(row=>row.id===owner.id).command=command;
    assert.throws(()=>validateManifest(copy),/canonical implementation exactly once/);
  }
});

test('legacy basic-browser npm alias selects exactly its original engine case on every platform', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const command = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:browser'].split(' ');
  assert.equal(command[0], 'node', 'npm alias must delegate preparation and execution to the runner');
  for (const platform of ['linux', 'darwin', 'win32']) for (const engine of [undefined, 'webkit', 'chromium']) {
    const selection = selectCases({ alias: 'test:browser', engine, platform });
    assert.deepEqual(selection.selected.map(row => row.id), [`browser-browser-${engine ?? 'webkit'}`]);
    assert.deepEqual(selection.excluded, []);
    const row = selection.selected[0];
    assert.deepEqual(row.command, ['node', 'scripts/check-browser.mjs', engine ?? 'webkit']);
    assert.equal(row.build, true);
    assert.equal(row.required, true);
    assert.equal(row.timeoutMs, 600000);
  }
  for (const engine of [undefined, 'webkit', 'chromium']) {
    const result = spawnSync(process.execPath, [...command.slice(1), ...(engine ? [engine] : []), '--list'], { cwd: root, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), selectCases({ alias: 'test:browser', engine }));
  }
  for (const options of [{ alias: 'test:unknown' }, { alias: 'test:browser', engine: 'chrome' },
    { alias: 'test:browser', suite: 'browser' }, { alias: 'test:browser', caseIds: ['node-i18n'] }]) assert.throws(() => selectCases(options));
});

test('npm alias bindings reject missing/duplicate defaults, engine ambiguity and independent package execution', () => {
  const row = manifest => manifest.cases.find(row => row.id === 'browser-browser-webkit');
  const other = manifest => manifest.cases.find(row => row.id === 'browser-browser-chromium');
  for (const mutate of [
    manifest => { row(manifest).npmAliases[0].default = false; },
    manifest => { other(manifest).npmAliases[0].default = true; },
    manifest => { other(manifest).engines = ['webkit']; },
    manifest => { row(manifest).npmAliases = {}; },
    manifest => { row(manifest).npmAliases[0].name = '../unsafe'; },
    manifest => { delete row(manifest).npmAliases[0].default; },
    manifest => { for (const item of [row(manifest), other(manifest)]) item.npmAliases[0].name = 'test:unknown'; },
  ]) { const manifest = clone(); mutate(manifest); assert.throws(() => validateManifest(manifest), /npm alias/); }
});

test('CI coverage expands aliases through the actual runner parser instead of assuming their default engine', () => {
  const manifest = { ...testManifest, cases: testManifest.cases.filter(row => row.npmAliases?.some(binding => binding.name === 'test:browser')) };
  const workflow = 'jobs:\n  basic:\n    strategy:\n      matrix:\n        engine: [chromium, webkit]\n    steps:\n      - run: node scripts/run-tests.mjs --alias test:browser ${{ matrix.engine }}\n';
  assert.equal(validateCiBrowserCoverage([workflow], manifest), true);
  const defaultOnly = 'jobs:\n  basic:\n    steps:\n      - run: node scripts/run-tests.mjs --alias test:browser\n';
  assert.throws(() => validateCiBrowserCoverage([defaultOnly], manifest), /browser-browser-chromium/);
  assert.throws(() => validateCiBrowserCoverage([workflow.replace('chromium, webkit', 'chrome, webkit')], manifest), /unsupported engine/);
});

test('legacy npm filter arguments are forwarded literally and cannot masquerade as full CI coverage', () => {
  const arg = '--filter=analysis recovery';
  const selection = selectCases({ alias: 'test:browser', engine: 'chromium', caseArguments: [arg] });
  assert.deepEqual(selection.selected[0].command, ['node', 'scripts/check-browser.mjs', 'chromium', arg]);
  assert.equal(selection.selected[0].executionScope, 'filtered');
  const root = path.resolve(import.meta.dirname, '../..');
  const command = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:browser'].split(' ');
  const result = spawnSync(process.execPath, [...command.slice(1), 'chromium', arg, '--list'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), selection);
  assert.throws(() => selectCases({ alias: 'test:browser', caseArguments: ['--unsupported=value'] }), /Unsupported case argument/);
  const presentation = clone();
  const layered = presentation.cases.find(row => row.engineArgument);
  layered.npmAliases = [{ name: 'test:filtered-presentation', default: true, argumentPrefixes: ['--filter='] }];
  const filtered = selectCases({ alias: 'test:filtered-presentation', engine: 'webkit', caseArguments: [arg] }, presentation).selected[0];
  assert.deepEqual(filtered.command, [...layered.command, 'webkit', arg]);
  assert.deepEqual(filtered.engines, ['webkit']);
  assert.equal(filtered.executionScope, 'filtered');
  const filteredWorkflow = 'jobs:\n  basic:\n    steps:\n      - run: node scripts/run-tests.mjs --alias test:browser chromium --filter=partial\n';
  assert.throws(() => validateCiBrowserCoverage([filteredWorkflow]), /cannot claim a filtered/);
  const bad = clone(); bad.cases.find(row => row.id === 'browser-browser-webkit').npmAliases[0].argumentPrefixes = ['../unsafe'];
  assert.throws(() => validateManifest(bad), /npm alias binding/);
});

test('all remaining npm commands retain their literal legacy stages and defaults through canonical owners',()=>{
 const baseline=JSON.parse(readFileSync(new URL('../helpers/npm-command-baseline.json',import.meta.url),'utf8'));
 const scripts=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).scripts;
 assert.equal(Object.keys(baseline).length,48);
 const original=JSON.stringify(testManifest.cases);
 for(const [alias,legacy]of Object.entries(baseline)){
  assert.equal(scripts[alias],`node scripts/run-tests.mjs --alias ${alias}`);
  const selection=selectCases({alias,platform:'win32'});
  assert.ok(selection.selected.length,alias);assert.deepEqual(selection.excluded,[]);
  if(alias==='test:hevc-timeline:browser'){
   assert.equal(selection.selected.length,4);assert.deepEqual(new Set(selection.selected.flatMap(row=>row.engines)),new Set(['chromium','webkit']));
   for(const engine of ['chromium','webkit'])for(const input of ['local','remote'])assert.equal(selectCases({alias,caseArguments:[engine,input],platform:'win32'}).selected.length,1);
   assert.throws(()=>selectCases({alias,caseArguments:['typo'],platform:'win32'}),/Unsupported/);continue;
  }
  const old=legacy.split(' && ').filter(command=>command!=='npm run build').map(command=>command.split(' '));
  assert.equal(selection.selected.length,old.length,alias);
  old.forEach((command,i)=>{
   const row=selection.selected[i],entry=row.implementation??row.script;
   const at=command.findIndex(arg=>arg.startsWith('scripts/')||arg.startsWith('test/'));
   if (row.script === 'scripts/testing/browser/workspace/uri-state.mjs') { assert.equal(row.required, true); return; }
   assert.equal(command[at],priorScript(row),`${alias}: same legacy owner`);command[at]=entry;
   assert.deepEqual(row.command,command,alias);assert.equal(row.required,true,'legacy npm failure remains blocking even for a manual stage');
   const canonical=testManifest.cases.find(candidate=>candidate.id===row.id);
   for(const field of ['timeoutMs','fixtures','tools','build','platforms','artifacts','restrictions','kind'])assert.deepEqual(row[field],canonical[field],`${alias} ${field}`);
  });
  if(old.length>1)assert.equal(selection.stopOnFailure,true);
 }
 assert.equal(JSON.stringify(testManifest.cases),original,'alias projection never rewrites CI case metadata');
});

test('npm argument compatibility keeps package paths, multiple real browsers and required hardware flags',()=>{
 for(const [alias,args]of [['test:release:browser',['/tmp/a package.tar.gz','chromium']],['test:webgpu:browser',['chrome','msedge']],['test:color:windows',['--file','/tmp/a clip.mkv','msedge']],['test:hdr:browser',['--some-future-flag']]]){
  const options=parseOptions(['--list','--alias',alias,...args]);
  const selected=selectCases({...options,platform:'win32'}).selected;
  assert.deepEqual(selected.at(-1).command.slice(-args.length),args,alias);
 }
 const hdr=selectCases({alias:'test:hdr:color',platform:'win32'}).selected;
 assert.ok(hdr[1].command.includes('--require-webgpu'));assert.equal(hdr[1].kind,'manual-regression');
 assert.deepEqual(selectCases({alias:'test:hdr:native',platform:'win32'}).selected[0].command.slice(-2),['chrome','--require-native']);
 assert.equal(selectCases({alias:'test:range:browser',caseArguments:['chromium'],platform:'darwin'}).selected[0].id,'browser-range-chromium');
 for(const mutation of [m=>m.npmCommands['test:range:browser'].cases.push(m.npmCommands['test:range:browser'].cases[0]),m=>m.npmCommands['test:range:browser'].engineCases.chromium='node-hdr-color',m=>m.npmCommands['test:range:browser'].cases[0].id='missing']){
  const m=clone();mutation(m);assert.throws(()=>validateManifest(m));
 }
});

test('release aliases preserve the default archive dash and only require latest metadata for that default',()=>{
 const options=parseOptions(['--list','--alias','test:release:browser','-','chromium','--version-only']);
 const selected=selectCases(options).selected;assert.deepEqual(selected[0].command.slice(-3),['-','chromium','--version-only']);
 assert.ok(selected[0].fixtures.includes('release-package'));
 for(const alias of ['test:release','test:release:browser']){
  const row=selectCases({alias,caseArguments:['/tmp/explicit package.tar.gz']}).selected[0];
  assert.equal(row.fixtures.includes('release-package'),false,'an explicit archive must not require unrelated latest-release.json');
  assert.ok(selectCases({alias}).selected[0].fixtures.includes('release-package'));
 }
});
test('explicit npm engine selection narrows HEVC and rejects unsupported range variants',()=>{
 const rows=selectCases({alias:'test:hevc-timeline:browser',engine:'chromium'}).selected;
 assert.equal(rows.length,2);assert.ok(rows.every(row=>row.engines.join()==='chromium'));
 assert.equal(selectCases({alias:'test:hevc-timeline:browser',engine:'chromium',caseArguments:['remote']}).selected.length,1);
 assert.throws(()=>selectCases({alias:'test:hevc-timeline:browser',engine:'chromium',caseArguments:['webkit','local']}),/Unsupported|conflict/i);
 assert.throws(()=>selectCases({alias:'test:range:browser',engine:'chrome'}),/Unsupported/i);
 assert.throws(()=>selectCases({alias:'test:range:browser',caseArguments:['chrome']}),/Unsupported/i);
});

test('media Node domain partitions are a complete disjoint selection and reject drift',()=>{
  for(const platform of ['linux','darwin','win32']){
    const all=selectCases({suite:'ci-node-media',platform}).selected;
    const parts=testManifest.ciNodeMediaShards.flatMap(name=>selectCases({suite:'ci-node-media-'+name,platform}).selected);
    assert.equal(new Set(parts.map(row=>row.id)).size,parts.length,'no repeated cases across isolated workers');
    assert.deepEqual(parts.map(row=>row.id).sort(),all.map(row=>row.id).sort(),platform+': complete media union');
    for(const row of parts)assert.ok(row.required&&all.includes(row),'same original case/command/budget');
  }
  const first=testManifest.cases.find(row=>row.suites.includes('ci-node-media'));
  for(const mutate of [
    m=>{m.cases.find(row=>row.id===first.id).suites=m.cases.find(row=>row.id===first.id).suites.filter(s=>!s.startsWith('ci-node-media-'));},
    m=>{const row=m.cases.find(row=>row.id===first.id);row.suites.push('ci-node-media-'+m.ciNodeMediaShards.find(name=>!row.suites.includes('ci-node-media-'+name)));},
    m=>{m.cases.find(row=>row.suites.includes('source')).suites.push('ci-node-media-analysis');},
    m=>{delete m.ciNodeMediaShards;},
    m=>{m.ciNodeMediaShards=['analysis','analysis','containers'];},
  ]){const m=clone();mutate(m);assert.throws(()=>validateManifest(m),/partition/);}
});

test('daily browser domains have exclusive ownership for both engines', () => {
  for (const engine of ['chromium', 'webkit']) {
    const select = suite => selectCases({ suite, engine, platform: 'darwin' }).selected;
    const byId = (a, b) => a.id.localeCompare(b.id);
    const shards = testManifest.ciPrBrowserShards.map(name => select('ci-pr-browser-' + name));
    assert.ok(shards.every(rows => rows.length));
    assert.deepEqual(shards.flat().sort(byId), select('ci-pr-browser').sort(byId));
  }
  for (const mode of ['missing', 'duplicate', 'unknown']) {
    const manifest = clone();
    const row = manifest.cases.find(row => row.suites.includes('ci-pr-browser'));
    if (mode === 'missing') row.suites = row.suites.filter(name => !name.startsWith('ci-pr-browser-'));
    else row.suites.push('ci-pr-browser-' + (mode === 'duplicate'
      ? manifest.ciPrBrowserShards.find(name => !row.suites.includes('ci-pr-browser-' + name)) : 'other'));
    assert.throws(() => validateManifest(manifest), /partition/);
  }
});

test('source contracts ignore whitespace and reject changed operations', () => {
  for (const source of ['env.PATH=empty;', 'env.PATH = empty;', 'env . PATH\n = empty;'])
    assert.ok(hasAssignment(source, 'env', 'PATH', 'empty'));
  for (const source of ['env.PATH===empty;', 'env.PATH = unsafe;', '/* env.PATH=empty */'])
    assert.equal(hasAssignment(source, 'env', 'PATH', 'empty'), false);
  assert.ok(
    hasAwaitedCall('await checkNativePresentedProtocol( browser,\n fixtures, engine );', 'checkNativePresentedProtocol', [
      'browser',
      'fixtures',
      'engine',
    ]),
  );
  assert.equal(
    hasAwaitedCall('checkNativePresentedProtocol(browser,fixtures,engine);', 'checkNativePresentedProtocol', [
      'browser',
      'fixtures',
      'engine',
    ]),
    false,
  );
  assert.equal(
    hasAwaitedCall('await checkNativePresentedProtocol(engine,fixtures,browser);', 'checkNativePresentedProtocol', [
      'browser',
      'fixtures',
      'engine',
    ]),
    false,
  );
});
