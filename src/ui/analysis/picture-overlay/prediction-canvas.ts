import type { PresentedFrameToken } from '../../../../shared/analysis/bitstream/contract.ts';
import type { PresentationGeometry } from '../../../presentation/presentation-surface.ts';
import { aligned, blockPaint } from './block-paint.ts';
import { codedToViewport, projectBlocks } from './geometry.ts';
import type { InterFrame } from './inter-prediction.ts';
import {
  gpmSplitSegment,
  interCategoryColor,
  interShortLabel,
  interVisualCategory,
  intraCategory,
  intraCategoryColor,
  intraDirectionVector,
  intraShortLabel,
} from './prediction-model.ts';
import type { IntraFrame, IntraRecord, PredictionPlane } from './prediction-model.ts';

export interface PredictionOverlayOptions {
  plane: PredictionPlane;
  intraDirections: boolean;
  mvL0: boolean;
  mvL1: boolean;
  interTools: boolean;
  intraFrame: IntraFrame | null;
  interFrame: InterFrame | null;
}

export interface OverlayLabel {
  text: string;
  x: number;
  y: number;
}

type Rect = { x: number; y: number; width: number; height: number };

/** Drop an underlying mode fill only when a complete set of opaque
 * predictions covers it. At fractional edges the base still contributes
 * through canvas antialiasing. Each decoded partition lies on a 4x4 grid. */
export function predictionCoverage(
  options: PredictionOverlayOptions, geometry: Pick<PresentedFrameToken['geometry'], 'visibleRect' | 'rotation'>, rect: Rect, dpr: number,
) {
  const intra = options.intraDirections && options.plane === 'Y' ? options.intraFrame : null;
  const inter = options.interTools ? options.interFrame : null;
  if (!intra && !inter) return null;
  const { visibleRect: crop, rotation } = geometry;
  const rotated = rotation === 90 || rotation === 270;
  const dx = rect.width * dpr / (rotated ? crop.height : crop.width);
  const dy = rect.height * dpr / (rotated ? crop.width : crop.height);
  if (![rect.x * dpr, rect.y * dpr, rect.width * dpr, rect.height * dpr, 4 * dx, 4 * dy,
    (rotated ? crop.y : crop.x) * dx, (rotated ? crop.x : crop.y) * dy].every(aligned)) return null;
  const point = { x: 0, y: 0 };
  return (block: Rect & { mode: string }) => {
    const isIntra = block.mode === 'intra';
    const frame = isIntra ? intra : inter;
    if (!frame || block.x + block.width > frame.width || block.y + block.height > frame.height) return false;
    // Walk across each strip using the existing hit map. Shorter records
    // split the next strip, so holes within a subdivided CU stay visible.
    const right = block.x + block.width, bottom = block.y + block.height;
    for (point.y = block.y; point.y < bottom;) {
      let next = bottom;
      for (point.x = block.x; point.x < right;) {
        const r = isIntra ? intra!.recordAt('Y', point) : inter!.recordAt(point);
        if (!r) return false;
        next = Math.min(next, r.y + r.height);
        point.x = r.x + r.width;
      }
      point.y = next;
    }
    return true;
  };
}

function addLabel(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  w: number,
  h: number,
  rect: Rect,
  g: PresentationGeometry,
  textWidths: Map<string, number>,
  labels: OverlayLabel[],
) {
  if (!text || h < 14) return;
  let width = textWidths.get(text);
  if (width === undefined) { width = ctx.measureText(text).width; textWidths.set(text, width); }
  const cx = x + w / 2, cy = y + h / 2;
  if (w >= width + 6 && cx - width / 2 >= Math.max(0, rect.x) + 2 && cx + width / 2 <= Math.min(g.width, rect.x + rect.width) - 2 &&
      cy >= Math.max(0, rect.y) + 7 && cy <= Math.min(g.height, rect.y + rect.height) - 7) {
    labels.push({ text, x: cx, y: cy });
  }
}

