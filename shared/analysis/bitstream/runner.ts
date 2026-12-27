import type { AnalysisCoreSource, AnalysisWasmCore } from './core-types.ts';
import {checkPredictionAbi, copyPredictions, isPredictionProduct} from './predictions.ts';
import type {PredictionProduct} from './predictions.ts';
import type {AnalysisPredictions} from './products.ts';
import { executionPolicy, hasExecutionExtension, executeAnalysisAttempt } from './execution.ts';
import type { ExecutionPolicy } from './execution.ts';
import { EXECUTION_EVENT } from './execution-error.ts';
import {avcGeometry} from '../../media/codecs/avc-geometry.ts';
import {hevcGeometry} from '../../media/codecs/hevc-geometry.ts';
import { makeDemandPlan } from './demand.ts';
import type { DemandPlan } from './demand.ts';
import { blockEncoding, blockStride, analysisIndexIdentity, isProduct, validateOutput, validateRecords, PRODUCT_LIMIT, PRODUCT_SCHEMA, metadataBudgetBytes } from './products.ts';
import { analyzePictureQuality } from './quality/spatial.ts';
import type { AnalysisOutput, AnalysisProduct, AnalysisSummary, FrameMetadata } from './products.ts';
import {isAnnexB} from '../../media/codecs/nal-framing.ts';
import { hasBlockBitsExtension, validateAnalysisCore } from './core-abi.ts';
import { readNalus, readContainerHeader } from "./diagrams.ts";
import {
  ANALYSIS_RECIPE,
  ANALYZER_VERSION,
  BUDGET,
  validateMetadata,
  validateTarget,
  validateRange,
  validateStream,
  pictureId,
} from "./contract.ts";
import type {
  AnalysisResult,
  AnalysisTarget,
  AnalysisBlock,
  AnalysisRangeTarget,
  AnalysisStreamTarget,
  SourcePictureKey,
} from "./contract.ts";
import { inspectPacketPicture } from "../../media/codecs/packet-picture.ts";
import { openAnalysisInput } from "./input.ts";
import type { AnalysisReader } from "./input.ts";
import { AnalysisFailure, RetryFullAnalysis, coreFailure } from "./failure.ts";
import { groupAnalysisGops, gopForAu, viewportAnalysisGops } from './stream.ts';
import type { AnalysisIndexFrontier, StreamProgress } from './stream.ts';

