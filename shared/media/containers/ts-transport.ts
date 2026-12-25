import { MediaOpenError } from '../io/media-errors.ts';
import type { TsPacketReader } from './ts-packet-source.ts';

function fail(message: string): never { throw new MediaOpenError('container', `JS TS: ${message}`); }
const blockSize = 188 * 1024;
type Read = TsPacketReader['read'];
export type PesClock = { pts: number | null; dts: number | null };

/** Reuse a startup probe even when the next block overlaps only part of it. */
export function withTsHead(read: Read, head: Uint8Array): Read {
  return async (at, n) => {
    if (at >= head.length) return read(at, n);
    if (at + n <= head.length) return head.subarray(at, at + n);
    const remaining = at + n - head.length, tail = await read(head.length, remaining);
    if (tail.length !== remaining) fail('short transport read');
    const bytes = new Uint8Array(n);
    bytes.set(head.subarray(at));
    bytes.set(tail, head.length - at);
    return bytes;
  };
}

function ticks(b: Uint8Array, at: number, prefix: number) {
  if (at + 5 > b.length || b[at] >> 4 !== prefix || !(b[at] & 1) || !(b[at + 2] & 1) || !(b[at + 4] & 1)) fail('invalid PES clock markers');
  return ((b[at] >> 1) & 7) * 2 ** 30 + b[at + 1] * 2 ** 22 + (b[at + 2] >> 1) * 2 ** 15 + b[at + 3] * 128 + (b[at + 4] >> 1);
}

/** The continuity counter and PES budget span blocks, even after consumers discard earlier clocks. */
export class TsVideoTransport {
  private previousCounter?: number;
  private count = 0;

  payload(block: Uint8Array, at: number, pid: number) {
    if (block[at] !== 0x47) fail('transport sync mismatch');
    if (((block[at + 1] & 31) * 256 + block[at + 2]) !== pid) return;
    if (block[at + 1] & 0x80 || block[at + 3] & 0xc0) fail('errored or scrambled video transport');
    const control = (block[at + 3] >> 4) & 3;
    if (!control) fail('invalid transport adaptation control');
    let payload = at + 4;
    if (control & 2) {
      const length = block[payload];
      if (payload + 1 + length > at + 188) fail('invalid transport adaptation length');
      if (length && block[payload + 1] & 0x80) fail('transport discontinuity is outside static admission');
      payload += length + 1;
    }
    if (!(control & 1) || payload === at + 188) return;
    const counter = block[at + 3] & 15;
    if (this.previousCounter !== undefined && counter !== (this.previousCounter + 1) % 16) fail('video transport continuity gap');
    this.previousCounter = counter;
    return payload;
  }

  clock(b: Uint8Array): PesClock {
    if (b.length < 9) fail('split PES clock header is outside initial admission');
    if (b[0] || b[1] || b[2] !== 1 || b[3] < 0xe0 || b[3] > 0xef || b[6] >> 6 !== 2) fail('invalid video PES header');
    const flags = b[7] >> 6, expected = flags === 3 ? 10 : flags === 2 ? 5 : 0;
    if (flags === 1 || b[8] < expected || 9 + expected > b.length) fail('invalid PES clock header');
    if (++this.count > 250000) throw new MediaOpenError('resource', 'JS TS: PES clock budget exceeded');
    return { pts: flags === 2 || flags === 3 ? ticks(b, 9, flags) : null, dts: flags === 3 ? ticks(b, 14, 1) : null };
  }

  collect(block: Uint8Array, start: number, pid: number, clocks: Map<number, PesClock>, stopAfter?: number) {
    for (let at = 0; at < block.length; at += 188) {
      const payload = this.payload(block, at, pid);
      if (payload === undefined || !(block[at + 1] & 0x40)) continue;
      clocks.set(start + at, this.clock(block.subarray(payload, at + 188)));
      if (clocks.size === stopAfter) return true;
    }
    return false;
  }
}

/** Standalone clock queries for diagnostics. The index builder collects clocks inline. */
export async function readTsPesClocks(reader: TsPacketReader, pid: number, signal: AbortSignal, scanned?: (bytes: number) => void, stopAfter?: number) {
  if (reader.size % 188) fail('truncated or non-188-byte transport');
  const clocks = new Map<number, PesClock>(), video = new TsVideoTransport();
  for (let start = 0; start < reader.size; start += blockSize) {
    signal.throwIfAborted();
    const length = Math.min(blockSize, reader.size - start), block = await reader.read(start, length);
    signal.throwIfAborted();
    if (block.length !== length) fail('short transport read');
    if (video.collect(block, start, pid, clocks, stopAfter)) break;
    scanned?.(start + block.length);
  }
  return clocks;
}

/** Physical EOF can be earlier than the declared length. Only sync loss and a
 * partial last transport packet admit a retained prefix. IO and PSI failures propagate. */
export class TsTransportScan {
  limit: number;
  damage?: 'short' | 'gap';
  constructor(size: number) { this.limit = size; }

  async *blocks(read: Read, pid: number, psi: (bytes: Uint8Array) => void, offset = 0, recover = true) {
    const end = offset + Math.floor((this.limit - offset) / 188) * 188;
    const short = end !== this.limit;
    // A partial last transport can truncate the pending video PES. Hold just
    // that range until the next start confirms its end, without seeking back.
    const pending: Uint8Array[] = [];
    let lastPes = -1;
    for (let at = offset; at < end; at += blockSize) {
      const length = Math.min(blockSize, end - at), bytes = await read(at, length);
      if (bytes.length !== length) fail('short transport read');
      let valid = 0, last = -1;
      for (; valid < length && bytes[valid] === 0x47; valid += 188) {
        if (short && (bytes[valid + 1] & 64) && ((bytes[valid + 1] & 31) * 256 + bytes[valid + 2]) === pid) last = valid;
      }
      const block = bytes.subarray(0, valid);
      psi(block);
      if (valid < length) {
        if (!recover) fail('transport sync mismatch');
        this.damage = 'gap';
        this.limit = at + valid;
        yield* pending;
        if (valid) yield block;
        return;
      }
      if (last >= 0) {
        yield* pending;
        pending.length = 0;
        lastPes = at + last;
        if (last) yield block.subarray(0, last);
      }
      if (lastPes < 0) yield block;
      else {
        if (at + length - lastPes > 32 * 1024 * 1024) throw new MediaOpenError('resource', 'JS TS: pending transport budget exceeded');
        pending.push(block.subarray(Math.max(0, last)));
      }
    }
    if (short) {
      if (lastPes < 188) fail('no complete TS prefix');
      this.limit = lastPes;
      this.damage = 'short';
    }
  }
}
