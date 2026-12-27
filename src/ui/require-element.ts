/** The player shell owns HTML controls and SVG layers. Fail at the missing binding. */
export function requireElement<T extends Element = HTMLElement>(id: string): T {
  const element: Element | null = document.getElementById(id);
  if (!element) throw new Error(`Missing player element #${id}`);
  return element as T;
}
