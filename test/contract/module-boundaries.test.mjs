import { inlineBuildProfile, checkSitesBundle, buildProfilePlugin } from '../../scripts/testing/build-profile.mjs';
import {execFileSync,spawnSync} from 'node:child_process';
import {buildFingerprint} from '../../scripts/testing/build.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkModuleBoundaries, moduleEdges } from '../../scripts/testing/module-boundaries.mjs';
const root = path.resolve(import.meta.dirname, '../..');
test('production modules respect host boundaries and resolve their relative imports and Worker URLs', () => checkModuleBoundaries(root));
test('the selected build profile removes server-only dependencies before emitting Sites chunks', () => {
  const file = path.join(root, 'src', 'ui', 'shell.ts');
  const code = "import { localOnly as local } from '../services/build-profile.ts';export const value = local;";
  for (const sites of [true, false]) {
    const output = inlineBuildProfile(code, file, root, sites).code;
    assert.match(output, new RegExp('const local = ' + sites));
    assert.doesNotMatch(output, /build-profile/);
    for (const query of ['?v=123', '?worker_file&type=module', '?t=1#client']) {
      assert.equal(inlineBuildProfile(code, file + query, root, sites)?.code, output);
    }
    assert.equal(inlineBuildProfile(code, file + '.js?file=shell.ts', root, sites), undefined);
  }
  const chunk = (name, renderedLength = 1) => ({ type: 'chunk', modules: { [path.join(root, name)]: { renderedLength } } });
  const local = chunk('src/ui/annotation-sync.ts');
  for (const name of ['media/indexing/media-index-client', 'services/library', 'services/identity', 'review/annotation-client', 'agent/page-bridge', 'admin/main']) {
    const file = 'src/' + name + '.ts';
    assert.throws(() => checkSitesBundle({ local, lazy: chunk(file) }, root), /Sites includes server clients/);
    checkSitesBundle({ local, removed: chunk(file, 0) }, root);
  }
});

test('rendered npm modules in full and Sites chunks including Workers must have locked notices', () => {
  const chunk = (id, renderedLength = 1) => ({ type: 'chunk', modules: { [id]: { renderedLength } } });
  for (const sites of [true, false]) {
    const plugin = buildProfilePlugin(root, sites);
    const entry = chunk(path.join(root, 'node_modules/@phosphor-icons/core/svg/note.svg?raw'));
    const worker = chunk('/build/node_modules/mediabunny/lib.js');
    plugin.generateBundle({}, { entry, worker, empty: chunk('/node_modules/dropped/index.js', 0) });
    for (const id of ['D:\\test\\node_modules\\extra\\entry.js', '/build/node_modules/@org/unknown/file.ts?worker',
      '/build/node_modules/mediabunny/node_modules/make-plural/index.js']) {
      assert.throws(() => plugin.generateBundle({}, { entry, worker: chunk(id) }), /Missing frontend notice/);
    }
  }
});

