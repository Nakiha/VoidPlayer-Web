import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {preparationReceiptObserver} from '../../scripts/testing/preparation-receipt.mjs';
import {installAdminObservationLifecycle} from '../../scripts/testing/admin-observation-lifecycle.mjs';
import { browserArtifact, withBrowserFixture } from '../../scripts/testing/browser-fixture.mjs';
import { chromiumLaunchOptions } from '../../scripts/testing/browser-engines.mjs';

test('browser screenshots stay in the runner artifact directory on each host', () => {
  const root = path.join(os.tmpdir(), 'test folder', '浏览器');
  assert.equal(browserArtifact(path.join('..', 'frame.png'), root), path.join(root, 'frame.png'));
});

test('hosted graphics flags select a presenting browser and preserve caller launch options', () => {
  const options = { headless: true, timeout: 1234, args: ['--no-sandbox', '--enable-unsafe-webgpu'] };
  const linux = chromiumLaunchOptions(options, 'linux');
  assert.equal(linux.channel, undefined);
  assert.equal(linux.headless, false, 'Linux presents through the verified X display');
  assert.equal(linux.timeout, 1234);
  for (const flag of ['--no-sandbox', '--use-gl=angle', '--use-angle=vulkan', '--disable-accelerated-video-decode', '--disable-gpu-watchdog',
    '--enable-gpu', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--disable-vulkan-surface', '--enable-features=Vulkan,CDPScreenshotNewSurface'])
    assert.ok(linux.args.includes(flag), flag);
  assert.equal(linux.args.filter(flag => flag === '--enable-unsafe-webgpu').length, 1);
  assert.deepEqual(options.args, ['--no-sandbox', '--enable-unsafe-webgpu']);
  for (const [platform, backend] of [['darwin', 'metal'], ['win32', 'd3d11']]) {
    const native = chromiumLaunchOptions(options, platform);
    assert.equal(native.channel, undefined);
    assert.equal(native.headless, platform==='win32'?false:true);
    assert.ok(native.args.includes(`--use-angle=${backend}`));
    assert.ok(!native.args.includes('--disable-gpu-watchdog'));
    assert.ok(!native.args.includes('--disable-accelerated-video-decode'));
  }
  const visible = { ...options, headless: false };
  assert.equal(chromiumLaunchOptions(visible, 'linux'), visible);
  assert.ok(chromiumLaunchOptions({}, 'linux').args.includes('--disable-gpu-watchdog'));
  assert.equal(chromiumLaunchOptions({ channel: 'chrome' }, 'linux').channel, 'chrome');
  assert.equal(chromiumLaunchOptions({ executablePath: '/custom/chromium' }, 'linux').channel, undefined);
  const features = chromiumLaunchOptions({ args: ['--enable-features=CanvasHDR', '--enable-features=CanvasHDR,OtherFeature'] }, 'linux').args;
  assert.deepEqual(features.filter(arg => arg.startsWith('--enable-features=')), ['--enable-features=CanvasHDR,OtherFeature,Vulkan,CDPScreenshotNewSurface']);
  const legacy = chromiumLaunchOptions({}, 'linux', true);
  assert.ok(legacy.args.includes('--enable-features=Vulkan'));
  assert.ok(!legacy.args.some(arg => arg.includes('CDPScreenshotNewSurface')));
});

async function scenario(body) {
  const directory=await mkdtemp(path.join(os.tmpdir(),'vp-fixture-test-')),events=[];
  let temp;
  const page=new EventEmitter();
  Object.assign(page,{close:async()=>events.push('page'),isClosed:()=>false,evaluate:async()=>({positionUs:123}),screenshot:async()=>{},content:async()=>'<html>scene</html>',goto:async()=>{},waitForFunction:async()=>{}});
  const context={newPage:async()=>page,close:async()=>events.push('context')};
  const browser={newContext:async()=>context,close:async()=>events.push('browser')};
  const dependencies={makeTemp:async()=>{temp=await mkdtemp(path.join(os.tmpdir(),'vp-data-'));return temp;},removeTemp:async value=>{events.push('temp');await rm(value,{recursive:true,force:true});},startService:async()=>({server:{},url:'http://localhost/',close:async()=>events.push('server')}),launchBrowser:async()=>browser};
  const options={caseName:'fixture-test',engine:'webkit',directory,dependencies,cleanupTimeoutMs:100};
  try {await body({options,events,page,context,browser,dependencies,directory,getTemp:()=>temp});}
  finally {await rm(directory,{recursive:true,force:true});if(temp)await rm(temp,{recursive:true,force:true});}
}
test('normal fixture completion isolates data and closes every resource in reverse order',async()=>scenario(async({options,events,getTemp,directory})=>{
  assert.equal(await withBrowserFixture(options,async fixture=>{await fixture.ready();await fixture.stage('interaction',async()=>{});return 'done';}),'done');
  assert.deepEqual(events,['page','context','browser','server','temp']);await assert.rejects(access(getTemp()));
  const timing=JSON.parse(await readFile(path.join(directory,'timings-fixture-test-webkit.json'),'utf8'));
  assert.equal(timing.status,'passed');assert.equal(timing.aborted,false);
  assert.deepEqual(timing.phases.map(row=>row.name),['ready','interaction','cleanup-page-create','cleanup-browser-context','cleanup-browser-launch','cleanup-server-start','cleanup-temporary-data']);
  assert.ok(timing.phases.every(row=>row.status==='passed'&&row.durationMs>=0));
}));
test('named behavior stages retain the case watchdog instead of imposing the short operation deadline', async () => scenario(async ({ options, directory }) => {
  await withBrowserFixture({ ...options, phaseTimeoutMs: 5 }, fixture => fixture.stage('long-behavior', () => new Promise(resolve => setTimeout(resolve, 20))));
  await assert.rejects(withBrowserFixture({ ...options, timeoutMs: 40 }, fixture => fixture.stage('blocked-behavior', () => new Promise(() => {}))), /blocked-behavior timed out after 40 ms/);
  const report = JSON.parse(await readFile(path.join(directory, 'fixture-test-failure.json'), 'utf8'));
  assert.equal(report.phase, 'blocked-behavior');
  assert.ok(report.phases.some(step => step.name === 'blocked-behavior'));
}));
test('failure phases retain immutable baselines and completed steps without replacing the original error', async () => scenario(async ({ options, directory }) => {
  const baseline = { view: { start: 0, end: 40000 } }, primary = new Error('wrong zoom');
  await assert.rejects(withBrowserFixture(options, async fixture => {
    fixture.checkpoint('zoom-baseline', baseline);
    baseline.view.end = 99999;
    await fixture.phase('load', async () => {});
    await fixture.phase('zoom', async () => { throw primary; }, { expectedSpan: 20000 });
  }), error => error === primary);
  const report = JSON.parse(await readFile(path.join(directory, 'fixture-test-failure.json'), 'utf8'));
  assert.equal(report.phase, 'zoom');
  assert.equal(report.checkpoints[0].details.view.end, 40000);
  assert.deepEqual(report.phases.map(step => [step.name, step.status]), [['load', 'passed'], ['zoom', 'failed']]);
  assert.equal(report.phases[1].details.expectedSpan, 20000);
  assert.equal(report.phases[1].error, 'wrong zoom');
  assert.ok(report.phases.every(step => step.durationMs >= 0));
}));
test('assertion failure retains original error, state/DOM and all cleanup errors',async()=>scenario(async({options,events,browser,directory})=>{
  const primary=new Error('assertion failed');browser.close=async()=>{events.push('browser');throw Error('close broke');};
  await assert.rejects(withBrowserFixture(options,async()=>{throw primary;}),error=>error===primary);
  assert.deepEqual(events,['page','context','browser','server','temp']);
  const report=JSON.parse(await readFile(path.join(directory,'fixture-test-failure.json'),'utf8'));
  assert.equal(report.error.message,'assertion failed');assert.equal(report.phase,'assertions');assert.equal(report.state.positionUs,123);
  assert.equal(await readFile(path.join(directory,'fixture-test-failure.html'),'utf8'),'<html>scene</html>');
  assert.match(await readFile(path.join(directory,'cleanup-errors.json'),'utf8'),/close broke/);
}));
test('browser launch and context creation failure still close previously acquired resources',async()=>{
  for(const stage of ['launch','context'])await scenario(async({options,events,browser,dependencies,directory})=>{
    if(stage==='launch')dependencies.launchBrowser=async()=>{throw Error('launch failure');};
    else browser.newContext=async()=>{throw Error('context failure');};
    await assert.rejects(withBrowserFixture(options,async()=>assert.fail('body ran')),new RegExp(stage+' failure'));
    assert.deepEqual(events,stage==='launch'?['server','temp']:['browser','server','temp']);
    const report=JSON.parse(await readFile(path.join(directory,'fixture-test-failure.json'),'utf8'));assert.equal(report.pageUnavailable,true);
  });
});
test('partial service acquisition can register cleanup before readiness and preserve startup error',async()=>scenario(async({options,events,dependencies})=>{
  dependencies.startService=async({defer})=>{defer('partial-service',async()=>events.push('partial'));throw Error('listen failed');};
  await assert.rejects(withBrowserFixture(options,async()=>{}),/listen failed/);assert.deepEqual(events,['partial','temp']);
}));
test('timeout during launch closes the service and a browser that arrives late',async()=>scenario(async({options,events,dependencies,browser,directory})=>{
  let release;dependencies.launchBrowser=()=>new Promise(resolve=>{release=()=>resolve(browser);});
  await assert.rejects(withBrowserFixture({...options,timeoutMs:40},async()=>assert.fail('body ran')),/browser-launch timed out/);
  assert.deepEqual(events,['server','temp']);release();await new Promise(resolve=>setTimeout(resolve,10));assert.deepEqual(events,['server','temp','browser']);
  const report=JSON.parse(await readFile(path.join(directory,'fixture-test-failure.json'),'utf8'));assert.equal(report.phase,'browser-launch');
}));
test('cancellation while the body waits closes all resources and reports its phase',async()=>scenario(async({options,events,directory})=>{
  const controller=new AbortController();let entered;
  const ready=new Promise(resolve=>{entered=resolve;});
  const running=withBrowserFixture({...options,signal:controller.signal},async fixture=>{entered();await fixture.phase('blocked-assertion',()=>new Promise(()=>{}));});
  await ready;controller.abort(new Error('cancelled by user'));
  await assert.rejects(running,/cancelled by user/);assert.deepEqual(events,['page','context','browser','server','temp']);
  const report=JSON.parse(await readFile(path.join(directory,'fixture-test-failure.json'),'utf8'));assert.equal(report.phase,'blocked-assertion');
}));
test('cleanup-only failures fail the fixture after every cleanup was attempted',async()=>scenario(async({options,events,browser,directory})=>{
  browser.close=async()=>{events.push('browser');throw Error('cleanup-only');};
  await assert.rejects(withBrowserFixture(options,async()=>{}),AggregateError);assert.deepEqual(events,['page','context','browser','server','temp']);
  const report=JSON.parse(await readFile(path.join(directory,'fixture-test-failure.json'),'utf8'));assert.equal(report.phase,'cleanup');
  const timing=JSON.parse(await readFile(path.join(directory,'timings-fixture-test-webkit.json'),'utf8'));
  assert.equal(timing.status,'failed');assert.equal(timing.phases.find(row=>row.name==='cleanup-browser-launch').status,'failed');
  assert.equal(timing.phases.at(-1).name,'cleanup-temporary-data');
}));

test('extra contexts remain case-owned and close before the primary page and browser on failure', async () => scenario(async ({ options, events, browser }) => {
  const primary = new Error('secondary-context assertion');
  const original = browser.newContext;
  browser.newContext = async value => value?.extra ? { close: async () => events.push(value.extra) } : original();
  await assert.rejects(withBrowserFixture(options, async fixture => {
    await fixture.newContext({ extra: 'first-extra' });
    await fixture.newContext({ extra: 'second-extra' });
    throw primary;
  }), error => error === primary);
  assert.deepEqual(events, ['second-extra', 'first-extra', 'page', 'context', 'browser', 'server', 'temp']);
}));

test('an extra context arriving after cancellation is closed and cannot leak into the next case', async () => scenario(async ({ options, events, browser }) => {
  const controller = new AbortController(), original = browser.newContext;
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  browser.newContext = value => value?.extra ? new Promise(resolve => {
    release = () => resolve({ close: async () => events.push('late-context') }); started();
  }) : original();
  const running = withBrowserFixture({ ...options, signal: controller.signal }, fixture => fixture.newContext({ extra: true }));
  await entered; controller.abort(new Error('cancel extra context'));
  await assert.rejects(running, /cancel extra context/);
  assert.deepEqual(events, ['page', 'context', 'browser', 'server', 'temp']);
  release(); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(events.at(-1), 'late-context');
}));

test('completed ready and extra-context phases do not mislabel a later assertion failure', async () => scenario(async ({ options, directory }) => {
  await assert.rejects(withBrowserFixture(options, async fixture => {
    await fixture.ready();
    await fixture.newContext({});
    await fixture.phase('completed-operation', async () => {});
    throw new Error('later assertion');
  }), /later assertion/);
  const report = JSON.parse(await readFile(path.join(directory, 'fixture-test-failure.json'), 'utf8'));
  assert.equal(report.phase, 'assertions');
}));

test('late acquisition cleanup errors are persisted without replacing the timeout failure', async () => scenario(async ({ options, browser, dependencies, directory }) => {
  let release, closed;
  const cleanupFinished = new Promise(resolve => { closed = resolve; });
  browser.close = async () => { closed(); throw new Error('late close failed'); };
  dependencies.launchBrowser = () => new Promise(resolve => { release = () => resolve(browser); });
  await assert.rejects(withBrowserFixture({ ...options, timeoutMs: 40 }, async () => assert.fail('body ran')), /browser-launch timed out/);
  release(); await cleanupFinished;
  let report;
  for (let attempt = 0; attempt < 50; attempt++) {
    try { report = JSON.parse(await readFile(path.join(directory, 'cleanup-errors.json'), 'utf8')); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.equal(report.errors[0].error, 'late close failed');
  assert.match(report.errors[0].message, /late browser-launch cleanup failed/);
  assert.match(JSON.parse(await readFile(path.join(directory, 'fixture-test-failure.json'), 'utf8')).error.message, /timed out/);
}));

test('legacy direct CLI interrupt handlers cancel the fixture and are removed after teardown', async () => {
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) await scenario(async ({ options, events, getTemp }) => {
    const previous = new Set(process.listeners(name)); let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const running = withBrowserFixture(options, async fixture => {
      entered(); await fixture.phase('direct-cli-wait', () => new Promise(() => {}));
    });
    await started;
    const handler = process.listeners(name).find(handler => !previous.has(handler));
    assert.equal(typeof handler, 'function');
    handler();
    await assert.rejects(running, new RegExp(`cancelled by ${name}`));
    assert.deepEqual(events, ['page', 'context', 'browser', 'server', 'temp']);
    await assert.rejects(access(getTemp()));
    assert.deepEqual(new Set(process.listeners(name)), previous);
  });
});


test('routed preparation receipt failure is handled even before the caller awaits it',async()=>{
 const observer=preparationReceiptObserver(),pending=observer.arm(),capture=observer.claim(),error=Error('Body unavailable before click completion'),unhandled=[];const onUnhandled=reason=>unhandled.push(reason);process.on('unhandledRejection',onUnhandled);
 try{capture.fail(error);await new Promise(resolve=>setImmediate(resolve));const outcome=await pending.result;assert.equal(outcome.ok,false);assert.equal(outcome.error,error);assert.deepEqual(unhandled,[]);}finally{pending.close();process.removeListener('unhandledRejection',onUnhandled);}
});
test('routed preparation observations cannot overlap or consume a late receipt from an old observation',async()=>{
 const observer=preparationReceiptObserver(),old=observer.arm(),late=observer.claim();assert.equal(observer.claim(),null);assert.throws(()=>observer.arm(),/already active/);old.close();assert.equal((await old.result).ok,false);
 const current=observer.arm(),capture=observer.claim();assert.equal(late.complete({key:'old'}),false);const receipt={status:202,key:'original-key',actor:'original-actor',body:{source:'original'},value:{job:{id:'new-job'}}};capture.complete(receipt);assert.deepEqual(await current.result,{ok:true,receipt});current.close();
});
test('missing routed preparation receipt has a bounded handled outcome',async()=>{
 const observer=preparationReceiptObserver(2),pending=observer.arm();try{const outcome=await pending.result;assert.equal(outcome.ok,false);assert.match(outcome.error.message,/timed out/);assert.equal(observer.claim(),null);}finally{pending.close();}
});

test('admin teardown waits through the original streamed body and only stops its own intervals',async()=>{
 let release;const bytes=new TextEncoder().encode('{"real":true}'),stream=new ReadableStream({start(controller){controller.enqueue(bytes);release=()=>controller.close();}}),response=new Response(stream),cleared=[];
 const host={location:new URL('http://127.0.0.1/admin/'),fetch:async()=>response,setInterval:()=>42,clearInterval:id=>cleared.push(id)};
 installAdminObservationLifecycle(host);assert.equal(host.setInterval(()=>{},1000),42);
 const value=await host.fetch('/api/admin/status');assert.equal(value,response);assert.equal(host.__vpAdminObservation.pending().length,1);
 const reader=value.body.getReader();const first=await reader.read();assert.equal(first.value,bytes);assert.equal(host.__vpAdminObservation.pending().length,1);
 host.__vpAdminObservation.stop();assert.deepEqual(cleared,[42]);assert.equal(host.__vpAdminObservation.pending().length,1);
 release();assert.equal((await reader.read()).done,true);assert.deepEqual(host.__vpAdminObservation.pending(),[]);
});
test('a validator hit completes the admin observation even with a synthetic empty browser stream', async () => {
  const response = Object.defineProperty(new Response(''), 'status', { value: 304 });
  const host = { location: new URL('http://127.0.0.1/admin'), fetch: async () => response, setInterval, clearInterval };
  installAdminObservationLifecycle(host);
  assert.equal(await host.fetch('/api/admin/requests'), response);
  assert.deepEqual(host.__vpAdminObservation.pending(), []);
  assert.equal(response.bodyUsed, false);
});

test('admin observation does not suppress real HTTP, JSON, stream or fetch errors',async()=>{
 let next;const host={location:new URL('http://127.0.0.1/admin/'),fetch:()=>next(),setInterval,clearInterval};installAdminObservationLifecycle(host);
 next=async()=>new Response('{"error":"real-service-error"}',{status:503});const failed=await host.fetch('/api/admin/status');assert.equal(failed.status,503);assert.deepEqual(await failed.json(),{error:'real-service-error'});
 next=async()=>new Response('invalid JSON');await assert.rejects((await host.fetch('/api/admin/status')).json(),SyntaxError);
 const broken=Error('real body failure');next=async()=>new Response(new ReadableStream({start(c){c.error(broken);}}));await assert.rejects((await host.fetch('/api/admin/status')).body.getReader().read(),e=>e===broken);
 const cors=TypeError('real CORS failure');next=async()=>{throw cors;};await assert.rejects(host.fetch('/api/admin/status'),e=>e===cors);assert.deepEqual(host.__vpAdminObservation.pending(),[]);
});
test('observation teardown leaves player pages and non-observation operations unchanged',async()=>{
 const fetch=async()=>{throw Error('visible transport failure');},player={location:new URL('http://127.0.0.1/'),fetch};installAdminObservationLifecycle(player);assert.equal(player.fetch,fetch);assert.equal(player.__vpAdminObservation,undefined);
 const host={location:new URL('http://127.0.0.1/admin/'),fetch,setInterval,clearInterval};installAdminObservationLifecycle(host);
 await assert.rejects(host.fetch('/api/quality/jobs',{method:'POST'}),/visible transport failure/);await assert.rejects(host.fetch('http://localhost/api/admin/status'),/visible transport failure/);assert.deepEqual(host.__vpAdminObservation.pending(),[]);
});
