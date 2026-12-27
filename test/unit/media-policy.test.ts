import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containerFromHeader, probeContainer } from '../../src/media/policy/container-probe.ts';
import { openMediaPlan } from '../../src/media/policy/media-policy.ts';
import { MediaOpenError } from '../../shared/media/io/media-errors.ts';
import type { MediaOpenPlan } from '../../src/media/policy/media-policy.ts';
import type { MediaSource } from '../../src/media/contract.ts';

test('container routing is byte-based for local and remote inputs, including renamed TS/FLV', async () => {
  const cases: Array<[Uint8Array, string]> = [[new Uint8Array([70,76,86,1,1,0,0,0,9]),'flv'],
    [new Uint8Array([0,0,0,24,102,116,121,112]),'isobmff'], [new Uint8Array([1,2,3]),'other']];
  for (const [stride, start] of [[188,0],[192,4],[204,0]]) { const b=new Uint8Array(1024); for(let i=0;i<3;i++)b[start+stride*i]=0x47; cases.push([b,'mpegts']); }
  const saved=globalThis.fetch;
  try { for (const [bytes,kind] of cases) {
    assert.equal(containerFromHeader(bytes),kind);
    assert.equal(await probeContainer({file:new Blob([new Uint8Array(bytes)])}),kind);
    globalThis.fetch=async(_url,init)=>{assert.equal(new Headers(init?.headers).get('range'),`bytes=0-${bytes.length-1}`); return new Response(new Uint8Array(bytes),{status:206,headers:{'content-range':`bytes 0-${bytes.length-1}/${bytes.length}`}});};
    assert.equal(await probeContainer({url:'https://example.invalid/renamed.mp4',size:bytes.length}),kind);
  }} finally {globalThis.fetch=saved;}
});

test('Annex-B Range probing carries split start codes and headers across reads', async () => {
  const size = 1024 * 1024, boundary = 256 * 1024, url = 'https://example.invalid/extensionless';
  const saved = globalThis.fetch;
  try {
    for (const start of [boundary - 2, boundary - 4]) {
      const bytes = new Uint8Array(size).fill(0x55);
      bytes.set([0, 0, 1, 0, (23 << 3) | 1], 0); // VVC prefix SEI
      bytes.set([0, 0, 1, 0, (15 << 3) | 1], start);
      const ranges: string[] = [];
      globalThis.fetch = async (_url, init) => {
        const range = new Headers(init?.headers).get('range')!;
        ranges.push(range);
        const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        return new Response(bytes.slice(Number(first), Number(last) + 1), {
          status: 206, headers: { 'content-range': `bytes ${first}-${last}/${size}` },
        });
      };
      assert.equal(await probeContainer({ url, size }), 'annexb');
      assert.deepEqual(ranges, ['bytes=0-1023', 'bytes=1024-262143', 'bytes=262144-524287']);
    }
  } finally { globalThis.fetch = saved; }
});

function source(decoder='webcodecs') {
  let disposed=0;
  const value={info:{decoder},frameAt:async()=>{throw Error('unused');},framesAfter:async()=>[],async *framesFrom(){},dispose(){disposed++;}} as unknown as MediaSource;
  return {value,disposed:()=>disposed};
}
function plan(overrides:Partial<MediaOpenPlan>):MediaOpenPlan {
  return {meta:{name:'clip',size:1,lastModified:0},input:{file:new Blob(['x'])},reference:false,softwareOnly:false,depth:2,
    native:async()=>source().value,software:async()=>source('ffmpeg-wasm').value,...overrides};
}
test('unclassified failures keep their identity and cannot start software fallback', async () => {
  for (const error of [new TypeError('fetch interrupted'), new Error('internal defect'), { stage: 'decode' }]) {
    let opens = 0;
    await assert.rejects(openMediaPlan(plan({
      native: async () => { throw error; },
      software: async () => { opens++; return source('ffmpeg-wasm').value; },
    })), cause => cause === error);
    assert.equal(opens, 0);
  }
});

test('a failed reference witness is not opened twice by the outer media plan', async () => {
  const native = source(), failure = new MediaOpenError('decode', 'no witness');
  let opens = 0;
  await assert.rejects(openMediaPlan(plan({
    reference: true,
    native: async () => native.value,
    software: async () => { opens++; throw failure; },
  })), cause => cause === failure);
  assert.equal(opens, 1);
  assert.equal(native.disposed(), 1);
});

