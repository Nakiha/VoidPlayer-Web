import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsPacketIndex } from '../../shared/media/indexing/js-packet-index-parser.ts';
import {jsDecodeIndex} from '../../src/media/indexing/js-decode-index.ts';
import {MATROSKA_PACKET_BUILD} from '../../shared/media/containers/matroska-packet-index.ts';
import {readContainerHeader,validateContainerHeader} from '../../shared/analysis/bitstream/diagrams.ts';
import {inspectPacketPicture} from '../../shared/media/codecs/packet-picture.ts';
import {matroskaClocks,matroskaStructure,matroskaFfv1Configuration} from '../../shared/media/containers/matroska-clocks.ts';
import {TsCombinationNotMigrated} from '../../shared/media/containers/ts-packet-source.ts';

const ebml=(id:string,...parts:Uint8Array[])=>{const data=Buffer.concat(parts);assert.ok(data.length<127);return Buffer.concat([Buffer.from(id,'hex'),Buffer.from([0x80|data.length]),data]);};
const block=(flags=0,track=1)=>Buffer.from([0x80|track,0,0,flags,0x82,0]);
const clocksFor=(...blocks:Uint8Array[])=>{
 const bytes=ebml('18538067',ebml('1654ae6b',ebml('ae',ebml('d7',Buffer.from([1])),ebml('83',Buffer.from([1])),ebml('e0',ebml('b0',Buffer.from([16])),ebml('ba',Buffer.from([16]))))),ebml('1f43b675',ebml('e7',Buffer.from([0])),...blocks));
 return matroskaClocks({size:bytes.length,async read(at,n){return bytes.subarray(at,at+n);},close(){}},1,new AbortController().signal);
};
test('Matroska derives the physical TrackNumber from the sole declared video and checks cached IDs', async () => {
  const byte = (n: number) => Buffer.from([n]);
  const video = ebml('ae', ebml('d7', byte(12)), ebml('83', byte(1)), ebml('e0', ebml('b0', byte(16)), ebml('ba', byte(16))));
  const audio = ebml('ae', ebml('d7', byte(1)), ebml('83', byte(2)));
  const bytes = ebml('18538067', ebml('1654ae6b', audio, video),
    ebml('1f43b675', ebml('e7', byte(0)), ebml('a3', block(0, 1)), ebml('a3', block(0, 12))));
  const input = { size: bytes.length, async read(at: number, n: number) { return bytes.subarray(at, at + n); }, close() {} };
  const signal = new AbortController().signal;
  const data = await matroskaStructure(input, undefined, signal);
  assert.equal(data.trackId, 12);
  assert.equal(data.clocks.size, 1);
  assert.equal(data.clocks.keys().next().value, bytes.length - 2, 'raw frame byte offset');
  assert.deepEqual(data.clocks, await matroskaClocks(input, 12, signal));
  await assert.rejects(matroskaStructure(input, 1, signal), TsCombinationNotMigrated);
});

for(const group of [false,true])test(`Matroska ${group?'BlockGroup':'SimpleBlock'} invisible video cannot become a presented picture`,async()=>{
 await assert.rejects(clocksFor(group?ebml('a0',ebml('a1',block(8))):ebml('a3',block(8))),TsCombinationNotMigrated);
});
for(const [name,member] of [
 ['discard-padding',ebml('75a2',Buffer.from([1]))],
 ['virtual-reference',ebml('fd',Buffer.from([1]))],
 ['virtual-block',ebml('a2',block())],
 ['time-slices',ebml('8e',ebml('e8',ebml('cd',Buffer.from([2]))))],
] as const)test(`Matroska selected-video BlockGroup ${name} requires explicit admission`,async()=>{
 await assert.rejects(clocksFor(ebml('a0',member,ebml('a1',block()))),TsCombinationNotMigrated);
});
test('Matroska ordinary references/discardable pictures remain valid, and audio transforms do not reject video',async()=>{
 const clocks=await clocksFor(ebml('a0',ebml('a1',block()),ebml('fb',Buffer.from([0xff])),ebml('9b',Buffer.from([33])),ebml('75a2',Buffer.from([0]))),ebml('a3',block(0x81)),ebml('a0',ebml('a1',block(0,2)),ebml('75a2',Buffer.from([1]))));
 assert.equal(clocks.size,2);
});
test('Matroska visible reference Block accepts UNU bit0=1 while high reserved bits remain invalid',async()=>{
 const clocks=await clocksFor(ebml('a0',ebml('a1',block(1)),ebml('fb',Buffer.from([0xff]))));assert.equal(clocks.size,1);
 await assert.rejects(clocksFor(ebml('a0',ebml('a1',block(0x10)),ebml('fb',Buffer.from([0xff])))),/reserved video block flags/);
});

