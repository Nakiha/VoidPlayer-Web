import { deferred } from '../helpers/deferred.ts';
import { installPageBridge } from '../../src/agent/page-bridge.ts';
import {createMediaServer} from '../../server/app.ts';
import {MediaLibraryIndex} from '../../server/library.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {ExistingPageRequests,EXISTING_PATH as P,EXISTING_LIMITS} from '../../server/bridge/existing-pages.ts';
import {ExistingPageClient} from '../../server/bridge/existing-client.ts';

async function fixture(run:(origin:string)=>Promise<void>){
  const registry=new ExistingPageRequests(),server=createServer((req,res)=>{void registry.handle(req,res).then(handled=>{if(!handled){res.writeHead(404);res.end();}});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{await run('http://127.0.0.1:'+(server.address() as {port:number}).port);}finally{registry.close();await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});}
}
const jsonHeaders={'content-type':'application/json'};
async function post(origin:string,path:string,body:unknown,headers:Record<string,string>={}){return fetch(origin+path,{method:'POST',headers:{...jsonHeaders,...headers},body:JSON.stringify(body)});}

test('existing page pairing is bounded, single use, independent capabilities, strict origin/Host and expiry',()=>fixture(async origin=>{
  const pageHeaders={origin,'sec-fetch-site':'same-origin','x-voidplayer-bridge':'1'};
  assert.equal((await post(origin,P+'/request',{},pageHeaders)).status,403);
  assert.equal((await post(origin,P+'/request',{}, {origin:'https://other.invalid'})).status,403);
  const forged=await new Promise<number>((resolve,reject)=>{const req=request(origin+P+'/request',{method:'POST',headers:{...jsonHeaders,host:'evil.invalid'}},res=>{res.resume();resolve(res.statusCode!);});req.on('error',reject);req.end('{}');});assert.equal(forged,403);
  const e=await(await post(origin,P+'/request',{})).json();assert.match(e.secret,/^[a-f0-9]{64}$/);
  const cli={'x-voidplayer-bridge-request':e.id,authorization:'Bearer '+e.secret};
  assert.equal((await post(origin,P+'/status',{}, {'x-voidplayer-bridge-request':e.id})).status,403);
  assert.equal((await post(origin,P+'/sync',{client:{name:'Claim only',version:'1'},revision:1,ready:true},cli)).status,200);
  assert.equal((await post(origin,P+'/pair',{code:'0'.repeat(32)},pageHeaders)).status,403);
  assert.equal((await post(origin,P+'/pair',{code:e.pairingCode},{...pageHeaders,origin:'https://other.invalid'})).status,403);
  assert.equal((await post(origin,P+'/pair',{code:e.pairingCode},pageHeaders)).status,403,'public selector alone cannot obtain a document capability');
  const document=await(await post(origin,P+'/document',{},pageHeaders)).json();assert.match(document.documentToken,/^[a-f0-9]{64}$/);
  const pairingHeaders={...pageHeaders,authorization:'Bearer '+document.documentToken};
  const pair=await(await post(origin,P+'/pair',{code:e.pairingCode},pairingHeaders)).json();assert.equal(pair.documentToken,undefined,'pair never returns a capability');
  const otherDocument=await(await post(origin,P+'/document',{},pageHeaders)).json();
  assert.equal((await post(origin,P+'/pair',{code:e.pairingCode},{...pageHeaders,authorization:'Bearer '+otherDocument.documentToken})).status,403,'selector is consumed even for another valid document');
  const pending=await(await post(origin,P+'/status',{},cli)).json();assert.equal(pending.connected,false);assert.equal(pending.workspace,undefined);
  const headers={...pageHeaders,'x-voidplayer-bridge-request':e.id,authorization:'Bearer '+document.documentToken};
  const descriptor=await fetch(origin+'/api/page-bridge/descriptor',{headers});assert.equal(descriptor.status,200);
  assert.equal((await fetch(origin+'/api/page-bridge/descriptor',{headers:{...headers,authorization:'Bearer '+e.secret}})).status,403);
  const grant=await(await post(origin,'/api/page-bridge/connect',{context:'only-this-document',workspace:'specific File A',scopes:['view'],clientRevision:1},headers)).json();assert.match(grant.token,/^[a-f0-9]{64}$/);
  const denied=await(await post(origin,P+'/call',{callId:'denied',name:'get_review_session',args:{epoch:grant.epoch,input:{}}},cli)).json();assert.equal(denied.code,'scope-denied','read is separately opted in');
  assert.equal((await post(origin,'/api/page-bridge/revoke',{epoch:grant.epoch},headers)).status,403,'document credential cannot impersonate grant');
  const clock=Date.now;Date.now=()=>clock()+EXISTING_LIMITS.grantMs+1;
  try{assert.equal((await post(origin,P+'/status',{},cli)).status,403,'authorization deadline is not renewed by the CLI');}finally{Date.now=clock;}
  assert.equal((await post(origin,P+'/close',{},cli)).status,200);
  assert.equal((await post(origin,P+'/status',{},cli)).status,403,'EOF capability is retired');
  await(await post(origin,P+'/document',{},pageHeaders)).json();
  const expired=await(await post(origin,P+'/request',{})).json();
  const expiredCli={'x-voidplayer-bridge-request':expired.id,authorization:'Bearer '+expired.secret};
  await post(origin,P+'/sync',{client:{name:'x',version:'1'},revision:1,ready:true},expiredCli);
  const now=Date.now;Date.now=()=>now()+EXISTING_LIMITS.pairMs+1;
  try{
    const freshDocument=await(await post(origin,P+'/document',{},pageHeaders)).json();
    const response=await post(origin,P+'/pair',{code:expired.pairingCode},{...pageHeaders,authorization:'Bearer '+freshDocument.documentToken});assert.equal(response.status,403);assert.equal((await response.json()).code,'pairing-unavailable');
  }finally{Date.now=now;}
  for(let i=0;i<EXISTING_LIMITS.requests-1;i++)assert.equal((await post(origin,P+'/request',{})).status,200);
  assert.equal((await post(origin,P+'/request',{})).status,403,'pending request budget cannot grow');
}));

