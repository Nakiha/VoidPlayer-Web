// 顶部码流分析面板的数据契约（阶段 A）。
// 只读统计来自 demux/sample 元数据；严禁从 DecodedFrame.byteSize、像素或
// 网络下载量推算压缩字节。unknown / pending / unsupported / error 必须区分。

export type AnalysisAxis = 'pts' | 'dts';

export type RandomAccessFlag = 'yes' | 'no' | 'unknown';
/** 阶段 A 只保证关键/非关键/未知；真实 I/P/B 由阶段 B 提供。 */
export type PictureType = 'I' | 'P' | 'B' | 'mixed' | 'other' | null;
export type PictureTypeSource = 'bitstream' | 'decoder' | 'unavailable';
export type KeyFlagSource = 'container' | 'verified' | 'unavailable';

export interface AnalysisSample {
  /** 源版本 + 流身份 + 稳定样本身份，跨 PTS/DTS 视图保持同一身份。 */
  sampleId: string;
  /** adapter 明确分配的解码序号，不是 PTS 排序后的下标。 */
  decodeOrdinal: number;
  /** 原始容器 PTS（微秒）；缺失为 null，不得用平均帧率伪造。 */
  containerPtsUs: number | null;
  /** 时间修复后用于展示的有效 PTS（微秒），图上默认使用它。 */
  effectivePtsUs: number | null;
  /** 真实源 DTS（微秒）；不存在则为 null，不得伪造。 */
  dtsUs: number | null;
  /** 按 Annex-B AU 和名义帧率推算的图表坐标，与原始 DTS 分开。 */
  derivedDtsUs?: number;
  /** 源压缩样本负载字节；未知为 null，不得填 0。 */
  sizeBytes: number | null;
  randomAccess: RandomAccessFlag;
  pictureType: PictureType;
  pictureTypeSource: PictureTypeSource;
  /** 阶段 A 恒为 null，仅保留能力入口。 */
  qp: number | null;
}

export type DataState = 'ready' | 'pending' | 'unsupported' | 'error';

/** 展示序排名（只读，不解码）：axis 时间严格小于查询点的样本数（0-based）。
 * 重复时间戳共享同一排名；total 为参与排序的样本总数（当前索引覆盖内）。 */
export interface AnalysisRank {
  rank: number;
  total: number;
  /**
   * 与查询点 axis 时间精确相等的首个样本的解码序号（包表下标，即解码/DTS
   * 顺序号）；无精确匹配（解码 PTS 不在包表内）为 null，不得按邻近猜测。
   */
  ordinal: number | null;
  /** 精确命中样本的原始源 DTS（微秒），不减 firstPts、不加轨道 offset；缺失或未命中为 null。 */
  sourceDtsUs: number | null;
  /** 同一命中样本的推算解码时间，未归一化。 */
  derivedDtsUs?: number;
  /** false 表示索引构建中，排名与序号仅覆盖已确认部分，为暂定值，不得当精确值展示。 */
  complete: boolean;
}

export interface AnalysisRankOptions {
  /** 只读取已有包表；不启动原生路径的元数据枚举，未建立时返回空的暂定排名。 */
  cachedOnly?: boolean;
}

export interface AnalysisCapability {
  hasSize: boolean;
  /** 有真实 DTS 或已验证的 Annex-B 解码时钟。 */
  hasDts: boolean;
  dtsSource?: 'annex-b-derived';
  keySource: KeyFlagSource;
  pictureType: 'key-only' | 'full' | 'unavailable';
  qp: DataState;
  indexState: 'building' | 'complete' | 'error';
  indexError?: string;
  /** 已确认完整覆盖的会话时间区间；缺失表示暂无可信水位线。 */
  coverageUs?: { start: number; end: number };
  note?: string;
}