test('vendor directory URLs retain asset resolution without installed binaries', () => {
  const manifest=JSON.parse(readFileSync(path.join(root,'scripts/testing/manifest.json'),'utf8'));
  const folders=new Set(['core','analysis-core'].flatMap(name=>manifest.fixtures[name].paths.map(file=>path.dirname(path.join(root,file)))));
  function check(directory) {
    for(const entry of readdirSync(directory,{withFileTypes:true})) {
      const file=path.join(directory,entry.name);
      if(entry.isDirectory()) check(file);
      else if(/\.(?:ts|mjs|js)$/.test(file)) for(const edge of moduleEdges(readFileSync(file,'utf8'),file)) {
        if(edge.kind!=='url'||!edge.specifier?.startsWith('.')) continue;
        const target=path.resolve(path.dirname(file),edge.specifier);
        if(folders.has(target)) assert.equal(new URL('probe.asset',new URL(edge.specifier,pathToFileURL(file))).href,pathToFileURL(path.join(target,'probe.asset')).href,`${path.relative(root,file)}: vendor directory URL changes the asset base`);
      }
    }
  }
  for(const directory of ['src','server','shared','scripts','test']) check(path.join(root,directory));
});
test('module dependencies include types, re-exports, literal loads and Worker URLs', () => {
  assert.deepEqual(moduleEdges(`import type {A} from './a.ts'; export {b} from './b.ts'; type C=import('./c.ts').C; import('./d.ts'); require('./e.ts'); new Worker(new URL('./worker.ts',import.meta.url));`, 'probe.ts').map(e=>e.specifier), ['./a.ts','./b.ts','./c.ts','./d.ts','./e.ts','./worker.ts']);
});
function project(files, run) {
  const root=mkdtempSync(path.join(os.tmpdir(),'vp-boundaries-'));
  try {for(const [file,code]of Object.entries(files)){mkdirSync(path.dirname(path.join(root,file)),{recursive:true});writeFileSync(path.join(root,file),code);}return run(root);}finally{rmSync(root,{recursive:true,force:true});}
}
for (const syntax of ["import './bad.ts'", "export * from './bad.ts'", "type A=import('./bad.ts').A", "import('./bad.ts')", "new Worker(new URL('./bad.ts',import.meta.url))"]) {
  test(`forbids shared host dependencies: ${syntax}`, () => project({'shared/a.ts':syntax,'shared/bad.ts':"export * from '../src/ui.ts'",'src/ui.ts':'export const A=1'}, root=>assert.throws(()=>checkModuleBoundaries(root),/shared code imports host/)));
}
test('server cannot introduce a UI dependency, including type-only dependencies',()=>project({'server/a.ts':"import type {A} from '../src/ui.ts'",'src/ui.ts':'export interface A{}'},root=>assert.throws(()=>checkModuleBoundaries(root),/server imports frontend/)));
test('frontend cannot import Node host implementation',()=>project({'src/a.ts':"import '../server/a.ts'",'server/a.ts':''},root=>assert.throws(()=>checkModuleBoundaries(root),/frontend imports server/)));
test('missing Worker entries fail closed',()=>project({'src/a.ts':"new Worker(new URL('./missing.ts',import.meta.url))"},root=>assert.throws(()=>checkModuleBoundaries(root),/missing url dependency/)));
test('browser harness imports validate both moved files and runtime exports',()=>{
  for(const [code,pattern] of [["const {missing}=await import('/src/ui/example.ts')",/no runtime export missing/],["const {Shape}=await import('/src/ui/example.ts')",/no runtime export Shape/],["import('/src/ui/missing.ts')",/missing browser harness module/]])
    project({'src/ui/example.ts':'export const present=1; export type Shape={};','scripts/probe.mjs':code},root=>assert.throws(()=>checkModuleBoundaries(root),pattern));
  project({'shared/value.ts':'export const present=1;','src/ui/example.ts':"export {present} from '../../shared/value.ts'",'scripts/probe.mjs':"const {present:renamed}=await import('/src/ui/example.ts')"},root=>assert.equal(checkModuleBoundaries(root).harnessLoads,1));
});
test('shared Node dependencies fail closed',()=>project({'shared/a.ts':"import fs from 'node:fs'"},root=>assert.throws(()=>checkModuleBoundaries(root),/shared code imports host package/)));

test('shared code rejects computed loads and browser packages',()=>{
  for(const code of ["import(modulePath)","require(modulePath)","import 'react-dom'"])
    project({'shared/a.ts':code},root=>assert.throws(()=>checkModuleBoundaries(root),/computed module load|host package/));
});
test('shared sources compile with portable Web APIs and without Node or window globals', ()=> {
  execFileSync(process.execPath,[path.join(root,'node_modules/typescript/bin/tsc'),'-p',path.join(root,'tsconfig.shared.json')],{cwd:root,stdio:'pipe'});
  project({'shared/bad.ts': 'export const x = [window, document, process, Buffer];' }, (temp)=> {
    writeFileSync(path.join(temp,'tsconfig.json'),JSON.stringify({compilerOptions: {target:'ES2023',module:'ESNext',moduleResolution:'bundler',lib: ['ES2023', 'WebWorker'],types: [],typeRoots:[path.join(root,'node_modules/@types')],strict:true,noEmit:true,skipLibCheck:true,
        },include:['shared'],
      }),
    );
    const result=spawnSync(process.execPath,[path.join(root,'node_modules/typescript/bin/tsc'),'-p',path.join(temp,'tsconfig.json')],{encoding:'utf8'});
    assert.ok(result.status === 1 || result.status === 2, result.stderr || result.stdout);
    for (const name of ['window','document', 'process', 'Buffer'])assert.match(result.stdout,new RegExp(`Cannot find name '${name}'`));
  });
});
test('shared edits invalidate prepared frontend builds',async()=>{
  const temp=mkdtempSync(path.join(os.tmpdir(),'vp-shared-build-'));
  try{mkdirSync(path.join(temp,'shared'));writeFileSync(path.join(temp,'shared/value.ts'),'export const value=1;');const before=await buildFingerprint(temp);writeFileSync(path.join(temp,'shared/value.ts'),'export const value=2;');assert.notEqual(await buildFingerprint(temp),before);}finally{rmSync(temp,{recursive:true,force:true});}
});