class MissingDecodedPictures extends AnalysisFailure {
  constructor() { super('incomplete-reference-state', 'Target picture was not output'); }
}
// Bind a host's codec-aware loader only after the input has identified its decoder.
function coreForInput(source: AnalysisCoreSource, codec: AnalysisResult['codec'], wholeStreamConfig?: Uint8Array) {
  const factory = 'forCodec' in source ? () => source.forCodec(codec, wholeStreamConfig) : source;
  if (typeof factory !== 'function') return factory;
  let instance: Promise<AnalysisWasmCore> | undefined;
  return () => instance ??= Promise.resolve().then(() => factory());
}
async function runPictureAttempt(
  reader: AnalysisReader,
  target: AnalysisTarget,
  source: AnalysisCoreSource,
  buildId: string,
  signal: AbortSignal,
  options: {
    input?: Awaited<ReturnType<typeof openAnalysisInput>>;
    sequential?: boolean;
    keepInput?: boolean;
    desiredAus?: ReadonlySet<number>;
    viewport?: boolean;
    endSourcePtsUs?: number;
    onResult?: (result: AnalysisOutput) => Promise<void>;
    stream?: AnalysisStreamTarget;
    onProgress?: (progress: StreamProgress) => Promise<void>;
    cached?: (picture: SourcePictureKey) => Promise<AnalysisOutput | null>;
    executionMode?: 0 | 1;
    executionPolicy?: ExecutionPolicy;
    onExecution?: (fast: boolean) => void;
    planned?: Awaited<ReturnType<Awaited<ReturnType<typeof openAnalysisInput>>['plan']>>;
    decodeEnd?: number;
    reserve?: (au: number, cost: () => number) => void;
  } = {},
): Promise<AnalysisOutput> {
  validateTarget(options.stream || options.viewport || options.desiredAus ? {...target,product:undefined} : target);
  const started = performance.now(),
    input = options.input ?? (await openAnalysisInput(reader, signal, !!options.stream, {sourceVersion:target.sourceVersion,indexIdentity:target.indexIdentity}));
  const load = coreForInput(source, input.codec);
  // A cache-only plan never instantiates a core. All decoder operations start at open().
  let core!: AnalysisWasmCore;
  let opened = false, selectedPrediction = false, collectBits = false;
  try {
    const firstPacket=input.packets[0];
    const cachedAnchor=(hit: AnalysisOutput | null | undefined, packet: typeof firstPacket) =>
      !!hit && input.codec==='h264' && isAnnexB(input.configurations[packet.configuration]) &&
      reusableResult(hit,input.codec,buildId,input.picture(packet,target.sourceVersion),packet.pts,target) &&
      hit.gop?.anchor==='closed' && hit.gop.startAu===packet.au && hit.gop.configuration===packet.configuration &&
      !!hit.containerHeader && !!hit.references && hit.nalus?.filter(n=>n.type===1 || n.type===5).length===1 && hit.nalus.some(n=>n.type===5);
    const firstHit=options.stream && options.cached ? await options.cached(input.picture(firstPacket,target.sourceVersion)) : null;
    signal.throwIfAborted();
    // A matching exact cached IDR already carries source-bound syntax proof.
    // It may seed a cache-only TS stream without instantiating demux/decoder.
    const plan = cachedAnchor(firstHit,firstPacket)
      ? {start:0,target:firstPacket,identity:input.picture(firstPacket,target.sourceVersion)}
      : options.planned ? { ...options.planned } : await input.plan(target);
    if (options.sequential) plan.start = 0;
    let groups = options.stream ? groupAnalysisGops(input.packets.slice(0, input.sealedEnd)) : [];
    const extend = async (cursor: number) => {
      if (!input.ensure || cursor < input.sealedEnd) return;
      const previousEnd = input.sealedEnd;
      await input.ensure(cursor);
      groups.push(...groupAnalysisGops(input.packets.slice(previousEnd, input.sealedEnd)));
    };
    const timestampCounts = new Map<number, number>();
    let identityCounted = 0;
    const refreshIdentities = () => {
      for (; identityCounted < Math.min(input.sealedEnd, input.packets.length); identityCounted++) {
        const pts = input.packets[identityCounted].pts;
        timestampCounts.set(pts, (timestampCounts.get(pts) ?? 0) + 1);
      }
    };
    refreshIdentities();
    const seen = options.stream ? new Set<number>() : undefined;
    const decoded = options.stream ? new Set<number>() : undefined;
    if (options.stream && new Set(input.packets.map(p => p.pts)).size !== input.packets.length)
      throw new AnalysisFailure('ambiguous-picture-identity', 'Duplicate picture timestamps');
    let configuration = plan.target.configuration;
    let description = input.configurations[configuration];
    const sourceLayouts=new Map<number,ReturnType<typeof avcGeometry>|ReturnType<typeof hevcGeometry>>();
    const containerHeaders = new Map<number, ReturnType<typeof readContainerHeader>>();
    let pointer = 0;
    const open = async () => {
      core = typeof load === 'function' ? await load() : load;
      signal.throwIfAborted();
      validateAnalysisCore(core);
      const bits = hasBlockBitsExtension(core) ? core : null;
      collectBits = !!bits;
      if (bits && bits._vpa_block_bits_enable() !== 0)
        throw new AnalysisFailure('internal-error', 'Analysis block bits selection rejected');
      if (isPredictionProduct(target.product)) {
        if (input.codec === 'h264' && target.product === 'prediction-inter')
          throw new AnalysisFailure('unsupported-codec', 'AVC inter prediction details are unavailable');
      }
      const execution = hasExecutionExtension(core) ? core : null;
      if (execution && execution._vpa_execution_mode(options.executionMode ?? 0) !== 0)
        throw new AnalysisFailure('internal-error', 'Analysis execution mode rejected');
      if (!containerHeaders.has(configuration)) containerHeaders.set(configuration, readContainerHeader(input.codec, description));
      pointer = core._malloc(description.length);
      if (!pointer)
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis heap budget exceeded",
        );
      try {
        core.HEAPU8.set(description, pointer);
        if (isPredictionProduct(target.product)) {
          checkPredictionAbi(core);
          if (core._vpa_prediction_select(target.product === 'prediction-intra' ? 1 : 2, plan.target.au) !== 0)
            throw new AnalysisFailure('internal-error', 'Prediction selection rejected');
          selectedPrediction = true;
        }
        const ret = core._vpa_open(
          { h264: 1, hevc: 2, vvc: 3 }[input.codec],
          pointer,
          description.length,
        );
        if (ret < 0) throw coreFailure(ret, "Analysis open failed");
        opened = true;
        const path = execution ? execution._vpa_execution_path() : 0;
        if (path !== 0 && path !== 1) throw new AnalysisFailure('internal-error', 'Invalid analysis execution path');
        options.onExecution?.(path === 1);
      } finally {
        core._free(pointer);
      }
    };
    if (!options.stream) await open();
    const desired = new Set(options.desiredAus ??
      input.packets
        .filter((p) =>
          options.endSourcePtsUs === undefined
            ? p.au === plan.target.au
            : p.pts >= target.sourcePtsUs && p.pts < options.endSourcePtsUs,
        )
        .map((p) => p.au),
    );
    if (!options.stream && (!desired.size || desired.size > (options.viewport ? 250000 : 32)))
      throw new AnalysisFailure(
        "resource-limit",
        "Analysis range result count budget exceeded",
      );
    if (
      !options.stream && [...desired].some(
        (au) => input.packets[au].configuration !== plan.target.configuration,
      )
    )
      throw new AnalysisFailure(
        "unsupported-picture-layout",
        "Analysis range crosses a configuration segment",
      );
    let count = 0,
      packetBytes = 0,
      drained = false,
      sinceOutputPackets = 0,
      sinceOutputBytes = 0,
      outputPictures = 0,
      nextCheckpointAt = performance.now() + 8;
    const nalus = new Map<number, import("./diagrams.ts").NaluRecord[]>();
    let last: AnalysisOutput | undefined;
    const progress = async (complete = false) => {
      if (!options.stream) return;
      await options.onProgress?.({ pictures: outputPictures, totalPictures: input.totalPackets, indexComplete: input.indexComplete, waitingForIndex: false,
        checkedUs: complete ? Math.max(options.stream.durationUs, input.sourceEndUs - options.stream.firstPtsUs) : Math.min(options.stream.durationUs - 1, (input.totalPackets ? Math.floor(options.stream.durationUs * outputPictures / input.totalPackets) : 0)),
        totalUs: complete ? Math.max(options.stream.durationUs, input.sourceEndUs - options.stream.firstPtsUs) : options.stream.durationUs, gopStartAu: last?.gop?.startAu });
    };
    const publish = async (result: AnalysisOutput) => {
      if (seen) seen.add(result.picture.au);
      outputPictures++;
      last = result;
      await options.onResult?.(result);
      signal.throwIfAborted();
      input.acknowledge?.();
      await progress();
    };
    const prepared = new Set<number>();
    let streamAnchor = plan.start;
    // Cache records are fetched/published one at a time, never a GOP-sized
    // array of blocks. Published hits remain coverage even if LRU evicts them.
    const cachedGroup = async (cursor: number): Promise<number | null> => {
      if (!options.stream || !options.cached) return null;
      await extend(cursor);
      if (cursor >= input.sealedEnd) return null;
      const group = gopForAu(groups, cursor);
      if (cursor !== group.startAu || prepared.has(cursor)) return null;
      prepared.add(cursor);
      const first = input.packets[cursor];
      if (first.size > BUDGET.packetBytes) throw new AnalysisFailure('resource-limit', 'Analysis packet budget exceeded');
      const anchorHit=await options.cached(input.picture(first,target.sourceVersion));
      const evidence = cachedAnchor(anchorHit,first) ? {singlePicture:true,closedRandomAccess:true}
        : inspectPacketPicture(input.codec, input.configurations[first.configuration], await input.readUnit(first));
      if (!evidence.singlePicture) throw new AnalysisFailure('unsupported-picture-layout', `Unsupported picture layout: ${evidence.reason}`);
      group.anchor = evidence.closedRandomAccess ? 'closed' : 'dependent';
      if (evidence.closedRandomAccess) streamAnchor = cursor;
      let complete = true;
      for (let au = group.startAu; au < group.endAu; au++) {
        signal.throwIfAborted();
        const packet = input.packets[au], picture = input.picture(packet, target.sourceVersion);
        const hit = await options.cached(picture);
        signal.throwIfAborted();
        if (hit && reusableResult(hit, input.codec, buildId, picture, packet.pts, target) && hit.nalus && hit.containerHeader && hit.references) {
          if (!seen!.has(au)) await publish({ ...hit, gop: { ...group } });
        } else complete = false;
      }
      if (!complete) return null;
      // Dropping decoder state is safe only when the next uncached work can
      // begin at a syntax-proven closed anchor. Container key flags are not proof.
      const next = input.packets[group.endAu];
      if (next && opened) {
        if (next.size > BUDGET.packetBytes) throw new AnalysisFailure('resource-limit', 'Analysis packet budget exceeded');
        const boundary = inspectPacketPicture(input.codec, input.configurations[next.configuration], await input.readUnit(next));
        if (!boundary.singlePicture || !boundary.closedRandomAccess) return null;
      } else if (!next && !input.indexComplete) return null;
      return group.endAu;
    };
    await progress();
    const take = (): AnalysisOutput | null => {
      const au = core._vpa_ordinal(),
        n = core._vpa_count(),
        stride = blockStride(blockEncoding(collectBits)),
        bytes = n * stride;
      if (
        !Number.isInteger(n) ||
        n < 0 ||
        n > BUDGET.blocks ||
        bytes > BUDGET.resultBytes ||
        (!target.product && n * 128 + 4096 > BUDGET.resultBytes)
      )
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis output budget exceeded",
        );
      let result: AnalysisOutput | null = null;
      if (options.stream || desired.has(au)) {
        if (!Number.isSafeInteger(au) || au < 0 || au >= input.packets.length || decoded?.has(au))
          throw new Error('Invalid or duplicate analyzer AU');
        if (decoded) decoded.add(au);
      }
      if ((options.stream && !seen!.has(au)) || (!options.stream && desired.has(au))) {
        const selected = input.packets[au];
        refreshIdentities();
        if (timestampCounts.get(selected.pts) !== 1)
          throw new AnalysisFailure('ambiguous-picture-identity', 'Duplicate source picture timestamps');
        const invalid = core._vpa_invalid() !== 0,
          depth = core._vpa_depth(),
          ptr = core._vpa_blocks(),
          width = core._vpa_width(),
          height = core._vpa_height();
        if (ptr < 0 || (n > 0 && ptr === 0) || ptr + bytes > core.HEAPU8.length)
          throw new Error("Invalid analysis output pointer");
        const view = new DataView(core.HEAPU8.buffer, ptr, bytes);
        // The HEVC callback clamps signed QpY to an unsigned byte. A positive
        // Main10 value survives exactly; zero may also represent a negative QpY.
        let qpReady = depth === 8;
        if (!invalid && input.codec === 'hevc' && depth === 10 && n > 0) {
          qpReady = true;
          for (let i = 0; i < n; i++) {
            if (view.getInt16(i * stride + 8, true) === 0) { qpReady = false; break; }
          }
        }
        const blockDepth = invalid || input.codec === 'h264' ? undefined : input.codec === 'hevc' ? 'hevc-cu' : 'vvc-qt';
        const blockAt = (i: number): AnalysisBlock => {
          const offset = i * stride;
          return {
            x: view.getUint16(offset, true), y: view.getUint16(offset + 2, true),
            width: view.getUint16(offset + 4, true), height: view.getUint16(offset + 6, true),
            ...(blockDepth ? {depth: view.getUint8(offset + 11)} : {}),
            ...(collectBits ? {bits: view.getUint32(offset + 12, true)} : {}),
            qp: qpReady ? view.getInt16(offset + 8, true) : null,
            mode: ({1:'intra',2:'inter',3:'skip'} as const)[view.getUint8(offset + 10) as 1|2|3],
          };
        };
        if(!sourceLayouts.has(selected.configuration))sourceLayouts.set(selected.configuration,input.codec==='h264'?avcGeometry(input.configurations[selected.configuration]):input.codec==='hevc'?hevcGeometry(input.configurations[selected.configuration]):null);
        const layout=sourceLayouts.get(selected.configuration);
        let frame: FrameMetadata = {
          ...(layout&&layout.codedWidth===width&&layout.codedHeight===height?{sourceLayout:{provenance:'configuration-sps-v1' as const,configuration:selected.configuration,codedWidth:layout.codedWidth,codedHeight:layout.codedHeight,visibleRect:{x:layout.x,y:layout.y,width:layout.width,height:layout.height}}}:{}),
          schema: 1,
          ...(blockDepth ? {blockDepth} : {}),
          nalus: nalus.get(au),
          containerHeader: containerHeaders.get(selected.configuration),
          references: (() => {
            const count = core._vpa_ref_count(), ptr = core._vpa_refs();
            if (!Number.isInteger(count) || count < 0 || count > 64 || ptr < 0 || ptr + count * 8 > core.HEAPU8.length) throw new Error('Invalid reference output');
            const invalidRefs = core._vpa_refs_invalid() || invalid;
            const view = new DataView(core.HEAPU8.buffer, ptr, count * 8);
            return { kind: 'active-lists' as const, state: invalidRefs ? 'unsupported' as const : 'ready' as const,
              poc: core._vpa_poc(), frameType: (['B', 'P', 'I'] as const)[core._vpa_picture_type()],
              edges: invalidRefs ? [] : Array.from({ length: count }, (_, i) => ({ au: view.getUint32(i * 8, true), list: view.getUint32(i * 8 + 4, true) as 0 | 1 })) };
          })(),
          ...(options.stream ? { gop: { ...gopForAu(groups, au) } } : {}),
          codec: input.codec,
          analyzerVersion: ANALYZER_VERSION,
          buildId,
          recipe: ANALYSIS_RECIPE,
          picture: input.picture(selected, target.sourceVersion),
          sourcePtsUs: core._vpa_pts(),
          sourceDtsUs: selected.dts,
          ...(selected.derivedDts === undefined ? {} : {derivedDtsUs: selected.derivedDts}),
          width,
          height,
          confidence: invalid ? "partial" : "exact",
          reasons: invalid ? ["invalid-field-depth-or-decoder-output"] : [],
          reasonCodes: invalid
            ? ["incomplete-reference-state"]
            : !qpReady
              ? ["unsupported-qp-depth"]
              : [],
          capabilities: {
            blocks: invalid ? "unsupported" : "ready",
            qp: invalid || !qpReady ? "unsupported" : "ready",
            modes: invalid ? "unsupported" : "ready",
            motion: "unsupported",
            ...(!invalid && collectBits ? {bits: "ready" as const} : {}),
          },
          qp: {
            component: "luma",
            bitDepth: depth,
            weighting: "pixel-area",
            mean: null,
          },
          metrics: {
            startAu: plan.start,
            packets: count,
            bytesRead: input.bytesRead,
            elapsedMs: performance.now() - started,
            recordBytes: core._vpa_record_bytes(),
            heapBytes: core.HEAPU8.length,
          },
        };
        if (frame.sourcePtsUs !== selected.pts) throw new Error('Analyzer output timestamp mismatch');
        let blockCount = invalid ? 0 : n;
        try { frame.qp.mean=validateRecords(frame, blockCount, blockAt); }
        catch (error) {
          if (!(error instanceof AnalysisFailure) || error.code !== 'unsupported-picture-layout') throw error;
          frame = { ...frame, confidence: 'partial', blockDepth: undefined, reasons: [error.message], reasonCodes: ['unsupported-picture-layout'],
            qp: {...frame.qp, mean: null}, capabilities: {blocks:'unsupported',qp:'unsupported',modes:'unsupported',motion:'unsupported'} };
          blockCount = 0;
        }
        frame.quality = analyzePictureQuality(frame, blockCount, blockAt);
        if (target.product) {
          const summary: AnalysisSummary = { ...frame, product:'summary', productSchema:PRODUCT_SCHEMA, encoding:'summary-json-v1', indexIdentity:analysisIndexIdentity(target.indexIdentity), validatedBlockCount:blockCount };
          options.reserve?.(au, () => metadataBudgetBytes(summary) + 40 + (target.product === 'blocks' ? blockCount * stride : 0));
          if (target.product === 'summary') { result = summary; validateOutput(result); }
          else if (isPredictionProduct(target.product)) {
            if (frame.confidence !== 'exact') throw new AnalysisFailure('unsupported-picture-layout', 'Incomplete base picture for prediction analysis');
            const payload = copyPredictions(core, target.product);
            result = {...summary, product:target.product, encoding:target.product === 'prediction-intra' ? 'intra-le16-v1' : 'inter-le32-v1', payload};
            validateOutput(result);
          } else {
            if (blockCount * stride + PRODUCT_LIMIT.metadata > PRODUCT_LIMIT.frame) throw new AnalysisFailure('resource-limit','Packed analysis allocation budget exceeded');
            // Copy the validated little-endian records before the core frees
            // them. The wire format uses a null QP sentinel and depth + 1 (zero is unavailable).
            const payload = new Uint8Array(view.buffer, view.byteOffset, blockCount * stride).slice().buffer;
            const packed = new DataView(payload);
            for (let offset = 0; offset < payload.byteLength; offset += stride) {
              if (!qpReady) packed.setInt16(offset + 8, -32768, true);
              packed.setUint8(offset + 11, blockDepth ? packed.getUint8(offset + 11) + 1 : 0);
            }
            result = {...summary,product:'blocks',encoding:blockEncoding(frame.capabilities.bits === 'ready'),payload};
            // Producer already checked geometry directly in the WASM view.
          }
        } else { if(blockCount*128+metadataBudgetBytes(frame)>BUDGET.resultBytes)throw new AnalysisFailure('resource-limit','Legacy analysis allocation budget exceeded');options.reserve?.(au, () => metadataBudgetBytes(frame) + 40 + blockCount * 128);result = {...frame,blocks:Array.from({length:blockCount},(_,i)=>blockAt(i))}; validateMetadata(result); }

      }
      nalus.delete(au);
      if (core._vpa_take(BUDGET.resultBytes) < 0)
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis take budget exceeded",
        );
      return result;
    };
    let skipAfterDrain: number | null = null;
    for (let cursor = plan.start; ; ) {
      signal.throwIfAborted();
      if (!opened) {
        if (options.stream) await extend(cursor);
        if (input.indexComplete && cursor >= input.totalPackets! && outputPictures === input.totalPackets && last) {
          await progress(true);
          return last;
        }
        const skip = await cachedGroup(cursor);
        if (skip !== null) { cursor = skip; continue; }
        if (!input.packets[cursor]) throw new AnalysisFailure('incomplete-reference-state', 'Missing stream restart packet');
        // Every skipped group was inspected in source order. Retain its last
        // proven closed anchor, including across long dependent GOP chains.
        // Reconstruct references continuously under the usual per-output budget;
        // a cached prefix must not turn a valid stream into a random-seek failure.
        if (options.stream) cursor = streamAnchor;
        plan.start = cursor;
        decoded?.clear();
        configuration = input.packets[cursor].configuration;
        description = input.configurations[configuration];
        await open();
        drained = false;
      }
      const ret = core._vpa_step();
      if (ret === 1) {
        const result = take();
        if (result) {
          await publish(result);
          if (!options.stream) {
            desired.delete(result.picture.au);
            if (!desired.size) return result;
          }
        }
        sinceOutputPackets = 0; sinceOutputBytes = 0;
        continue;
      }
      if (ret !== 0 && ret !== 2)
        throw coreFailure(ret, "Analysis decoder failed");
      if (ret === 2) {
        if (skipAfterDrain !== null) {
          core._vpa_close(); opened = false;
          cursor = skipAfterDrain; skipAfterDrain = null;
          sinceOutputPackets = 0; sinceOutputBytes = 0;
          continue;
        }
        if (options.stream && drained && cursor < input.packets.length && (input.packets[cursor].configuration !== configuration || input.packets[cursor].discontinuity)) {
          // An uncached configuration boundary still requires a closed anchor.
          const packet = input.packets[cursor];
          const bytes = await input.readUnit(packet);
          const nextDescription = input.configurations[packet.configuration];
          if (!inspectPacketPicture(input.codec, nextDescription, bytes).closedRandomAccess)
            throw new AnalysisFailure('no-safe-anchor-within-budget', 'Configuration change has no closed anchor');
          core._vpa_close(); opened = false;
          configuration = packet.configuration; description = nextDescription; plan.start = cursor;
          await open(); drained = false; sinceOutputPackets = 0; sinceOutputBytes = 0;
          continue;
        }
        if (options.stream && last && input.indexComplete && outputPictures === input.totalPackets) {
          await progress(true); return last;
        }
        throw new MissingDecodedPictures();
      }
      if ((options.stream || options.viewport ? sinceOutputPackets : count) >= BUDGET.packets ||
          (options.stream || options.viewport ? sinceOutputBytes : packetBytes) >= BUDGET.inputBytes)
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis preroll budget exceeded",
        );
      if (options.stream) await extend(cursor);
      const skip = await cachedGroup(cursor);
      if (skip !== null) {
        const ret = core._vpa_drain();
        if (ret < 0) throw coreFailure(ret, 'Analysis cache-boundary drain failed');
        drained = true; skipAfterDrain = skip;
        continue;
      }
      const packet = options.decodeEnd !== undefined && cursor >= options.decodeEnd ? undefined : input.packets[cursor];
      if (!packet || packet.configuration !== configuration || (packet.discontinuity && cursor !== plan.start)) {
        if (drained)
          throw new AnalysisFailure(
            "incomplete-reference-state",
            "Incomplete analysis output",
          );
        const ret = core._vpa_drain();
        if (ret < 0) throw coreFailure(ret, "Analysis drain failed");
        if (ret === 2) continue;
        drained = true;
        continue;
      }
      if (
        packet.size > BUDGET.packetBytes ||
        (options.stream || options.viewport ? sinceOutputBytes : packetBytes) + packet.size > BUDGET.inputBytes
      )
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis input budget exceeded",
        );
      const bytes = await input.readUnit(packet),
        evidence = inspectPacketPicture(input.codec, description, bytes);
      if (options.stream || desired.has(packet.au)) nalus.set(packet.au, readNalus(input.codec, description, bytes));
      if (!evidence.singlePicture)
        throw new AnalysisFailure(
          "unsupported-picture-layout",
          `Unsupported picture layout: ${evidence.reason}`,
        );
      if (options.stream) {
        const group = gopForAu(groups, packet.au);
        if (packet.au === group.startAu) group.anchor = evidence.closedRandomAccess ? 'closed' : 'dependent';
      }
      pointer = core._malloc(bytes.length);
      if (!pointer)
        throw new AnalysisFailure(
          "resource-limit",
          "Analysis heap budget exceeded",
        );
      try {
        core.HEAPU8.set(bytes, pointer);
        const ptsKnown = packet.timing?.pts != null || input.pictureOrderTiming === true;
        if (input.rawTiming && !ptsKnown)
          throw new AnalysisFailure('ambiguous-picture-identity', 'Derived packet time cannot stand in for original container PTS');
        if (packet.dts === null && !input.rawTiming)
          throw new AnalysisFailure('internal-error', 'Unknown packet clocks require the explicit feed-known contract');
        const ret = input.rawTiming
          ? core._vpa_feed_known(pointer, bytes.length, packet.pts, packet.dts ?? 0,
              (ptsKnown ? 1 : 0) | (packet.timing?.dts != null ? 2 : 0), packet.au)
          : core._vpa_feed(pointer, bytes.length, packet.pts, packet.dts ?? 0, packet.au);
        if (ret === 2) continue;
        if (ret < 0) throw coreFailure(ret, "Analysis packet failed");
      } finally {
        core._free(pointer);
      }
      count++; sinceOutputPackets++;
      packetBytes += packet.size; sinceOutputBytes += packet.size;
      cursor++;
      // Cooperative cancel/checkpoint outside synchronous WASM; hard cancellation
      // terminates the isolated worker. No producer advances while take is pending.
      if (performance.now() >= nextCheckpointAt) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        nextCheckpointAt = performance.now() + 8;
      }
    }
  } finally {
    if (opened || selectedPrediction) core._vpa_close();
    if (!options.keepInput) input.close();
  }
}