test('a failed revoke cannot poison subsequent synchronization and close drains the transport', async t => {
  const routes: string[] = [];
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = url.split('/').at(-1)!;
    routes.push(route);
    if (route === 'revoke') throw Error('simulated transport interruption');
    if (route === 'close') await closing;
    return Response.json({ id: 'test', secret: 'test', pairingCode: 'test', expiresAt: Date.now() + 10000 });
  });
  const { channel } = await ExistingPageClient.create('http://localhost');
  try {
    channel.revoke('client-declaration-changed');
    channel.clientRevision++;
    await channel.sync();
    let done = false;
    const shutdown = Promise.resolve(channel.close()).then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    finish();
    await shutdown;
    await channel.close();
    assert.deepEqual(routes, ['request', 'revoke', 'sync', 'close']);
    await assert.rejects(channel.sync(), /closed/);
  } finally { finish(); await channel.close(); }
});

test('client rejects remote/path/credentials/query/fragment without contacting target',async()=>{
  for(const target of ['https://example.com','http://127.0.0.1/path','http://user:pass@localhost','http://localhost/?secret=x','http://localhost/#secret'])await assert.rejects(ExistingPageClient.create(target));
});


test('normal service bridge rejects mapped remote peer even with loopback Host',async()=>{
  const library=new MediaLibraryIndex([],{database:':memory:',watch:false});
  const server=createMediaServer({roots:[],library,onLog:()=>{},clientAddress:()=> '198.51.100.1'});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
  try{assert.equal((await post(origin,P+'/request',{})).status,403);}finally{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});await library.close();}
});


test('a dead CLI lease retires pending requests and all process capabilities',()=>fixture(async origin=>{
  const entry=await(await post(origin,P+'/request',{})).json();
  const clock=Date.now;Date.now=()=>clock()+EXISTING_LIMITS.leaseMs+1;
  try{await new Promise(resolve=>setTimeout(resolve,600));}finally{Date.now=clock;}
  assert.equal((await post(origin,P+'/status',{}, {'x-voidplayer-bridge-request':entry.id,authorization:'Bearer '+entry.secret})).status,403);
}));

test('a document can retire before pairing or while its accepted response is in transit', () => fixture(async origin => {
  const headers = { origin, 'sec-fetch-site': 'same-origin', 'x-voidplayer-bridge': '1' };
  const retire = '/api/page-bridge/retire';
  async function issue() {
    const response = await post(origin, P + '/document', {}, headers);
    assert.equal(response.status, 200);
    return { ...headers, authorization: 'Bearer ' + (await response.json()).documentToken };
  }
  for (let i = 0; i < 9; i++) {
    const document = await issue();
    if (!i) {
      assert.equal((await post(origin, retire, {}, { ...document, origin: 'https://other.invalid' })).status, 403);
      assert.equal((await post(origin, retire, {}, { ...document, 'x-voidplayer-bridge': '0' })).status, 403);
      assert.equal((await post(origin, retire, {}, { ...document, 'x-voidplayer-bridge-request': 'wrong' })).status, 403);
    }
    assert.equal((await post(origin, retire, {}, document)).status, 200);
    assert.equal((await post(origin, retire, {}, document)).status, 403);
  }
  const e = await (await post(origin, P + '/request', {})).json();
  const cli = { 'x-voidplayer-bridge-request': e.id, authorization: 'Bearer ' + e.secret };
  await post(origin, P + '/sync', { client: { name: 'test', version: '1' }, revision: 1, ready: true }, cli);
  const document = await issue();
  assert.equal((await post(origin, P + '/pair', { code: e.pairingCode }, document)).status, 200);
  assert.equal((await post(origin, retire, {}, document)).status, 200, 'the request ID may not have reached the page yet');
  const retired = { ...document, 'x-voidplayer-bridge-request': e.id };
  assert.equal((await fetch(origin + '/api/page-bridge/descriptor', { headers: retired })).status, 403);
  assert.equal((await post(origin, '/api/page-bridge/connect', {
    context: 'page', workspace: 'A', clientRevision: 1, scopes: ['read'],
  }, retired)).status, 403);
  assert.equal((await post(origin, P + '/status', {}, cli)).status, 200, 'retirement preserves the CLI receipt channel');
}));