test('frontend root stays limited to application entrypoints',()=>project({'src/new-helper.ts':'export const x=1;'},root=>assert.throws(()=>checkModuleBoundaries(root),/unowned frontend root module/)));
test('analysis modules declare metadata and bitstream responsibility',()=>{
  for(const layer of ['src','shared','server']) project({[`${layer}/analysis/another-name.ts`]:'export const x=1;'},root=>assert.throws(()=>checkModuleBoundaries(root),/analysis must declare/));
});

test('embedded Bun Worker addresses resolve from the compiled server root',()=>{
 const scheduler="new Worker(new URL(typeof VOIDPLAYER_COMPILED !== 'undefined' && VOIDPLAYER_COMPILED ? './analysis/worker.ts' : './worker.ts',import.meta.url));";
 project({'server/analysis/bitstream/scheduler.ts':scheduler,'server/analysis/bitstream/worker.ts':'export {};'},root=>assert.throws(()=>checkModuleBoundaries(root),/missing compiled-url dependency/));
 project({'server/analysis/bitstream/scheduler.ts':scheduler.replace('./analysis/worker.ts','./analysis/bitstream/worker.ts'),'server/analysis/bitstream/worker.ts':'export {};'},root=>assert.equal(checkModuleBoundaries(root).edges.filter(e=>e.to==='server/analysis/bitstream/worker.ts').length,2));
});

test('service, decoder and bitstream validation dependencies retain their declared direction',()=>{
 project({'src/services/access.ts':"import '../../src/ui/view.ts';",'src/ui/view.ts':'export {};'},root=>assert.throws(()=>checkModuleBoundaries(root),/lower layer imports UI/));
 project({'src/media/decoding/packet-media.ts':"import './ffmpeg-media.ts';",'src/media/decoding/ffmpeg-media.ts':'export {};'},root=>assert.throws(()=>checkModuleBoundaries(root),/concrete decoder imports routing facade/));
 project({'shared/analysis/bitstream/contract.ts':"import './diagrams.ts';",'shared/analysis/bitstream/diagrams.ts':'export {};'},root=>assert.throws(()=>checkModuleBoundaries(root),/analysis contract imports product\/display owner/));
 project({'shared/analysis/bitstream/contract.ts':"import type {Picture} from './diagrams.ts';",'shared/analysis/bitstream/diagrams.ts':'export type Picture=number;'},root=>assert.doesNotThrow(()=>checkModuleBoundaries(root)));
});

for (const specifier of ['node:fs', 'fs', 'fs/promises', 'node:worker_threads'])
  for (const syntax of [
    (s) => `import '${s}'`,
    (s) => `export * from '${s}'`,
    (s) => `import('${s}')`,
    (s) => `type T=import('${s}').Stats`,
    (s) => `import fs = require('${s}')`,
  ])
    test(`browser refuses Node builtin ${syntax(specifier)}`, () =>
      project({ 'src/media/probe.ts': syntax(specifier) }, (root) =>
        assert.throws(() => checkModuleBoundaries(root), /browser code imports Node builtin/),
      ));
const resourceLayers = ['media/decoding', 'analysis/bitstream', 'presentation', 'thumbnails', 'review', 'storage', 'logging', 'services'];
for (const from of [...resourceLayers.map(layer => `src/${layer}/probe.ts`), 'src/session/probe.ts', 'src/session.ts'])
  test(`${from} cannot depend on UI or application entries`, () => {
    for (const to of ['src/ui/view.ts', 'src/admin/panel.ts', 'src/main.ts', 'src/agent.ts'])
      project(
        {
          [from]: `import type {T} from '${path.posix.relative(path.posix.dirname(from), to).replace(/^(?!\.)/, './')}'`,
          [to]: 'export type T=number',
        },
        (root) => assert.throws(() => checkModuleBoundaries(root), /lower layer imports UI\/application entry/),
      );
  });
