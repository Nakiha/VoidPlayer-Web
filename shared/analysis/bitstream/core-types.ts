import type { AnalysisResult } from './contract.ts';
import type { EXECUTION_EVENT } from './execution-error.ts';

export interface ExecutionAbi {
  _vpa_execution_abi(): number;
  _vpa_execution_mode(mode: 0 | 1): number;
  _vpa_execution_path(): number;
  _vpa_execution_reason(): number;
  _vpa_execution_retry_code(): number;
}

export interface BlockBitsAbi {
  _vpa_block_bits_abi(): number;
  _vpa_block_bits_enable(): number;
}

export interface PredictionAbi {
  _vpa_prediction_abi(): number;
  _vpa_prediction_select(product: 1 | 2, au: number): number;
  _vpa_prediction_count(): number;
  _vpa_predictions(): number;
}

export interface ThreadingAbi {
  _vpa_configure_threads(threads: number, contexts: number): number;
  PThread: { terminateAllThreads(): void };
}

export type ExecutionEvent = 'fast-open' | 'full-open' | 'fallback' | 'staged-bytes';

/** ABI 1. Optional groups are admitted together by their version and exports. */
export interface AnalysisWasmCore extends Partial<ExecutionAbi & BlockBitsAbi & PredictionAbi & ThreadingAbi> {
  HEAPU8: Uint8Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _vpa_abi(): number;
  _vpa_reference_abi(): number;
  _vpa_open(codec: number, config: number, size: number): number;
  _vpa_feed(data: number, size: number, pts: number, dts: number, au: number): number;
  _vpa_feed_known(data: number, size: number, pts: number, dts: number, known: number, au: number): number;
  _vpa_step(): number;
  _vpa_drain(): number;
  _vpa_take(limit: number): number;
  _vpa_close(): void;
  _vpa_ordinal(): number;
  _vpa_count(): number;
  _vpa_invalid(): number;
  _vpa_depth(): number;
  _vpa_blocks(): number;
  _vpa_width(): number;
  _vpa_height(): number;
  _vpa_pts(): number;
  _vpa_record_bytes(): number;
  _vpa_ref_count(): number;
  _vpa_refs(): number;
  _vpa_refs_invalid(): number;
  _vpa_picture_type(): number;
  _vpa_poc(): number;
  [EXECUTION_EVENT]?: (event: ExecutionEvent, bytes?: number) => void;
}

export type AnalysisCoreLoader = () => AnalysisWasmCore | Promise<AnalysisWasmCore>;
export type AnalysisCoreSource = AnalysisWasmCore | AnalysisCoreLoader | {
  forCodec(codec: AnalysisResult['codec'], configuration?: Uint8Array): ReturnType<AnalysisCoreLoader>;
};
