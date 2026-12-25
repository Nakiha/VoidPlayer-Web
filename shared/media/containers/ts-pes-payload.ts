import { MediaOpenError } from '../io/media-errors.ts';
import { TsTransportScan, TsVideoTransport, type PesClock } from './ts-transport.ts';
import type { TsPacketReader } from './ts-packet-source.ts';

function error(message: string): never { throw new MediaOpenError('container', `JS TS PES: ${message}`); }

/** The one-picture-per-PES adapters assemble only the current video payload.
 * Copy video bytes as we go so sparse video cannot pin intervening transport blocks. */
export async function* tsPesUnits(scan: TsTransportScan, read: TsPacketReader['read'], pid: number,
  checkPsi: (bytes: Uint8Array) => void, offset = 0, recover = true) {
  const video = new TsVideoTransport();
  let start = -1, clock!: PesClock, declared: number | undefined, length = 0, base = offset;
  let buffer = new Uint8Array(65536);
  const unit = (end: number) => {
    if (declared !== undefined && length !== declared) error('truncated PES payload');
    return { start, end, clock, bytes: buffer.slice(0, length) };
  };
  for await (const block of scan.blocks(read, pid, checkPsi, offset, recover)) {
    for (let at = 0; at < block.length; at += 188) {
      let p = video.payload(block, at, pid);
      if (p === undefined) continue;
      if (block[at + 1] & 64) {
        if (start >= 0) yield unit(base + at);
        start = base + at;
        clock = video.clock(block.subarray(p, at + 188));
        const header = 9 + block[p + 8], size = block[p + 4] * 256 + block[p + 5];
        if (p + header > at + 188) error('split PES header');
        declared = size ? size + 6 - header : undefined;
        if (declared !== undefined && declared < 0) error('invalid PES length');
        p += header;
        length = 0;
      }
      if (start < 0) continue;
      const next = length + at + 188 - p;
      if (next > 8 * 1024 * 1024) throw new MediaOpenError('resource', 'MPEG-2 PES payload budget');
      if (next > buffer.length) {
        const larger = new Uint8Array(buffer.length * 2);
        larger.set(buffer);
        buffer = larger;
      }
      buffer.set(block.subarray(p, at + 188), length);
      length = next;
    }
    base += block.length;
  }
  if (start >= 0) yield unit(scan.limit);
}

export async function readTsPesUnit(read: TsPacketReader['read'], start: number, end: number, pid: number, checkPsi: (bytes: Uint8Array) => void) {
  if ((end - start) % 188) error('unaligned PES range');
  for await (const unit of tsPesUnits(new TsTransportScan(end), read, pid, checkPsi, start, false)) {
    if (unit.start !== start || unit.end !== end) error('invalid PES range');
    return unit;
  }
  return error('missing PES payload');
}
