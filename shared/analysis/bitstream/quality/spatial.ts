import { encodeBase64 } from '../../../utils/base64.ts';
import type { AnalysisBlock, AnalysisResult } from '../contract.ts';
import { QUALITY_ALGORITHM, QUALITY_CAUSES, QUALITY_SEVERITIES, QUALITY_THRESHOLDS } from './model.ts';
import type { BlockTemporalHint, FrameBlockQuality, PictureQualitySummary, QualityCause, QualitySeverity, WorstQualityBlock } from './model.ts';
import { clamp, codecParams, qualitySeverity, round1, round4, scoreToMos, unsupportedPictureQuality } from './scoring.ts';

type FrameQualityInput = Pick<AnalysisResult, 'codec' | 'width' | 'height' | 'confidence' | 'capabilities' | 'qp' | 'blockDepth'>;

function tileGridDimensions(width: number, height: number): { cols: number; rows: number } {
  const maxCols = Math.max(1, Math.min(20, width >> 2));
  const maxRows = Math.max(1, Math.min(20, height >> 2));
  const aspect = width / Math.max(1, height);
  let cols = Math.round(Math.sqrt(144 * aspect));
  cols = clamp(cols, Math.min(4, maxCols), maxCols);
  let rows = Math.round(144 / Math.max(1, cols));
  rows = clamp(rows, Math.min(4, maxRows), maxRows);
  while (cols * rows > 160 && (cols > 4 || rows > 4)) {
    if (cols >= rows && cols > 4) cols--;
    else if (rows > 4) rows--;
    else break;
  }
  return { cols, rows };
}

function tilePumpingForBlock(
  x: number, y: number, w: number, h: number,
  frameWidth: number, frameHeight: number,
  hint: BlockTemporalHint | null | undefined,
): number {
  if (!hint || !hint.cols || !hint.rows || hint.tilePumping.length !== hint.cols * hint.rows) return 0;
  const c0 = clamp(Math.floor(x * hint.cols / frameWidth), 0, hint.cols - 1);
  const c1 = clamp(Math.floor((x + w - 1) * hint.cols / frameWidth), c0, hint.cols - 1);
  const r0 = clamp(Math.floor(y * hint.rows / frameHeight), 0, hint.rows - 1);
  const r1 = clamp(Math.floor((y + h - 1) * hint.rows / frameHeight), r0, hint.rows - 1);
  let sum = 0, peak = 0, n = 0;
  for (let r = r0; r <= r1; r++) {
    const off = r * hint.cols;
    for (let c = c0; c <= c1; c++) {
      const v = hint.tilePumping[off + c];
      sum += v;
      if (v > peak) peak = v;
      n++;
    }
  }
  return n ? 0.55 * (sum / n) + 0.45 * peak : 0;
}