/** Exact blocks and explicit VVC viewport products can use a private fast attempt.
 * Other summary, range, legacy and viewport work keeps full publication.
 * A late pixel requirement discards their owners and opens a new full decoder
 * at the very same syntax-proven anchor. The input/index identities never change.
 * A VVC viewport can reuse the closed-anchor preroll verified by input.plan.
 * HEVC and VVC both admit the attempt once the core exposes the execution
 * extension and the anchor proof holds; the core decides config eligibility. */
async function runPicture(...args: Parameters<typeof runPictureAttempt>): Promise<AnalysisOutput> {
  const [reader, target, factory, buildId, signal, options = {}] = args;
  const vvcViewport = options.viewport && options.input?.codec === 'vvc' && !!target.product;
  if (options.stream || (!vvcViewport && (target.product !== 'blocks' || options.viewport ||
      options.desiredAus || options.endSourcePtsUs !== undefined)))
    return runPictureAttempt(reader,target,factory,buildId,signal,{...options,executionMode:0});
  const input = options.input ?? await openAnalysisInput(reader, signal, false,
    {sourceVersion:target.sourceVersion,indexIdentity:target.indexIdentity});
  try {
    const planned = await input.plan(target);
    const policy = options.executionPolicy ?? executionPolicy();
    let core = coreForInput(factory, input.codec), fast = false, decodeEnd: number | undefined;
    if ((input.codec === 'hevc' || input.codec === 'vvc') && input.indexComplete && !policy.full) {
      const group = gopForAu(groupAnalysisGops(input.packets), planned.target.au);
      // Do not start a no-pixels DPB from a container-key/open-GOP guess.
      const bounded = vvcViewport || planned.start === group.startAu;
      if (bounded) {
        const anchor = input.packets[planned.start];
        if (anchor.size > BUDGET.packetBytes) throw new AnalysisFailure('resource-limit','Analysis anchor budget exceeded');
        const proof = inspectPacketPicture(input.codec,input.configurations[anchor.configuration],await input.readUnit(anchor));
        if (proof.singlePicture && proof.closedRandomAccess) {
          if (typeof core === 'function') core = await core();
          signal.throwIfAborted();
          fast = hasExecutionExtension(core);
          if (fast && !vvcViewport) decodeEnd = group.endAu;
        }
      }
    }
    let actual = typeof core === 'function' ? undefined : core;
    const instance = typeof core === 'function' ? async () => actual = await core() : core;
    return await executeAnalysisAttempt({fast,policy,signal,publish:options.onResult,
      event: (event,bytes) => { if(typeof actual?.[EXECUTION_EVENT] === 'function')actual[EXECUTION_EVENT](event,bytes); },
      attempt: (executionMode,publish,onExecution,reserve) => runPictureAttempt(reader,target,instance,buildId,signal,
        {...options,input,planned,decodeEnd,keepInput:true,executionMode,onResult:publish,onExecution,reserve})});
  } finally { if (!options.keepInput) input.close(); }
}

