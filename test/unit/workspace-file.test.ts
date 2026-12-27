import { selectedAnalysisDiagrams } from '../../src/ui/analysis/preferences.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compressWorkspace, parseWorkspace, readWorkspaceFile } from '../../shared/review/workspace-file.ts';
import { defaultColorOutput } from '../../shared/color/color-output.ts';
import { Viewport } from '../../shared/presentation/viewport.ts';
const document = () => ({schema:'voidplayer-workspace',version:1,generatedAt:new Date().toISOString(),serverUrl:'http://localhost:5180/',positionUs:500,
  tracks:[{slot:'A',mediaId:'a',offsetUs:0}],media:[{id:'a',name:'movie.mp4',size:100,lastModified:0,codec:'h264',decoder:'webcodecs',width:100,height:100,durationUs:1000,firstPtsUs:0,source:{kind:'library',id:'server-id',url:'/api/media/server-id'}}],marks:[],viewport:new Viewport().snapshot()});
test('plain and gzip workspace files resolve recorded server URLs and preserve the same validated data',async()=>{
 const value=parseWorkspace(document()), gzip=await compressWorkspace(value);
 assert.equal(value.media[0].source!.url,'http://localhost:5180/api/media/server-id');
 assert.deepEqual(await readWorkspaceFile(gzip,'http://another-host/'),value);
 assert.deepEqual(await readWorkspaceFile(new Blob([JSON.stringify(value)]),'http://another-host/'),value);
});
test('reject unsupported versions, unsafe URLs, duplicate slots, invalid refs and negative end times before load',()=>{
 const mutations: ((d: ReturnType<typeof document>) => unknown)[] = [d=>d.version=4,d=>d.media[0].source.url='file:///etc/passwd',d=>d.media[0].source.url='https://user:pass@example.com/v',d=>d.tracks.push({...d.tracks[0]}),d=>d.tracks[0].mediaId='absent',d=>d.tracks[0].offsetUs=-1000,d=>d.viewport.zoom=Infinity];
 for(const mutate of mutations) {
  const value=document();mutate(value);assert.throws(()=>parseWorkspace(value));
 }
});
test('old review exports remain readable with current-host relative sources and a default view',()=>{
 const d=document();const old={schema:'voidplayer-web-review',version:1,generatedAt:d.generatedAt,media:d.media,marks:[],alignment:d.tracks};
 const restored=parseWorkspace(old,'http://old-server/');assert.equal(restored.positionUs,0);assert.equal(restored.media[0].source!.url,'http://old-server/api/media/server-id');
});

test('workspace library navigation and pending search survive plain and compressed round trips',async()=>{
 const sources={tab:'recent',query:'最新片源',root:'root-1',directory:'评审/镜头 A',search:'hevc',all:false};
 const value=parseWorkspace({...document(),layout:{panels:{inspector:false,subtracks:true,sources:true},selected:'A',dockHeight:180,marksExpanded:false,sources}});
 assert.deepEqual(value.layout?.sources,sources);
 assert.deepEqual((await readWorkspaceFile(await compressWorkspace(value),'http://localhost/')).layout?.sources,sources);
  for(const invalid of [{...sources,tab:'invalid'},{...sources,all:'yes'},{...sources,query:'x'.repeat(1001)}])assert.throws(()=>parseWorkspace({...value,layout:{...value.layout,sources:invalid}}));
  assert.equal(parseWorkspace(document()).layout,undefined);
});

test('workspace round trips per-track enhancement settings without activation', async () => {
  const original = document();
  const tracks = [...original.tracks, { slot: 'B', mediaId: 'b', offsetUs: 0 }];
  const media = [...original.media, { ...original.media[0], id: 'b' }];
  const a = { slot: 'A', scale: 4, sharpened: true, sharpen: { radius: 3, strength: 0.85 } };
  const b = { slot: 'B', scale: 2, sharpened: false, sharpen: { radius: 1, strength: 1.75 } };
  const value = parseWorkspace({ ...original, tracks, media, enhancements: [{ ...a, enabled: true }, b] });
  assert.deepEqual(value.enhancements, [a, b]);
  assert.deepEqual((await readWorkspaceFile(await compressWorkspace(value), original.serverUrl)).enhancements, [a, b]);
  assert.equal(parseWorkspace(original).enhancements, undefined);
  for (const enhancements of [[a, a], [{ ...a, slot: 'C' }], [{ ...a, scale: 1 }], [{ ...a, sharpened: 1 }],
    [{ ...b, sharpen: { radius: 4, strength: 1 } }], [{ ...b, sharpen: { radius: 1, strength: Infinity } }]]) {
    assert.throws(() => parseWorkspace({ ...value, enhancements }));
  }
});

