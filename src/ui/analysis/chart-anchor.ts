import type { DiagramPicture } from '../../../shared/analysis/bitstream/diagrams.ts';

type Point = { x: number; y: number; picture?: DiagramPicture };
type Edge = { from: Point; to?: Point; list: 0 | 1 };
interface AnchorPlot {
  left: number; right: number; top: number; bottom: number; text: string;
  reference?: { radius: number; colors: string[]; outline: string };
}

/** A moving playhead or the current picture's incident reference edges.
 * The underlying plot remains unchanged while the presentation clock runs. */
export function chartAnchor(host: HTMLElement) {
  const ns = 'http://www.w3.org/2000/svg';
  const overlay = document.createElementNS(ns, 'svg');
  overlay.classList.add('analysis-chart-anchor');
  overlay.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(ns, 'path'), node = document.createElementNS(ns, 'circle');
  const lines = Array.from({ length: 4 }, () => document.createElementNS(ns, 'path'));
  overlay.append(line, ...lines, node);
  host.append(overlay);
  const positions = new Map<number, Point>(), edges = new Map<number, Edge[]>();
  let plot: AnchorPlot | undefined, previous: number | null = null;
  const link = (au: number, edge: Edge) => {
    const related = edges.get(au) ?? [];
    related.push(edge);
    edges.set(au, related);
  };
  function reset(options?: AnchorPlot, points: Point[] = []) {
    plot = options;
    positions.clear();
    edges.clear();
    previous = null;
    overlay.style.display = 'none';
    if (!options) return;
    const { left, right, bottom, reference } = options;
    overlay.style.left = left + 'px';
    overlay.setAttribute('width', String(right - left));
    overlay.setAttribute('height', String(bottom + 5));
    overlay.setAttribute('viewBox', [left, 0, right - left, bottom + 5].join(' '));
    for (const p of points) if (p.picture) positions.set(p.picture.picture.au, p);
    if (!reference) {
      node.removeAttribute('r');
      for (const path of lines) path.removeAttribute('d');
      line.setAttribute('stroke', options.text);
      return;
    }
    line.removeAttribute('d');
    for (const [au, from] of positions) {
      for (const { au: target, list } of from.picture!.references?.edges ?? []) {
        const edge = { from, to: positions.get(target), list };
        link(au, edge);
        if (edge.to) link(target, edge);
      }
    }
    lines.forEach((path, i) => {
      path.setAttribute('stroke', reference.colors[i % 2]);
      path.setAttribute('stroke-dasharray', i >= 2 ? '2 3' : i ? '7 4' : 'none');
    });
    node.setAttribute('r', String(reference.radius));
    node.setAttribute('stroke', reference.outline);
  }
  function show(au: number | null) {
    if (!plot || previous === au) return;
    previous = au;
    const point = au === null ? undefined : positions.get(au);
    if (!point) { overlay.style.display = 'none'; return; }
    const { top, bottom, left, reference } = plot;
    overlay.style.display = 'block';
    if (!reference) {
      line.setAttribute('d', 'M' + point.x + ' ' + (top - 3) + 'V' + (bottom + 4));
      return;
    }
    const paths = ['', '', '', ''];
    for (const { from, to, list } of edges.get(au!) ?? []) {
      const x = to?.x ?? left - 12, y = to?.y ?? bottom - 8;
      const angle = Math.atan2(y - from.y, x - from.x), clearance = to ? reference.radius + 3 : 8;
      const ax = x - Math.cos(angle) * clearance, ay = y - Math.sin(angle) * clearance;
      paths[list + (to ? 0 : 2)] += `M${from.x} ${from.y}L${x} ${y}M${ax - Math.cos(angle - .5) * 5} ${ay - Math.sin(angle - .5) * 5}`
        + `L${ax} ${ay}L${ax - Math.cos(angle + .5) * 5} ${ay - Math.sin(angle + .5) * 5}`;
    }
    lines.forEach((path, i) => path.setAttribute('d', paths[i]));
    node.setAttribute('cx', String(point.x));
    node.setAttribute('cy', String(point.y));
    const type = point.picture?.references?.frameType;
    node.setAttribute('fill', type === 'I' ? '#f0b429' : type === 'P' ? '#6aaeff' : '#bca0f8');
  }
  return { reset, show };
}