function reusableResult(hit: AnalysisOutput, codec: AnalysisResult['codec'], buildId: string, picture: SourcePictureKey, pts: number, target: Pick<AnalysisTarget,'product'|'indexIdentity'>): boolean {
  try {
    validateOutput(hit);
    return (isProduct(hit) ? hit.product === target.product && JSON.stringify(hit.indexIdentity) === JSON.stringify(analysisIndexIdentity(target.indexIdentity)) : target.product === undefined) && hit.confidence === 'exact' && hit.codec === codec && hit.buildId === buildId &&
      hit.recipe === ANALYSIS_RECIPE && hit.analyzerVersion === ANALYZER_VERSION &&
      pictureId(hit.picture) === pictureId(picture) && hit.sourcePtsUs === pts &&
      hit.capabilities.blocks === 'ready' && hit.capabilities.modes === 'ready' &&
      hit.quality !== undefined;
  } catch { return false; }
}

/** One bounded decoder session publishes picture chunks incrementally. The
 * consumer callback is awaited before production advances (backpressure). */
async function runRange(
  reader: AnalysisReader,
  target: AnalysisRangeTarget,
  source: AnalysisCoreSource,
  buildId: string,
  signal: AbortSignal,
  onResult: (result: AnalysisOutput) => Promise<void>,
  cached?: (picture: SourcePictureKey) => Promise<AnalysisOutput | null>,
) {
  validateRange(target);
  const execution = executionPolicy();
  // Reuse this independent metadata plan across all picture chunks; the
  // decoder session owns its reader and closes it on success or failure.
  const input = await openAnalysisInput(reader, signal, false, {sourceVersion:target.sourceVersion,indexIdentity:target.indexIdentity});
  let core = coreForInput(source, input.codec);
  const missing = new Set<number>();
  let lastCached: AnalysisOutput | undefined;
  try {
    const matches = input.packets
      .filter(
        (p) =>
          p.pts >= target.firstPtsUs + target.startUs &&
          p.pts < target.firstPtsUs + target.endUs,
      )
      .sort((a, b) => a.pts - b.pts);
    if (
      !matches.length ||
      matches.length > 32 ||
      new Set(matches.map((p) => p.pts)).size !== matches.length
    )
      throw new AnalysisFailure(
        matches.length > 32 ? "resource-limit" : "ambiguous-picture-identity",
        "Missing, ambiguous or oversized analysis range",
      );
    // Metadata enumerates every expected picture: cached points alone never
    // prove interval coverage. Keep only missing ordinals, not 32 block arrays.
    for (const packet of matches) {
      signal.throwIfAborted();
      const picture = input.picture(packet, target.sourceVersion);
      const hit = await cached?.(picture);
      signal.throwIfAborted();
      const reusable = hit && reusableResult(hit, input.codec, buildId, picture, packet.pts, target);
      if (hit && reusable) { await onResult(hit); signal.throwIfAborted(); lastCached = hit; }
      else { missing.add(packet.au); }
    }
    if (!missing.size) { input.close(); return lastCached!; }
    // A factory keeps WASM allocation out of entirely cached range requests.
    if (typeof core === 'function') core = await core();
    signal.throwIfAborted();
  } catch (error) {
    input.close();
    throw error;
  }
  // A bounded interval may span configuration/recovery boundaries. Reopen only
  // decoder state while retaining this independently owned metadata reader.
  let last = lastCached;
  try {
    const groups = groupAnalysisGops(input.packets);
    const segments: number[][] = [];
    for (const packet of input.packets) {
      if (!missing.has(packet.au)) continue;
      const group = gopForAu(groups, packet.au);
      const previous = segments.at(-1);
      const previousGroup = previous && gopForAu(groups, previous[0]);
      if (!previous || previousGroup!.configuration !== group.configuration ||
          input.packets.slice(previous[0] + 1, packet.au + 1).some(p => p.discontinuity)) segments.push([packet.au]);
      else previous.push(packet.au);
    }
    for (const aus of segments) {
      const packet = input.packets[aus[0]];
      last = await runPicture(reader, { product: target.product, indexIdentity: target.indexIdentity, sourceVersion: target.sourceVersion,
        sourcePtsUs: packet.pts, normalizedMediaUs: Math.max(0, packet.pts - target.firstPtsUs) },
        core, buildId, signal, { input, keepInput: true, desiredAus: new Set(aus), onResult, executionPolicy:execution });
    }
    return last!;
  } finally { input.close(); }

}

