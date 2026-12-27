import {requestContext} from './logging/request-context.ts';
import { UriCodecQueue } from './uri-state.ts';
import { ReportLogs } from './logging/reports.ts';
import { serverLog } from './logging/logger.ts';
import { DEFAULT_LOG_POLICY } from '../shared/service/logging.ts';
import {ExistingPageRequests} from './bridge/existing-pages.ts';
import { FrontendReleases } from './frontend-releases.ts';
import { StaticAssets } from './static-assets.ts';
import { AnalysisScheduler } from './analysis/bitstream/scheduler.ts';
import { handleAnalysisRoutes } from './analysis/bitstream/routes.ts';
import { randomUUID } from 'node:crypto';
import { guestActor, browserUserId } from './identity.ts';
import { createRequestServer } from './protocol-server.ts';
import type { ManagedServer } from './protocol-server.ts';
import { requestAuthority, requestHostPolicy } from './http.ts';
import type { ServerOptions as HttpsOptions } from 'node:https';
import { encryptedRequest } from './tls.ts';
import type { ConnectionOptions } from './connection-guide.ts';
import type { IncomingMessage, ServerResponse } from './http.ts';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { localRequest } from './reveal.ts';
import { clientIp, setClientAddress } from './client-address.ts';
import { MediaLibraryIndex } from './library.ts';
import type { AdminController } from './admin.ts';
import { ISOLATION_HEADERS, sendJson } from './http-utils.ts';
import { handleConnectionRoutes } from './routes/connection.ts';
import { handleStateRoutes } from './routes/state.ts';
import { handleContentRoutes } from './routes/content.ts';
import type { RouteContext } from './routes/context.ts';
import type {PageChannel} from './bridge/page-channel.ts';

// HTTP resources and explicit commands are documented in docs/http-api.md.
// Media descriptions are separate from version-pinned content; static hosting is optional.

export function createTrafficState() { return { sockets:new Set<import('node:net').Socket>(),activeRequests:0,completedRequests:0,abortedRequests:0,recentRequests:[] as Record<string,unknown>[] }; }

export interface ServerOptions {
  /** Installed only by the explicit temporary stdio page launcher. */
  pageBridge?:PageChannel;
  traffic?: ReturnType<typeof createTrafficState>;
  roots: import('./library-store.ts').MediaRoot[];
  tls?: HttpsOptions;
  connection?: ConnectionOptions;
  uriQueue?: UriCodecQueue;
  bindHost?: string;
  allowedHosts?: readonly string[];
  clientAddress?: (req: IncomingMessage) => string;
  library?: MediaLibraryIndex;
  admin?: AdminController;
  allowLocalReveal?: boolean;
  reveal?: (absolutePath: string) => Promise<void>;
  staticDir?: string;
  frontendStore?: string;
  /** Directory that receives user-submitted logs (POST /api/logs). */
  logsDir?: string;
  onLog?: (entry: Record<string, unknown>) => void;
}