test('independent resource owners cannot depend on session state, even via types', () => {
  for (const layer of resourceLayers) {
    const from = `src/${layer}/probe.ts`, to = 'src/session/resources.ts';
    const target = path.posix.relative(path.posix.dirname(from), to);
    project({ [from]: `export type {T} from '${target}'`, [to]: 'export type T=number' }, root =>
      assert.throws(() => checkModuleBoundaries(root), /imports session/));
  }
});
test('analysis can depend on browser media types but never a backend, even a lazy one', () => {
  for (const syntax of ["import('../../media/decoding/core.ts')", "import type {T} from '../../media/decoding/core.ts'"])
    project({ 'src/analysis/bitstream/test.ts': syntax, 'src/media/decoding/core.ts': 'export type T=number' },
      root => assert.throws(() => checkModuleBoundaries(root), /analysis imports media implementation/));
  project({ 'src/analysis/metadata/test.ts': "import type {T} from '../../media/contract.ts'", 'src/media/contract.ts': 'export type T=number' },
    root => assert.doesNotThrow(() => checkModuleBoundaries(root)));
});
test('module and profile checks reject recovered ASTs with syntax errors', () => {
  const file = path.join(root, 'src', 'ui', 'shell.ts');
  const code = "import { localOnly } from '../services/build-profile.ts';\nexport const value = ;";
  for (const scan of [() => moduleEdges(code, file), () => inlineBuildProfile(code, file, root, true)])
    assert.throws(scan, /shell\.ts:2:\d+.*TS\d+/);
});
test('media cannot observe a concrete presenter or session owner', () => {
  for (const to of ['src/presentation/gpu.ts', 'src/session.ts'])
    project({ 'src/media/probe.ts': `import '../${to.slice(4)}'`, [to]: 'export {}' }, (root) =>
      assert.throws(() => checkModuleBoundaries(root), /imports concrete presentation|imports session/),
    );
});
test('static runtime cycles fail with their complete path, while type and Worker edges stay independent', () => {
  for (const first of ["import './b.ts'", "export * from './b.ts'", "import('./b.ts')", "import {type T} from './b.ts'", "export {type T} from './b.ts'"])
    project({ 'shared/a.ts': first, 'shared/b.ts': "import './a.ts'" }, (root) =>
      assert.throws(() => checkModuleBoundaries(root), /Runtime dependency cycle: shared\/a.ts -> shared\/b.ts -> shared\/a.ts/),
    );
  for (const first of [
    "import type {T} from './b.ts'",
    "export type {T} from './b.ts'",
    "new URL('./b.ts',import.meta.url)",
  ])
    project({ 'shared/a.ts': first, 'shared/b.ts': "import './a.ts';export type T=number;" }, (root) =>
      assert.doesNotThrow(() => checkModuleBoundaries(root)),
    );
  project(
    { 'shared/a.ts': "import {type T, value} from './b.ts'", 'shared/b.ts': "import './a.ts';export type T=number;export const value=1;" },
    (root) => assert.throws(() => checkModuleBoundaries(root), /Runtime dependency cycle/),
  );
});
test('shared portable globals exclude Worker, storage and codec constructors without rejecting shadowed names', () => {
  for (const name of ['indexedDB', 'VideoFrame', 'Worker', 'self', 'postMessage', 'FileReaderSync'])
    project({ 'shared/a.ts': `export const value = ${name};` }, (root) =>
      assert.throws(() => checkModuleBoundaries(root), /shared code uses host global/),
    );
  project({ 'shared/a.ts': 'export const bytes = new ReadableStream<Uint8Array>();' }, root => checkModuleBoundaries(root));
  project({ 'shared/a.ts': 'const self=1;export const value=self;' }, (root) => assert.doesNotThrow(() => checkModuleBoundaries(root)));
});