test('all adapter plans share preference and stage-based fallback, without an input/resource retry',async()=>{
  for(const stage of ['input','resource','container','codec','decode'] as const){
    let software=0;const error=new MediaOpenError(stage,'probe failure');
    const opening=openMediaPlan(plan({native:async()=>{throw error;},software:async()=>{software++;return source('ffmpeg-wasm').value;}}));
    if(stage==='input'||stage==='resource'){await assert.rejects(opening,e=>e===error);assert.equal(software,0);}
    else{const s=await opening;assert.equal(s.info.decoder,'ffmpeg-wasm');assert.equal(software,1);s.dispose();}
  }
  let native=0,software=0;
  const s=await openMediaPlan(plan({reference:true,softwareOnly:true,native:async()=>{native++;throw Error('must skip');},software:async()=>{software++;return source('ffmpeg-wasm').value;}}));
  assert.equal(native,0);assert.equal(software,1);s.dispose();
});
test('a container-owned reference admission hook avoids opening a second software source',async()=>{
 const native=source('webcodecs');let admittedDepth=0,softwareOpens=0;
 native.value.admitReference=async depth=>{admittedDepth=depth;return native.value;};
 const selected=await openMediaPlan(plan({reference:true,depth:3,native:async()=>native.value,
  software:async()=>{softwareOpens++;return source('ffmpeg-wasm').value;}}));
 assert.equal(admittedDepth,3);
 assert.equal(softwareOpens,0);
 assert.equal(selected.info.decoder,'webcodecs');
 selected.dispose();
});
test('an input failure does not start a second container/index open',async()=>{
 let opens=0;
 const opening=openMediaPlan(plan({reference:true,
  native:async()=>{throw new MediaOpenError('input','read failed');},
  software:async()=>{opens++;return source('ffmpeg-wasm').value;}}));
 await assert.rejects(opening,/read failed/);
 assert.equal(opens,0);
});
test('a decoder failure opens one software fallback',async()=>{
 const fallback=source('ffmpeg-wasm');let opens=0;
 const selected=await openMediaPlan(plan({reference:true,
  native:async()=>{throw new MediaOpenError('decode','native failure');},
  software:async()=>{opens++;return fallback.value;}}));
 assert.equal(opens,1);
 assert.equal(fallback.disposed(),0);
 selected.dispose();
 assert.equal(fallback.disposed(),1);
});
test('a cancelled open releases a late source exactly once and never selects another decoder',async()=>{
  const controller=new AbortController(),s=source();let resolve!:(s:MediaSource)=>void,software=0;
  const pending=openMediaPlan(plan({signal:controller.signal,native:()=>new Promise(r=>resolve=r),software:async()=>{software++;throw Error('unused');}}));
  controller.abort(new DOMException('cancelled','AbortError'));await assert.rejects(pending,/cancelled/);
  resolve(s.value);await new Promise(r=>setTimeout(r,0));assert.equal(s.disposed(),1);assert.equal(software,0);
});

test('URL opening captures decoder preference before asynchronous metadata and container reads',async()=>{
  const {openMediaFromUrl}=await import('../../src/media/source.ts');
  const savedFetch=globalThis.fetch;
  let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);let admittedDepth=0;
  const selected=source('ffmpeg-wasm');
  selected.value.reconfigureColorMode=async(next,preference)=>{assert.equal(next,'reference');admittedDepth=preference.depth;};
  try {
    const configuration = { colorMode: 'reference', referenceDecode: { decoder: 'software', depth: 8 } } as const;
    globalThis.fetch=async(_url,init)=>{
      if(init?.method==='HEAD'){await gate;return new Response(null,{headers:{'content-length':'9'}});}
      return new Response(new Uint8Array([70,76,86,1,1,0,0,0,9]),{status:206,headers:{'content-range':'bytes 0-8/9'}});
    };
    const opening=openMediaFromUrl('https://example.invalid/renamed.bin',{name:'renamed.bin',size:0,lastModified:0},async()=>selected.value,
      undefined, undefined, undefined, configuration);
    Object.assign(configuration, { colorMode: 'browser' });
    Object.assign(configuration.referenceDecode, { decoder: 'hardware', depth: 1 });
    release();
    assert.equal(await opening,selected.value);assert.equal(admittedDepth,8);
  } finally {release();globalThis.fetch=savedFetch;selected.value.dispose();}
});

for (const cancelled of [false, true]) for (const admission of ['admitReference','reconfigureColorMode'] as const)
test(`${admission}: rejected admission releases its owned source exactly once${cancelled ? ' after cancellation' : ''}`, async () => {
  const candidate=source(),controller=new AbortController();let reject!: (e:Error)=>void,started!:()=>void;
  const ready=new Promise<void>(resolve=>started=resolve),failed=new Promise<MediaSource>((_resolve,r)=>reject=r);
  if(admission==='admitReference')candidate.value.admitReference=()=>{started();return failed;};
  else candidate.value.reconfigureColorMode=async()=>{started();await failed;};
  let fallbacks=0;
  const pending=openMediaPlan(plan({reference:true,signal:controller.signal,native:async()=>candidate.value,software:async()=>{fallbacks++;throw Error('unexpected fallback');}}));
  const rejected=assert.rejects(pending,cancelled?{name:'AbortError'}:/admission failed/);
  await ready;if(cancelled)controller.abort(new DOMException('cancelled','AbortError'));
  reject(Error('admission failed'));await rejected;await new Promise(r=>setTimeout(r,0));
  assert.equal(candidate.disposed(),1);assert.equal(fallbacks,0);
});