/** Reconstruct coverage from validated picture chunks; skip only cache-covered
 * groups with a verified safe continuation. Misses retain continuous decode. */
async function runStream(
  reader: AnalysisReader, target: AnalysisStreamTarget, source: AnalysisCoreSource, buildId: string,
  signal: AbortSignal, onResult: (result: AnalysisOutput) => Promise<void>,
  onProgress: (progress: StreamProgress) => Promise<void>,
  frontier?: () => Promise<AnalysisIndexFrontier>,
  cached?: (picture: SourcePictureKey) => Promise<AnalysisOutput | null>,
  onPlan?: (plan:DemandPlan)=>void,
) {
  validateStream(target);
  if (target.window) {
    // Bounded GOP selection needs a sealed metadata index. Keep this wait
    // observable and cancellable; full-film streams still consume sealed prefixes.
    if (frontier) {
      const started = performance.now(); let previous = -1;
      try {
        while (true) {
          signal.throwIfAborted();
          const index = await frontier();
          if (typeof index.complete !== 'boolean' || (index.packets === null ? !index.complete : !Number.isSafeInteger(index.packets) || index.packets < previous || index.packets > 250000))
            throw new AnalysisFailure('incomplete-reference-state', 'Invalid viewport index frontier');
          previous = index.packets ?? previous;
          if (index.complete) break;
          await onProgress({ pictures: 0, totalPictures: null, totalUs: target.window.endUs - target.window.startUs, checkedUs: 0, indexComplete: false, waitingForIndex: true });
          signal.throwIfAborted();
          if (performance.now() - started > 120000) throw new AnalysisFailure('resource-limit', 'Viewport index stalled');
          await new Promise<void>((resolve, reject) => {
            const abort = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 20);
            signal.addEventListener('abort', abort, { once: true });
          });
        }
      } catch (error) { reader.close(); throw error; }
    }
    const input = await openAnalysisInput(reader, signal, false, {
      sourceVersion: target.sourceVersion, indexIdentity: target.indexIdentity, perOutputBudget: true,
    });
    const core = coreForInput(source, input.codec);
    try {
      const demandPlan=makeDemandPlan(input.packets,target,buildId); if(demandPlan)onPlan?.(demandPlan);
      const groups = viewportAnalysisGops(input.packets, target.firstPtsUs, target.window);
      const totalPictures = groups.reduce((count, group) => count + group.endAu - group.startAu, 0);
      if (!totalPictures || totalPictures > 250000) throw new AnalysisFailure('resource-limit', 'Empty or oversized analysis viewport');
      const totalUs = target.window.endUs - target.window.startUs;
      let pictures = 0, last: AnalysisOutput | undefined;
      let missingOutput: MissingDecodedPictures | undefined;
      const progress = () => onProgress({ pictures, totalPictures, totalUs, checkedUs: pictures === totalPictures ? totalUs : Math.min(totalUs - 1, Math.floor(totalUs * pictures / totalPictures)), indexComplete: true, waitingForIndex: false });
      await progress();
      const execution = executionPolicy();
      for (const group of groups) {
        const first = input.packets[group.startAu];
        if (first.size > BUDGET.packetBytes) throw new AnalysisFailure('resource-limit', 'Analysis packet budget exceeded');
        const evidence = inspectPacketPicture(input.codec, input.configurations[group.configuration], await input.readUnit(first));
        group.anchor = evidence.closedRandomAccess ? 'closed' : 'dependent';
        const publish = async (result: AnalysisOutput) => {
          last = { ...result, gop: { ...group } };
          await onResult(last); signal.throwIfAborted(); input.acknowledge?.(); pictures++; await progress();
        };
        const missing = new Set<number>();
        for (let au = group.startAu; au < group.endAu; au++) {
          signal.throwIfAborted();
          const packet = input.packets[au], picture = input.picture(packet, target.sourceVersion), hit = await cached?.(picture);
          if (hit && reusableResult(hit, input.codec, buildId, picture, packet.pts, target)) await publish(hit);
          else missing.add(au);
        }
        if (missing.size) {
          const packet = input.packets[missing.values().next().value!];
          try {
            await runPicture(reader, { product: target.product, indexIdentity: target.indexIdentity, sourceVersion: target.sourceVersion,
              sourcePtsUs: packet.pts, normalizedMediaUs: Math.max(0, packet.pts - target.firstPtsUs) }, core, buildId, signal,
              { input, keepInput: true, viewport: true, desiredAus: missing, onResult: publish, executionPolicy: execution });
          } catch (error) {
            // A decoder can omit an early reordered picture while correctly
            // producing the rest. Keep later GOPs available without claiming
            // full coverage or substituting a neighboring picture.
            if (!(error instanceof MissingDecodedPictures)) throw error;
            missingOutput ??= error;
          }
        }
      }
      if (pictures !== totalPictures) throw missingOutput ?? new AnalysisFailure('incomplete-reference-state', 'Incomplete viewport GOP coverage');
      return last!;
    } finally { input.close(); }
  }
  let latest: StreamProgress = { pictures: 0, totalPictures: 0, checkedUs: 0, totalUs: target.durationUs, indexComplete: false };
  const report = async (progress: StreamProgress) => { latest = progress; await onProgress(progress); };
  const input = await openAnalysisInput(reader, signal, true, {  sourceVersion:target.sourceVersion,indexIdentity:target.indexIdentity,frontier,
    waiting: async waitingForIndex => { await report({ ...latest, waitingForIndex }); } });
  const first = input.packets[0];
  const core = coreForInput(source, input.codec, input.configurations[first.configuration]);
  const pictureTarget = { product: target.product, indexIdentity: target.indexIdentity, sourceVersion: target.sourceVersion,
    sourcePtsUs: first.pts, normalizedMediaUs: Math.max(0, first.pts - target.firstPtsUs) };
  const streamOptions = { input, sequential: true, stream: target, onResult, onProgress: report, cached };
  const total = input.totalPackets;
  // A completed picture has passed its AU's pixel checks (including suffix SEI)
  // and reference work. A later full replay can preserve that verified prefix.
  const progressive = (target.product === 'summary' || target.product === 'blocks') && (input.codec === 'vvc' || input.codec === 'hevc');
  if (progressive && !input.acknowledge && (input.indexIntegrity === undefined || input.indexIntegrity === 'complete')) {
    try {
      if (!input.indexComplete && total !== null && (!frontier || (await frontier()).complete)) {
        signal.throwIfAborted();
        await input.ensure?.(total);
      }
      if (input.indexComplete && first.size <= BUDGET.packetBytes) {
        const proof = inspectPacketPicture(input.codec, input.configurations[first.configuration], await input.readUnit(first));
        signal.throwIfAborted();
        if (proof.singlePicture && proof.closedRandomAccess) {
          // Retain only AU identities, never packed results. The existing
          // awaited publication remains the producer's backpressure boundary.
          const committed = new Set<number>();
          let consumerFailed = false;
          let selectedFast = false;
          let instance: AnalysisWasmCore | undefined;
          const factory = core;
          const load = async () => instance ??= typeof factory === 'function' ? await factory() : factory;
          const callConsumer = async <T,>(deliver: (value: T) => Promise<void>, value: T) => {
            try { await deliver(value); }
            catch (error) { consumerFailed = true; throw error; }
          };
          const publish = async (value: AnalysisOutput) => {
            const au = value.picture.au;
            if (committed.has(au)) return;
            await callConsumer(onResult, value);
            committed.add(au);
          };
          const progress = async (value: StreamProgress) => {
            if (value.pictures < committed.size || value.checkedUs < latest.checkedUs) return;
            await callConsumer(report, value);
          };
          const attempt = (executionMode: 0 | 1) => runPictureAttempt(reader, pictureTarget, load, buildId, signal, {
            ...streamOptions, keepInput: true, executionMode, onResult: publish, onProgress: progress,
            onExecution: fast => { selectedFast = fast; instance?.[EXECUTION_EVENT]?.(fast ? 'fast-open' : 'full-open'); },
          });
          try { return await attempt(1); }
          catch (error) {
            signal.throwIfAborted();
            if (consumerFailed || !selectedFast || !(error instanceof RetryFullAnalysis) ||
                error.reason !== 'decoder-requires-pixels') throw error;
            instance?.[EXECUTION_EVENT]?.('fallback');
          }
          return await attempt(0);
        }
      }
      return await runPicture(reader, pictureTarget, core, buildId, signal, { ...streamOptions, keepInput: true });
    } finally { input.close(); }
  }
  return runPicture(reader, pictureTarget, core, buildId, signal, streamOptions);
}

