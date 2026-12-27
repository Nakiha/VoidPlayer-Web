/** Narrow decoded JSON and messages at a service or Worker boundary. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function oneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === 'string' && choices.some(choice => choice === value);
}

/** Acyclic metadata records and arrays only. Optional undefined fields are
 * equivalent to absent fields, as in the wire representation. */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  for (const key in a) if (Object.hasOwn(a, key) && !sameData(a[key], b[key])) return false;
  for (const key in b) if (Object.hasOwn(b, key) && !Object.hasOwn(a, key) && b[key] !== undefined) return false;
  return true;
}