export interface AnalysisQuery {
  /** 会话时间区间（已含轨道 offset 投影后的 sessionUs）。 */
  startUs: number;
  endUs: number;
  axis: AnalysisAxis;
  /** 期望的绘制像素宽度，用于 LOD 决策（样本 vs 聚合桶）。 */
  pixelWidth: number;
  /** 码率滑窗（微秒），默认 1_000_000。 */
  bitrateWindowUs: number;
  /** 可选：只取聚合桶而不取逐样本。 */
  bucketsOnly?: boolean;
  /**
   * 桶原点（本次查询时间域）：多轨共享同一会话域原点时，
   * 会话层按轨填入归一化原点（会话原点 - offset），避免各自 origin=0
   * 再加 offset 导致跨轨桶边界错位。缺省 0 保持单轨兼容。
   */
  bucketOriginUs?: number;
  /**
   * 曲线采样区间（会话时间）：码率点只在该区间按 curvePixelWidth 密度
   * 生成。缺省复用 startUs/endUs/pixelWidth（Agent/旧调用兼容）。
   * 面板深度缩放时传可视区间，样本 halo 仍走 start/end，避免 halo
   * 摊薄曲线密度（R1：统计样本范围与绘图采样网格解耦）。
   */
  curveStartUs?: number;
  curveEndUs?: number;
  curvePixelWidth?: number;
  /** 单轨查询上限，防止把数十万条记录塞进主线程消息。 */
  maxSamples?: number;
  signal?: AbortSignal;
}

export interface AnalysisBucket {
  startUs: number;
  endUs: number;
  count: number;
  sumBytes: number;
  maxBytes: number;
  maxSampleId: string | null;
  keyCount: number;
  deltaCount: number;
  unknownCount: number;
  /** false 表示桶内混有未覆盖区间，显示为暂定。 */
  complete: boolean;
}

export interface BitratePoint {
  tUs: number;
  /** null 表示窗口不完整或无覆盖，不得画成 0。 */
  mbps: number | null;
  /** 首尾与真实媒体边界求交后的短窗口标记。 */
  shortWindow: boolean;
  provisional: boolean;
}

export interface AnalysisResult {
  /** Packets lacking the requested axis: their bytes remain in the shared index. */
  untimed?: { sampleCount: number; totalBytes: number };
  requestId: number;
  /** 媒体/流版本 + 索引修订，旧异步结果不得覆盖新图。 */
  sourceVersion: string;
  indexRevision: number;
  axis: AnalysisAxis;
  /** 会话时间原点说明：normalizedMediaUs + offsetUs。 */
  origin: { firstPtsUs: number; offsetUs: number };
  samples: AnalysisSample[];
  /** 样本被截断时为 true，调用方必须用桶视图或缩小范围重查。 */
  truncated: boolean;
  buckets: AnalysisBucket[] | null;
  bitrate: BitratePoint[] | null;
  capability: AnalysisCapability;
  coverageUs: { start: number; end: number } | null;
  /**
   * 本次返回的样本完整覆盖区间（会话时间投影后由 session 换算）。
   * truncated/bucketsOnly 时为 null：不得用它做 1s 局部帧率估计。
   * inspection.localRateAtT 用它判定统计窗口是否被完整覆盖，
   * 不再用 last-first 跨度启发式代替查询覆盖元数据。
   */
  sampleCoverageUs?: { start: number; end: number } | null;
  /** 码率点的实际采样区间（会话时间）与步长；检查器按它做最近邻限位。 */
  bitrateRangeUs?: { start: number; end: number } | null;
  bitrateStepUs?: number | null;
  /** 桶的实际网格（会话时间原点 + 桶宽），共享粗化前先校验兼容性。 */
  bucketGrid?: { originUs: number; widthUs: number } | null;
}

/** getState 只暴露轻量能力/状态，不含样本数组。 */
export interface AnalysisStatus {
  slot: string;
  mediaId: string;
  capability: AnalysisCapability;
}

/** Display choices share one session-time viewport. */
export const ANALYSIS_DIAGRAMS = ['bitrate', 'size', 'quality', 'nalu-size', 'nalu-types', 'references'] as const;
export type AnalysisDiagram = typeof ANALYSIS_DIAGRAMS[number];