// Legacy defaults remain source-compatible. Products are explicit opt-in.
type Legacy<T> = T & { product?: undefined };
type PictureCall<T extends AnalysisTarget> = [reader: AnalysisReader, target: T, core: AnalysisCoreSource, buildId: string, signal: AbortSignal];
export function analyzePicture(...args: PictureCall<AnalysisTarget & { product: PredictionProduct }>): Promise<AnalysisPredictions>;
export function analyzePicture(...args: PictureCall<AnalysisTarget & { product: 'blocks' }>): Promise<AnalysisProduct>;
export function analyzePicture(...args: [
  ...PictureCall<Legacy<AnalysisTarget>>, options?: Parameters<typeof runPicture>[5],
]): Promise<AnalysisResult>;
export function analyzePicture(...args: Parameters<typeof runPicture>) { return runPicture(...args); }

type Delivery<T, R extends AnalysisOutput> = [
  reader: AnalysisReader, target: T, core: AnalysisCoreSource, buildId: string, signal: AbortSignal, onResult: (result: R) => Promise<void>,
];
type LegacyRange = [...Delivery<Legacy<AnalysisRangeTarget>, AnalysisResult>, cached?: (picture: SourcePictureKey) => Promise<AnalysisResult | null>];
type LegacyStream = [
  ...Delivery<Legacy<AnalysisStreamTarget>, AnalysisResult>, onProgress: (progress: StreamProgress) => Promise<void>,
  frontier?: () => Promise<AnalysisIndexFrontier>, cached?: (picture: SourcePictureKey) => Promise<AnalysisResult | null>,
  onPlan?: (plan: DemandPlan) => void,
];
type RangeCall = Parameters<typeof runRange>;
type StreamCall = Parameters<typeof runStream>;

