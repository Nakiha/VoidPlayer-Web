import { decodeBase64 } from '../../../utils/base64.ts';
import type { AnalysisResult } from '../contract.ts';
import { QUALITY_ALGORITHM, QUALITY_THRESHOLDS } from './model.ts';
import type { BlockTemporalHint, PictureQualitySummary, StreamingQualityFrame, StreamingQualitySummary } from './model.ts';
import { clamp, codecParams, round1, round2, round4, scoreToMos } from './scoring.ts';

export interface TemporalPictureMeta {
  frameType?: 'I' | 'P' | 'B' | null;
  referenceLevel?: number | null;
  codec?: AnalysisResult['codec'];
  bitDepth?: number;
}

export interface TemporalScorer {
  push: StreamingQualityAccumulator['push'];
  checkpoint(): TemporalScorer;
}

/**
 * Incremental continuous PTS-ordered temporal quality & breathing/pumping processor.
 * Tracks hierarchy-aware B-frame bias (suppressing normal Hierarchical-B sawtooth)
 * and a per-tile spatial-temporal state grid to catch both global keyframe pumping
 * and local static-background breathing while rejecting hard scene cuts.
 */
export class StreamingQualityAccumulator {
  /** Only a timeline needs rollback. A checkpoint copies the bounded tile and
   * reference state, never the film-length score lists required for summaries. */
  static timeline() {
    const acc = new StreamingQualityAccumulator();
    acc.timelineOnly = true;
    return acc.scorer();
  }
  private timelineOnly = false;
  private scorer(): TemporalScorer {
    return {
      push: this.push.bind(this),
      checkpoint: () => Object.assign(new StreamingQualityAccumulator(),
        structuredClone(this)).scorer(),
    };
  }

  private frameIndex = 0;
  private prevDetrendedScore: number | null = null;
  private anchorEma: number | null = null;
  private anchorQpEma: number | null = null;
  private anchorHasNonI = false;
  private readonly layerScoreBias = new Float64Array(8);
  private readonly layerQpBias = new Float64Array(8);
  private readonly layerSeen = new Uint8Array(8);

  private tileCols = 0;
  private tileRows = 0;
  private tileAnchorPrevQp: Float32Array | null = null;
  private tileAnchorEmaQp: Float32Array | null = null;
  private tileAnchorPrevDeg: Float32Array | null = null;
  private tileAnchorEmaDeg: Float32Array | null = null;
  private tileRefreshQp: Float32Array | null = null;
  private tileRefreshDeg: Float32Array | null = null;
  private tilePrevComp: Float32Array | null = null;
  private tilePrevSkip: Float32Array | null = null;
  private tilePrevMode: Uint8Array | null = null;
  private tileStaticRun: Uint16Array | null = null;
  private tilePulse: Float32Array | null = null;
  private tileOscEnergy: Float32Array | null = null;
  private tileLastJumpSign: Int8Array | null = null;
  private tileLastJumpFrame: Int32Array | null = null;

  private scored = 0;
  private unsupported = 0;
  private spatialScores: number[] = [];
  private streamingScores: number[] = [];
  private sumSpatial = 0;
  private sumStreaming = 0;
  private minSpatial = Infinity;
  private maxSpatial = -Infinity;
  private minStreaming = Infinity;
  private sumDrop = 0;
  private maxDrop = 0;
  private dropTransitions = 0;
  private flickerFrames = 0;
  private sumPumping = 0;
  private maxPumping = 0;
  private pumpingFrames = 0;
  private sumQuant = 0;
  private sumBlock = 0;
  private sumBlur = 0;
  private sumHotspot = 0;
  private maxQuant = 0;
  private maxBlock = 0;
  private maxBlur = 0;
  private maxHotspot = 0;
  private sumDegradedArea = 0;
  private maxDegradedArea = 0;
  private sumSevereArea = 0;
  private maxSevereArea = 0;
  private degradedFrames = 0;
  private severeFrames = 0;