export function drawPredictionIntraLayer(
  ctx: CanvasRenderingContext2D,
  intra: IntraFrame,
  options: PredictionOverlayOptions,
  token: PresentedFrameToken,
  g: PresentationGeometry,
  rect: Rect,
  boundaries: boolean,
  showLabels: boolean,
  hasHighlight: boolean,
  textWidths: Map<string, number>,
  textLabels: OverlayLabel[],
) {
  const records = intra.records(options.plane);
  if (!records.length) return;
  const isChroma = options.plane === 'CbCr';
  const showRays = options.intraDirections;

  // 1. Fill & collect geometry batches.
  const rays: { x1: number; y1: number; x2: number; y2: number; dot: boolean }[] = [];
  const dcDots: { cx: number; cy: number; r: number }[] = [];
  const planarMarks: { cx: number; cy: number; r: number }[] = [];
  const ispLines: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const edgePath = new Path2D();

  const project = projectBlocks(token, g, 2), paint = blockPaint(ctx, g.dpr);
  for (const r of records) {
    const bounds = project(r);
    if (!bounds) continue;
    const { x, y, w, h } = bounds;
    const cat = intraCategory(intra.codec, r);
    if (!hasHighlight) paint.fill(intraCategoryColor(cat), x, y, w, h);
    if (boundaries) edgePath.rect(x, y, w, h);

    // VVC ISP internal strip lines (2 strips for 4x8/8x4, 4 strips for larger blocks).
    if (showRays && r.isp > 0 && Math.min(w, h) >= 12) {
      const strips = r.width * r.height <= 32 ? 2 : 4;
      for (let i = 1; i < strips; i++) {
        if (r.isp === 1) {
          const py = r.y + (r.height * i) / strips;
          const p1 = codedToViewport(r.x, py, token, g), p2 = codedToViewport(r.x + r.width, py, token, g);
          ispLines.push({ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        } else {
          const px = r.x + (r.width * i) / strips;
          const p1 = codedToViewport(px, r.y, token, g), p2 = codedToViewport(px, r.y + r.height, token, g);
          ispLines.push({ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        }
      }
    }

    if (showRays) {
      const minSide = Math.min(w, h);
      const vec = intraDirectionVector(intra.codec, r);
      if (vec && minSide >= 7) {
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        const p0 = codedToViewport(cx, cy, token, g);
        const p1 = codedToViewport(cx + vec.dx, cy + vec.dy, token, g);
        const vx = p1.x - p0.x, vy = p1.y - p0.y, vlen = Math.hypot(vx, vy);
        if (vlen > 1e-4) {
          const ux = vx / vlen, uy = vy / vlen;
          const halfX = Math.abs(ux) > 1e-4 ? (w * 0.36) / Math.abs(ux) : Infinity;
          const halfY = Math.abs(uy) > 1e-4 ? (h * 0.36) / Math.abs(uy) : Infinity;
          const half = Math.min(halfX, halfY, minSide * 0.42);
          if (half >= 2.2) {
            rays.push({
              x1: p0.x - ux * half,
              y1: p0.y - uy * half,
              x2: p0.x + ux * half,
              y2: p0.y + uy * half,
              dot: minSide >= 14,
            });
          }
        }
      } else if (!showLabels && cat === 'dc' && minSide >= 10) {
        dcDots.push({ cx: x + w / 2, cy: y + h / 2, r: Math.min(3.2, minSide * 0.16) });
      } else if (!showLabels && cat === 'planar' && minSide >= 12) {
        planarMarks.push({ cx: x + w / 2, cy: y + h / 2, r: Math.min(3.5, minSide * 0.17) });
      } else if (!showLabels && (cat === 'mip' || cat === 'cclm') && w >= 24 && h >= 14) {
        addLabel(ctx, intraShortLabel(intra.codec, r), x, y, w, h, rect, g, textWidths, textLabels);
      }
    }

    if (showLabels) {
      addLabel(ctx, intraShortLabel(intra.codec, r), x, y, w, h, rect, g, textWidths, textLabels);
    }
  }

  paint.flush();

  // 2. Partition boundaries (distinct magenta-cyan for Chroma tree; crisp cyan/white for Luma intra sub-blocks).
  if (boundaries) {
    ctx.strokeStyle = isChroma ? 'rgb(245,165,255)' : 'rgba(220,248,255,0.78)';
    ctx.lineWidth = isChroma ? 1.25 : 0.9;
    ctx.stroke(edgePath);
  }

  // 3. VVC ISP internal strip dividers.
  if (ispLines.length) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(255,255,255,0.72)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const line of ispLines) { ctx.moveTo(line.x1, line.y1); ctx.lineTo(line.x2, line.y2); }
    ctx.stroke();
    ctx.restore();
  }

  // 4. Elecard directional rays (batched halo + bright stroke + reference-side origin dot).
  if (rays.length) {
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const ray of rays) { ctx.moveTo(ray.x1, ray.y1); ctx.lineTo(ray.x2, ray.y2); }
    ctx.strokeStyle = 'rgba(10,14,22,0.85)';
    ctx.lineWidth = 2.6;
    ctx.stroke();
    ctx.strokeStyle = isChroma ? '#ffe6ff' : '#ffffff';
    ctx.lineWidth = 1.25;
    ctx.stroke();

    // Small origin dot on the reference-boundary end (x1, y1).
    ctx.beginPath();
    let hasDots = false;
    for (const ray of rays) {
      if (!ray.dot) continue;
      hasDots = true;
      ctx.moveTo(ray.x1 + 1.9, ray.y1);
      ctx.arc(ray.x1, ray.y1, 1.9, 0, Math.PI * 2);
    }
    if (hasDots) {
      ctx.fillStyle = isChroma ? '#ffd4ff' : '#ffffff';
      ctx.strokeStyle = 'rgba(10,14,22,0.9)';
      ctx.lineWidth = 1;
      ctx.fill();
      ctx.stroke();
    }
  }

  // 5. Crisp DC open circles & Planar diamond marks.
  if (dcDots.length) {
    ctx.beginPath();
    for (const dot of dcDots) { ctx.moveTo(dot.cx + dot.r, dot.cy); ctx.arc(dot.cx, dot.cy, dot.r, 0, Math.PI * 2); }
    ctx.strokeStyle = 'rgba(10,14,22,0.85)'; ctx.lineWidth = 2.4; ctx.stroke();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.15; ctx.stroke();
  }
  if (planarMarks.length) {
    ctx.beginPath();
    for (const m of planarMarks) {
      ctx.moveTo(m.cx, m.cy - m.r); ctx.lineTo(m.cx + m.r, m.cy);
      ctx.lineTo(m.cx, m.cy + m.r); ctx.lineTo(m.cx - m.r, m.cy); ctx.closePath();
    }
    ctx.strokeStyle = 'rgba(10,14,22,0.85)'; ctx.lineWidth = 2.2; ctx.stroke();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.1; ctx.stroke();
  }
}

type VectorArrow = { ox: number; oy: number; tx: number; ty: number };

function strokeVectors(ctx: CanvasRenderingContext2D, vectors: readonly VectorArrow[], color: string) {
  if (!vectors.length) return;
  const shafts = new Path2D();
  const dots = new Path2D();
  const heads = new Path2D();
  let hasShafts = false, hasHeads = false;

  for (const v of vectors) {
    const dx = v.tx - v.ox, dy = v.ty - v.oy, len = Math.hypot(dx, dy);
    dots.moveTo(v.ox + 1.8, v.oy);
    dots.arc(v.ox, v.oy, 1.8, 0, Math.PI * 2);
    if (len < 1.5) continue;
    hasShafts = true;
    shafts.moveTo(v.ox, v.oy);
    shafts.lineTo(v.tx, v.ty);
    if (len >= 5) {
      hasHeads = true;
      const ux = dx / len, uy = dy / len;
      const headLen = Math.min(6.5, len * 0.42), headW = headLen * 0.5;
      const bx = v.tx - ux * headLen, by = v.ty - uy * headLen;
      heads.moveTo(bx - uy * headW, by + ux * headW);
      heads.lineTo(v.tx, v.ty);
      heads.lineTo(bx + uy * headW, by - ux * headW);
    }
  }

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (hasShafts) {
    ctx.strokeStyle = 'rgba(10,14,22,0.88)'; ctx.lineWidth = 2.8; ctx.stroke(shafts);
    if (hasHeads) ctx.stroke(heads);
    ctx.strokeStyle = color; ctx.lineWidth = 1.45; ctx.stroke(shafts);
    if (hasHeads) ctx.stroke(heads);
  }
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(10,14,22,0.9)';
  ctx.lineWidth = 1;
  ctx.fill(dots);
  ctx.stroke(dots);
}

export function drawPredictionInterLayer(
  ctx: CanvasRenderingContext2D,
  inter: InterFrame,
  options: PredictionOverlayOptions,
  token: PresentedFrameToken,
  g: PresentationGeometry,
  rect: Rect,
  boundaries: boolean,
  showLabels: boolean,
  hasHighlight: boolean,
  textWidths: Map<string, number>,
  textLabels: OverlayLabel[],
) {
  const records = inter.allRecords();
  if (!records.length) return;
  const drawTools = options.interTools;
  const drawL0 = options.mvL0 && inter.codec === 'hevc';
  const drawL1 = options.mvL1 && inter.codec === 'hevc';
  if (!drawTools && !drawL0 && !drawL1) return;

  const puEdges = new Path2D();
  const gpmLines: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const l0Vectors: VectorArrow[] = [];
  const l1Vectors: VectorArrow[] = [];
  const left = Math.max(0, rect.x) - 120, top = Math.max(0, rect.y) - 120;
  const right = Math.min(g.width, rect.x + rect.width) + 120, bottom = Math.min(g.height, rect.y + rect.height) + 120;

  const project = projectBlocks(token, g, 2), paint = blockPaint(ctx, g.dpr);
  for (const r of records) {
    const bounds = project(r);
    if (bounds) {
      const { x, y, w, h } = bounds;
      if (drawTools && !hasHighlight) {
        const cat = interVisualCategory(inter.codec, r);
        paint.fill(interCategoryColor(cat), x, y, w, h);
      }
      if (boundaries && (drawTools || drawL0 || drawL1)) {
        puEdges.rect(x, y, w, h);
      }
      if (drawTools && inter.codec === 'vvc' && r.gpmPartition !== null && Math.min(w, h) >= 8) {
        const seg = gpmSplitSegment(r.x, r.y, r.width, r.height, r.gpmPartition);
        if (seg) {
          const p1 = codedToViewport(seg[0].x, seg[0].y, token, g);
          const p2 = codedToViewport(seg[1].x, seg[1].y, token, g);
          gpmLines.push({ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        }
      }
      if (showLabels && drawTools) {
        addLabel(ctx, interShortLabel(inter.codec, r), x, y, w, h, rect, g, textWidths, textLabels);
      }
    }

    if (drawL0 || drawL1) {
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const origin = codedToViewport(cx, cy, token, g);
      const originNear = origin.x >= left && origin.x <= right && origin.y >= top && origin.y <= bottom;
      if (drawL0 && r.l0) {
        const target = codedToViewport(cx + r.l0.x / 4, cy + r.l0.y / 4, token, g);
        if (originNear || (target.x >= left && target.x <= right && target.y >= top && target.y <= bottom)) {
          l0Vectors.push({ ox: origin.x, oy: origin.y, tx: target.x, ty: target.y });
        }
      }
      if (drawL1 && r.l1) {
        const target = codedToViewport(cx + r.l1.x / 4, cy + r.l1.y / 4, token, g);
        if (originNear || (target.x >= left && target.x <= right && target.y >= top && target.y <= bottom)) {
          l1Vectors.push({ ox: origin.x, oy: origin.y, tx: target.x, ty: target.y });
        }
      }
    }
  }

  paint.flush();

  // PU boundaries (crisp subtle dashed lines reveal non-square HEVC PUs inside CUs).
  if (boundaries && (inter.codec === 'hevc' || drawTools)) {
    ctx.save();
    if (inter.codec === 'hevc') ctx.setLineDash([3, 2]);
    ctx.strokeStyle = 'rgba(255,244,214,0.72)';
    ctx.lineWidth = 0.9;
    ctx.stroke(puEdges);
    ctx.restore();
  }

  // VVC GPM exact diagonal partition cuts.
  if (gpmLines.length) {
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const line of gpmLines) { ctx.moveTo(line.x1, line.y1); ctx.lineTo(line.x2, line.y2); }
    ctx.strokeStyle = 'rgba(10,14,22,0.9)'; ctx.lineWidth = 2.8; ctx.stroke();
    ctx.strokeStyle = '#fff5fb'; ctx.lineWidth = 1.4; ctx.stroke();
  }

  // HEVC L0 (orange) and L1 (green) motion vectors.
  if (l0Vectors.length) strokeVectors(ctx, l0Vectors, '#ff8c2b');
  if (l1Vectors.length) strokeVectors(ctx, l1Vectors, '#22d38a');
}

export function activePredictionRect(
  coded: { x: number; y: number },
  options: PredictionOverlayOptions | null,
): { x: number; y: number; width: number; height: number } | null {
  if (!options) return null;
  if (options.plane === 'CbCr' && options.intraFrame) {
    const r = options.intraFrame.recordAt('CbCr', coded);
    if (r) return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  if (options.intraDirections && options.intraFrame) {
    const r: IntraRecord | null = options.intraFrame.recordAt(options.plane, coded);
    if (r) return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  if ((options.mvL0 || options.mvL1 || options.interTools) && options.interFrame) {
    const r = options.interFrame.recordAt(coded);
    if (r) return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  return null;
}
