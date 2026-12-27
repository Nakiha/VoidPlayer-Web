import { createHash } from 'node:crypto';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';
import { parseBudgetedJson } from '../../../shared/analysis/bitstream/json-budget.ts';
import { PRODUCT_LIMIT } from '../../../shared/analysis/bitstream/products.ts';
import type { AnalysisCacheFiles, PageRevision } from './cache-files.ts';

export type PageHead = { revision: PageRevision; checksum: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** A compact legacy envelope, followed by at most 31 checksum-linked records.
 * LF commits an append. An interrupted final record must never hide a complete
 * predecessor or become visible itself. A complete bad link invalidates the page. */
export function readPage(bytes: Uint8Array, kind: 'summary' | 'stream'): unknown {
  const end = bytes.lastIndexOf(10);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
  const lines = text.split('\n', PRODUCT_LIMIT.pageItems + 1);
  if (lines.length > PRODUCT_LIMIT.pageItems) throw Error('Too many page records');
  const base = parseBudgetedJson(lines[0]) as { payload: string; checksum: string };
  if (typeof base?.payload !== 'string' || digest(base.payload) !== base.checksum) throw Error('Analysis page checksum');
  if (lines.length === 1) return parseBudgetedJson(base.payload, 'page');

  // Reconstruct the original JSON array before parsing so all rows share
  // the same depth, item and node budgets as a single compact legacy page.
  const suffix = kind === 'summary' ? ']}' : ']';
  if (!base.payload.endsWith(suffix)) throw Error('Invalid analysis page suffix');
  let previous = base.checksum;
  const parts = [base.payload.slice(0, -suffix.length)];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i], json = line.slice(65);
    if (line[64] !== ' ' || digest(previous + json) !== line.slice(0, 64)) throw Error('Analysis record checksum');
    previous = line.slice(0, 64);
    parts.push(json);
  }
  return parseBudgetedJson(parts.join(',') + suffix, 'page');
}

export async function installPage(files: AnalysisCacheFiles, file: string, payload: string, limit: number, protectedFiles: Set<string>) {
  const checksum = digest(payload);
  const data = Buffer.from(JSON.stringify({ payload, checksum }) + '\n');
  if (data.length > limit) throw new AnalysisFailure('resource-limit', 'Analysis page budget exceeded');
  const revision = await files.replace(file, data, protectedFiles, true);
  return revision && { revision, checksum };
}

export async function appendPage(
  files: AnalysisCacheFiles, file: string, head: PageHead, json: string, limit: number, protectedFiles: Set<string>, admit?: () => void,
) {
  const checksum = digest(head.checksum + json);
  const row = Buffer.from(checksum + ' ' + json + '\n');
  if (head.revision.bytes + row.length > limit) return;
  const revision = await files.append(file, head.revision, row, protectedFiles, admit);
  return revision && { revision, checksum };
}

/** At most one current page per active worker. Eviction is harmless:
 * the next writer simply revalidates the file and installs a compact page. */
export function rememberPage<T extends { head: PageHead }>(pages: Map<string, T>, file: string, page: T | undefined) {
  pages.delete(file);
  if (!page?.head.revision.stamp) return;
  if (pages.size >= 32) pages.delete(pages.keys().next().value!);
  pages.set(file, page);
}
