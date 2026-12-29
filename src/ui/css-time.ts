/** Parse a CSS <time> custom property value (e.g. "220ms", ".22s", "0.35s") into milliseconds. */
export function cssDurationMs(value: string, fallback = 0): number {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(ms|s)?$/i.exec(value.trim());
  if (!match) return fallback;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return fallback;
  return match[2]?.toLowerCase() === 's' ? amount * 1000 : amount;
}
