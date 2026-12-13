import {requireMediaVersion} from '../../routes/media-version.ts';
import {AdminError} from '../../admin-error.ts';
import { requestAuthority } from '../../http.ts';
import { isProduct, encodeProduct, PRODUCT_SCHEMA } from '../../../shared/analysis/bitstream/products.ts';
import type { IncomingMessage, ServerResponse } from '../../http.ts';
import type { RouteContext } from "../../routes/context.ts";
import { sendJson } from "../../http-utils.ts";
import { encryptedRequest } from "../../tls.ts";
import type { AnalysisScheduler } from "./scheduler.ts";
import {
  AnalysisFailure,
  failureInfo,
} from "../../../shared/analysis/bitstream/failure.ts";
import {
  ANALYSIS_RECIPE,
  ANALYZER_VERSION,
} from "../../../shared/analysis/bitstream/contract.ts";
import {
  QUALITY_ALGORITHM,
  QUALITY_CAUSES,
  QUALITY_SEVERITIES,
} from '../../../shared/analysis/bitstream/quality.ts';
import type { QualityCause, QualitySeverity } from '../../../shared/analysis/bitstream/quality.ts';
import { validateQualityWindow } from './quality-service.ts';
import type { BlockQualityQueryOptions, QualityQueryOptions, QualityWindow } from './quality-service.ts';

