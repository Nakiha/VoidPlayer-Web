import { presentationRect } from "../../../presentation/presentation-surface.ts";
import type { PresentationGeometry } from "../../../presentation/presentation-surface.ts";
import type { PresentedFrameToken } from "../../../../shared/analysis/bitstream/contract.ts";
export function codedToViewport(
  x: number,
  y: number,
  token: PresentedFrameToken,
  g: PresentationGeometry,
) {
  const crop = token.geometry.visibleRect,
    rect = presentationRect(g);
  let u = (x - crop.x) / crop.width,
    v = (y - crop.y) / crop.height;
  switch (token.geometry.rotation) {
    case 90:
      [u, v] = [1 - v, u];
      break;
    case 180:
      [u, v] = [1 - u, 1 - v];
      break;
    case 270:
      [u, v] = [v, 1 - u];
      break;
  }
  return { x: rect.x + u * rect.width, y: rect.y + v * rect.height };
}
export function viewportToCoded(
  x: number,
  y: number,
  token: PresentedFrameToken,
  g: PresentationGeometry,
) {
  const rect = presentationRect(g),
    crop = token.geometry.visibleRect;
  let u = (x - rect.x) / rect.width,
    v = (y - rect.y) / rect.height;
  switch (token.geometry.rotation) {
    case 90:
      [u, v] = [v, 1 - u];
      break;
    case 180:
      [u, v] = [1 - u, 1 - v];
      break;
    case 270:
      [u, v] = [1 - v, u];
      break;
  }
  return { x: crop.x + u * crop.width, y: crop.y + v * crop.height };
}

/** Reuse one rectangle during a synchronous block scan. Orthogonal rotations
 * preserve axis-aligned bounds. Reserve the requested margin for strokes. */
export function projectBlocks(token: PresentedFrameToken, g: PresentationGeometry, margin = 1) {
  const crop = token.geometry.visibleRect, rect = presentationRect(g), rotation = token.geometry.rotation;
  const left = Math.max(0, rect.x) - margin, right = Math.min(g.width, rect.x + rect.width) + margin;
  const top = Math.max(0, rect.y) - margin, bottom = Math.min(g.height, rect.y + rect.height) + margin;
  const bounds = { x: 0, y: 0, w: 0, h: 0 };
  return (block: { x: number; y: number; width: number; height: number }) => {
    const u = (block.x - crop.x) / crop.width, v = (block.y - crop.y) / crop.height;
    const du = block.width / crop.width, dv = block.height / crop.height;
    const rotated = rotation === 90 || rotation === 270;
    const x = rect.x + rect.width * (rotation === 90 ? 1 - v - dv : rotation === 180 ? 1 - u - du : rotation === 270 ? v : u);
    const y = rect.y + rect.height * (rotation === 90 ? u : rotation === 180 ? 1 - v - dv : rotation === 270 ? 1 - u - du : v);
    const w = rect.width * (rotated ? dv : du), h = rect.height * (rotated ? du : dv);
    if (x > right || y > bottom || x + w < left || y + h < top) return null;
    bounds.x = x; bounds.y = y; bounds.w = w; bounds.h = h;
    return bounds;
  };
}
