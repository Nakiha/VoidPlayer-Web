import { AnnexBPacketSource } from '../shared/media/containers/annex-b-packet-source.ts';
import type { JsPacketFormat } from '../shared/media/containers/matroska-packet-index.ts';
import {TsContainerPacketSource} from '../shared/media/containers/mpeg2-ts-packet-source.ts';
import { openVersionedInput, type MediaInput } from './versioned-input.ts';
import {MatroskaPacketSource} from '../shared/media/containers/matroska-packet-source.ts';
import { TS_STARTUP_BYTES, tsPlaybackBatches, type TsPlaybackBatch } from '../shared/media/indexing/ts-packet-index.ts';
import type { TsPacketReader } from '../shared/media/containers/ts-packet-source.ts';
import { AdminError } from './admin-error.ts';
import type { MediaIndexScanProgress } from '../shared/media/indexing/media-index-types.ts';

/** Disk indexing owns no decoder/core; the client and server use the same parser. */
export async function buildJsTsIndexDocument(input: MediaInput, size: number, version: string, sourceVersion: string,
  onProgress?: (data: MediaIndexScanProgress & { tsBatch?: TsPlaybackBatch }) => void, signal = new AbortController().signal, format:JsPacketFormat='ts') {
  const started = performance.now(), cpu = process.cpuUsage(), handle = await openVersionedInput(input,size,version,false,signal);
  let readCalls = 0, readBytes = 0, closed = false;
  const blocks = new Map<number, Uint8Array>(), blockBytes = 1024 * 1024;
  const reader: TsPacketReader = { size,
    async read(offset, length) {
      if (closed || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
        || length > 32 * 1024 * 1024 || offset + length > size) throw new AdminError(400, 'TS 磁盘读取范围无效。');
      const bytes = new Uint8Array(length);
      for (let at = offset; at < offset + length;) {
        const start = Math.floor(at / blockBytes) * blockBytes;
        let block = blocks.get(start);
        if (!block) {
          block = new Uint8Array(Math.min(blockBytes, size - start));
          for (let filled = 0; filled < block.length;) {
            const read = await handle.read(block, filled, block.length - filled, start + filled);
            readCalls++; readBytes += read.bytesRead;
            if (!read.bytesRead) throw new AdminError(409, 'TS 文件在索引期间截断或读取不完整。');
            filled += read.bytesRead;
          }
        }
        blocks.delete(start); blocks.set(start, block);
        while (blocks.size > 2) blocks.delete(blocks.keys().next().value!);
        const count = Math.min(block.length - (at - start), offset + length - at);
        bytes.set(block.subarray(at - start, at - start + count), at - offset); at += count;
      }
      return bytes;
    },
    close() { closed = true; blocks.clear(); },
  };
  let source: TsContainerPacketSource | MatroskaPacketSource | AnnexBPacketSource | undefined;
  try {
    await handle.verify();
    const Source = format === 'ts' ? TsContainerPacketSource : format === 'matroska' ? MatroskaPacketSource : AnnexBPacketSource;
    source = new Source(reader, sourceVersion, signal);
    onProgress?.({ packets: 0, scannedBytes: 0, totalBytes: size });
    let published = 0, stopped = false;
    const streaming = source instanceof TsContainerPacketSource && size > TS_STARTUP_BYTES ? source : undefined;
    const document = streaming && onProgress
      ? await streaming.open(undefined, onProgress, false, async prefix => {
        const count = prefix.packets.length;
        // Avoid one worker message per frame for all-intra media.
        if (stopped || published > 1 && count - published < 8) return;
        if (!published) await handle.verify();
        for (const tsBatch of tsPlaybackBatches(prefix, published, sourceVersion)) {
          onProgress({ ...streaming.scanProgress, tsBatch });
          published += tsBatch.packets.length;
        }
        stopped = published < count;
      })
      : await source.open(undefined, onProgress);
    await handle.verify();
    onProgress?.({ packets: document.packets.length, scannedBytes: size, totalBytes: size });
    const used = process.cpuUsage(cpu);
    return { document, profile: { scanMode: document.kind, totalBuildWallMs: performance.now() - started,
      cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000, scannedBytes: size, packets: document.packets.length,
      diskReadCalls: readCalls, diskReadBytes: readBytes } };
  } finally { source?.close(); await handle.close(); }
}
