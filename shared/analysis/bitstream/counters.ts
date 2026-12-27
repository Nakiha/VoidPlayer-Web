import type { AnalysisWasmCore } from './core-types.ts';
import { EXECUTION_EVENT } from './execution-error.ts';
import {isProduct} from './products.ts';
import type {AnalysisOutput} from './products.ts';
export interface AnalysisCounters { fastOpen:number; fullOpen:number; fallback:number; stagedBytesPeak:number; init:number; open:number; feed:number; step:number; decodedAU:number; preroll:number; products:number; cacheHit:number; uniqueDelivered:number; payloadBytes:number|null; coverageBytes:number; readBytes:number; initMs:number; openMs:number; feedMs:number; stepMs:number }
export const emptyCounters=():AnalysisCounters=>({fastOpen:0,fullOpen:0,fallback:0,stagedBytesPeak:0,init:0,open:0,feed:0,step:0,decodedAU:0,preroll:0,products:0,cacheHit:0,uniqueDelivered:0,payloadBytes:0,coverageBytes:0,readBytes:0,initMs:0,openMs:0,feedMs:0,stepMs:0});
/** Counts successful outputs, including reference preroll. Durations are
 * inclusive core calls; no independent pixel reconstruction claim. */
export function countCore<T extends AnalysisWasmCore>(core: T, counters: AnalysisCounters): T {
  function measured<A extends number[]>(key: 'open' | 'feed' | 'step', call: (...args: A) => number) {
    return (...args: A) => {
      const start = performance.now();
      const ret = call.apply(core, args);
      counters[`${key}Ms`] += performance.now() - start;
      if (key === 'step' || ret === 0) counters[key]++;
      if (key === 'step' && ret === 1) counters.decodedAU++;
      if (key === 'open' && ret === 0) {
        if (core._vpa_execution_path?.() === 1) counters.fastOpen++;
        else counters.fullOpen++;
      }
      return ret;
    };
  }
  core._vpa_open = measured('open', core._vpa_open);
  core._vpa_feed = measured('feed', core._vpa_feed);
  core._vpa_feed_known = measured('feed', core._vpa_feed_known);
  core._vpa_step = measured('step', core._vpa_step);
  core[EXECUTION_EVENT] = (event, bytes = 0) => {
    if (event === 'fallback') counters.fallback++;
    else if (event === 'staged-bytes') counters.stagedBytesPeak = Math.max(counters.stagedBytesPeak, bytes);
  };
  return core;
}
/** Logical product content only: UTF-8 header + owned payload. Structured-clone
 * envelopes/allocator overhead are not observable. Never stringify legacy blocks. */
export function countProduct(result:AnalysisOutput,hit:boolean,counters:AnalysisCounters,coverage?:unknown) {
 if(hit)counters.cacheHit++;else counters.products++;
 counters.preroll=Math.max(0,counters.decodedAU-counters.products);counters.readBytes=result.metrics.bytesRead;
 if(coverage){counters.coverageBytes+=new TextEncoder().encode(JSON.stringify(coverage)).byteLength;return;}
 if(!isProduct(result)){counters.payloadBytes=null;return;}
 const header=result.product!=='summary'?{...result,payload:undefined}:result;
 const bytes=new TextEncoder().encode(JSON.stringify(header)).byteLength+(result.product!=='summary'?result.payload.byteLength:0);
 if(counters.payloadBytes!==null)counters.payloadBytes+=bytes;
}
