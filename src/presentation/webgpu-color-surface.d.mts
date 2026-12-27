import type { DecodedFrame } from '../media/contract.ts';
import type { PresentationGeometry } from './presentation-surface.ts';
import type { PresentationEnhancement } from './enhancement.ts';
export interface GpuSurface {
  device: unknown;
  adapter: { vendor?: string; architecture?: string; device?: string; description?: string } | null;
  lost: Promise<{ reason: string; message: string }>;
  available: boolean;
  failure?: Promise<Error>;
  outputTarget: 'sdr' | 'hdr';
  outputFallbackReason: string | null;
  nativeHdrAvailable: boolean;
  nativeHdrReason: string | null;
  outputConfiguration: { displayHdr: boolean; format: string; colorSpace: 'srgb' | 'display-p3'; toneMapping: 'standard' | 'extended' };
  errors: string[];
  setGeometry(geometry: PresentationGeometry | null, rotation?: number): void;
  present(frame: VideoFrame | DecodedFrame, width?: number, height?: number, preview?: boolean, rotation?: number): void;
  redrawChannel(): boolean;
  attachEnhancement(preview: PresentationEnhancement): { redraw(): void; detach(): void };
  captureSource(target: HTMLCanvasElement): HTMLCanvasElement;
  capture(viewport?: boolean): Promise<Uint8ClampedArray>;
  captureHdrPixels(): Promise<Float32Array>;
  drain(): Promise<void>;
  clear(): void;
  dispose(): void;
}
export function createExternalSurface(canvas: HTMLCanvasElement, device?: unknown, mode?: string,
  settings?: import('./presentation-channel.ts').PresentationSettings): Promise<GpuSurface>;
