import { admitJson } from '../../../shared/analysis/bitstream/json-budget.ts';
import { encodeProduct, decodeProduct, metadataBudgetBytes, productKey, isProduct, validateProduct, PRODUCT_LIMIT } from '../../../shared/analysis/bitstream/products.ts';
import type { AnalysisOutput, AnalysisSummary } from '../../../shared/analysis/bitstream/products.ts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { AnalysisCacheFiles } from './cache-files.ts';
import { appendPage, installPage, readPage, rememberPage } from './cache-page.ts';
import type { PageHead } from './cache-page.ts';
import { BUDGET, validateResult } from '../../../shared/analysis/bitstream/contract.ts';
import type { AnalysisGop, AnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const pageOf = (au: number) => Math.floor(au / PRODUCT_LIMIT.pageItems);

function readEnvelope(bytes: Uint8Array) {
  const envelope = JSON.parse(text(bytes));
  if (typeof envelope?.payload !== 'string' || digest(envelope.payload) !== envelope.checksum) throw Error('Invalid cache checksum');
  return JSON.parse(envelope.payload);
}

function pageKey(member: AnalysisSummary) {
  const picture = { ...member.picture, au: pageOf(member.picture.au) * PRODUCT_LIMIT.pageItems };
  return digest(productKey(picture, member.buildId, member.indexIdentity, 'summary'));
}

function decodePage(id: string, bytes: Uint8Array): AnalysisSummary[] {
  const page = readPage(bytes, 'summary') as { pageSchema: number; page: number; members: AnalysisSummary[] };
  if (page.pageSchema !== 1 || !Number.isSafeInteger(page.page)) throw Error('Unknown summary page version');
  const members = page.members;
  if (!Array.isArray(members) || !members.length || members.length > PRODUCT_LIMIT.pageItems) throw Error('Summary page members');
  const seen = new Set<number>();
  for (const member of members) {
    validateProduct(member);
    if (member.product !== 'summary' || member.confidence !== 'exact' || seen.has(member.picture.au) ||
        pageOf(member.picture.au) !== page.page || pageKey(member) !== id) throw Error('Invalid summary member');
    seen.add(member.picture.au);
  }
  return members;
}

function encodeMember(member: AnalysisSummary) {
  const json = JSON.stringify(member);
  return {
    au: member.picture.au, identity: JSON.stringify([member.picture, member.indexIdentity, member.buildId, member.recipe]),
    budget: Math.max(metadataBudgetBytes(member) + 1, Buffer.byteLength(json) + 1), json,
  };
}
type SummaryHead = { head: PageHead; aus: Set<number>; budget: number; nodes: number };
type StreamHead = { head: PageHead; payload: string };
const STREAM_PAGE_LIMIT = 65536;

const QUALITY_REPORT_MAX_BYTES = 16 * 1024 * 1024;
/** Each picture is one independently committed chunk. No incomplete chunk is visible. */
export interface StreamChunkRef { id: string; cursor: number; gop: AnalysisGop; au?:number; bytes?:number; cached?:boolean; batchEnd?:number; product?:'summary'|'blocks'; encoding?:string; picture?:import("../../../shared/analysis/bitstream/contract.ts").SourcePictureKey }
export class AnalysisStore {
  readonly directory: string;
  readonly quota: number;
  private writes: Promise<unknown> = Promise.resolve();
  private files: AnalysisCacheFiles;
  private pages = new Map<string, SummaryHead>();
  private streams = new Map<string, StreamHead>();
  private write<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writes.then(action); this.writes = result.catch(() => {}); return result;
  }
  async flush() { await this.writes; }
  constructor(directory: string, quota = 128 * 1024 * 1024, protectedFiles = () => new Set<string>(), evicted?: (file: string) => void) {
    this.directory = directory;
    this.quota = quota;
    this.files = new AnalysisCacheFiles(directory, quota, protectedFiles, file => {
      this.pages.delete(file);
      this.streams.delete(file);
      evicted?.(file);
    });
  }
  private filename(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid analysis chunk');
    return path.join(this.directory, id + '.json');
  }
  async get(id: string): Promise<AnalysisResult | null> {
    const file = this.filename(id);
    try {
      const bytes = await this.files.read(file, BUDGET.resultBytes);
      if (!bytes) return null;
      const result = readEnvelope(bytes);
      validateResult(result);
      if (result.confidence !== 'exact') return null;
      await this.files.touch(file);
      return result;
    } catch { return null; }
  }
  productFile(id: string) { return this.filename(id) + '.product'; }
  qualityReportFile(id: string) { return this.filename(id) + '.quality'; }
  async getQualityReport<T>(id: string): Promise<T | null> {
    const file = this.qualityReportFile(id);
    try {
      const bytes = await this.files.read(file, QUALITY_REPORT_MAX_BYTES);
      if (!bytes) return null;
      const report = readEnvelope(bytes) as T;
      await this.files.touch(file);
      return report;
    } catch { return null; }
  }
  putQualityReport(id: string, report: object, protectedFiles = new Set<string>()) {
    return this.write(async () => {
      const payload = JSON.stringify(report), envelope = JSON.stringify({ checksum: digest(payload), payload });
      if (Buffer.byteLength(envelope) > QUALITY_REPORT_MAX_BYTES) throw new AnalysisFailure('resource-limit', 'Quality report cache quota exceeded');
      await this.files.replace(this.qualityReportFile(id), envelope, protectedFiles);
    });
  }
  async getOutput(id: string, au?: number, snapshot?: { id?: string; members?: AnalysisSummary[] }): Promise<AnalysisOutput | null> {
    if (snapshot?.id === id) return snapshot.members?.find(member => member.picture.au === au) ?? null;
    if (snapshot) { snapshot.id = undefined; snapshot.members = undefined; }
    const file = this.productFile(id);
    try {
      const bytes = await this.files.read(file, PRODUCT_LIMIT.frame, true);
      if (bytes === undefined) return this.get(id);
      if (!bytes) return null;
      if (bytes[0] === 123) {
        const members = decodePage(id, bytes);
        if (snapshot) { snapshot.id = id; snapshot.members = members; }
        await this.files.touch(file);
        return members.find(member => member.picture.au === au) ?? null;
      }
      const value = await decodeProduct(bytes);
      await this.files.touch(file);
      return value;
    } catch { return null; }
  }
  putOutput(id: string, value: AnalysisOutput, protectedFiles = new Set<string>()) {
    if (!isProduct(value)) return this.put(id, value, protectedFiles);
    validateProduct(value);
    return this.write(async () => {
      if (value.confidence !== 'exact') return;
      const target = this.productFile(id);
      if (value.product !== 'summary') {
        await this.files.replace(target, await encodeProduct(value), protectedFiles);
        return;
      }
      if (pageKey(value) !== id) throw Error('Summary page key mismatch');
      const member = encodeMember(value), cached = this.pages.get(target);
      if (cached && !cached.aus.has(member.au) && (cached.budget + member.budget) * 2 + 256 <= PRODUCT_LIMIT.page) {
        // An evicted or externally replaced page has a different admission budget.
        let nodes = 0;
        const head = await appendPage(this.files, target, cached.head, member.json, PRODUCT_LIMIT.page, protectedFiles,
          () => { nodes = admitJson(member.json, 'page', cached.nodes); });
        if (head) {
          cached.aus.add(member.au);
          rememberPage(this.pages, target, { head, aus: cached.aus, budget: cached.budget + member.budget, nodes });
          return;
        }
      }
      // Replacements, evictions and externally changed pages start a new
      // compact snapshot. IO errors cannot be mistaken for an absent page.
      const previous = await this.files.read(target, PRODUCT_LIMIT.page);
      let members: ReturnType<typeof encodeMember>[] = [];
      if (previous) {
        try { members = decodePage(id, previous).map(encodeMember); }
        catch { members = []; }
      }
      const old = members.findIndex(v => v.au === member.au);
      if (old >= 0) {
        if (members[old].identity !== member.identity) throw Error('Summary member replacement identity mismatch');
        members[old] = member;
      } else members.push(member);
      const budget = members.reduce((sum, item) => sum + item.budget, 2);
      if (members.length > PRODUCT_LIMIT.pageItems || budget * 2 + 256 > PRODUCT_LIMIT.page)
        throw new AnalysisFailure('resource-limit', 'Summary page allocation budget exceeded');
      const payload = '{"pageSchema":1,"page":' + pageOf(member.au) + ',"members":[' + members.map(v => v.json).join(',') + ']}';
      const nodes = admitJson(payload, 'page');
      const head = await installPage(this.files, target, payload, PRODUCT_LIMIT.page, protectedFiles);
      rememberPage(this.pages, target, head && { head, aus: new Set(members.map(v => v.au)), budget, nodes });
    });
  }
  async manifest(id: string): Promise<string[] | null> {
    const file = this.filename(id) + '.manifest';
    try {
      const bytes = await this.files.read(file, 4096);
      if (!bytes) return null;
      const value = JSON.parse(text(bytes));
      if (!Array.isArray(value.chunks) || !value.chunks.length || value.chunks.length > 32 ||
          value.chunks.some((id: unknown) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) ||
          digest(JSON.stringify(value.chunks)) !== value.checksum) return null;
      for (const chunk of value.chunks) if (!(await this.get(chunk))) return null;
      await this.files.touch(file);
      return value.chunks;
    } catch { return null; }
  }
  putManifest(id: string, chunks: string[]) {
    return this.write(async () => {
      if (!chunks.length || chunks.length > 32) throw Error('Analysis manifest budget exceeded');
      const payload = JSON.stringify({ chunks, checksum: digest(JSON.stringify(chunks)) });
      if (Buffer.byteLength(payload) > 4096) throw Error('Analysis manifest budget exceeded');
      for (const chunk of chunks) if (!(await this.get(chunk))) throw Error('Analysis range cache coverage evicted');
      await this.files.replace(this.filename(id) + '.manifest', payload, new Set(chunks.map(chunk => this.filename(chunk))));
    });
  }
  streamPageFile(id: string, page: number) {
    if (!Number.isSafeInteger(page) || page < 0 || page > 7812) throw new Error('Invalid stream page');
    return this.filename(digest(`${id}:stream:${page}`)) + '.page';
  }
  async streamPage(id: string, page: number): Promise<StreamChunkRef[]> {
    const file = this.streamPageFile(id, page);
    const bytes = await this.files.read(file, STREAM_PAGE_LIMIT);
    if (!bytes) throw new AnalysisFailure('resource-limit', 'Analysis stream page evicted');
    const refs = readPage(bytes, 'stream') as StreamChunkRef[];
    if (!Array.isArray(refs) || !refs.length || refs.length > 32 || refs.some((ref, i) =>
        !ref || !/^[a-f0-9]{64}$/.test(ref.id) || ref.cursor !== page * 32 + i + 1 || !ref.gop))
      throw new Error('Invalid stream page');
    await this.files.touch(file);
    return refs;
  }
  putStreamPage(id: string, page: number, refs: StreamChunkRef[], protectedFiles: Set<string>) {
    return this.write(async () => {
      if (!refs.length || refs.length > 32) throw Error('Invalid stream page size');
      const file = this.streamPageFile(id, page), cached = this.streams.get(file);
      const payload = JSON.stringify(refs), last = JSON.stringify(refs.at(-1));
      let head: PageHead | undefined;
      if (cached && payload === cached.payload.slice(0, -1) + ',' + last + ']') {
        head = await appendPage(this.files, file, cached.head, last, STREAM_PAGE_LIMIT, protectedFiles);
      }
      head ??= await installPage(this.files, file, payload, STREAM_PAGE_LIMIT, protectedFiles);
      rememberPage(this.streams, file, head && { head, payload });
    });
  }
  chunkFile(id: string) { return this.filename(id); }
  put(id: string, result: AnalysisResult, protectedFiles = new Set<string>()) {
    return this.write(async () => {
      validateResult(result);
      if (result.confidence !== 'exact') return;
      const payload = JSON.stringify(result), envelope = JSON.stringify({ checksum: digest(payload), payload });
      if (Buffer.byteLength(envelope) > BUDGET.resultBytes) throw new AnalysisFailure('resource-limit', 'Analysis cache quota exceeded');
      await this.files.replace(this.filename(id), envelope, protectedFiles);
      return Buffer.byteLength(payload);
    });
  }
}