function legacyRequest(args: RangeCall | StreamCall | LegacyRange | LegacyStream): args is LegacyRange | LegacyStream {
  return args[1].product === undefined;
}
function deliverBlocks(deliver: (frame: AnalysisResult) => Promise<void>) {
  return (value: AnalysisOutput) => {
    if (isProduct(value)) throw new AnalysisFailure('internal-error', 'Expected decoded analysis blocks');
    return deliver(value);
  };
}

export function analyzeRange(...args: LegacyRange): Promise<AnalysisResult>;
export function analyzeRange(...args: RangeCall): Promise<AnalysisOutput>;
export function analyzeRange(...args: LegacyRange | RangeCall) {
  if (!legacyRequest(args)) return runRange(...args);
  const [reader, target, core, buildId, signal, onResult, cached] = args;
  return runRange(reader, target, core, buildId, signal, deliverBlocks(onResult), cached);
}

export function analyzeStream(...args: LegacyStream): Promise<AnalysisResult>;
export function analyzeStream(...args: StreamCall): Promise<AnalysisOutput>;
export function analyzeStream(...args: LegacyStream | StreamCall) {
  if (!legacyRequest(args)) return runStream(...args);
  const [reader, target, core, buildId, signal, onResult, ...rest] = args;
  return runStream(reader, target, core, buildId, signal, deliverBlocks(onResult), ...rest);
}
