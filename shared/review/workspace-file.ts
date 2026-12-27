import { isRecord, oneOf } from '../utils/values.ts';
import type { ColorMode, ReferenceDecode } from '../color/decode-policy-types.ts';
import { validateColorOutput } from '../color/color-output.ts';
import type { ColorOutput } from '../color/color-output.ts';
import { drawingsValue } from './annotation.ts';
import { discussionValue } from './mark-discussion.ts';
import { regionValue, slotValue, timeUs, SLOTS } from './model.ts';
import type { FrameInfo, MediaInfo } from '../media/types.ts';
import type { Mark, Slot } from './model.ts';
import { BITRATE_WINDOW_OPTIONS_US } from '../analysis/metadata/statistics.ts';
import { ANALYSIS_DIAGRAMS, type AnalysisDiagram } from '../analysis/metadata/types.ts';
import { Viewport, parsePanBasis } from '../presentation/viewport.ts';
import type { ViewportSnapshot, PanBasis } from '../presentation/viewport.ts';

/** 码流分析面板状态：可视区间（null 为完整范围）+ 显示偏好 + 对比轨道。 */
export type AnalysisViewState = {
  view: { start: number; end: number } | null;
  axis: 'pts' | 'dts';
  windowUs: number;
  layoutMode: 'merged' | 'rows';
  showBitrate: boolean; showSize: boolean;
  loadMetrics?: ('bitrate' | 'qp')[];
  follow: boolean;
  selected: Slot[];
  /** 状态区帧号顺序：缺省（老工作区）为 pts。 */
  numAxis: 'pts' | 'dts';
  diagrams?: AnalysisDiagram[];
  diagram?: 'overview' | 'nalu' | 'nalu-size' | 'nalu-types' | 'references';
};
export type WorkspaceLayout = {
  panels: { inspector: boolean; subtracks: boolean; sources: boolean; analysis?: boolean };
  inspectorTab?: 'info' | 'analysis';
  selected: Slot; dockHeight: number; marksExpanded: boolean;
  filenameWidth?: number; marksWidth?: number;
  localSourcesHeight?: number;
  sources?: { tab: 'available' | 'recent'; query: string; root: string; directory: string; search: string; all: boolean };
  analysisView?: AnalysisViewState;
};
export type ComparisonConditions = { colorMode:ColorMode; referenceDecode:ReferenceDecode } & ({
  version: 1; presentation: 'voidplayer-sdr-v1'; outputColorSpace: 'srgb';
} | { version: 2; presentation:'voidplayer-color-v2'; outputColorSpace:'srgb'|'display-p3'; colorOutput:ColorOutput });
export type WorkspaceEnhancement = {
  slot: Slot;
  scale: 2 | 4;
  sharpened: boolean;
  sharpen: { radius: 1 | 2 | 3; strength: number };
};
export type WorkspaceFile = {
  schema: 'voidplayer-workspace'; version: 1 | 2 | 3; name?: string; generatedAt: string; serverUrl: string;
  comparison?: ComparisonConditions;
  positionUs: number; tracks: { slot: Slot; mediaId: string; offsetUs: number; visible?: boolean }[];
  media: MediaInfo[]; marks: Mark[]; viewport: ViewportSnapshot; panBasis?: PanBasis; layout?: WorkspaceLayout;
  enhancements?: WorkspaceEnhancement[];
  thumbnails?: { id: string; url: string; width: number; height: number }[];
};
const MAX_BYTES = 32 * 1024 * 1024;
function object(value: unknown) {
  if (!isRecord(value)) throw new Error('工作区内容无效。');
  return value;
}
function supportedVersion(value: unknown) { return value === 1 || value === 2 || value === 3; }
function selections<const T extends string>(value: unknown, choices: readonly T[], error: string): T[] | undefined {
  if (value === undefined) return;
  const values = array(value, choices.length), unique = new Set<T>();
  for (const item of values) {
    if (!oneOf(item, choices) || unique.has(item)) throw new Error(error);
    unique.add(item);
  }
  return [...unique];
}
function text(value: unknown, max = 2000): string {
  if (typeof value !== 'string' || value.length > max) throw new Error('工作区文本字段无效。');
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('工作区数值无效。');
  return value;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('工作区列表无效或过大。');
  return value;
}
function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('工作区开关无效。');
  return value;
}
export function parseWorkspaceEnhancements(value: unknown): WorkspaceEnhancement[] {
  const entries = array(value, SLOTS.length).map((entry): WorkspaceEnhancement => {
    const { slot, scale, sharpened, sharpen } = object(entry);
    const { radius, strength } = object(sharpen);
    if ((scale !== 2 && scale !== 4) || (radius !== 1 && radius !== 2 && radius !== 3) ||
        typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 2)
      throw new Error('工作区画面增强参数无效。');
    return { slot: slotValue(slot), scale, sharpened: boolean(sharpened), sharpen: { radius, strength } };
  });
  if (new Set(entries.map(entry => entry.slot)).size !== entries.length) throw new Error('工作区画面增强轨道重复。');
  return entries;
}
export function workspaceUrl(value: unknown, base?: string) {
  const url = new URL(text(value, 8192), base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('工作区片源必须使用 HTTP(S) 服务地址。');
  return url.href;
}
function frame(value: unknown): FrameInfo {
  const f = object(value);
  return { ptsUs: timeUs(f.ptsUs), sourcePtsUs: integer(f.sourcePtsUs), durationUs: timeUs(f.durationUs) };
}
/** Validate before any source is opened or the active session is changed. */
export function parseWorkspace(value: unknown, baseUrl?: string): WorkspaceFile {
  let d = object(value);
  // Read the previous review export too; it did not contain a view or position.
  if (d.schema === 'voidplayer-web-review' && supportedVersion(d.version)) d = { ...d, schema: 'voidplayer-workspace', tracks: d.alignment, serverUrl: baseUrl, positionUs: 0, viewport: new Viewport().snapshot() };
  if (d.schema !== 'voidplayer-workspace' || !supportedVersion(d.version)) throw new Error('不支持的工作区文件或版本。');
  const serverUrl = workspaceUrl(d.serverUrl, baseUrl);
  const media: MediaInfo[] = array(d.media, 1000).map(value => {
    const m = object(value);
    if (!oneOf(m.decoder, ['webcodecs', 'ffmpeg-wasm'])) throw new Error('工作区媒体信息无效。');
    const result: MediaInfo = { id: text(m.id, 200), name: text(m.name), size: timeUs(m.size), lastModified: timeUs(m.lastModified), codec: text(m.codec), decoder: m.decoder, width: timeUs(m.width), height: timeUs(m.height), durationUs: timeUs(m.durationUs), firstPtsUs: integer(m.firstPtsUs) };
    if (m.source) { const source = object(m.source); if (source.kind !== 'library') throw new Error('工作区片源类型无效。'); result.source = { kind: 'library', id: text(source.id, 200), url: workspaceUrl(source.url, serverUrl) }; }
    return result;
  });
  const ids = new Set(media.map(m => m.id));
  if (ids.size !== media.length || ids.has('')) throw new Error('工作区媒体 ID 重复或为空。');
  const tracks = array(d.tracks, SLOTS.length).map(value => { const t = object(value); return { slot: slotValue(t.slot), mediaId: text(t.mediaId, 200), offsetUs: integer(t.offsetUs), ...(t.visible === undefined ? {} : { visible: boolean(t.visible) }) }; });
  if (new Set(tracks.map(t => t.slot)).size !== tracks.length || new Set(tracks.map(t => t.mediaId)).size !== tracks.length) throw new Error('工作区轨道重复。');
  for (const t of tracks) { const m = media.find(m => m.id === t.mediaId); if (!m || m.durationUs + t.offsetUs <= 0 || !Number.isSafeInteger(m.durationUs + t.offsetUs)) throw new Error('工作区轨道引用或时间范围无效。'); }
  const enhancements = d.enhancements === undefined ? undefined : parseWorkspaceEnhancements(d.enhancements);
  if (enhancements?.some(entry => !tracks.some(track => track.slot === entry.slot))) throw new Error('工作区画面增强轨道引用无效。');
  const marks: Mark[] = array(d.marks, 10000).map(value => {
    const m = object(value), mediaId = text(m.mediaId, 200), severity = integer(m.severity);
    if (!ids.has(mediaId) || severity < 1 || severity > 5 || !oneOf(m.origin, ['human', 'agent'])) throw new Error('工作区标注引用或属性无效。');
    const drawings = drawingsValue(m.drawings);
    const mark: Mark = { id: text(m.id, 200), text: text(m.text), severity, origin: m.origin, createdAt: text(m.createdAt, 100), slot: slotValue(m.slot), mediaId, frame: frame(m.frame), region: regionValue(m.region), ...(drawings.length ? { drawings } : {}), comparison: array(m.comparison, SLOTS.length).map(value => {
      const c = object(value); if (typeof c.mediaId !== 'string' || !ids.has(c.mediaId)) throw new Error('标注对比片源不存在。');
      return { slot: slotValue(c.slot), mediaId: text(c.mediaId, 200), frame: frame(c.frame), ...(c.offsetUs === undefined ? {} : { offsetUs: integer(c.offsetUs) }) };
    }) };
    Object.assign(mark, discussionValue(m));
    if (m.offsetUs !== undefined) mark.offsetUs = integer(m.offsetUs);
    if (m.sessionPtsUs !== undefined) mark.sessionPtsUs = timeUs(m.sessionPtsUs);
    if (m.author) { const a = object(m.author); mark.author = { id: text(a.id, 200), name: text(a.name, 200) }; }
    return mark;
  });
  const markIds = new Set(marks.map(m => m.id));
  if (markIds.size !== marks.length || markIds.has('')) throw new Error('工作区标注 ID 重复或为空。');
  const viewport = new Viewport(), patch = object(d.viewport);
  for (const key of ['zoom', 'splitPos', 'offsetX', 'offsetY']) {
    if (patch[key] !== undefined && !Number.isFinite(patch[key])) throw new Error('工作区数值无效。');
  }
  viewport.apply(patch);
  const panBasis = parsePanBasis(d.panBasis);
  let layout: WorkspaceLayout | undefined;
  if (d.layout) {
    const l = object(d.layout), p = object(l.panels);
    layout = { panels: { inspector: boolean(p.inspector), subtracks: boolean(p.subtracks), sources: boolean(p.sources), ...(p.analysis === undefined ? {} : { analysis: boolean(p.analysis) }) }, selected: slotValue(l.selected), dockHeight: timeUs(l.dockHeight), marksExpanded: boolean(l.marksExpanded) };
    if (l.inspectorTab !== undefined) {
      if (!oneOf(l.inspectorTab, ['info', 'analysis'])) throw new Error('Invalid inspector tab');
      layout.inspectorTab = l.inspectorTab;
    }
    for (const key of ['filenameWidth', 'marksWidth', 'localSourcesHeight'] as const) if (l[key] !== undefined) layout[key] = timeUs(l[key]);
    if (l.sources !== undefined) {
      const s = object(l.sources);
      if (s.tab !== 'available' && s.tab !== 'recent') throw new Error('工作区媒体库标签无效。');
      layout.sources = { tab: s.tab, query: text(s.query, 1000), root: text(s.root, 200), directory: text(s.directory, 4096), search: text(s.search, 1000), all: boolean(s.all) };
    }
    if (l.analysisView !== undefined) {
      const a = object(l.analysisView);
      let view: { start: number; end: number } | null = null;
      if (a.view !== null && a.view !== undefined) {
        const v = object(a.view);
        const start = integer(v.start), end = integer(v.end);
        if (!(end > start)) throw new Error('分析视图范围无效。');
        view = { start, end };
      }
      if (a.axis !== 'pts' && a.axis !== 'dts') throw new Error('分析时间基准无效。');
      if (typeof a.windowUs !== 'number' || !BITRATE_WINDOW_OPTIONS_US.includes(a.windowUs)) throw new Error('分析码率窗口无效。');
      if (a.layoutMode !== 'merged' && a.layoutMode !== 'rows') throw new Error('分析布局无效。');
      if (a.numAxis !== undefined && !oneOf(a.numAxis, ['pts', 'dts'])) throw new Error('分析时间基准无效。');
      if (a.diagram !== undefined && !oneOf(a.diagram, ['overview', 'nalu', 'nalu-size', 'nalu-types', 'references']))
        throw new Error('Invalid analysis diagram');
      const diagrams = selections(a.diagrams, ANALYSIS_DIAGRAMS, 'Invalid analysis diagrams');
      const loadMetrics = selections(a.loadMetrics, ['bitrate', 'qp'], 'Invalid load metrics');
      const selected = array(a.selected, SLOTS.length).map(slotValue);
      if (new Set(selected).size !== selected.length) throw new Error('工作区轨道重复。');
      layout.analysisView = {
        ...(loadMetrics === undefined ? {} : { loadMetrics }),
        view, axis: a.axis, windowUs: a.windowUs, layoutMode: a.layoutMode,
        showBitrate: boolean(a.showBitrate), showSize: boolean(a.showSize),
        follow: boolean(a.follow), selected,
        numAxis: a.numAxis === 'dts' ? 'dts' : 'pts',
        ...(diagrams === undefined ? {} : { diagrams }),
        ...(a.diagram === undefined ? {} : { diagram: a.diagram }),
      };
    }
  }
  let comparison: ComparisonConditions | undefined;
  if (d.comparison !== undefined) {
    const c = object(d.comparison), decode = object(c.referenceDecode);
    const { depth, decoder } = decode;
    if (!oneOf(c.colorMode, ['reference', 'browser']) || !oneOf(decoder, ['hardware', 'software'])
      || (depth !== 1 && depth !== 2 && depth !== 4 && depth !== 8))
      throw new Error('工作区比较条件不受支持，请使用匹配的播放器版本。');
    const referenceDecode: ReferenceDecode = { decoder, depth };
    const common = { colorMode: c.colorMode, referenceDecode };
    if(c.version===1&&c.presentation==='voidplayer-sdr-v1'&&c.outputColorSpace==='srgb')comparison={...common,version:1,presentation:c.presentation,outputColorSpace:c.outputColorSpace};
    else if(c.version===2&&c.presentation==='voidplayer-color-v2'){
      const output = c.colorOutput;
      validateColorOutput(output);
      const outputColorSpace = output.target === 'hdr' ? 'display-p3' : 'srgb';
      if (c.outputColorSpace !== outputColorSpace) throw new Error('工作区显示目标不一致。');
      comparison = { ...common, version: 2, presentation: c.presentation, outputColorSpace, colorOutput: structuredClone(output) };
    }else throw new Error('工作区比较条件不受支持，请使用匹配的播放器版本。');
  }
  const thumbnails = array(d.thumbnails ?? [], 10000).map(value => {
    const t = object(value), url = text(t.url, 2 * 1024 * 1024), id = text(t.id, 200);
    if (!markIds.has(id) || !/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(url)) throw new Error('工作区缩略图无效。');
    return { id, url, width: timeUs(t.width), height: timeUs(t.height) };
  });
  return { schema: 'voidplayer-workspace', version: 1, ...(typeof d.name === 'string' ? { name: text(d.name, 200) } : {}), generatedAt: text(d.generatedAt, 100), serverUrl, positionUs: timeUs(d.positionUs), tracks, media, marks, ...(comparison ? { comparison } : {}), viewport: viewport.snapshot(), ...(panBasis ? { panBasis } : {}), ...(layout ? { layout } : {}), ...(enhancements ? { enhancements } : {}), thumbnails };
}
export class UnrecognizedWorkspaceFile extends Error {}

export async function readWorkspaceFile(file: Blob, baseUrl: string): Promise<WorkspaceFile> {
  if (file.size > MAX_BYTES) throw new Error('工作区文件超过 32 MiB。');
  const signature = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const gzip = signature[0] === 31 && signature[1] === 139;
  const stream = gzip ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
  const reader = stream.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read().catch(error => {
        if (gzip) throw new UnrecognizedWorkspaceFile();
        throw error;
      });
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('工作区解压后超过 32 MiB。');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const json = await new Blob(chunks as Uint8Array<ArrayBuffer>[]).text();
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new UnrecognizedWorkspaceFile(); }
  if (!value || typeof value !== 'object' || !('schema' in value) ||
      (value.schema !== 'voidplayer-workspace' && value.schema !== 'voidplayer-web-review')) throw new UnrecognizedWorkspaceFile();
  return parseWorkspace(value, baseUrl);
}
export async function compressWorkspace(document: WorkspaceFile): Promise<Blob> {
  const blob = new Blob([JSON.stringify(document)]);
  if (blob.size > MAX_BYTES) throw new Error('工作区内容超过 32 MiB，请减少缩略图或标注。');
  return new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

/** A linked workspace carries its marks in the live annotation space. The base
 * projection is an ordinary valid document; the stored seed retains its original
 * format/evidence and must never be replayed over newer shared annotations. */
export function workspaceBaseDocument(value: unknown): WorkspaceFile {
  const document = parseWorkspace(value);
  return parseWorkspace({ ...document, version: 1, marks: [], thumbnails: [] });
}