test('analysis panel state survives workspace round trips, invalid blocks are rejected',async()=>{
  const analysisView={view:{start:1000000,end:2000000},axis:'pts',windowUs:250000,layoutMode:'merged',showBitrate:true,showSize:false,follow:false,selected:['A','B'],numAxis:'pts'};
  const value=parseWorkspace({...document(),layout:{panels:{inspector:false,subtracks:true,sources:true,analysis:true},selected:'A',dockHeight:180,marksExpanded:false,analysisView}});
  assert.deepEqual(value.layout?.analysisView,analysisView);
  assert.deepEqual((await readWorkspaceFile(await compressWorkspace(value),'http://localhost/')).layout?.analysisView,analysisView);
  // 完整范围用 null 表示。
  const full=parseWorkspace({...document(),layout:{panels:{inspector:false,subtracks:true,sources:true},selected:'A',dockHeight:180,marksExpanded:false,analysisView:{...analysisView,view:null}}});
  assert.equal(full.layout?.analysisView?.view,null);
  // 无该块的老文件仍可读。
  assert.equal(parseWorkspace(document()).layout,undefined);
  for(const invalid of [
    {...analysisView,axis:'dts2'},
    {...analysisView,numAxis:'frame'},
    {...analysisView,diagrams:['size', 0]},
    {...analysisView,selected:['A','A']},
    {...analysisView,windowUs:123},
    {...analysisView,layoutMode:'auto'},
    {...analysisView,view:{start:2000000,end:1000000}},
    {...analysisView,view:{start:1000000,end:1000000}},
    {...analysisView,selected:['Z']},
    {...analysisView,selected:'A'},
  ])assert.throws(()=>parseWorkspace({...document(),layout:{panels:{inspector:false,subtracks:true,sources:true},selected:'A',dockHeight:180,marksExpanded:false,analysisView:invalid}}));
});

test('comparison contract round trips and rejects unsupported semantics rather than silently changing conditions', async () => {
  const comparison = { version: 1, colorMode: 'reference', referenceDecode: { decoder: 'software', depth: 2 }, presentation: 'voidplayer-sdr-v1', outputColorSpace: 'srgb' };
  const parsed = parseWorkspace({ ...document(), comparison });
  assert.deepEqual((await readWorkspaceFile(await compressWorkspace(parsed), 'http://localhost/')).comparison, comparison);
  assert.equal(parseWorkspace(document()).comparison, undefined);
  for (const invalid of [{ ...comparison, presentation: 'hdr-reference' }, { ...comparison, version: 2 }, { ...comparison, referenceDecode: { decoder: 'hardware', depth: 3 } }]) assert.throws(() => parseWorkspace({ ...document(), comparison: invalid }));
});

test('workspace coordinates are finite numbers before viewport conversion', () => {
  for (const key of ['zoom', 'splitPos', 'offsetX', 'offsetY']) {
    const value = document();
    assert.throws(() => parseWorkspace({ ...value, viewport: { ...value.viewport, [key]: '1' } }));
  }
});

test('track visibility is optional for older workspaces and validated when present', async () => {
   const old = document();
   assert.equal(parseWorkspace(old).tracks[0].visible, undefined);
   const value = { ...old, tracks: [{ ...old.tracks[0], visible: false }] };
   const restored = await readWorkspaceFile(await compressWorkspace(parseWorkspace(value)), old.serverUrl);
   assert.equal(restored.tracks[0].visible, false);
   assert.throws(() => parseWorkspace({ ...old, tracks: [{ ...old.tracks[0], visible: 'false' }] }));
 });

test('v2 HDR comparison retains all mapping conditions and rejects ambiguous targets',async()=>{
  const output=defaultColorOutput();output.target='hdr';output.hdrWhiteNits=250;output.preview.sourcePeakNits=4000;
  const comparison={version:2,colorMode:'reference',referenceDecode:{decoder:'hardware',depth:4},presentation:'voidplayer-color-v2',outputColorSpace:'display-p3',colorOutput:output};
  const parsed=parseWorkspace({...document(),comparison});
  assert.deepEqual((await readWorkspaceFile(await compressWorkspace(parsed),'http://localhost/')).comparison,comparison);
  assert.throws(() => parseWorkspace({ ...document(), comparison: {
    ...comparison, colorOutput: { ...output, preview: null },
  } }), /Unsupported HDR preview policy/);
  output.preview.sourcePeakNits=1000;assert.equal(parsed.comparison?.version===2&&parsed.comparison.colorOutput.preview.sourcePeakNits,4000);
  for(const change of [{outputColorSpace:'srgb'},{presentation:'unknown'},{colorOutput:{...output,hdrWhiteNits:0}},{colorOutput:{...output,preview:{...output.preview,hlgSystemGamma:3}}},{colorOutput:{...output,target:'unknown'}}])assert.throws(()=>parseWorkspace({...document(),comparison:{...comparison,...change}}));
});

