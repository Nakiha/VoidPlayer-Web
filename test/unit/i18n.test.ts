import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocaleController, resolveLocale, parseLanguagePreference } from '../../src/i18n/locale.ts';
import chinese from '../../src/i18n/generated/zh-CN.js';
import english, { diagnosticSources } from '../../src/i18n/generated/en.js';
import { describeMediaMismatch } from '../../shared/media/io/media-identity.ts';
import { mediaDiagnostic, MediaOpenError } from '../../shared/media/io/media-errors.ts';
import { diagnosticMessage } from '../../src/ui/diagnostic-message.ts';
import { setLanguage, t, th, msg, formatBytes, formatRecentDate } from '../../src/i18n.ts';
import { formatTime } from '../../shared/review/model.ts';
import { parseTimeInput } from '../../shared/review/time-input.ts';

test('locale normalization and initialization contract', () => {
 assert.equal(parseLanguagePreference('zh-TW'),'system');
 assert.equal(resolveLocale('system',['fr','zh-TW']),'zh-CN');assert.equal(resolveLocale('system',['en-GB','zh']),'en');assert.equal(resolveLocale('system',['ja']),'en');
 assert.equal(resolveLocale('zh-CN',['en']),'zh-CN');
});
test('latest choice wins, failed loads retry, static messages cache, fallback remains compiled', async () => {
 let finish!: (value: any) => void, fail!: (error: Error) => void, loads=0, calls=0, commits:string[]=[];
 const zh={greeting:()=>{calls++;return '你好';},missing:()=> '回退'};
 const controller=createLocaleController(zh,()=>{loads++;return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});},(locale)=>commits.push(locale));
 assert.equal(controller.message('greeting'),'你好');assert.equal(controller.message('greeting'),'你好');assert.equal(calls,1);
 let events=0;controller.subscribe(()=>events++);
 const older=controller.set('en',[]);await controller.set('zh-CN',[]);finish({greeting:()=> 'Hello'});await older;
 assert.equal(controller.getLocale(),'zh-CN');assert.equal(events,1);assert.equal(loads,1);
 await controller.set('en',[]);assert.equal(controller.message('greeting'),'Hello');assert.equal(controller.message('missing'),'回退');assert.equal(events,2);
 const life=new AbortController();let disposedEvents=0;controller.subscribe(()=>disposedEvents++,life.signal);life.abort();await controller.set('zh-CN',[]);assert.equal(disposedEvents,0);
 const retry=createLocaleController(zh,()=>{loads++;return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});},()=>{});
 const failed=retry.set('en',[]);fail(new Error('network'));await assert.rejects(failed,/network/);assert.equal(retry.getLocale(),'zh-CN');assert.equal(retry.getPreference(),'system');
 const success=retry.set('en',[]);finish({greeting:()=> 'Hello'});await success;assert.equal(loads,3);assert.equal(retry.getLocale(),'en');
});
test('messages use compiled ICU, escape user content, preserve ASCII timecode and stable diagnostics', async () => {
 await setLanguage('en',{persist:false});
 assert.equal(t(msg('player.frames','{count, plural, other {# 帧}}'),{count:1}),'1 frame');
 assert.equal(t(msg('player.frames','{count, plural, other {# 帧}}'),{count:2}),'2 frames');
 for(const [id,source,single,multiple] of [
  ['player.tracks','{p0, plural, other {# 条轨道}}','1 track','2 tracks'],
 ] as const){assert.equal(t(msg(id,source),{p0:1}),single);assert.equal(t(msg(id,source),{p0:2}),multiple);}
 assert.equal(t(msg('sync.pendingCount','{n, plural, other {# 条标注需要处理}}'),{n:1}),'1 mark needs attention');
 assert.match(t(msg('uriState.sourceReadFailed','无法读取片源 {id}（HTTP {status}）。'),{id:'clip.mp4',status:404}),/clip.mp4/);
 assert.match(t(msg('shell.trackActions','轨道 {p0} 操作'),{p0:'A'}),/A/);
 assert.ok(th(msg('shell.trackActions','轨道 {p0} 操作'),{p0:'<用户 & "name">'}).includes('&lt;'));
 const error=new MediaOpenError('decode','原始理由','reference-hdr-unsupported');
 const wrapped=new AggregateError([new Error('secondary'),error],'original');assert.equal(mediaDiagnostic(wrapped)?.code,'reference-hdr-unsupported');
 const label=diagnosticMessage('原始理由',mediaDiagnostic(error));assert.match(label,/Default color/);assert.match(label,/reference-hdr-unsupported \/ decode/);assert.match(label,/原始理由/);
 assert.equal(diagnosticMessage('请先打开视频。'),'Open a video first.');
 assert.equal(diagnosticMessage('该片源已在视图中，不能重复添加。'),'This source is already in the view and cannot be added again.');
 assert.equal(diagnosticMessage('未知底层错误'),'未知底层错误');
 assert.equal(formatTime(62034567),'01:02.034');assert.equal(parseTimeInput('01:02.035','s'),62035000);
 await setLanguage('zh-CN',{persist:false});assert.equal(formatTime(62034567),'01:02.034');
 assert.equal(diagnosticMessage('请先打开视频。'),'请先打开视频');
});
test('core diagnostics translate at display time while raw payloads and file names stay intact', async () => {
  const error = new Error('偏移后没有可播放的时间范围。');
  await setLanguage('en', { persist: false });
  try {
    assert.equal(diagnosticMessage(error.message), 'The offset leaves no playable time range.');
    assert.match(diagnosticMessage('WebGPU 视频呈现不可用，请刷新页面或重启浏览器。'), /WebGPU.*reload/i);
    assert.equal(diagnosticMessage('本地文件 偏移超出可用时间范围。 已移动或删除，请重新选择。'),
      'Local file 偏移超出可用时间范围。 was moved or deleted. Select it again.');
    assert.equal(diagnosticMessage('读取媒体失败：文件读取被截断。'), 'Could not read the media: The file read was truncated.');
    assert.equal(diagnosticMessage('MP4：缺少 moov。'), 'MP4: Missing moov.');
    assert.equal(diagnosticMessage('前言 WebGPU 视频呈现失败。'), '前言 WebGPU 视频呈现失败。');
    assert.equal(diagnosticMessage('读取媒体文件信息失败（503）。'), 'Could not read media file information (503).');
    assert.equal(diagnosticMessage('轨道 A 已有视频，不能覆盖；请使用空轨道。'), 'Track A already has a video. Choose an empty track.');
    assert.equal(diagnosticMessage('索引中没有某样本。'), '索引中没有某样本。');
    assert.equal(diagnosticMessage('本地文件 预览.mp4 已变化（文件名、大小），请重新选择。'),
      'Local file 预览.mp4 has changed (file name, size). Select it again.');
    const mismatch = describeMediaMismatch('片源 1.mp4', [
      { field: 'name', expected: '大小、a.mp4', actual: '文件名 b.mp4' }, { field: 'size', expected: 10, actual: 20 },
    ]);
    assert.equal(diagnosticMessage(mismatch),
      'Source 片源 1.mp4 differs from the workspace record (file name 大小、a.mp4 → 文件名 b.mp4, size 10 → 20). Select the source again and check your annotations.');
    assert.match(diagnosticMessage(describeMediaMismatch('a.mp4', [{ field: 'size', expected: 1, actual: 2 }])), /\(size 1 → 2\)/);
    const values = new Proxy({}, { get: (_, name) => 'value-' + String(name) });
    const ids = Object.keys(english).filter(id => id.startsWith('diagnostic.'));
    assert.ok(ids.length > 0);
    assert.deepEqual(Object.keys(diagnosticSources), ids);
    for (const id of ids as (keyof typeof english)[]) {
      assert.equal(chinese[id], undefined, 'the startup catalog has no duplicate core strings');
      assert.equal(diagnosticMessage(diagnosticSources[id]!(values)), english[id]!(values), id);
    }
  } finally {
    await setLanguage('zh-CN', { persist: false });
  }
  assert.equal(diagnosticMessage(error.message), '偏移后没有可播放的时间范围。');
});
for (const count of [0, 1, 2]) {
 test(`admin count messages handle ${count} in English and Chinese`, async () => {
  const render = () => ({
   scanProgress: t(msg('admin.scanCurrentProgress', '本轮已读取 {directories, plural, other {# 个目录}}、{media, plural, other {# 个媒体}}'), {directories:count,media:7}),
   scanErrors: t(msg('admin.scanErrors', '{count, plural, other {# 处读取错误}}{truncated}'), {count,truncated:' · details truncated'}),
   measurement: t(msg('admin.countLine', '{done} 次完成 · {errors, plural, other {# 次错误}} · {pending} 次处理中'), {done:5,errors:count,pending:3}),
   watchers: t(msg('admin.watchSummary', '{active} / {limit, plural, other {# 个目录}}{calibration}{partial}'), {active:count,limit:count,calibration:' · calibration',partial:' · partial'}),
  });
  await setLanguage('en',{persist:false});
  try {
   const directories = count === 1 ? 'directory' : 'directories';
   const errors = count === 1 ? 'error' : 'errors';
   assert.deepEqual(render(), {
    scanProgress: `Read ${count} ${directories} and 7 media this pass`,
    scanErrors: `${count} read ${errors} · details truncated`,
    measurement: `5 done · ${count} ${errors} · 3 active`,
    watchers: `${count} / ${count} ${directories} · calibration · partial`,
   });
  } finally { await setLanguage('zh-CN',{persist:false}); }
  assert.deepEqual(render(), {
   scanProgress: `本轮已读取 ${count} 个目录、7 个媒体`,
   scanErrors: `${count} 处读取错误 · details truncated`,
   measurement: `5 次完成 · ${count} 次错误 · 3 次处理中`,
   watchers: `${count} / ${count} 个目录 · calibration · partial`,
  });
 });
}
test('admin directory watcher plurals follow the capacity rather than the active count', async () => {
 await setLanguage('en',{persist:false});
 try {
  const render = (active:number, limit:number) => t(msg('admin.watchSummary', '{active} / {limit, plural, other {# 个目录}}{calibration}{partial}'), {active,limit,calibration:'',partial:''});
  assert.equal(render(0,1),'0 / 1 directory');
  assert.equal(render(1,2),'1 / 2 directories');
 } finally { await setLanguage('zh-CN',{persist:false}); }
});
// Compile-time contracts, never executed.
function typedMessages() {
 // @ts-expect-error unknown message ID
 msg('unknown-message','错误');
 // @ts-expect-error missing placeholder
 t(msg('shell.trackActions','轨道 {p0} 操作'));
 // @ts-expect-error extra placeholder
 t(msg('shell.trackActions','轨道 {p0} 操作'),{p0:'A',unexpected:1});
 // @ts-expect-error plural count must be numeric
 t(msg('player.frames','{count, plural, other {# 帧}}'),{count:'two'});
 // @ts-expect-error scan progress directory count must be numeric
 t(msg('admin.scanCurrentProgress','本轮已读取 {directories, plural, other {# 个目录}}、{media, plural, other {# 个媒体}}'),{directories:'one',media:7});
 // @ts-expect-error read error count must be numeric
 t(msg('admin.scanErrors','{count, plural, other {# 处读取错误}}{truncated}'),{count:'one',truncated:''});
 // @ts-expect-error measurement error count must be numeric
 t(msg('admin.countLine','{done} 次完成 · {errors, plural, other {# 次错误}} · {pending} 次处理中'),{done:5,errors:'one',pending:3});
 // @ts-expect-error watcher capacity must be numeric
 t(msg('admin.watchSummary','{active} / {limit, plural, other {# 个目录}}{calibration}{partial}'),{active:0,limit:'one',calibration:'',partial:''});
 // @ts-expect-error stale source descriptor
 msg('shell.trackActions','different source');
}
void typedMessages;

