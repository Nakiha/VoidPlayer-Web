export const ANALYSIS_MAX_WIDTH = 8192;
export const ANALYSIS_MAX_HEIGHT = 8192;
export const ANALYSIS_MAX_PIXELS = 8192 * 4608;
export function validAnalysisGeometry(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    && width <= ANALYSIS_MAX_WIDTH && height <= ANALYSIS_MAX_HEIGHT && width * height <= ANALYSIS_MAX_PIXELS;
}
export const BUDGET = Object.freeze({
  packets: 300,
  inputBytes: 32 * 1024 * 1024,
  packetBytes: 8 * 1024 * 1024,
  blocks: 262144,
  resultBytes: 8 * 1024 * 1024,
  cacheBytes: 32 * 1024 * 1024,
  requests: 32,
  leaseMs: 30000,
});
