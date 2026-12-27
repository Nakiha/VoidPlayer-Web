import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile, readFile, rename, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { finished } from 'node:stream/promises';

import { retryBusyFile } from '../server/file-access.ts';
import { browserEntries } from './testing/manifest.mjs';
import { writeExecutionSummary } from './testing/execution-summary.mjs';

export const browserRegressionSuites = Object.fromEntries(['uncovered', 'flv-startup'].map(suite => [suite, browserEntries(suite)]));

function terminateOwnedProcesses(child, grouped) {
  const failures = [];
  const kill = pid => {
    try { process.kill(pid, 'SIGKILL'); }
    catch (cause) { if (cause.code !== 'ESRCH') failures.push(cause.message); }
  };
  if (!child.pid) return failures;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { timeout: 5000, stdio: 'pipe' }); }
    catch (cause) { if (child.exitCode === null && child.signalCode === null) failures.push(cause.message); }
    return failures;
  }
  if (!grouped) { child.kill('SIGKILL'); return failures; }
  // Playwright deliberately creates detached browser process groups. Snapshot
  // the wrapper's descendants BEFORE killing it, while parentage proves which
  // processes belong to this case. Never kill by name or an unrelated group.
  let descendants = [];
  try {
    const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 1000, maxBuffer: 4 * 1024 * 1024 })
      .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const owned = new Set([child.pid]);
    let added;
    do {
      added = false;
      for (const [pid, ppid] of rows) if (owned.has(ppid) && !owned.has(pid)) { owned.add(pid); added = true; }
    } while (added);
    descendants = rows.filter(([pid]) => pid !== child.pid && owned.has(pid));
  } catch (cause) { failures.push(`process-tree snapshot: ${cause.message}`); }
  // Stop the wrapper first so it cannot create another browser during cleanup.
  // Each detached group leader must itself be a proven owned descendant.
  if (child.exitCode === null && child.signalCode === null) kill(-child.pid);
  for (const [pid, , pgid] of descendants) if (pid === pgid) kill(-pgid);
  for (const [pid] of descendants.reverse()) kill(pid);
  return failures;
}

async function runCase(entry, logPath, options) {
  // The parent owns this directory: even SIGKILL cannot bypass its teardown.
  // os.tmpdir(), Playwright profiles and nested workers inherit the same scope.
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'vp-test-case-'));
  let result;
  try { result = await runOwnedCase(entry, logPath, { ...options, temporaryDirectory }); }
  catch (cause) { result = { exitCode: null, error: cause.message, durationMs: 0 }; }
  try {
    await options.removeTemporary(temporaryDirectory);
    result.temporaryDataRemoved = true;
  } catch (cause) {
    result.temporaryDataRemoved = false;
    result.cleanupErrors = [{ phase: 'temporary-data', message: cause.message }];
    const primary = result.error ?? (result.cancelled ? 'suite cancelled' : result.timedOut ? 'case timed out'
      : result.exitCode !== 0 ? `exit ${result.exitCode}` : 'case cleanup failed');
    result.error = `${primary}; temporary-data cleanup: ${cause.message}`;
  }
  return { ...result, phase: 'execute', temporaryDirectory };
}

async function runOwnedCase(entry, logPath, { cwd, timeoutMs, output, signal, directory, temporaryDirectory }) {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  let timedOut = false, cancelled = false, error = null;
  const log = createWriteStream(logPath);
  // Observe open/write errors immediately, not after the child has exited.
  const logFinished = finished(log, { cleanup: true }).catch(cause => { error = `log: ${cause.message}`; });
  const grouped = process.platform !== 'win32';
  const command = entry.args ? ['node', ...entry.args] : entry.command;
  const executable = command[0] === 'node' ? process.execPath : command[0];
  const child = spawn(executable, command.slice(1), { cwd, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...entry.env, TMPDIR: temporaryDirectory, TEMP: temporaryDirectory, TMP: temporaryDirectory,
      GITHUB_STEP_SUMMARY: undefined,
      VOIDPLAYER_TEST_CASE: entry.id ?? entry.name, VOIDPLAYER_TEST_ARTIFACTS: path.resolve(directory, entry.name) } });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { if (!log.destroyed) log.write(chunk); output.write(chunk); });
  const result = await new Promise(resolve => {
    let cleanupTimer, timer;
    const finish = result => { clearTimeout(timer); clearTimeout(cleanupTimer); signal?.removeEventListener('abort', abort); resolve(result); };
    const terminate = () => {
      const failures = terminateOwnedProcesses(child, grouped);
      if (failures.length) error = `termination: ${failures.join('; ')}`;
      // Even an escaped/reparented process or OS cleanup error must not retain
      // the pipes forever and hide every following script's result.
      cleanupTimer = setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy();
        error = [error, 'process/pipe cleanup exceeded 1000 ms'].filter(Boolean).join('; ');
        finish({ exitCode: child.exitCode, signal: child.signalCode });
      }, 1000);
    };
    const abort = () => { cancelled = true; terminate(); };
    timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', cause => { error = cause.message; });
    child.on('close', (exitCode, signal) => finish({ exitCode, signal }));
  });
  log.end(); await logFinished;
  return { ...result, startedAt, timedOut, cancelled, error, durationMs: Math.round(performance.now() - started) };
}