test('portable shared checks also reject qualified and statically indexed Worker globals', () => {
  for (const expression of ['globalThis.indexedDB', "globalThis['indexedDB']", 'globalThis.VideoFrame'])
    project({ 'shared/a.ts': `export const value=${expression};` }, (root) =>
      assert.throws(() => checkModuleBoundaries(root), /shared code uses host global/),
    );
});
test('browser and server compilation keep their host globals separate', () => {
  for (const [environment, names] of [
    ['browser', ['process', 'Buffer']],
    ['server', ['window', 'document', 'VideoFrame']],
  ])
    project({ 'probe.ts': `export const values=[${names.join(',')}];` }, (temp) => {
      writeFileSync(
        path.join(temp, 'tsconfig.json'),
        JSON.stringify({
          extends: path.join(root, `tsconfig.${environment}.json`),
          compilerOptions: {
            types: [path.join(root, environment === 'browser' ? 'node_modules/vite/client' : 'node_modules/@types/node')],
          },
          include: ['probe.ts'],
        }),
      );
      const result = spawnSync(
        process.execPath,
        [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', path.join(temp, 'tsconfig.json')],
        { encoding: 'utf8' },
      );
      assert.ok(result.status === 1 || result.status === 2, result.stderr || result.stdout);
      for (const name of names) assert.match(result.stdout, new RegExp(`Cannot find name '${name}'`));
    });
});

test('media backends and analysis consumers cannot depend on the opening route, even for types', () => {
  for (const from of ['src/media/decoding/backend.ts', 'src/media/policy/backend.ts', 'src/analysis/bitstream/backend.ts'])
    for (const syntax of ["import type {T} from 'TARGET'", "export type {T} from 'TARGET'", "import('TARGET')", "require('TARGET')", "new URL('TARGET',import.meta.url)"])
      project({
        [from]: syntax.replace('TARGET', from.includes('/analysis/') ? '../../media/source.ts' : '../source.ts'),
        'src/media/source.ts': 'export type T=number',
      }, root => assert.throws(() => checkModuleBoundaries(root), /media implementation imports opening route/));
  project({ 'src/session/playback.ts': "import type {T} from '../media/source.ts'", 'src/media/source.ts': 'export type T=number' }, root =>
    assert.throws(() => checkModuleBoundaries(root), /media types belong to src\/media\/contract/));
  project({ 'src/main.ts': "import './media/source.ts'", 'src/media/source.ts': 'export {}' }, root =>
    assert.doesNotThrow(() => checkModuleBoundaries(root)));
});
test('browser media contract owns declarations without implementation dependencies or runtime state', () => {
  project({ 'src/media/contract.ts': "import type {T} from '../../shared/media/types.ts';export interface Source { info:T }", 'shared/media/types.ts': 'export type T=number' }, root =>
    assert.doesNotThrow(() => checkModuleBoundaries(root)));
  for (const code of ['export const state=[];', 'export function open(){}', 'export class Source {}'])
    project({ 'src/media/contract.ts': code }, root => assert.throws(() => checkModuleBoundaries(root), /cannot own runtime state or execution/));
  project({ 'src/media/contract.ts': "import './state.ts'", 'src/media/state.ts': 'export {}' }, root =>
    assert.throws(() => checkModuleBoundaries(root), /must use type-only dependencies/));
  project({ 'src/media/contract.ts': "import type {T} from './state.ts'", 'src/media/state.ts': 'export type T=number' }, root =>
    assert.throws(() => checkModuleBoundaries(root), /browser media contract imports implementation/));
});
for (const [declaration, erased] of [
  ["import type {T} from '../../shared/probe.ts'; export interface Frame { value:T }", true],
  ["export type {T} from '../../shared/probe.ts';", true],
  ["import {type T} from '../../shared/probe.ts'; export interface Frame { value:T }", false],
  ["export {type T} from '../../shared/probe.ts';", false],
]) test(`media contract gate matches native Node type erasure: ${declaration}`, () => {
  project({ 'src/media/contract.ts': declaration, 'shared/probe.ts': "export type T=number; throw Error('PROBE_RUNTIME_EXECUTED');" }, root => {
    if (erased) assert.doesNotThrow(() => checkModuleBoundaries(root));
    else assert.throws(() => checkModuleBoundaries(root), /whole-declaration (import|export) type/);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const result = spawnSync(process.execPath, ['--experimental-strip-types', path.join(root, 'src/media/contract.ts')], {
      cwd: root, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, erased ? 0 : 1, result.stderr);
    if (!erased) assert.match(result.stderr, /PROBE_RUNTIME_EXECUTED/);
  });
});
test('media and color base contracts cannot obtain facts through review aliases', () => {
  for (const from of ['shared/media/types.ts', 'shared/color/color-info.ts', 'src/media/state.ts'])
    project({ [from]: `import type {T} from '${from.startsWith('src/') ? '../../shared/review/model.ts' : '../review/model.ts'}'`, 'shared/review/model.ts': 'export type T=number' }, root =>
      assert.throws(() => checkModuleBoundaries(root), /media\/color imports review-owned base contracts/));
  project({ 'shared/color/color-info.ts': "export * from '../review/proxy.ts'", 'shared/review/proxy.ts': 'export {}' }, root =>
    assert.throws(() => checkModuleBoundaries(root), /media\/color imports review-owned base contracts/));
  project({ 'shared/review/model.ts': "import type {T} from '../media/types.ts'", 'shared/media/types.ts': 'export type T=number' }, root =>
    assert.doesNotThrow(() => checkModuleBoundaries(root)));
});
test('whole-file fallback budget is internal media policy', () => {
  const target = 'src/media/policy/fallback-budget.ts', code = 'export const limit=512';
  project({ 'src/ui/panel.ts': "import '../media/policy/fallback-budget.ts'", [target]: code }, root =>
    assert.throws(() => checkModuleBoundaries(root), /fallback input budget belongs to media policy/));
  project({ 'src/media/decoding/backend.ts': "import '../policy/fallback-budget.ts'", [target]: code }, root =>
    assert.doesNotThrow(() => checkModuleBoundaries(root)));
});