test('file, disk and cache sizes use binary units even for small files', async () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    await setLanguage(locale);
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(21), '21 B');
    assert.equal(formatBytes(1536), '1.5 KiB');
    assert.equal(formatBytes(1024 ** 2), '1 MiB');
    assert.equal(formatBytes(2.5 * 1024 ** 4), '2.5 TiB');
  }
});

test('recent dates omit only the current year and preserve hours minutes and seconds', async () => {
 await setLanguage('zh-CN');
 const now = new Date(2026,10,7,12).getTime();
 assert.equal(formatRecentDate(new Date(2026,10,7,9).getTime(),now),'11/7 09:00:00');
 assert.equal(formatRecentDate(new Date(2025,10,7,9).getTime(),now),'2025/11/7 09:00:00');
 assert.equal(formatRecentDate(new Date(2026,10,7,9).getTime(),now,'minutes'),'11/7 09:00');
 assert.equal(formatRecentDate(new Date(2026,10,7,9).getTime(),now,'short'),'09:00');
 assert.equal(formatRecentDate(new Date(2026,10,6,9).getTime(),now,'short'),'11/6');
 assert.equal(formatRecentDate(new Date(2025,10,7,9).getTime(),now,'short'),'2025/11/7');
 assert.equal(formatRecentDate(new Date(2026,10,7,9).getTime(),new Date(2027,0,1,12).getTime()),'2026/11/7 09:00:00');
});