  private resetTiles(cols: number, rows: number) {
    const n = cols * rows;
    this.tileCols = cols;
    this.tileRows = rows;
    this.tileAnchorPrevQp = new Float32Array(n);
    this.tileAnchorEmaQp = new Float32Array(n);
    this.tileAnchorPrevDeg = new Float32Array(n);
    this.tileAnchorEmaDeg = new Float32Array(n);
    this.tileRefreshQp = new Float32Array(n);
    this.tileRefreshDeg = new Float32Array(n);
    this.tilePrevComp = new Float32Array(n);
    this.tilePrevSkip = new Float32Array(n);
    this.tilePrevMode = new Uint8Array(n);
    this.tileStaticRun = new Uint16Array(n);
    this.tilePulse = new Float32Array(n);
    this.tileOscEnergy = new Float32Array(n);
    this.tileLastJumpSign = new Int8Array(n);
    this.tileLastJumpFrame = new Int32Array(n).fill(-1000);
  }

  push(
    au: number,
    sourcePtsUs: number,
    quality?: PictureQualitySummary | null,
    meta?: TemporalPictureMeta,
  ): StreamingQualityFrame | null {
    if (!quality || quality.state !== 'ready' || quality.score === null || quality.factors === null ||
        quality.degradedAreaRatio === null || quality.severeAreaRatio === null) {
      this.unsupported++;
      return null;
    }

    const idx = this.frameIndex++;
    const score = quality.score;
    const frameType = meta?.frameType ?? null;
    const refLevel = meta?.referenceLevel ?? null;
    // Respect inferred/signaled temporal hierarchy: GPB-anchor B frames in HEVC/VVC RA have referenceLevel === 0.
    const layer = refLevel !== null ? clamp(Math.round(refLevel), 0, 7) : (frameType === 'B' ? 1 : 0);
    const isAnchor = layer === 0;
    const isKeyframe = frameType === 'I';
    const { q0 } = codecParams(meta?.codec ?? 'h264', meta?.bitDepth ?? 8);

    // 1. Decode per-tile fingerprint and run anchor-coupled continuous breathing/pumping tracking.
    let pumping = 0;
    let pumpingAreaRatio = 0;
    let tilePumpingOut: Uint8Array | undefined;
    let meanTileQp = 0;
    let meanSkipFrac = 0;
    let hasTiles = false;
    let continuityGate = 1.0;

    if (quality.tiles) {
      const { cols, rows, data } = quality.tiles;
      const n = cols * rows;
      const raw = decodeBase64(data, n * 3);
      if (raw && n > 0) {
        hasTiles = true;
        const qpArr = new Float32Array(n);
        const degArr = new Float32Array(n);
        const modeArr = new Uint8Array(n);
        const skipArr = new Float32Array(n);
        const compArr = new Float32Array(n);
        let intraTiles = 0;
        for (let t = 0; t < n; t++) {
          const off = t * 3;
          const b0 = raw[off], b1 = raw[off + 1], b2 = raw[off + 2];
          qpArr[t] = b0 & 63;
          modeArr[t] = (b0 >> 6) & 3;
          degArr[t] = b1;
          skipArr[t] = ((b2 >> 4) & 15) / 15;
          compArr[t] = (b2 & 15) / 15;
          meanTileQp += qpArr[t];
          meanSkipFrac += skipArr[t];
          if (modeArr[t] === 2) intraTiles++;
        }
        meanTileQp /= n;
        meanSkipFrac /= n;
        const intraFrac = intraTiles / n;
        const refreshFrame = isKeyframe || intraFrac >= 0.75;

        if (cols !== this.tileCols || rows !== this.tileRows || !this.tileAnchorPrevQp) {
          this.resetTiles(cols, rows);
          this.tileAnchorPrevQp!.set(qpArr);
          this.tileAnchorEmaQp!.set(qpArr);
          this.tileAnchorPrevDeg!.set(degArr);
          this.tileAnchorEmaDeg!.set(degArr);
          this.tileRefreshQp!.set(qpArr);
          this.tileRefreshDeg!.set(degArr);
          this.tilePrevComp!.set(compArr);
          this.tilePrevSkip!.set(skipArr);
          this.tilePrevMode!.set(modeArr);
          for (let t = 0; t < n; t++) {
            this.tileStaticRun![t] = skipArr[t] >= 0.45 ? 1 : 0;
          }
          tilePumpingOut = new Uint8Array(n);
        } else {
          const anchorPrevQp = this.tileAnchorPrevQp!;
          const anchorEmaQp = this.tileAnchorEmaQp!;
          const anchorPrevDeg = this.tileAnchorPrevDeg!;
          const anchorEmaDeg = this.tileAnchorEmaDeg!;
          const refreshQp = this.tileRefreshQp!;
          const refreshDeg = this.tileRefreshDeg!;
          const prevComp = this.tilePrevComp!;
          const prevSkip = this.tilePrevSkip!;
          const staticRun = this.tileStaticRun!;
          const pulse = this.tilePulse!;
          const oscEnergy = this.tileOscEnergy!;
          const lastSign = this.tileLastJumpSign!;
          const lastFrame = this.tileLastJumpFrame!;

          // Scene-cut guard: true hard cuts scramble the spatial complexity layout simultaneously with full intra refresh.
          let compDiffSum = 0;
          let prevStaticTiles = 0;
          for (let t = 0; t < n; t++) {
            compDiffSum += Math.abs(compArr[t] - prevComp[t]);
            if (staticRun[t] >= 2 || prevSkip[t] >= 0.45) prevStaticTiles++;
          }
          const meanCompDiff = compDiffSum / n;
          const prevStaticFrac = prevStaticTiles / n;
          if (refreshFrame && meanCompDiff > 0.24 && prevStaticFrac < 0.35) {
            continuityGate = clamp(1 - (meanCompDiff - 0.22) / 0.20, 0.10, 1.0);
          } else if (refreshFrame && meanCompDiff > 0.36) {
            continuityGate = clamp(1 - (meanCompDiff - 0.32) / 0.20, 0.15, 1.0);
          }
          const hardSceneCut = continuityGate <= 0.25;

          // Seed this temporal layer's bias before evaluating tiles to prevent cold-start sawtooth.
          if (!isAnchor && !this.layerSeen[layer] && this.anchorEma !== null) {
            this.layerScoreBias[layer] = clamp(this.anchorEma - score, 0, 46);
            if (this.anchorQpEma !== null) this.layerQpBias[layer] = clamp(meanTileQp - this.anchorQpEma, 0, 24);
            this.layerSeen[layer] = 1;
          }
          const layerQpOffset = !isAnchor && this.layerSeen[layer] ? this.layerQpBias[layer] : 0;
          const layerDegOffset = !isAnchor && this.layerSeen[layer] ? this.layerScoreBias[layer] : 0;
          const firstNonIAnchor = isAnchor && !refreshFrame && !this.anchorHasNonI;

          const tilePumping = new Uint8Array(n);
          const pumpHist = new Uint16Array(101);
          let pumpSum = 0;
          let pumpingTiles = 0;

          for (let t = 0; t < n; t++) {
            if (hardSceneCut) {
              staticRun[t] = 0;
              pulse[t] = 0;
              oscEnergy[t] = 0;
              lastSign[t] = 0;
              anchorEmaQp[t] = qpArr[t];
              anchorEmaDeg[t] = degArr[t];
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
              refreshQp[t] = qpArr[t];
              refreshDeg[t] = degArr[t];
              prevComp[t] = compArr[t];
              prevSkip[t] = skipArr[t];
              this.tilePrevMode![t] = modeArr[t];
              continue;
            }

            const effQp = Math.max(0, qpArr[t] - layerQpOffset);
            const effDeg = Math.max(0, degArr[t] - layerDegOffset);
            const qpDropEma = anchorEmaQp[t] - effQp;
            const degDropEma = anchorEmaDeg[t] - effDeg;
            const wasStatic = staticRun[t] >= 2 || prevSkip[t] >= 0.45;
            const hadCompression = anchorEmaQp[t] >= q0 + 5.0 || anchorEmaDeg[t] >= 18;

            // Signal 1: Static-background keyframe / intra refresh pumping (deadzone clears normal ~2–4 QP ipratio).
            let refreshPump = 0;
            if (wasStatic && hadCompression && (modeArr[t] === 2 || refreshFrame) &&
                (qpDropEma >= 5.0 || (degDropEma >= 13.0 && qpDropEma >= 3.5))) {
              const staticBoost = clamp(0.72 + 0.28 * Math.min(1, staticRun[t] / 6), 0.72, 1.12);
              const qpImpulse = Math.max(0, qpDropEma - 4.0) * 7.2;
              const degImpulse = Math.max(0, degDropEma - 10.0) * 1.45;
              refreshPump = clamp((qpImpulse + degImpulse) * staticBoost * continuityGate, 0, 96);
              if (refreshPump >= 16) {
                refreshQp[t] = effQp;
                refreshDeg[t] = effDeg;
              }
            }

            // Signal 2: Post-refresh rebound (quality drops back down into compression right after a real refresh pulse).
            let reboundPump = 0;
            if (pulse[t] >= 18 && !refreshFrame && (isAnchor || layer === 1)) {
              const qpJumpRefresh = effQp - refreshQp[t];
              const degJumpRefresh = effDeg - refreshDeg[t];
              if (qpJumpRefresh >= 5.0 || degJumpRefresh >= 12.0) {
                reboundPump = clamp(
                  (Math.max(0, qpJumpRefresh - 4.0) * 6.0 + Math.max(0, degJumpRefresh - 9.0) * 1.3 + pulse[t] * 0.32) * continuityGate,
                  0,
                  94,
                );
              }
            }

            // Signal 3: Low-frequency anchor-coupled oscillation (catches CBR/VBV breathing, immune to 1-frame B-pyramid sawtooth).
            if (isAnchor && !firstNonIAnchor) {
              const qpDelta = qpArr[t] - anchorPrevQp[t];
              const degDelta = degArr[t] - anchorPrevDeg[t];
              const inCompressedBand = Math.max(degArr[t], anchorPrevDeg[t], anchorEmaDeg[t]) >= 22;
              let jumpSign = 0;
              if (inCompressedBand && (degDelta <= -11.0 || qpDelta <= -5.0)) jumpSign = 1;
              else if (inCompressedBand && (degDelta >= 11.0 || qpDelta >= 5.0)) jumpSign = -1;
              if (jumpSign !== 0) {
                const dt = idx - lastFrame[t];
                if (lastSign[t] !== 0 && lastSign[t] !== jumpSign && dt >= 3 && dt <= 90) {
                  const swing = Math.max(0, Math.abs(degDelta) - 8.0) * 1.45 + Math.max(0, Math.abs(qpDelta) - 3.5) * 5.2;
                  oscEnergy[t] = clamp(oscEnergy[t] * 0.80 + swing * continuityGate, 0, 100);
                } else {
                  oscEnergy[t] *= 0.84;
                }
                lastSign[t] = jumpSign;
                lastFrame[t] = idx;
              } else {
                oscEnergy[t] *= 0.80;
              }
            } else {
              oscEnergy[t] *= 0.94;
            }
            const oscPump = oscEnergy[t] >= 22 ? clamp((oscEnergy[t] - 16) * 1.10, 0, 95) : 0;

            const instantPump = Math.max(refreshPump, reboundPump, oscPump);
            pulse[t] = Math.max(refreshPump, pulse[t] * 0.76);
            const tileVal = Math.round(clamp(Math.max(instantPump, pulse[t] * 0.50), 0, 100));
            tilePumping[t] = tileVal;
            pumpHist[tileVal]++;
            pumpSum += tileVal;
            if (tileVal >= QUALITY_THRESHOLDS.pumpingBlock) pumpingTiles++;

            // Advance static-run on every frame; advance anchor baselines only on L0 anchors so B-pyramid never drifts them.
            const isNowStatic = skipArr[t] >= 0.45;
            staticRun[t] = isNowStatic ? Math.min(60000, staticRun[t] + 1) : 0;
            if (firstNonIAnchor) {
              anchorEmaQp[t] = qpArr[t];
              anchorEmaDeg[t] = degArr[t];
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
            } else if (isAnchor) {
              if (!refreshFrame || !this.anchorHasNonI) {
                anchorEmaQp[t] = 0.22 * qpArr[t] + 0.78 * anchorEmaQp[t];
                anchorEmaDeg[t] = 0.22 * degArr[t] + 0.78 * anchorEmaDeg[t];
              }
              anchorPrevQp[t] = qpArr[t];
              anchorPrevDeg[t] = degArr[t];
            }
            prevComp[t] = compArr[t];
            prevSkip[t] = skipArr[t];
            this.tilePrevMode![t] = modeArr[t];
          }

          // Top-15%-tile hotspot pooling captures local 8–15% wall/face breathing without being diluted by clean background.
          const topTarget = Math.max(1, Math.ceil(n * 0.15));
          let rem = topTarget;
          let topSum = 0;
          for (let bin = 100; bin >= 0 && rem > 0; bin--) {
            const c = pumpHist[bin];
            if (!c) continue;
            const take = c < rem ? c : rem;
            topSum += bin * take;
            rem -= take;
          }
          const pumpMean = pumpSum / n;
          const pumpHotspot = topSum / topTarget;
          pumping = round1(clamp(0.45 * pumpMean + 0.55 * pumpHotspot, 0, 100));
          pumpingAreaRatio = round4(pumpingTiles / n);
          tilePumpingOut = tilePumping;
        }
      }
    }

    // 2. Multi-layer hierarchy detrending & skip-inherited continuous streaming quality.
    const firstNonIAnchor = isAnchor && !isKeyframe && !this.anchorHasNonI;
    if (!isAnchor && !this.layerSeen[layer] && this.anchorEma !== null) {
      this.layerScoreBias[layer] = clamp(this.anchorEma - score, 0, 46);
      if (hasTiles && this.anchorQpEma !== null) this.layerQpBias[layer] = clamp(meanTileQp - this.anchorQpEma, 0, 24);
      this.layerSeen[layer] = 1;
    }
    // Non-anchor hierarchical B-frames with high skip copy reconstructed reference pixels directly from L0/L1 anchors.
    const inheritWeight = !isAnchor && this.anchorEma !== null && this.anchorEma > score && continuityGate > 0.25
      ? clamp(meanSkipFrac * (0.62 + 0.08 * Math.min(3, layer)), 0, 0.80)
      : 0;
    const effectiveScore = score + inheritWeight * ((this.anchorEma ?? score) - score);

    const scoreOffset = !isAnchor && this.layerSeen[layer] ? this.layerScoreBias[layer] : 0;
    const detrendedScore = clamp(Math.max(score + scoreOffset, effectiveScore), 0, 100);
    const ignoreTransition = this.prevDetrendedScore === null || continuityGate <= 0.25 || firstNonIAnchor;
    const temporalDrop = ignoreTransition ? 0 : Math.max(0, this.prevDetrendedScore! - detrendedScore);
    const baselineGap = this.anchorEma === null || continuityGate <= 0.25 || firstNonIAnchor
      ? 0
      : Math.max(0, this.anchorEma - detrendedScore);
    const anchorWeight = isAnchor ? 1.0 : 0.75;
    const pumpingPenalty = 0.24 * Math.max(0, pumping - 14);
    const temporalPenalty = round1(clamp(
      (0.30 * Math.max(0, temporalDrop - 3.0) + 0.20 * Math.max(0, baselineGap - 3.5)) * anchorWeight + pumpingPenalty,
      0,
      28,
    ));

    const streamingScore = round1(clamp(effectiveScore - temporalPenalty, 0, 100));
    const streamingMos = scoreToMos(streamingScore);

    if (!ignoreTransition) {
      this.dropTransitions++;
      this.sumDrop += temporalDrop;
      if (temporalDrop > this.maxDrop) this.maxDrop = temporalDrop;
      if (Math.abs(detrendedScore - this.prevDetrendedScore!) >= 6.5) this.flickerFrames++;
    }

    // Update anchor & per-layer baselines smoothly; re-anchor once on the first non-I L0 frame so initial IDR ipratio doesn't skew layers.
    if (continuityGate <= 0.25) {
      this.anchorEma = score;
      if (hasTiles) this.anchorQpEma = meanTileQp;
      this.anchorHasNonI = !isKeyframe;
      this.layerSeen.fill(0);
    } else if (firstNonIAnchor) {
      this.anchorEma = score;
      if (hasTiles) this.anchorQpEma = meanTileQp;
      this.anchorHasNonI = true;
      this.layerSeen.fill(0);
    } else if (isAnchor) {
      if (!isKeyframe || !this.anchorHasNonI) {
        this.anchorEma = this.anchorEma === null ? score : 0.22 * score + 0.78 * this.anchorEma;
        if (hasTiles) this.anchorQpEma = this.anchorQpEma === null ? meanTileQp : 0.22 * meanTileQp + 0.78 * this.anchorQpEma;
      }
    } else if (this.anchorEma !== null) {
      const obsScoreBias = clamp(this.anchorEma - score, 0, 46);
      this.layerScoreBias[layer] = this.layerSeen[layer]
        ? 0.22 * obsScoreBias + 0.78 * this.layerScoreBias[layer]
        : obsScoreBias;
      if (hasTiles && this.anchorQpEma !== null) {
        const obsQpBias = clamp(meanTileQp - this.anchorQpEma, 0, 24);
        this.layerQpBias[layer] = this.layerSeen[layer]
          ? 0.22 * obsQpBias + 0.78 * this.layerQpBias[layer]
          : obsQpBias;
      }
      this.layerSeen[layer] = 1;
    }
    this.prevDetrendedScore = firstNonIAnchor ? score : detrendedScore;

    this.scored++;
    if (!this.timelineOnly) { this.spatialScores.push(score); this.streamingScores.push(streamingScore); }
    this.sumSpatial += score;
    this.sumStreaming += streamingScore;
    if (score < this.minSpatial) this.minSpatial = score;
    if (score > this.maxSpatial) this.maxSpatial = score;
    if (streamingScore < this.minStreaming) this.minStreaming = streamingScore;

    this.sumPumping += pumping;
    if (pumping > this.maxPumping) this.maxPumping = pumping;
    if (pumping >= QUALITY_THRESHOLDS.pumpingFrame || pumpingAreaRatio >= QUALITY_THRESHOLDS.pumpingFrameArea) {
      this.pumpingFrames++;
    }

    const { quantization, blocking, blur, hotspot } = quality.factors;
    this.sumQuant += quantization; this.sumBlock += blocking; this.sumBlur += blur; this.sumHotspot += hotspot;
    if (quantization > this.maxQuant) this.maxQuant = quantization;
    if (blocking > this.maxBlock) this.maxBlock = blocking;
    if (blur > this.maxBlur) this.maxBlur = blur;
    if (hotspot > this.maxHotspot) this.maxHotspot = hotspot;

    const effDegradedArea = inheritWeight >= 0.35 ? quality.degradedAreaRatio * (1 - inheritWeight) : quality.degradedAreaRatio;
    const effSevereArea = inheritWeight >= 0.35 ? quality.severeAreaRatio * (1 - inheritWeight) : quality.severeAreaRatio;
    this.sumDegradedArea += effDegradedArea;
    if (effDegradedArea > this.maxDegradedArea) this.maxDegradedArea = effDegradedArea;
    this.sumSevereArea += effSevereArea;
    if (effSevereArea > this.maxSevereArea) this.maxSevereArea = effSevereArea;

    if (streamingScore < QUALITY_THRESHOLDS.degradedFrameScore || effDegradedArea >= QUALITY_THRESHOLDS.degradedFrameArea) {
      this.degradedFrames++;
    }
    if (streamingScore < QUALITY_THRESHOLDS.severeFrameScore || effSevereArea >= QUALITY_THRESHOLDS.severeFrameArea) {
      this.severeFrames++;
    }

    const temporalHint: BlockTemporalHint | undefined = tilePumpingOut ? {
      cols: this.tileCols,
      rows: this.tileRows,
      tilePumping: tilePumpingOut,
      pumping,
      pumpingAreaRatio,
      temporalDrop: round1(temporalDrop),
      temporalPenalty,
      streamingScore,
      streamingMos,
    } : undefined;

    return {
      au,
      sourcePtsUs,
      score,
      mos: quality.mos ?? scoreToMos(score),
      streamingScore,
      streamingMos,
      temporalDrop: round1(temporalDrop),
      temporalPenalty,
      pumping,
      pumpingAreaRatio,
      degradedAreaRatio: quality.degradedAreaRatio,
      severeAreaRatio: quality.severeAreaRatio,
      factors: quality.factors,
      worstBlock: quality.worstBlock,
      temporalHint,
    };
  }