function parseBoundedInt(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null) return undefined;
  if (!/^-?(?:0|[1-9][0-9]{0,15})$/.test(raw)) throw new AnalysisFailure('invalid-request', `Invalid ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new AnalysisFailure('invalid-request', `Invalid ${name}`);
  return value;
}

function parseBoundedFloat(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw new AnalysisFailure('invalid-request', `Invalid ${name}`);
  return value;
}

function parseWindowParams(url: URL): QualityWindow | null {
  const startRaw = url.searchParams.get('windowStartUs');
  const endRaw = url.searchParams.get('windowEndUs');
  const axisRaw = url.searchParams.get('windowAxis');
  if (startRaw === null && endRaw === null && axisRaw === null) return null;
  if (startRaw === null || endRaw === null) throw new AnalysisFailure('invalid-request', 'Incomplete quality window');
  const startUs = parseBoundedInt(startRaw, 'windowStartUs', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)!;
  const endUs = parseBoundedInt(endRaw, 'windowEndUs', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)!;
  const axis = (axisRaw ?? 'pts') as 'pts' | 'dts';
  return validateQualityWindow({ startUs, endUs, axis });
}

function parseQualityQuery(url: URL): QualityQueryOptions {
  const viewRaw = url.searchParams.get('view') ?? 'summary';
  if (viewRaw !== 'summary' && viewRaw !== 'frames') throw new AnalysisFailure('invalid-request', 'Invalid quality view');
  const sortRaw = url.searchParams.get('sort') ?? 'pts';
  if (sortRaw !== 'pts' && sortRaw !== 'score' && sortRaw !== 'degradedArea' && sortRaw !== 'pumping') throw new AnalysisFailure('invalid-request', 'Invalid quality sort');
  return {
    window: parseWindowParams(url),
    view: viewRaw,
    startUs: parseBoundedInt(url.searchParams.get('startUs'), 'startUs', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    endUs: parseBoundedInt(url.searchParams.get('endUs'), 'endUs', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    maxScore: parseBoundedFloat(url.searchParams.get('maxScore'), 'maxScore', 0, 100),
    minDegradedArea: parseBoundedFloat(url.searchParams.get('minDegradedArea'), 'minDegradedArea', 0, 1),
    minPumping: parseBoundedFloat(url.searchParams.get('minPumping'), 'minPumping', 0, 100),
    sort: sortRaw,
    offset: parseBoundedInt(url.searchParams.get('offset'), 'offset', 0, 2_000_000),
    limit: parseBoundedInt(url.searchParams.get('limit'), 'limit', 1, 2000),
    worstLimit: parseBoundedInt(url.searchParams.get('worstLimit'), 'worstLimit', 0, 100),
  };
}

function parseBlockQuery(url: URL): BlockQualityQueryOptions {
  const minSeverity = url.searchParams.get('minSeverity') ?? undefined;
  if (minSeverity !== undefined && !QUALITY_SEVERITIES.includes(minSeverity as QualitySeverity)) {
    throw new AnalysisFailure('invalid-request', 'Invalid minSeverity');
  }
  const cause = url.searchParams.get('cause') ?? undefined;
  if (cause !== undefined && !QUALITY_CAUSES.includes(cause as QualityCause)) {
    throw new AnalysisFailure('invalid-request', 'Invalid quality cause');
  }
  return {
    au: parseBoundedInt(url.searchParams.get('au'), 'au', 0, 2_000_000),
    sourcePtsUs: parseBoundedInt(url.searchParams.get('sourcePtsUs'), 'sourcePtsUs', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    minSeverity: minSeverity as QualitySeverity | undefined,
    minDegradation: parseBoundedFloat(url.searchParams.get('minDegradation'), 'minDegradation', 0, 100),
    cause: cause as QualityCause | undefined,
    offset: parseBoundedInt(url.searchParams.get('offset'), 'offset', 0, 2_000_000),
    limit: parseBoundedInt(url.searchParams.get('limit'), 'limit', 1, 2000),
  };
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4096): Promise<Record<string, unknown>> {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    const length = Number(rawLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) {
      throw new AnalysisFailure('resource-limit', 'Analysis request too large');
    }
  }
  let body = Buffer.alloc(0);
  for await (const chunk of req) {
    if (body.length + chunk.length > maxBytes) throw new AnalysisFailure('resource-limit', 'Analysis request too large');
    body = Buffer.concat([body, chunk]);
  }
  if (!body.length) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { throw new AnalysisFailure('invalid-request', 'Invalid analysis JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AnalysisFailure('invalid-request', 'Invalid analysis JSON');
  return parsed as Record<string, unknown>;
}
export async function handleAnalysisRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  scheduler: AnalysisScheduler,
) {
  const media =
      /^\/api\/media\/([a-f0-9]{24})\/bitstream-analysis\/(capabilities|requests|quality|quality\/blocks|chunks\/([a-f0-9]{64}))$/.exec(
        url.pathname,
      ),
    request = /^\/api\/bitstream-analysis\/requests\/([a-f0-9-]{36})$/.exec(
      url.pathname,
    ),
    qualityJob = /^\/api\/bitstream-analysis\/quality-jobs\/([a-f0-9-]{36})$/.exec(
      url.pathname,
    );
  if (!media && !request && !qualityJob) return false;
  const owner = ctx.actor?.id ?? "anonymous";
  try {
    if (req.method === "POST" || req.method === "DELETE") {
      const origin = req.headers.origin ? URL.parse(req.headers.origin) : null;
      if (
        !origin ||
        origin.host !== requestAuthority(req) ||
        origin.protocol !== (encryptedRequest(req) ? "https:" : "http:") ||
        req.headers["x-voidplayer-action"] !== "bitstream-analysis"
      ) {
        sendJson(res, 403, { error: "Use the player to request analysis" });
        return true;
      }
    }
    if (qualityJob) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const value = scheduler.quality.getJob(qualityJob[1]);
        if (req.method === 'HEAD') {
          const payload = JSON.stringify(value ?? { error: 'Quality job not found' });
          res.writeHead(value ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
          res.end();
        } else sendJson(res, value ? 200 : 404, value ?? { error: 'Quality job not found' });
      } else if (req.method === 'DELETE') {
        const ok = scheduler.quality.cancelJob(qualityJob[1]);
        sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Quality job not found' });
      } else sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (request) {
      if (req.method === "GET") {
        const pack = url.searchParams.get('pack');
        if (pack === 'gop' || pack === 'summary') {
          const controller = new AbortController();
          const abort = () => controller.abort(new AnalysisFailure('cancelled', 'Analysis result consumer disconnected'));
          res.once('close', abort);
          let release: () => void;
          try { release = await scheduler.waitForResultRead(controller.signal); }
          finally { res.off('close', abort); }
          if (res.destroyed) { release(); return true; }
          // Packed summaries use the same bounded read admission as frame
          // downloads; retain their reservation until the response is drained.
          res.once('finish', release); res.once('close', release);
        }
        const after = url.searchParams.get('after');
        if (after !== null && !/^(0|[1-9][0-9]{0,6})$/.test(after))
          throw new AnalysisFailure('invalid-request', 'Invalid stream cursor');
        const value = after === null ? scheduler.status(request[1], owner) : await scheduler.streamStatus(request[1], owner, Number(after), pack === 'summary' ? 'summary' : pack === 'gop');
        sendJson(
          res,
          value ? 200 : 404,
          value ?? { error: "Analysis lease expired" },
        );
      } else if (req.method === "DELETE") {
        scheduler.release(request[1], owner);
        sendJson(res, 200, { ok: true });
      } else sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const version = requireMediaVersion(url);
    const entry = ctx.library.describe(media![1]);
    if (entry?.storage === 'provider' && entry.version === version) {
      sendJson(res,422,{code:'provider-analysis-unsupported',error:'服务端深度分析需要本地媒体根目录。'});
      return true;
    }
    if (
      !version ||
      !/^[a-f0-9]{24}$/.test(version) ||
      !(await ctx.library.resolve(media![1], version))
    ) {
      sendJson(res, 409, {
        error: "Analysis media version changed",
        reason: new AnalysisFailure(
          "source-changed",
          "Analysis media version changed",
        ).info,
      });
      return true;
    }
    if (media![2] === "capabilities" && req.method === "GET") {
      sendJson(res, 200, {
        buildId:await scheduler.buildIdentity(),
        productSchema:PRODUCT_SCHEMA,
        products:{stream:["legacy","summary","blocks"],picture:["legacy","blocks","prediction-intra","prediction-inter"],range:["legacy"]},
        encodings:['summary-json-v1', 'blocks-le12-v2', 'blocks-le16-v3', 'intra-le16-v1', 'inter-le32-v1'],
        predictionProducts:{h264:['prediction-intra'],hevc:['prediction-intra','prediction-inter'],vvc:['prediction-intra','prediction-inter']},
        blockDepth: { hevc: "hevc-cu", vvc: "vvc-qt" },
        schema: 1,
        analyzerVersion: ANALYZER_VERSION,
        recipe: ANALYSIS_RECIPE,
        codecs: ["h264", "hevc", "vvc"],
        containers: ["mp4"],
        limits: {
          field: "unsupported",
          layer: "unsupported",
          motion: 'unsupported', // Base block records carry no vectors.
          predictionVectors: {codec: 'hevc', product: 'prediction-inter', unit: 'quarter-luma-sample'},
          vvc: "single-slice",
        },
        execution: "server",
        quality: {
          algorithm: QUALITY_ALGORITHM,
          scoreRange: [0, 100],
          mosRange: [1, 5],
          causes: [...QUALITY_CAUSES],
          severities: [...QUALITY_SEVERITIES],
          endpoints: {
            quality: `/api/media/${media![1]}/bitstream-analysis/quality?v=${version}`,
            blocks: `/api/media/${media![1]}/bitstream-analysis/quality/blocks?v=${version}`,
            job: '/api/bitstream-analysis/quality-jobs/{jobId}',
          },
        },
        admission:
          "Declared implementation limits; each requested picture is independently validated",
      });
      return true;
    }
    if (media![2] === 'quality') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const result = await scheduler.quality.query(media![1], version, parseQualityQuery(url));
        if (req.method === 'HEAD') {
          const payload = JSON.stringify(result);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
          res.end();
        } else sendJson(res, 200, result);
        return true;
      }
      if (req.method === 'POST') {
        const input = await readJsonBody(req);
        if (input.version !== undefined && input.version !== version) {
          throw new AnalysisFailure('source-changed', 'Analysis version mismatch');
        }
        const window = validateQualityWindow(input.window);
        const wait = input.wait === true;
        if (input.wait !== undefined && typeof input.wait !== 'boolean') throw new AnalysisFailure('invalid-request', 'Invalid wait flag');
        const waitMs = input.waitMs === undefined ? undefined : Number(input.waitMs);
        if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 100 || waitMs > 30000)) {
          throw new AnalysisFailure('invalid-request', 'Invalid waitMs');
        }
        const worstLimit = input.worstLimit === undefined ? undefined : Number(input.worstLimit);
        if (worstLimit !== undefined && (!Number.isSafeInteger(worstLimit) || worstLimit < 0 || worstLimit > 100)) {
          throw new AnalysisFailure('invalid-request', 'Invalid worstLimit');
        }
        const controller = new AbortController();
        const abort = () => controller.abort(new AnalysisFailure('cancelled', 'Quality request client disconnected'));
        res.once('close', abort);
        try {
          const outcome = await scheduler.quality.trigger(media![1], version, { window, wait, waitMs, worstLimit }, controller.signal);
          if (!res.destroyed) sendJson(res, outcome.httpStatus, outcome.body);
        } finally {
          res.off('close', abort);
        }
        return true;
      }
      if (req.method === 'DELETE') {
        const cancelled = await scheduler.quality.cancelForMedia(media![1], version, parseWindowParams(url));
        sendJson(res, 200, { ok: true, cancelled });
        return true;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (media![2] === 'quality/blocks') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const controller = new AbortController();
        const abort = () => controller.abort(new AnalysisFailure('cancelled', 'Block quality client disconnected'));
        res.once('close', abort);
        try {
          const result = await scheduler.quality.queryBlocks(media![1], version, parseBlockQuery(url), controller.signal);
          if (res.destroyed) return true;
          if (req.method === 'HEAD') {
            const payload = JSON.stringify(result);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
            res.end();
          } else sendJson(res, 200, result);
        } finally {
          res.off('close', abort);
        }
        return true;
      }
      if (req.method === 'POST') {
        const input = await readJsonBody(req);
        if (input.version !== undefined && input.version !== version) {
          throw new AnalysisFailure('source-changed', 'Analysis version mismatch');
        }
        const au = input.au === undefined ? undefined : Number(input.au);
        if (au !== undefined && (!Number.isSafeInteger(au) || au < 0 || au > 2_000_000)) throw new AnalysisFailure('invalid-request', 'Invalid au');
        const sourcePtsUs = input.sourcePtsUs === undefined ? undefined : Number(input.sourcePtsUs);
        if (sourcePtsUs !== undefined && !Number.isSafeInteger(sourcePtsUs)) throw new AnalysisFailure('invalid-request', 'Invalid sourcePtsUs');
        if (input.minSeverity !== undefined && !QUALITY_SEVERITIES.includes(input.minSeverity as QualitySeverity)) {
          throw new AnalysisFailure('invalid-request', 'Invalid minSeverity');
        }
        if (input.cause !== undefined && !QUALITY_CAUSES.includes(input.cause as QualityCause)) {
          throw new AnalysisFailure('invalid-request', 'Invalid quality cause');
        }
        const minDegradation = input.minDegradation === undefined ? undefined : Number(input.minDegradation);
        if (minDegradation !== undefined && (!Number.isFinite(minDegradation) || minDegradation < 0 || minDegradation > 100)) {
          throw new AnalysisFailure('invalid-request', 'Invalid minDegradation');
        }
        const offset = input.offset === undefined ? undefined : Number(input.offset);
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > 2_000_000)) {
          throw new AnalysisFailure('invalid-request', 'Invalid offset');
        }
        const limit = input.limit === undefined ? undefined : Number(input.limit);
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000)) {
          throw new AnalysisFailure('invalid-request', 'Invalid limit');
        }
        const controller = new AbortController();
        const abort = () => controller.abort(new AnalysisFailure('cancelled', 'Block quality client disconnected'));
        res.once('close', abort);
        try {
          const result = await scheduler.quality.computeBlocks(media![1], version, {
            au, sourcePtsUs,
            minSeverity: input.minSeverity as QualitySeverity | undefined,
            minDegradation,
            cause: input.cause as QualityCause | undefined,
            offset, limit,
          }, controller.signal);
          if (!res.destroyed) sendJson(res, 200, result);
        } finally {
          res.off('close', abort);
        }
        return true;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (media![3] && req.method === "GET") {
      const controller = new AbortController();
      const abort = () => controller.abort(new AnalysisFailure('cancelled', 'Analysis result consumer disconnected'));
      res.once('close', abort);
      let release: () => void;
      try { release = await scheduler.waitForResultRead(controller.signal); }
      finally { res.off('close', abort); }
      if (res.destroyed) { release(); return true; }
      let producing=true,responseDone=false;
      const ended=()=>{responseDone=true;if(!producing)release();};
      res.once("finish",ended);res.once("close",ended);
      try {
      const auText=url.searchParams.get('au');
      if (auText !== null && !/^(0|[1-9][0-9]{0,6})$/.test(auText)) throw new AnalysisFailure('invalid-request','Invalid analysis member');
      const result = await scheduler.store.getOutput(media![3],auText === null ? undefined : Number(auText));
      if (
        !result ||
        result.picture.sourceVersion !== `${media![1]}@${version}`
      ) {
        sendJson(res, 404, { error: "Analysis chunk unavailable" });
        return true;
      }
      const bytes = isProduct(result) ? await encodeProduct(result) : Buffer.from(JSON.stringify(result));
      res.writeHead(200, {
        "content-type": isProduct(result) ? "application/vnd.voidplayer.analysis-v1" : "application/json",
        "content-length": bytes.length,
        "cache-control": "private, no-store",
      });
      res.end(bytes);
      return true;
      } finally {producing=false;if(responseDone||res.destroyed)release();}
    }
    if (media![2] === "requests" && req.method === "POST") {
      const length = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length <= 0 || length > 4096) {
        sendJson(res, 413, {
          error: "Analysis request too large",
          reason: new AnalysisFailure(
            "resource-limit",
            "Analysis request too large",
          ).info,
        });
        return true;
      }
      let body = Buffer.alloc(0);
      for await (const chunk of req) {
        if (body.length + chunk.length > 4096)
          throw new AnalysisFailure(
            "resource-limit",
            "Analysis request too large",
          );
        body = Buffer.concat([body, chunk]);
      }
      let input;
      try {
        input = JSON.parse(body.toString());
      } catch {
        throw new AnalysisFailure("invalid-request", "Invalid analysis JSON");
      }
      if (input.version !== version)
        throw new AnalysisFailure(
          "source-changed",
          "Analysis version mismatch",
        );
      const value = await scheduler.submit(
        media![1],
        version,
        input.target,
        owner,
      );
      sendJson(res, 202, value);
      return true;
    }
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (error) {
    if (error instanceof AdminError) {sendJson(res,error.status,{error:error.message,code:error.code,requestId:ctx.requestId});return true;}
    const reason = failureInfo(error);
    sendJson(
      res,
      reason.kind === "limited"
        ? 429
        : reason.code === "source-changed"
          ? 409
          : reason.code === "internal-error"
            ? 500
            : 400,
      {
        error: error instanceof Error ? error.message : String(error),
        reason,
      },
    );
  }
  return true;
}
