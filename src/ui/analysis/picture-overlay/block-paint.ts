// Projection through normalized coordinates can move a device pixel edge
// by a few ulps. Only remove numerical noise, never round a subpixel block.
export function aligned(pixel: number) {
  return Math.abs(pixel - Math.round(pixel)) < 1e-7;
}

/** Validated partitions never overlap, but two fractional edges can still
 * shade the same device pixel. Keep their original fillRect order. */
export function blockPaint(ctx: CanvasRenderingContext2D, dpr: number) {
  const paths = new Map<string, Path2D>();
  let pending = 0, current = '';
  function color(value: string) {
    if (current === value) return;
    current = value;
    ctx.fillStyle = value;
  }
  function flush() {
    for (const [value, path] of paths) {
      color(value);
      ctx.fill(path);
    }
    paths.clear();
    pending = 0;
  }
  function fill(value: string, x: number, y: number, w: number, h: number) {
    const left = x * dpr, top = y * dpr, right = (x + w) * dpr, bottom = (y + h) * dpr;
    if (!aligned(left) || !aligned(top) || !aligned(right) || !aligned(bottom)) {
      if (pending) flush();
      color(value);
      ctx.fillRect(x, y, w, h);
      return;
    }
    let path = paths.get(value);
    if (!path) {
      path = new Path2D();
      paths.set(value, path);
    }
    const x0 = Math.round(left), y0 = Math.round(top);
    path.rect(x0 / dpr, y0 / dpr, (Math.round(right) - x0) / dpr, (Math.round(bottom) - y0) / dpr);
    // Bound path tessellation work and memory even on a dense 4K picture.
    if (++pending === 2048) flush();
  }
  return { fill, flush };
}