test('analysis inspection context round trips without task or overlay state', async () => {
  const layout = { panels: { inspector: true, subtracks: false, sources: false, analysis: true }, selected: 'A', inspectorTab: 'analysis', dockHeight: 180, marksExpanded: false,
    analysisView: { loadMetrics: ['bitrate','qp'], view: null, axis: 'pts', windowUs: 250000, layoutMode: 'merged', showBitrate: true, showSize: true, follow: true, selected: ['A'], numAxis: 'pts', diagram: 'references' } };
  const value = parseWorkspace({ ...document(), layout });
  const restored = await readWorkspaceFile(await compressWorkspace(value), 'http://localhost/');
  assert.deepEqual(restored.layout, value.layout);
  assert.equal(restored.layout?.inspectorTab, 'analysis');
  assert.deepEqual(restored.layout?.analysisView?.loadMetrics,['bitrate','qp']);
  assert.throws(()=>parseWorkspace({...document(),layout:{...layout,analysisView:{...layout.analysisView,loadMetrics:['qp','qp']}}}));
  assert.equal(restored.layout?.analysisView?.diagram, 'references');
  assert.throws(() => parseWorkspace({ ...document(), layout: { ...layout, inspectorTab: 'tasks' } }));
  assert.throws(() => parseWorkspace({ ...document(), layout: { ...layout, analysisView: { ...layout.analysisView, diagram: 'unknown' } } }));
});

test('NAL diagrams survive workspace round trips', () => {
  for (const diagram of ['nalu-size', 'nalu-types'] as const) {
    const d = { ...document(), layout: { panels: { inspector: true, subtracks: false, sources: false, analysis: true }, selected: 'A', dockHeight: 180, marksExpanded: false, analysisView: { view: null, axis: 'pts', windowUs: 1000000, layoutMode: 'merged', showBitrate: true, showSize: true, follow: false, selected: ['A'], numAxis: 'pts', diagram } } };
    assert.equal(parseWorkspace(d).layout?.analysisView?.diagram, diagram);
  }
});

test('multiple analysis diagrams round trip and reject invalid selections', async () => {
  const analysisView = { view: { start: 1200000, end: 2400000 }, axis: 'pts', windowUs: 1000000, layoutMode: 'merged', showBitrate: true, showSize: false, follow: false, selected: ['A'], numAxis: 'pts', diagrams: ['bitrate', 'nalu-size', 'references'] };
  const layout = { panels: { inspector: true, subtracks: false, sources: false, analysis: true }, selected: 'A', dockHeight: 180, marksExpanded: false, analysisView };
  const value = parseWorkspace({ ...document(), layout });
  const restored = await readWorkspaceFile(await compressWorkspace(value), 'http://localhost/');
  assert.deepEqual(restored.layout?.analysisView, value.layout?.analysisView);
  for (const diagrams of [['unknown'], ['size', 'size'], 'size']) assert.throws(() => parseWorkspace({ ...document(), layout: { ...layout, analysisView: { ...analysisView, diagrams } } }));
  assert.deepEqual(parseWorkspace({ ...document(), layout: { ...layout, analysisView: { ...analysisView, diagrams: [] } } }).layout?.analysisView?.diagrams, []);
});

test('old analysis selections migrate to the same visible charts', () => {
  const flags = { showBitrate: true, showSize: false };
  assert.deepEqual(selectedAnalysisDiagrams(flags), ['bitrate']);
  assert.deepEqual(selectedAnalysisDiagrams({ ...flags, diagram: 'nalu' }), ['nalu-size']);
  assert.deepEqual(selectedAnalysisDiagrams({ ...flags, diagram: 'references' }), ['references']);
  assert.deepEqual(selectedAnalysisDiagrams({ ...flags, diagrams: [] }), []);
  assert.deepEqual(selectedAnalysisDiagrams({ ...flags, diagrams: ['references', 'size'] }), ['size', 'references']);
});

test('legacy workspace versions preserve ordinary annotations without retired measurement fields', () => {
  for (const version of [2, 3]) {
    const value = document();
    const mark = { id: 'legacy', text: 'Review note', severity: 3, slot: 'A', mediaId: 'a',
      frame: { ptsUs: 500, sourcePtsUs: 500, durationUs: 40 }, region: null, comparison: [],
      origin: 'human', createdAt: value.generatedAt, qualityEvidence: [{ obsolete: true }],
      qualityCandidate: { obsolete: true }, cambiEvidence: [{ obsolete: true }] };
    const restored = parseWorkspace({ ...value, version, marks: [mark] });
    assert.equal(restored.version, 1);
    assert.equal(restored.marks[0].text, 'Review note');
    assert.equal(restored.marks[0].frame.ptsUs, 500);
    for (const field of ['qualityEvidence', 'qualityCandidate', 'cambiEvidence']) assert.equal(Object.hasOwn(restored.marks[0], field), false);
  }
});