test('a structurally valid serialized Matroska index cannot mint decode identities by claiming completeness',()=>{
 const doc={schema:1,kind:'js-matroska-packets',build:MATROSKA_PACKET_BUILD,sourceVersion:'source',size:1024,streamKey:'video:0',pid:1,codec:'vp8',configuration:[],completeness:{state:'complete',packets:2},packets:[0,1].map(au=>({au,locator:308+au*100,configuration:0,blockOffset:300+au*100,payloadOffset:308+au*100,timestamp:au/10,ptsUs:au*100000,durationUs:100000,size:20,key:au===0,timing:{pts:au*100,dts:null,timebase:[1000000,1000000000],origin:'matroska-block'}}))};
 const inconsistent = structuredClone(doc);
 inconsistent.packets[0].locator--;
 assert.equal(parseJsPacketIndex(inconsistent, 'source', 1024), undefined);
 const parsed=parseJsPacketIndex(doc,'source',1024);assert.ok(parsed);assert.throws(()=>jsDecodeIndex(parsed),/Unverified complete/);
 const fake=structuredClone(doc);fake.packets.pop();fake.completeness.packets=1;const partial=parseJsPacketIndex(fake,'source',1024);assert.ok(partial);assert.throws(()=>jsDecodeIndex(partial),/Unverified complete/,'self-consistent truncation still has no scan authority');
 const wrong=structuredClone(doc);wrong.packets[0].timing.dts=0 as unknown as null;assert.equal(parseJsPacketIndex(wrong,'source',1024),undefined,'Matroska cannot invent a raw DTS field');
 assert.equal(parseJsPacketIndex({...doc,build:'old-js-build'},'source',1024),undefined);assert.equal(parseJsPacketIndex(doc,'other-source',1024),undefined);
 assert.equal(parseJsPacketIndex({...doc,build:'mediabunny-1.55.7-matroska-packets-v2'},'source',1024),undefined,'pre-Invisible-admission cache must rebuild');
 assert.equal(parseJsPacketIndex({...doc,build:'mediabunny-1.55.7-matroska-packets-v6'},'source',1024),undefined,'prior parser dependency cannot reuse the current cache namespace');
});
test('HEVC Annex-B configuration stays Annex-B in diagram/cache validation',()=>{
 const configuration=Uint8Array.from([0,0,0,1,64,1,0,0,0,1,66,1,0,0,0,1,68,1]);
 const header=readContainerHeader('hevc',configuration);assert.equal(header.box,'annexb');assert.deepEqual(header.nalus.map(n=>n.type),[32,33,34]);validateContainerHeader('hevc',header);
 assert.throws(()=>readContainerHeader('hevc',Uint8Array.of(2,0,0)),/hvcC/);
});
test('VP8/VP9 admission rejects hidden, show-existing and multiple-output superframes',()=>{
 assert.equal(inspectPacketPicture('vp8',new Uint8Array(),Uint8Array.of(0,0,0)).singlePicture,false);
 assert.equal(inspectPacketPicture('vp9',new Uint8Array(),Uint8Array.of(0x88,0)).singlePicture,false);
 assert.equal(inspectPacketPicture('vp9',new Uint8Array(),Uint8Array.of(0x84,0)).singlePicture,false);
 const superframe=Uint8Array.of(0x82,0,0,0xc1,1,2,0xc1);assert.equal(inspectPacketPicture('vp9',new Uint8Array(),superframe).reason,'unsupported-vp9-superframe');
});

test('Matroska packet configuration retains coded dimensions, rational SAR and original color enums',async()=>{
 const byte=(n:number)=>Buffer.from([n]);
 const video=ebml('e0',ebml('b0',byte(5)),ebml('ba',byte(3)),ebml('54b0',byte(20)),ebml('54ba',byte(9)),ebml('55b0',ebml('55bb',byte(9)),ebml('55ba',byte(16)),ebml('55b1',byte(9)),ebml('55b9',byte(2))));
 const bytes=ebml('18538067',ebml('1654ae6b',ebml('ae',ebml('d7',byte(1)),ebml('83',byte(1)),ebml('86',Buffer.from('V_FFV1')),ebml('63a2',byte(42)),video)));
 const {configuration}=await matroskaStructure({size:bytes.length,async read(at,n){return bytes.subarray(at,at+n);},close(){}},1,new AbortController().signal);
 assert.equal(configuration.codecId,'V_FFV1');assert.deepEqual([...configuration.description],[42]);
 assert.deepEqual(configuration.parameters,{width:5,height:3,sarNum:4,sarDen:3,colorPrimaries:9,colorTransfer:16,colorSpace:9,colorRange:2});
});

test('legacy FFV1 BITMAPINFOHEADER strips only validated headers and optional padding',()=>{
 const parameters={width:160,height:96,sarNum:1,sarDen:1,colorPrimaries:2,colorTransfer:2,colorSpace:2,colorRange:0};
 const extra=Uint8Array.of(1,2,3),header=Buffer.alloc(44);header.writeUInt32LE(43);header.writeInt32LE(160,4);header.writeInt32LE(96,8);header.writeUInt16LE(1,12);header.writeUInt16LE(24,14);header.write('FFV1',16);header.set(extra,40);
 const config={codecId:'V_MS/VFW/FOURCC',description:header,parameters};
 assert.deepEqual([...matroskaFfv1Configuration(config)!],[...extra]);
 assert.deepEqual(matroskaFfv1Configuration({...config,codecId:'V_FFV1',description:extra}),extra);
 for(const offset of [0,4,8,12,14]){const damaged=Buffer.from(header);if(offset>=12)damaged.writeUInt16LE(65535,offset);else damaged.writeUInt32LE(65535,offset);assert.throws(()=>matroskaFfv1Configuration({...config,description:damaged}),/BITMAPINFOHEADER/);}
 assert.throws(()=>matroskaFfv1Configuration({...config,description:header.subarray(0,39)}),/Truncated/);
 const other=Buffer.from(header);other.write('H264',16);assert.equal(matroskaFfv1Configuration({...config,description:other}),undefined);
});
