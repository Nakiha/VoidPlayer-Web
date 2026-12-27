import type { DiagramPicture, ReferenceLayer } from './diagrams.ts';

export const displayOrder = (a: DiagramPicture, b: DiagramPicture) => a.sourcePtsUs - b.sourcePtsUs || a.picture.au - b.picture.au;

/** Upper bound, using all pictures at an equal time as left neighbours. */
function after(anchors: DiagramPicture[], pts: number, au = Infinity) {
  let lo = 0, hi = anchors.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1, ref = anchors[mid];
    if (ref.sourcePtsUs < pts || (ref.sourcePtsUs === pts && ref.picture.au <= au)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** An append can establish the first temporal sublayer, complete an interval,
 * or fill a missing GPB reference. Return the earliest affected PTS so that
 * callers can repair those layers in decode order before scoring in PTS order. */
export class ReferenceIndex {
  private ready = new Map<number, DiagramPicture>();
  private waiting = new Map<number, Set<DiagramPicture>>();
  private temporalIds = new Map<number, number>();
  private layered = new Set<number>();
  private anchors = new Map<number, DiagramPicture[]>();
  private anchorAus = new Set<number>();

  constructor(ordered: readonly DiagramPicture[] = []) {
    // Bulk admission knows every available parent. Build anchors in display
    // order regardless of the original transport order.
    for (const p of ordered) if (p.references?.state === 'ready') this.ready.set(p.picture.au, p);
    for (const p of ordered) this.add(p);
  }

  add(p: DiagramPicture) {
    if (p.references?.state !== 'ready') return Infinity;
    const { au, configuration } = p.picture;
    this.ready.set(au, p);
    const vcl = p.nalus.filter(n => p.codec === 'hevc' ? n.type <= 31 : p.codec === 'vvc' && n.type <= 11);
    let dirty = p.sourcePtsUs;
    if (vcl.length && vcl.every(n => n.temporalId === vcl[0].temporalId)) {
      const id = vcl[0].temporalId;
      this.temporalIds.set(au, id);
      if (id > 0 && !this.layered.has(configuration)) {
        this.layered.add(configuration);
        dirty = -Infinity;
      }
    }
    if (p.references.frameType === 'B') {
      for (const edge of p.references.edges) {
        if (this.ready.has(edge.au)) continue;
        const dependents = this.waiting.get(edge.au) ?? new Set();
        dependents.add(p);
        this.waiting.set(edge.au, dependents);
      }
    }
    dirty = Math.min(dirty, this.addAnchor(p));
    for (const dependent of this.waiting.get(au) ?? []) {
      // A provisional parent can affect B pictures on either side of it
      // inside this interval, including earlier display times.
      const group = this.anchors.get(dependent.picture.configuration) ?? [];
      const previous = group[after(group, dependent.sourcePtsUs) - 1];
      dirty = Math.min(dirty, previous?.sourcePtsUs ?? -Infinity, this.addAnchor(dependent));
    }
    this.waiting.delete(au);
    return dirty;
  }

  private addAnchor(p: DiagramPicture) {
    const { au, configuration } = p.picture, { frameType, edges } = p.references!;
    if (this.anchorAus.has(au)) return Infinity;
    if (frameType === 'B') {
      if (!edges.some(e => e.list === 0) || !edges.some(e => e.list === 1)) return Infinity;
      if (!edges.every(edge => {
        const ref = this.ready.get(edge.au);
        return ref?.picture.configuration === configuration && ref.sourcePtsUs < p.sourcePtsUs;
      })) return Infinity;
    }
    const group = this.anchors.get(configuration) ?? [];
    const i = after(group, p.sourcePtsUs, au);
    group.splice(i, 0, p);
    this.anchors.set(configuration, group);
    this.anchorAus.add(au);
    return group[i - 1]?.sourcePtsUs ?? -Infinity;
  }

  layer(p: DiagramPicture, parents: ReadonlyMap<number, ReferenceLayer>): ReferenceLayer | undefined {
    if (p.references?.state !== 'ready') return;
    const { au, configuration } = p.picture, temporalId = this.temporalIds.get(au);
    if (temporalId !== undefined && this.layered.has(configuration)) return { level: temporalId, source: 'temporal-id' };
    if (this.anchorAus.has(au)) return { level: 0, source: 'inferred' };
    const group = this.anchors.get(configuration) ?? [], i = after(group, p.sourcePtsUs);
    const left = group[i - 1], right = group[i], complete = !!left && !!right && left.sourcePtsUs < p.sourcePtsUs;
    let level = 1, provisional = !complete;
    for (const edge of p.references.edges) {
      const ref = this.ready.get(edge.au), parent = parents.get(edge.au);
      if (!ref) { provisional = true; continue; }
      if (complete && !this.anchorAus.has(edge.au) && ref.picture.configuration === configuration
        && ref.sourcePtsUs >= left.sourcePtsUs && ref.sourcePtsUs < right.sourcePtsUs) {
        if (parent) { level = Math.max(level, parent.level + 1); provisional ||= !!parent.provisional; }
        else provisional = true;
      }
    }
    return { level, source: 'inferred', ...(provisional ? { provisional: true } : {}) };
  }
}

/** This is a display hierarchy, not proof of block-level prediction or SVC.
 * Use signaled VCL temporal IDs when the configuration actually has sublayers.
 * Encoders may mark every picture T0 despite hierarchical B references; that
 * single temporal sublayer does not describe the reference display hierarchy.
 * Otherwise keep each interval between consecutive anchors independent of
 * older active-list candidates. Past-only B pictures can serve as anchors.
 * Work from retained source records, not the viewport, so zoom cannot change levels. */
export function referenceLayers(pictures: readonly DiagramPicture[]): Map<number, ReferenceLayer> {
  const ordered = pictures.filter(p => p.references?.state === 'ready').sort(displayOrder);
  const index = new ReferenceIndex(ordered), result = new Map<number, ReferenceLayer>();
  ordered.sort((a, b) => a.picture.au - b.picture.au);
  for (const p of ordered) result.set(p.picture.au, index.layer(p, result)!);
  return result;
}
