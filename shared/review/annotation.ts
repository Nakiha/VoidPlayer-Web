import { isRecord, oneOf } from '../utils/values.ts';

export const DEFAULT_ANNOTATION_COLOR = '#ff3b30';
export type Point = { x: number; y: number };
export type Drawing = { tool: 'pen' | 'ellipse' | 'rect' | 'line' | 'text'; points: Point[]; text?: string; id?: string; color?: string; strokeWidth?: number; width?: number; fontSize?: number };

/** Drawing positions are relative to the source frame and may extend into the
 * surrounding workspace. Stroke width is a CSS-pixel style, not video geometry.
 * Legacy normalized widths lacked their creation scale; display them at 4 px. */
export const ANNOTATION_COORD_LIMIT = 10000;
export const drawingStrokeWidth = (drawing: Drawing) => drawing.strokeWidth ?? 4;

function coordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= ANNOTATION_COORD_LIMIT;
}
function positive(value: unknown, max: number): value is number {
  return typeof value === 'number' && value > 0 && value <= max;
}

export function drawingsValue(value: unknown): Drawing[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 200) throw new Error('画笔内容过多。');
  return Array.from(value, (d: unknown) => {
    if (!isRecord(d) || !oneOf(d.tool, ['pen', 'ellipse', 'rect', 'line', 'text']) || !Array.isArray(d.points) ||
        d.points.length < 1 || d.points.length > 4000 ||
        (d.tool !== 'pen' && d.tool !== 'text' && d.points.length !== 2)) throw new Error('画笔内容无效。');
    if ((d.id !== undefined && (typeof d.id !== 'string' || d.id.length > 100)) ||
        (d.color !== undefined && (typeof d.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(d.color))) ||
        (d.strokeWidth !== undefined && !positive(d.strokeWidth, 64)) ||
        (d.width !== undefined && !positive(d.width, .1)) ||
        (d.fontSize !== undefined && !positive(d.fontSize, 1))) throw new Error('画笔样式无效。');
    const drawing: Drawing = {
      ...(d.id ? { id: d.id } : {}), ...(d.color ? { color: d.color } : {}), ...(d.strokeWidth ? { strokeWidth: d.strokeWidth } : {}),
      ...(d.width ? { width: d.width } : {}), ...(d.fontSize ? { fontSize: d.fontSize } : {}), tool: d.tool,
      points: Array.from(d.points, (point: unknown) => {
        if (!isRecord(point) || !coordinate(point.x) || !coordinate(point.y)) throw new Error('画笔内容无效。');
        return { x: point.x, y: point.y };
      }),
    };
    if (d.tool === 'text') {
      if (typeof d.text !== 'string' || !d.text.trim() || d.text.length > 2000) throw new Error('画笔内容无效。');
      drawing.text = d.text;
    }
    return drawing;
  });
}

export type AnnotationAnchor = { slot: string; mediaId: string; ptsUs: number };
/** Validate the whole drawing batch before any target is committed. */
export function annotationAnchorsCurrent(anchors: AnnotationAnchor[], tracks: { slot: string; id: string; frame: { ptsUs: number } | null }[]) {
  return anchors.every(anchor => tracks.some(track => track.slot === anchor.slot && track.id === anchor.mediaId && track.frame?.ptsUs === anchor.ptsUs));
}
