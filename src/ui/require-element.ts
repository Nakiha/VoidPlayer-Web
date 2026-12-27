/** The player shell owns HTML controls and SVG layers. Fail at the missing binding. */
export function requireElement<T extends Element = HTMLElement>(id: string): T {
  const element: Element | null = document.getElementById(id);
  if (!element) throw new Error(`Missing player element #${id}`);
  return element as T;
}

export function elementsWithPrefix(prefix: string) {
  return <T extends HTMLElement = HTMLElement>(id: string) => requireElement<T>(prefix + id);
}

export function elementsWithin(root: ParentNode) {
  return <T extends Element = HTMLElement>(selector: string): T => {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`Missing UI element ${selector}`);
    return found;
  };
}
