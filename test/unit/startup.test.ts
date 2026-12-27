import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function startListener(args: string[]) {
  const preload = process.platform === 'win32'
    ? ['--import', new URL('../helpers/windows-sigterm.mjs', import.meta.url).href] : [];
  return spawn(process.execPath, [...preload, ...args], {
    stdio: preload.length ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
}
function terminate(child: ChildProcess) {
  if (process.platform === 'win32') child.send('SIGTERM');
  else child.kill('SIGTERM');
}

async function freePorts(count: number) {
  const listeners: ReturnType<typeof createServer>[] = [];
  try {
    // Keep earlier reservations open so the OS cannot hand out the same port twice.
    const ports: number[] = [];
    for (let i = 0; i < count; i++) {
      const listener = createServer(); listeners.push(listener);
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
      });
      ports.push((listener.address() as import('node:net').AddressInfo).port);
    }
    return ports;
  } finally {
    await Promise.all(listeners.map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
  }
}
async function until(check: () => Promise<boolean>, failure: () => string) {
  const end = Date.now() + 12000;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error(failure());
}

test('one dev process starts both listeners, proxies API and closes both on SIGTERM', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'vp-start-'));
  const [apiPort, port] = await freePorts(2);
  assert.notEqual(apiPort, port);
  let output = '';
  const child = startListener(['scripts/dev.ts', '--folder', folder, '--data-dir', path.join(folder, 'data'), '--port', String(port), '--api-port', String(apiPort), '--no-logs']);
  assert.ok(child.stdout && child.stderr);
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  try {
    await until(async () => fetch(`http://127.0.0.1:${port}/api/ready`).then(r => r.ok).catch(() => false), () => output);
    const base = `http://127.0.0.1:${port}`;
    const html = await (await fetch(base)).text();
    assert.match(html, /data-startup-entry/);
    const moduleText = async (url: string) => {
      const response = await fetch(new URL(url, base));
      assert.equal(response.status, 200, `startup module ${url}`);
      assert.match(response.headers.get('content-type') ?? '', /javascript/, `startup module MIME ${url}`);
      return response.text();
    };
    await moduleText('/startup-guard.js');
    await moduleText('/src/bootstrap.ts');
    await moduleText('/src/i18n.ts');
    // Exercise the optimized runtime imports that returned 504 while HTML
    // still returned 200. An SPA fallback is not a valid module response.
    const catalog = await moduleText('/src/i18n/generated/zh-CN.js');
    assert.doesNotMatch(catalog, /diagnostic\.source\.changed/);
    const english = await moduleText('/src/i18n/generated/en.js');
    assert.match(english, /diagnosticSources/);
    assert.match(await moduleText('/src/i18n/generated/diagnostics.js'), /diagnostic\.source\.changed/);
    const dependencies = [...catalog.matchAll(/from "([^"]+)"/g)].map(match => match[1]);
    assert.ok(dependencies.some(url => url.includes('node_modules')));
    for (const dependency of dependencies) await moduleText(dependency);
    assert.equal((await fetch(`http://127.0.0.1:${apiPort}/api/health`)).status, 200);
    terminate(child);
    assert.equal(await exited, 0);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
    await assert.rejects(fetch(`http://127.0.0.1:${apiPort}/api/health`));
  } finally { child.kill('SIGKILL'); await exited; await fsCleanup(folder); }
});
async function fsCleanup(folder: string) { await rm(folder, { recursive: true, force: true }); }

test('production start serves the built page and API from one listener; missing build fails', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'vp-prod-'));
  const [port] = await freePorts(1); let output = '';
  await mkdir(path.join(folder, 'web')); await writeFile(path.join(folder, 'web/index.html'), '<title>Release</title>');
  const child = startListener(['server/main.ts', '--folder', folder, '--data-dir', path.join(folder, 'data'), '--static', path.join(folder, 'web'), '--port', String(port), '--no-logs']);
  assert.ok(child.stdout && child.stderr);
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  try {
    await until(async () => fetch(`http://127.0.0.1:${port}/api/ready`).then(r => r.ok).catch(() => false), () => output);
    assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /Release/);
    terminate(child); assert.equal(await exited, 0);
    const bad = spawn(process.execPath, ['server/main.ts', '--folder', folder, '--data-dir', path.join(folder, 'data'), '--static', path.join(folder, 'missing')], { stdio: 'ignore' });
    assert.equal(await new Promise(resolve => bad.once('exit', resolve)), 1);
  } finally { child.kill('SIGKILL'); await exited; await fsCleanup(folder); }
});