export function createMediaServer(options: ServerOptions & { tls?: undefined }): import('node:http').Server;
export function createMediaServer(options: ServerOptions): ManagedServer;
export function createMediaServer(options: ServerOptions): ManagedServer {
  const connection = options.connection;
  const acceptsHost = requestHostPolicy(options.bindHost, [...options.allowedHosts ?? [], ...connection?.hosts ?? []],
    connection?.hosts.length ? undefined : connection?.cert);
  const library = options.library ?? new MediaLibraryIndex(options.roots,{coreDir:process.env.VOIDPLAYER_WASM_CORE_DIR || (options.staticDir ? path.join(options.staticDir,'vendor/voidplayer-core') : undefined)});
  if (!options.library) library.start();
  const analysisCore = process.env.VOIDPLAYER_ANALYSIS_CORE_DIR || path.join(options.staticDir ?? path.join(process.cwd(), 'public'), 'vendor/voidplayer-analysis');
  const analysis = options.admin?.analysisFor(analysisCore) ?? new AnalysisScheduler(library, analysisCore, library.analysisDirectory);
  const stopLocalAnalysis = options.admin ? undefined : library.registerIndexReader(() => analysis.close());
  const staticDir = options.staticDir ? path.resolve(options.staticDir) : undefined;
  const staticRoot = staticDir ? fs.realpath(staticDir).catch(() => null) : Promise.resolve(null);
  const releases = options.frontendStore ? new FrontendReleases(options.frontendStore) : undefined;
  const flat = staticRoot.then(root => root ? { root, assets: new StaticAssets(root) } : undefined);
  const logLine = options.onLog ?? (entry => serverLog.info('http-request', entry));
  const reports = options.admin?.reports ?? new ReportLogs(options.logsDir ?? null, DEFAULT_LOG_POLICY.reports);
  const uriQueue = options.uriQueue ?? new UriCodecQueue();
  const traffic=options.traffic ?? createTrafficState();
  const {sockets,recentRequests}=traffic;

  const existingPages=options.pageBridge?undefined:new ExistingPageRequests();
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const authority = requestAuthority(req);
    if (!authority) { sendJson(res, 400, { error: 'Invalid request authority' }); return; }
    const hostname = new URL('http://' + authority).hostname;
    const site = req.headers['sec-fetch-site'];
    if (!acceptsHost(hostname) || (site !== undefined && site !== 'same-origin' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? ''))) {
      sendJson(res, 403, { error: 'Request host or site denied' });
      return;
    }
    if(options.clientAddress)setClientAddress(req,options.clientAddress(req));
    if (options.pageBridge && !localRequest(req)) { sendJson(res, 403, { error: 'Local peer required' }); return; }
    // Capture before awaiting routes: an HTTP/2 stream may detach its socket on close.
    const ip = clientIp(req);
    if(existingPages&&await existingPages.handle(req,res))return;
    if(options.pageBridge)try{if(await options.pageBridge.handle(req,res))return;}
    catch{if(!res.headersSent&&!res.destroyed)sendJson(res,503,{code:'bridge-host-unavailable'});else res.end();return;}
    const started = performance.now();
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    res.setHeader('link', '</llms.txt>; rel="describedby"; type="text/plain", </agent.md>; rel="alternate"; type="text/markdown", </api/agent>; rel="service-desc"; type="application/json", </api/agent/tasks>; rel="item"; type="application/json"');
    if (encryptedRequest(req) || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)) {
      for (const [key, value] of Object.entries(ISOLATION_HEADERS)) res.setHeader(key, value);
    }
    const resource = requestContext(req,library);
    let logged = false, servingStaticFile = false;
    traffic.activeRequests++;
    const ctx: RouteContext = {
      options, library, requestId, reports, uriQueue, currentFrontend: releases && (() => releases.currentBuildId()),
      actor: guestActor(browserUserId(req)) ?? options.admin?.users.user(browserUserId(req)) ?? null,
      adminExtra: { traffic, sockets, recentRequests },
    };
    const finish = () => {
      if (logged) return; logged = true;
      traffic.activeRequests--; traffic.completedRequests++; if (!res.writableFinished) traffic.abortedRequests++;
      const pathname = (req.url ?? '/').split('?')[0];
      if (pathname === '/api/health' || pathname === '/api/ready') return;
      // Completed file responses have an exact encoded length. An interrupted stream has no confirmed total.
      let transfer;
      if (servingStaticFile) {
        const bodyless = req.method === 'HEAD' || res.statusCode === 304;
        const length = res.getHeader('content-length');
        transfer = { responseBodyBytes: bodyless ? 0 : res.writableFinished && length !== undefined ? Number(length) : null,
          contentEncoding: res.getHeader('content-encoding') ?? 'identity' };
      }
      const entry = { ...transfer, t: new Date().toISOString(), requestId, clientIp: ip, actorId: ctx.actor?.id ?? (localRequest(req) ? 'local' : null), method: req.method, ...resource, status: res.statusCode, completed: res.writableFinished, ms: Math.round(performance.now() - started) };
      logLine(entry);
      if (!pathname.startsWith('/api/admin/') || req.method !== 'GET') { recentRequests.push(entry); if (recentRequests.length > 200) recentRequests.shift(); }
    };
    res.once('finish', finish); res.once('close', finish);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (await handleConnectionRoutes(ctx, req, res, url)) return;
      if (await handleStateRoutes(ctx, req, res, url)) return;
      if (await handleAnalysisRoutes(ctx,req,res,url,analysis)) return;
      if (await handleContentRoutes(ctx, req, res, url)) return;
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not found' }); return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'read only' }); return;
      }
      if (staticDir) {
        const rel = decodeURIComponent(['/', '/connection'].includes(url.pathname) ? '/index.html' : ['/admin', '/admin/'].includes(url.pathname) ? '/admin/index.html' : url.pathname);
        const version = url.searchParams.get('v');
        const view = releases ? await releases.resolve(rel.slice(1), version) : await flat;
        const root = view?.root;
        if (releases && !root && version && rel.startsWith('/vendor/')) {
          sendJson(res, 409, { error: '静态资源版本已过保留期，请刷新页面。' }); return;
        }
        const candidate = root ? path.join(root, rel) : '';
        const real = await fs.realpath(candidate).catch(() => null);
        if (view && root && real && (real === root || real.startsWith(root + path.sep)) && (await fs.stat(real)).isFile()) {
          servingStaticFile = true;
          await view.assets.serve(req, res, url, real);
          return;
        }
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      serverLog.error('http-request-failed', error, { requestId, clientIp: ip, actorId: ctx.actor?.id ?? null,
        method: req.method, url: (req.url ?? '/').split('?')[0] });
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    }
  };
  const server = createRequestServer(options.tls, handleRequest);
  server.on('close',()=>existingPages?.close());
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('close', () => {
    // A supplied library remains caller-owned. The registered reader is still
    // part of the application drain if the caller closes it before this server.
    const stopped = options.library ? stopLocalAnalysis?.() : library.close();
    if (!options.admin) void reports.close();
    void stopped?.catch(error => serverLog.error('application-shutdown-failed', error));
  });
  return server;
}