// Each browser owns its process and result. One failing script must never hide
// later correctness checks; the aggregate exit status still gates the release.
export async function runBrowserRegressions(entries, {
  directory, cwd = process.cwd(), timeoutMs, output = process.stdout, signal, beforeCase, stopOnFailure=false,
  buildDurationMs = 0, concurrency = 1, summaryPath,
  removeTemporary = directory => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2 || stopOnFailure && concurrency !== 1)
    throw new Error('Execution concurrency must be one or two; dependent stages require serial execution');
  await mkdir(directory, { recursive: true });
  const results = new Map();
  const startedAt = Date.now() - buildDurationMs;
  const names = entries.map(entry => entry.name);
  if (new Set(names).size !== names.length || names.some(name => !/^[a-zA-Z0-9_-]+$/.test(name))) throw new Error('Duplicate or unsafe case name');
  const report = () => ({ startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt,
    buildDurationMs, concurrency, complete: results.size === entries.length, expectedCount: entries.length,
    passed: results.size === entries.length && [...results.values()].every(result => result.required === false || result.status === 'passed'),
    results: entries.flatMap(entry => results.has(entry.name) ? [results.get(entry.name)] : []) });
  let saving = Promise.resolve();
  const saveReport = (snapshot = report()) => {
    const target = path.join(directory, 'results.json');
    saving = saving.then(async () => {
      await writeFile(target + '.tmp', JSON.stringify(snapshot, null, 2) + '\n');
      await retryBusyFile(() => rename(target + '.tmp', target));
    });
    return saving;
  };
  await saveReport();
  const runEntry = async entry => {
    const logPath = path.join(directory, `${entry.name}.log`);
    output.write(concurrency === 1 ? `::group::${entry.name}\n` : `RUN ${entry.name}\n`);
    let result;
    const preparationStarted = performance.now();
    let preparationMs = 0;
    try {
      if (stopOnFailure && [...results.values()].some(row=>row.status!=='passed')) result={error:'Earlier dependent npm stage failed',phase:'dependency',durationMs:0,exitCode:null};
      else if (signal?.aborted) result = { cancelled: true, error: 'suite cancelled', durationMs: 0, exitCode: null };
      else {
        try { await beforeCase?.(entry); }
        finally { preparationMs = Math.round(performance.now() - preparationStarted); }
        if (signal?.aborted) result = { cancelled: true, error: 'suite cancelled', durationMs: 0, exitCode: null };
        else result = await runCase(entry, logPath, { cwd, timeoutMs: timeoutMs ?? entry.timeoutMs ?? 300000,
          output: concurrency === 1 ? output : { write() {} }, signal, directory, removeTemporary });
      }
    } catch (cause) {
      result = { error: cause.message, phase: 'prepare', durationMs: 0, exitCode: null };
      await writeFile(logPath, cause.stack + '\n');
    }
    const status = result.cancelled ? 'cancelled' : result.exitCode === 0 && !result.timedOut && !result.error ? 'passed' : 'failed';
    results.set(entry.name, { ...entry, ...result, preparationMs, status, logPath });
    if (concurrency === 1) output.write('::endgroup::\n');
    else if (status === 'failed') {
      output.write(`::group::${entry.name}\n${await readFile(logPath, 'utf8')}\n::endgroup::\n`);
    }
    output.write(`${status.toUpperCase()} ${entry.name} (${result.durationMs} ms)\n`);
    // Flush after every script so partial evidence survives cancellation.
    await saveReport();
  };
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (next < entries.length) await runEntry(entries[next++]);
  }));
  const errors = workers.filter(row => row.status === 'rejected').map(row => row.reason);
  if (errors.length) throw new AggregateError(errors, 'Execution/reporting failed after all active cases exited');
  const completed = report();
  await saveReport(completed);
  await writeExecutionSummary(completed, directory, summaryPath).catch(error => output.write(`Execution summary unavailable: ${error.message}\n`));
  return completed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const suite = process.argv[2];
  if (!Object.hasOwn(browserRegressionSuites, suite ?? '')) throw new Error(`Unknown browser regression suite: ${suite}`);
  const report = await runBrowserRegressions(browserRegressionSuites[suite], {
    directory: `.run/browser-regressions/${suite}`, summaryPath: process.env.GITHUB_STEP_SUMMARY,
  });
  const failed = report.results.filter(result => result.status === 'failed');
  console.log(`Browser regressions: ${report.results.length - failed.length}/${report.results.length} passed`);
  for (const result of failed) console.error(`FAIL ${result.name}: ${result.error ?? (result.timedOut ? 'timed out' : `exit ${result.exitCode}, signal ${result.signal}`)}; ${result.logPath}`);
  if (!report.passed) process.exitCode = 1;
}
