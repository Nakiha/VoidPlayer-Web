/** Direct local diagnostics may run against partial fixtures or an older core. */
export function localMediaSkip(reason: string): string {
  if (process.env.CI === 'true' || process.env.CI === '1') throw new Error('Missing required CI prerequisite: ' + reason);
  return reason;
}