  summarize(): StreamingQualitySummary {
    if (!this.scored) {
      return {
        algorithm: QUALITY_ALGORITHM,
        state: 'unsupported',
        scoredPictures: 0,
        unsupportedPictures: this.unsupported,
        score: null,
        mos: null,
        temporal: null,
        factors: null,
        degradedAreaRatio: null,
        severeAreaRatio: null,
        degradedFrames: 0,
        severeFrames: 0,
      };
    }
    const sorted = [...this.streamingScores].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))];
    const n = this.scored;
    const mean = round1(this.sumSpatial / n);
    const streamingMean = round1(this.sumStreaming / n);
    const p5 = round1(percentile(0.05));
    const p10 = round1(percentile(0.10));
    const p50 = round1(percentile(0.50));
    const min = round1(this.minSpatial);
    const max = round1(this.maxSpatial);
    const streamingMin = round1(this.minStreaming);
    const meanDrop = this.dropTransitions ? round2(this.sumDrop / this.dropTransitions) : 0;
    const maxDrop = round1(this.maxDrop);
    const flickerRate = this.dropTransitions ? this.flickerFrames / this.dropTransitions : 0;
    const pumpingMean = round1(this.sumPumping / n);
    const pumpingMax = round1(this.maxPumping);
    const pumpingRate = this.pumpingFrames / n;
    const stability = round1(clamp(
      100 - meanDrop * 4.0 - maxDrop * 0.55 - flickerRate * 30 - pumpingMean * 0.65 - pumpingRate * 25,
      0,
      100,
    ));

    return {
      algorithm: QUALITY_ALGORITHM,
      state: 'ready',
      scoredPictures: n,
      unsupportedPictures: this.unsupported,
      score: { mean, min, p5, p10, p50, max, streamingMean, streamingMin },
      mos: {
        mean: scoreToMos(mean),
        min: scoreToMos(min),
        p5: scoreToMos(p5),
        p10: scoreToMos(p10),
        streamingMean: scoreToMos(streamingMean),
        streamingMin: scoreToMos(streamingMin),
      },
      temporal: {
        stability, meanDrop, maxDrop, flickerFrames: this.flickerFrames,
        pumpingMean, pumpingMax, pumpingFrames: this.pumpingFrames,
      },
      factors: {
        mean: {
          quantization: round1(this.sumQuant / n),
          blocking: round1(this.sumBlock / n),
          blur: round1(this.sumBlur / n),
          hotspot: round1(this.sumHotspot / n),
        },
        max: {
          quantization: round1(this.maxQuant),
          blocking: round1(this.maxBlock),
          blur: round1(this.maxBlur),
          hotspot: round1(this.maxHotspot),
        },
      },
      degradedAreaRatio: { mean: round4(this.sumDegradedArea / n), max: round4(this.maxDegradedArea) },
      severeAreaRatio: { mean: round4(this.sumSevereArea / n), max: round4(this.maxSevereArea) },
      degradedFrames: this.degradedFrames,
      severeFrames: this.severeFrames,
    };
  }
}

/** Compute streaming temporal scores & per-tile breathing maps for an arbitrary set of pictures (sorted internally by PTS). */
export function computeStreamingQuality(
  pictures: readonly {
    picture: { au: number };
    sourcePtsUs: number;
    codec?: AnalysisResult['codec'];
    qp?: { bitDepth?: number };
    references?: { frameType: 'I' | 'P' | 'B' } | null;
    referenceLayer?: { level: number } | null;
    quality?: PictureQualitySummary | null;
  }[],
): { byAu: Map<number, StreamingQualityFrame>; summary: StreamingQualitySummary } {
  const ordered = [...pictures].sort((a, b) => a.sourcePtsUs - b.sourcePtsUs || a.picture.au - b.picture.au);
  const acc = new StreamingQualityAccumulator();
  const byAu = new Map<number, StreamingQualityFrame>();
  for (const item of ordered) {
    const entry = acc.push(item.picture.au, item.sourcePtsUs, item.quality, {
      frameType: item.references?.frameType ?? null,
      referenceLevel: item.referenceLayer?.level ?? null,
      codec: item.codec,
      bitDepth: item.qp?.bitDepth,
    });
    if (entry) byAu.set(item.picture.au, entry);
  }
  return { byAu, summary: acc.summarize() };
}