test('a restored page discards late credentials, clears scopes and permits only a new explicit pairing', async t => {
  const life = new AbortController(), window = new EventTarget(), settings = new EventTarget();
  Object.assign(window, { top: window });
  const control = () => ({
    checked: false, disabled: false, hidden: false, value: '', textContent: '', dataset: { connected: '' }, focus() {}, setAttribute() {},
    onclick: undefined as undefined | ((event: { isTrusted: boolean }) => Promise<void>),
    toggleAttribute(key: string, state: boolean) { if (key === 'disabled') this.disabled = state; },
  });
  const elements = new Map<string, ReturnType<typeof control>>();
  function node(id: string) {
    if (!elements.has(id)) elements.set(id, control());
    return elements.get(id)!;
  }
  const pane = Object.assign(control(), { querySelector: (id: string) => node(id.replace('#page-bridge-', '')) });
  const document = {
    querySelector: (id: string) => id === '#settings' ? settings : null,
    getElementById: (id: string) => id === 'page-bridge-settings' ? pane : node(id),
  };
  const pending = deferred<Response>(), paired = deferred<Response>();
  const calls: { route: string; token: string }[] = [];
  let issued = 0, pairs = 0, subscribed = 0;
  const fetch = async (url: string, options: RequestInit) => {
    const route = url.split('/').at(-1)!;
    calls.push({ route, token: new Headers(options.headers).get('authorization') ?? '' });
    if (route === 'document') return ++issued === 1 ? pending.promise : Response.json({ documentToken: 'd' + issued });
    if (route === 'pair') return ++pairs === 1 ? paired.promise : Response.json({ id: 'next', expiresAt: Date.now() + 60_000 });
    if (route === 'descriptor') return Response.json({ ready: true, clientRevision: 1, clientClaim: { name: 'current' } });
    if (route === 'retire') return Response.json({ retired: true });
    throw Error('Unexpected page request');
  };
  for (const [key, value] of Object.entries({ window, document, fetch, location: new URL('http://localhost/'),
    navigator: { userActivation: { isActive: true } } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      life.abort();
      if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key);
    });
  }
  const session = {
    getViewState: () => ({ tracks: [] }),
    subscribe() { subscribed++; return () => { subscribed--; }; },
  };
  installPageBridge(session as unknown as Parameters<typeof installPageBridge>[0], [], life.signal);
  const pair = (trusted = true) => {
    node('code').value = 'one-time';
    return node('pair').onclick!({ isTrusted: trusted });
  };
  const restore = () => {
    for (const name of ['pagehide', 'pageshow']) window.dispatchEvent(Object.assign(new Event(name), { persisted: true }));
  };
  await pair(false);
  assert.equal(calls.length, 0);
  const early = pair();
  restore();
  pending.resolve(Response.json({ documentToken: 'd1' }));
  await early;
  assert.deepEqual(calls.filter(c => c.route === 'retire').map(c => c.token), ['Bearer d1']);
  assert.equal(pairs, 0);
  assert.equal(subscribed, 1);
  const late = pair();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(pairs, 1);
  restore();
  await pair();
  node('read').checked = true;
  paired.resolve(Response.json({ id: 'old', expiresAt: Date.now() + 60_000 }));
  await late;
  assert.equal(node('client').textContent, 'current');
  assert.deepEqual(calls.filter(c => c.route === 'descriptor').map(c => c.token), ['Bearer d3']);
  restore();
  assert.equal(node('read').checked, false);
  assert.equal(node('code').value, '');
  assert.equal(node('start').hidden, false);
  assert.equal(node('connect').disabled, true);
  assert.equal(pane.dataset.connected, 'false');
  assert.equal(calls.some(c => c.route === 'connect'), false);
  assert.deepEqual(calls.filter(c => c.route === 'retire').map(c => c.token), ['Bearer d1', 'Bearer d2', 'Bearer d3']);
  life.abort(); restore();
  await pair();
  assert.equal(issued, 3);
  assert.equal(subscribed, 0);
});