export function computeQualityCore(
  frame: FrameQualityInput,
  count: number,
  at: (index: number) => AnalysisBlock,
  retainArrays: boolean,
  temporal?: BlockTemporalHint | null,
): { summary: PictureQualitySummary; detail?: Omit<FrameBlockQuality, 'summary'> } {
  if (frame.confidence !== 'exact' || frame.capabilities.qp !== 'ready' || !count || frame.width % 4 || frame.height % 4) {
    return { summary: unsupportedPictureQuality() };
  }

  const cols = frame.width / 4;
  const rows = frame.height / 4;
  const cells = new Int32Array(cols * rows);
  cells.fill(-1);

  const bx = new Uint16Array(count);
  const by = new Uint16Array(count);
  const bw = new Uint16Array(count);
  const bh = new Uint16Array(count);
  const bqp = new Int16Array(count);
  const bmode = new Uint8Array(count); // 0=intra, 1=inter, 2=skip
  const bdepth = new Int8Array(count);
  const bsplit = new Float32Array(count);
  const hasBits = frame.capabilities.bits === 'ready';
  const bbits = hasBits ? new Uint32Array(count) : null;

  for (let i = 0; i < count; i++) {
    const block = at(i);
    if (block.qp === null) return { summary: unsupportedPictureQuality() };
    bx[i] = block.x;
    by[i] = block.y;
    bw[i] = block.width;
    bh[i] = block.height;
    bqp[i] = block.qp;
    bmode[i] = block.mode === 'intra' ? 0 : block.mode === 'inter' ? 1 : 2;
    const depth = block.depth ?? -1;
    bdepth[i] = depth;
    const area = block.width * block.height;
    bsplit[i] = clamp((7 - Math.log2(area)) / 3 + (depth >= 2 ? 0.15 * (depth - 1) : 0), 0, 1);
    if (bbits) bbits[i] = block.bits ?? 0;

    const c0 = block.x >> 2;
    const c1 = (block.x + block.width) >> 2;
    const r0 = block.y >> 2;
    const r1 = (block.y + block.height) >> 2;
    for (let r = r0; r < r1; r++) {
      cells.fill(i, r * cols + c0, r * cols + c1);
    }
  }

  const { q0, qMid, qSpan } = codecParams(frame.codec, frame.qp.bitDepth);
  const totalPixels = frame.width * frame.height;
  // Higher display resolution mildly masks fine transform quantization relative to 360p baseline.
  const resScale = clamp(1.06 - 0.05 * Math.log2(Math.max(1, totalPixels / (640 * 360))), 0.88, 1.10);
  // QStep Hill curve: quantization step doubles every +6 QP (ITU-T P.1204.3-style perceptual mapping).
  const hillGamma = 1.45;
  const hill = (qp: number) => {
    const r = Math.pow(2, ((qp - qMid) / 6) * hillGamma);
    return r / (1 + r);
  };
  const h0 = hill(q0);
  const hNorm = 1 / Math.max(1e-6, 1 - h0);

  const { cols: tCols, rows: tRows } = tileGridDimensions(frame.width, frame.height);
  const tileCount = tCols * tRows;
  const tileArea = new Float64Array(tileCount);
  const tileQpSum = new Float64Array(tileCount);
  const tileDegSum = new Float64Array(tileCount);
  const tileCompSum = new Float64Array(tileCount);
  const tileSkipArea = new Float64Array(tileCount);
  const tileIntraArea = new Float64Array(tileCount);
  const tileInterArea = new Float64Array(tileCount);

  const degradationArr = retainArrays ? new Float32Array(count) : null;
  const severityArr = retainArrays ? new Uint8Array(count) : null;
  const causeArr = retainArrays ? new Uint8Array(count) : null;
  const quantArr = retainArrays ? new Float32Array(count) : null;
  const blockArr = retainArrays ? new Float32Array(count) : null;
  const blurArr = retainArrays ? new Float32Array(count) : null;
  const starveArr = retainArrays ? new Float32Array(count) : null;
  const pumpArr = retainArrays ? new Float32Array(count) : null;

  const tiers: Record<QualitySeverity, { count: number; pixels: number }> = {
    good: { count: 0, pixels: 0 },
    mild: { count: 0, pixels: 0 },
    moderate: { count: 0, pixels: 0 },
    severe: { count: 0, pixels: 0 },
  };
  const pumpingBlocks = { count: 0, pixels: 0 };
  // 101-bin integer degradation pixel histogram computes exact worst-10% spatial hotspot in O(blocks).
  const degHist = new Float64Array(101);

  let sumDeg = 0;
  let sumQuant = 0;
  let sumBlock = 0;
  let sumBlur = 0;
  let degradedPixels = 0;
  let severePixels = 0;
  let worstBlock: WorstQualityBlock | null = null;
  let worstArea = -1;

  for (let i = 0; i < count; i++) {
    const x = bx[i], y = by[i], w = bw[i], h = bh[i];
    const qp = bqp[i], mode = bmode[i];
    const area = w * h;
    const minSide = w < h ? w : h;
    const logArea = Math.log2(area);
    const ownSplit = bsplit[i];

    // 1. Inspect 4-connected neighborhood for partition complexity and seam artifacts.
    const c0 = x >> 2, c1 = (x + w) >> 2, r0 = y >> 2, r1 = (y + h) >> 2;
    let edgeSamples = 0;
    let qpDiffSum = 0;
    let qpDiffMax = 0;
    let sizeCliffSum = 0;
    let modeCliffSamples = 0;
    let nbSplitSum = 0;
    let nbActiveSamples = 0;

    const inspectNeighbor = (nb: number) => {
      if (nb < 0 || nb === i) return;
      edgeSamples++;
      const dq = Math.abs(qp - bqp[nb]);
      qpDiffSum += dq;
      if (dq > qpDiffMax) qpDiffMax = dq;
      const nbArea = bw[nb] * bh[nb];
      const logRatio = Math.abs(logArea - Math.log2(nbArea));
      if (logRatio >= 2) sizeCliffSum += logRatio - 1;
      if (bmode[nb] !== mode && (mode === 0 || bmode[nb] === 0)) modeCliffSamples++;
      nbSplitSum += bsplit[nb];
      if (bmode[nb] !== 2) nbActiveSamples++;
    };

    if (r0 > 0) {
      const rowOff = (r0 - 1) * cols;
      for (let c = c0; c < c1; c++) inspectNeighbor(cells[rowOff + c]);
    }
    if (r1 < rows) {
      const rowOff = r1 * cols;
      for (let c = c0; c < c1; c++) inspectNeighbor(cells[rowOff + c]);
    }
    if (c0 > 0) {
      for (let r = r0; r < r1; r++) inspectNeighbor(cells[r * cols + (c0 - 1)]);
    }
    if (c1 < cols) {
      for (let r = r0; r < r1; r++) inspectNeighbor(cells[r * cols + c1]);
    }

    const meanQpDiff = edgeSamples ? qpDiffSum / edgeSamples : 0;
    const meanSizeCliff = edgeSamples ? sizeCliffSum / edgeSamples : 0;
    const modeCliffRatio = edgeSamples ? modeCliffSamples / edgeSamples : 0;
    const nbSplit = edgeSamples ? nbSplitSum / edgeSamples : ownSplit;
    const nbActive = edgeSamples ? nbActiveSamples / edgeSamples : (mode === 2 ? 0 : 1);
    const complexity = clamp(0.55 * ownSplit + 0.30 * nbSplit + 0.15 * nbActive, 0, 1);

    // 2. QStep perceptual quantization with bit-depth calibration & texture visual masking.
    const qExcess = Math.max(0, qp - q0);
    const rawQuant = qExcess <= 0 ? 0 : 100 * clamp((hill(qp) - h0) * hNorm, 0, 1) * resScale;
    const maskingScale = 1.04 - 0.10 * complexity;
    const modeQuantScale = mode === 0 && qExcess > 6 ? 1.06 : 1.0;
    const quantization = clamp(rawQuant * maskingScale * modeQuantScale, 0, 100);

    // 3. Spatial blocking, banding & seam discontinuity.
    const coarseFactor = minSide >= 32 ? 1.0 : minSide >= 16 ? 0.72 : minSide >= 8 ? 0.30 : 0.12;
    const flatBoost = 1.0 + 0.18 * (1 - complexity);
    const selfBlocking = qExcess > 4 ? clamp(((qExcess - 4) / (qSpan - 2)) * 52 * coarseFactor * flatBoost, 0, 62) : 0;
    const qpGate = clamp((qp - (q0 - 4)) / 18, 0.15, 1.15);
    const seamJump = (Math.max(0, meanQpDiff - 1.5) * 4.8 + Math.max(0, qpDiffMax - 3) * 3.1) * qpGate;
    const partitionSeam = (meanSizeCliff * 7.5 + modeCliffRatio * 10) * clamp(qExcess / 22, 0, 1);
    const blocking = clamp(selfBlocking + seamJump + partitionSeam, 0, 100);

    // 4. Complexity-aware detail collapse / blur & bit starvation (avoids penalizing flat sky skips).
    let blur = 0;
    let starvation = 0;
    const targetBpp = 0.03 + 0.22 * complexity;
    if (bbits) {
      const bits = bbits[i];
      const bpp = bits / area;
      if (qExcess > 3) {
        const qRamp = clamp((qExcess - 3) / (qSpan - 2), 0, 1.2);
        const deficit = clamp(1 - bpp / targetBpp, 0, 1);
        if (bits === 0 && mode === 2) {
          // Flat uniform skip regions are naturally static; only active/complex regions smear under zero-bit skip.
          const activityGate = clamp(0.16 + 0.96 * complexity, 0.16, 1.0);
          blur = clamp(qRamp * 64 * activityGate, 0, 90);
        } else if (bits === 0 && mode !== 2) {
          // Non-skip coded block with zero residual bits at elevated QP -> coefficient deadzoning.
          starvation = clamp(qRamp * (58 + 34 * complexity), 0, 96);
          blur = clamp(starvation * 0.85, 0, 92);
        } else {
          blur = clamp(qRamp * deficit * (40 + 48 * complexity), 0, 96);
          if (complexity >= 0.45 && bpp < 0.08 && qExcess >= 8) {
            starvation = clamp(qRamp * deficit * 90, 0, 98);
          } else if (bpp < 0.02 && qExcess >= 10 && complexity >= 0.2) {
            starvation = clamp(qRamp * deficit * 74, 0, 94);
          }
        }
      }
    } else if (qExcess > 4) {
      const qRamp = clamp((qExcess - 4) / (qSpan - 2), 0, 1.2);
      if (mode === 2) blur = clamp(qRamp * 56 * clamp(0.18 + 0.92 * complexity, 0.18, 1.0), 0, 88);
      else blur = clamp(qRamp * (36 + 42 * complexity), 0, 90);
    }

    const effectiveBlur = blur > starvation ? blur : starvation;
    const peakFactor = Math.max(quantization, blocking, effectiveBlur);
    const spatialDeg = round1(clamp(
      0.52 * quantization + 0.24 * blocking + 0.24 * effectiveBlur + 0.15 * Math.max(0, peakFactor - 42),
      0,
      100,
    ));

    // Accumulate compact spatial tile fingerprint (purely from this frame's spatial values).
    const tc0 = clamp(Math.floor(x * tCols / frame.width), 0, tCols - 1);
    const tc1 = clamp(Math.floor((x + w - 1) * tCols / frame.width), tc0, tCols - 1);
    const tr0 = clamp(Math.floor(y * tRows / frame.height), 0, tRows - 1);
    const tr1 = clamp(Math.floor((y + h - 1) * tRows / frame.height), tr0, tRows - 1);
    for (let tr = tr0; tr <= tr1; tr++) {
      const ty0 = Math.floor(tr * frame.height / tRows), ty1 = Math.floor((tr + 1) * frame.height / tRows);
      const oy = Math.max(0, Math.min(y + h, ty1) - Math.max(y, ty0));
      if (!oy) continue;
      for (let tc = tc0; tc <= tc1; tc++) {
        const tx0 = Math.floor(tc * frame.width / tCols), tx1 = Math.floor((tc + 1) * frame.width / tCols);
        const ox = Math.max(0, Math.min(x + w, tx1) - Math.max(x, tx0));
        const overlap = ox * oy;
        if (!overlap) continue;
        const idx = tr * tCols + tc;
        tileArea[idx] += overlap;
        tileQpSum[idx] += qp * overlap;
        tileDegSum[idx] += spatialDeg * overlap;
        tileCompSum[idx] += complexity * overlap;
        if (mode === 2) tileSkipArea[idx] += overlap;
        else if (mode === 0) tileIntraArea[idx] += overlap;
        else tileInterArea[idx] += overlap;
      }
    }

    // Optional overlay fusion with continuous cross-frame breathing/pumping map.
    const pumping = round1(tilePumpingForBlock(x, y, w, h, frame.width, frame.height, temporal));
    const degradation = temporal && pumping > 0
      ? round1(clamp(Math.max(spatialDeg, 0.35 * spatialDeg + 0.72 * pumping), 0, 100))
      : spatialDeg;
    const severity = qualitySeverity(degradation);
    const sevIndex = QUALITY_SEVERITIES.indexOf(severity);

    let cause: QualityCause = 'none';
    if (degradation >= QUALITY_THRESHOLDS.mild) {
      const candidates: readonly [QualityCause, number][] = [
        ['quantization', quantization],
        ['blocking', blocking * 1.05],
        ['starvation', starvation * 1.08],
        ['blur', blur],
        ['pumping', pumping >= QUALITY_THRESHOLDS.pumpingBlock ? pumping * 1.12 : 0],
      ];
      let bestScore = -1;
      for (const [name, value] of candidates) {
        if (value > bestScore) { bestScore = value; cause = name; }
      }
    }
    const causeIndex = QUALITY_CAUSES.indexOf(cause);

    if (degradationArr) {
      degradationArr[i] = degradation;
      severityArr![i] = sevIndex;
      causeArr![i] = causeIndex;
      quantArr![i] = round1(quantization);
      blockArr![i] = round1(blocking);
      blurArr![i] = round1(blur);
      starveArr![i] = round1(starvation);
      pumpArr![i] = pumping;
    }

    tiers[severity].count++;
    tiers[severity].pixels += area;
    if (pumping >= QUALITY_THRESHOLDS.pumpingBlock) {
      pumpingBlocks.count++;
      pumpingBlocks.pixels += area;
    }
    sumDeg += spatialDeg * area;
    sumQuant += quantization * area;
    sumBlock += blocking * area;
    sumBlur += effectiveBlur * area;
    if (degradation >= QUALITY_THRESHOLDS.moderate) degradedPixels += area;
    if (degradation >= QUALITY_THRESHOLDS.severe) severePixels += area;
    degHist[Math.min(100, Math.round(spatialDeg))] += area;

    if (!worstBlock || degradation > worstBlock.degradation ||
      (degradation === worstBlock.degradation && (area > worstArea ||
        (area === worstArea && (y < worstBlock.y || (y === worstBlock.y && x < worstBlock.x)))))) {
      worstArea = area;
      worstBlock = { x, y, width: w, height: h, degradation, cause, severity };
    }
  }

  // Pack deterministic tile fingerprint (3 bytes/tile):
  // [0]: (domMode << 6) | qp6, [1]: spatialDeg (0..100), [2]: (skipNib << 4) | compNib.
  const packedTiles = new Uint8Array(tileCount * 3);
  for (let t = 0; t < tileCount; t++) {
    const a = tileArea[t] || 1;
    const qpByte = clamp(Math.round(tileQpSum[t] / a), 0, 63);
    const skipFrac = tileSkipArea[t] / a;
    const intraFrac = tileIntraArea[t] / a;
    const interFrac = tileInterArea[t] / a;
    const domMode = skipFrac >= 0.55 ? 0 : intraFrac >= 0.55 ? 2 : interFrac >= 0.55 ? 1 : 3;
    const degByte = clamp(Math.round(tileDegSum[t] / a), 0, 100);
    const skipNib = clamp(Math.round(skipFrac * 15), 0, 15);
    const compNib = clamp(Math.round((tileCompSum[t] / a) * 15), 0, 15);
    const off = t * 3;
    packedTiles[off] = (domMode << 6) | qpByte;
    packedTiles[off + 1] = degByte;
    packedTiles[off + 2] = (skipNib << 4) | compNib;
  }

  // Spatial hotspot pooling: pixel-area-weighted mean of the worst 10% of coded pixels.
  const hotspotTarget = Math.max(1, totalPixels * 0.10);
  let remaining = hotspotTarget;
  let hotspotSum = 0;
  for (let bin = 100; bin >= 0 && remaining > 0; bin--) {
    const px = degHist[bin];
    if (!px) continue;
    const take = px < remaining ? px : remaining;
    hotspotSum += bin * take;
    remaining -= take;
  }
  const hotspot = hotspotSum / hotspotTarget;
  const meanDeg = sumDeg / totalPixels;
  const frameDegradation = clamp(0.62 * meanDeg + 0.38 * hotspot, 0, 100);
  const score = round1(clamp(100 - frameDegradation, 0, 100));

  const summary: PictureQualitySummary = {
    algorithm: QUALITY_ALGORITHM,
    state: 'ready',
    score,
    mos: scoreToMos(score),
    degradedAreaRatio: round4(degradedPixels / totalPixels),
    severeAreaRatio: round4(severePixels / totalPixels),
    factors: {
      quantization: round1(sumQuant / totalPixels),
      blocking: round1(sumBlock / totalPixels),
      blur: round1(sumBlur / totalPixels),
      hotspot: round1(hotspot),
    },
    worstBlock,
    tiles: { cols: tCols, rows: tRows, data: encodeBase64(packedTiles) },
  };

  if (!retainArrays) return { summary };
  return {
    summary,
    detail: {
      degradation: degradationArr!,
      severityCode: severityArr!,
      causeCode: causeArr!,
      quantization: quantArr!,
      blocking: blockArr!,
      blur: blurArr!,
      starvation: starveArr!,
      pumping: pumpArr!,
      tiers,
      pumpingBlocks,
    },
  };
}

/** Pure deterministic per-picture NR subjective quality summary, computed directly over validated records. */
export function analyzePictureQuality(
  frame: FrameQualityInput,
  count: number,
  at: (index: number) => AnalysisBlock,
): PictureQualitySummary {
  return computeQualityCore(frame, count, at, false).summary;
}
