import type { AnalysisBlock, ReadonlyAnalysisResult } from './contract.ts';

export const modes = [undefined, 'intra', 'inter', 'skip'] as const;
export function readBlock(view: DataView, i: number, stride: 12 | 16): AnalysisBlock {
  const at = i * stride, q = view.getInt16(at + 8, true), depthCode = view.getUint8(at + 11);
  return {
    x: view.getUint16(at, true), y: view.getUint16(at + 2, true), width: view.getUint16(at + 4, true), height: view.getUint16(at + 6, true),
    qp: q === -32768 ? null : q, mode: modes[view.getUint8(at + 10)]!,
    ...(depthCode ? {depth: depthCode - 1} : {}),
    ...(stride === 16 ? {bits: view.getUint32(at + 12, true)} : {}),
  };
}

type Blocks = ReadonlyAnalysisResult['blocks'];
const packed = new WeakMap<Blocks, { view: DataView; stride: 12 | 16 }>();

/** A cursor belongs to a synchronous scan. Its output is scratch storage;
 * copy any fields that need to survive the next read. The buffer stays private. */
export function packedBlockCursor(view: DataView, stride: 12 | 16) {
  const block: AnalysisBlock = { x: 0, y: 0, width: 0, height: 0, qp: null, mode: 'intra' };
  return (index: number) => {
    const at = index * stride, q = view.getInt16(at + 8, true), depth = view.getUint8(at + 11);
    block.x = view.getUint16(at, true);
    block.y = view.getUint16(at + 2, true);
    block.width = view.getUint16(at + 4, true);
    block.height = view.getUint16(at + 6, true);
    block.qp = q === -32768 ? null : q;
    block.mode = modes[view.getUint8(at + 10)]!;
    block.depth = depth ? depth - 1 : undefined;
    if (stride === 16) block.bits = view.getUint32(at + 12, true);
    return block;
  };
}

export function blockCursor(blocks: Blocks): (index: number) => Readonly<AnalysisBlock> {
  const owner = packed.get(blocks);
  return owner ? packedBlockCursor(owner.view, owner.stride) : index => blocks[index];
}

/** Array consumers keep independent immutable records. Hot internal scans use
 * the private backing view only for this exact array, never for lookalikes. */
export function packedBlockView(view: DataView, count: number, stride: 12 | 16) {
  const isIndex = (key: PropertyKey) => typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key);
  const blocks = new Proxy(Object.freeze(new Array<AnalysisBlock>(count)), {
    get(target, key, receiver) {
      if (key === Symbol.iterator) return function*() {
        for (let i = 0; i < count; i++) yield Object.freeze(readBlock(view, i, stride));
      };
      if (isIndex(key)) return Number(key) < count ? Object.freeze(readBlock(view, Number(key), stride)) : undefined;
      return Reflect.get(target, key, receiver);
    },
    has(target, key) { return isIndex(key) && Number(key) < count || Reflect.has(target, key); },
  });
  packed.set(blocks, { view, stride });
  return blocks;
}
