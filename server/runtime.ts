import { prepareBundledFrontend } from './frontend-releases.ts';
import { UriCodecQueue } from './uri-state.ts';
import { RuntimeLog } from './logging/runtime.ts';
import { attachRuntimeLog, serverLog } from './logging/logger.ts';
import { logPolicy } from '../shared/service/logging.ts';
import {closeResources,cleanupAfterFailure} from './shutdown.ts';
import { DATA_DIRECTORY_MARKER } from '../shared/service/data-directory.ts';
import { stat, access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { isProviderRoot } from './library-store.ts';
import { MediaLibraryIndex } from './library.ts';
import { createMediaServer, createTrafficState } from './app.ts';
import type { ServiceConfig } from './config.ts';
import { AdminController } from './admin.ts';
import { prepareTls } from './tls.ts';
import { ProtocolGateway, type ManagedServer } from './protocol-server.ts';

export async function validateServiceConfig(config: ServiceConfig, requireStatic = true, checkMedia = true) {
  for (const input of checkMedia ? config.mediaRoots : []) {
    if (isProviderRoot(input)) continue;
    const root = typeof input === 'string' ? input : input.path;
    if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`媒体目录不存在或不可读: ${root}`);
    await access(root, constants.R_OK);
  }
  const staticOk = (await stat(path.join(config.staticDir, 'index.html')).catch(() => null))?.isFile();
  if (requireStatic && !staticOk) throw new Error('缺少构建后的网页，请先运行 npm run build 或使用完整发布包。');
  await mkdir(config.dataDir, { recursive: true }); await access(config.dataDir, constants.W_OK);
  if (config.logsDir) { await mkdir(config.logsDir, { recursive: true }); await access(config.logsDir, constants.W_OK); }
  return { staticOk };
}

export async function startPublishedService(config: ServiceConfig, requireStatic = true, build?: { version: string; revision: string }) {
  const store = path.join(config.dataDir, 'frontend-releases');
  const active = await prepareBundledFrontend(config.staticDir, store);
  if (!active) return startService(config, requireStatic, build);
  return startService({ ...config, staticDir: path.join(store, active) }, requireStatic, build, store);
}

export async function startService(config: ServiceConfig, requireStatic = true, build?: { version: string; revision: string }, frontendStore?: string) {
  const runtimeLog = new RuntimeLog(path.join(config.dataDir, 'runtime-logs'), logPolicy(config.logging).runtime);
  await runtimeLog.start();
  const detach = attachRuntimeLog(runtimeLog);
  try {
    const service = await startLoggedService(config, requireStatic, build, runtimeLog, frontendStore);
    let closing: Promise<void> | undefined;
    return { ...service, runtimeLog, close: () => closing ??= (async () => {
      try { await service.close(); }
      catch (error) {
        serverLog.error('service-shutdown-failed', error); detach();
        return cleanupAfterFailure(error, 'Service shutdown and log drain failed', [['runtime logs', () => runtimeLog.close()]]);
      }
      serverLog.info('service-stopped'); detach();
      await runtimeLog.close();
    })() };
  } catch (error) {
    serverLog.error('service-startup-failed', error);
    detach();
    return cleanupAfterFailure(error, 'Service startup and log drain failed', [['runtime logs', () => runtimeLog.close()]]);
  }
}

async function startLoggedService(config: ServiceConfig, requireStatic: boolean, build: { version: string; revision: string } | undefined,
  runtimeLog: RuntimeLog, frontendStore?: string) {
  const { staticOk } = await validateServiceConfig(config, requireStatic, false);
  await writeFile(path.join(config.dataDir, DATA_DIRECTORY_MARKER), 'VoidPlayer durable user data v1\n', { flag: 'wx' }).catch(error => { if(error.code!=='EEXIST')throw error; });
  const tls = config.tls ? await prepareTls(config.tls, config.dataDir) : undefined;
  const library = new MediaLibraryIndex(config.mediaRoots, { analysisCoreDir:process.env.VOIDPLAYER_ANALYSIS_CORE_DIR || path.join(config.staticDir,'vendor/voidplayer-analysis'), coreDir: process.env.VOIDPLAYER_WASM_CORE_DIR || path.join(config.staticDir,'vendor/voidplayer-core'), ttlMs: config.indexTtlMs, database: path.join(config.dataDir, 'library.sqlite'), settleMs: 1000, watch: config.indexWatch });
  let admin: AdminController | undefined;
  try {
    library.start();
    admin = new AdminController(config,library,build,runtimeLog);
    await admin.reports.start();
  }
  catch(error){return cleanupAfterFailure(error,'Service initialization failed',[['application',()=>library.close(admin?.close())]]);}
  const connection = tls ? { ...tls, port: config.port } : undefined;
  const gateway = new ProtocolGateway(), listeners: ManagedServer[] = [];
  const shared = { library, admin, frontendStore, connection, traffic:createTrafficState(), roots: library.roots, staticDir: staticOk ? config.staticDir : undefined, logsDir: config.logsDir ?? undefined,
    uriQueue: new UriCodecQueue(), bindHost: config.host, allowedHosts: config.allowedHosts,
    clientAddress: tls ? gateway.clientAddress : undefined,
    allowLocalReveal: config.allowLocalReveal && ['127.0.0.1', 'localhost', '::1'].includes(config.host) && ['darwin', 'win32'].includes(process.platform),
  };
  const listen = async (server: ManagedServer, port: number, host: string) => {
    listeners.push(server);
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.removeListener('error',reject);resolve();});});
    return (server.address() as {port:number}).port;
  };
  const closeListeners = async () => { await closeResources('Listeners failed to close', listeners.filter(server=>server.listening).map((server,index)=>[`listener ${index}`,()=>new Promise<void>((resolve,reject)=>{
    const force=setTimeout(()=>server.closeAllConnections(),5000);force.unref();
    server.close(error=>{clearTimeout(force);if(error)reject(error);else resolve();});
  })] as const)); };
  // Admin analysis may still access the shared library index while stopping.
  // Start all independent owners now; the library awaits admin before releasing
  // that shared database, including when listener shutdown itself fails.
  const closeStack = async () => {
    let listenerFailure: unknown;
    try { await closeListeners(); } catch(error) { listenerFailure = error; }
    const adminStopped = admin!.close(), libraryStopped = library.close(adminStopped);
    const owners = [['admin', () => adminStopped], ['library', () => libraryStopped]] as const;
    if (listenerFailure) return cleanupAfterFailure(listenerFailure, 'Service shutdown incomplete', owners);
    await closeResources('Service shutdown incomplete', owners);
  };
  let server: ManagedServer, guide: ManagedServer | undefined;
  try {
    if(tls && connection){
      const plain=createMediaServer(shared), secure=createMediaServer({...shared,tls});
      const plainPort=await listen(plain,0,'127.0.0.1'),securePort=await listen(secure,0,'127.0.0.1');
      server=gateway.create(plainPort,securePort);
      connection.port=await listen(server,config.port,config.host);
      if(config.httpPort!==null){
        guide=gateway.create(plainPort,securePort);
        const httpPort=config.httpPort ?? (config.port===0?0:config.port===65535?65534:config.port+1);
        await listen(guide,httpPort,config.host);
      }
    }else{server=createMediaServer(shared);await listen(server,config.port,config.host);}
  } catch(error){return cleanupAfterFailure(error, 'Service listener startup failed', [['service', closeStack]]);}
  const address = tls?.hosts.find(h => !['localhost', '127.0.0.1', '::1'].includes(h)) ?? config.host;
  serverLog.info('service-listening', { message: `媒体服务: ${tls ? 'https' : 'http'}://${address.includes(':') ? `[${address}]` : address}:${(server.address() as {port:number}).port} · ${config.mediaRoots.length} 个媒体目录` });
  if (tls?.caFile) serverLog.info('service-certificate', { message: `首次访问：将 ${tls.caFile} 复制到客户端，导入当前用户的受信任根证书。\nCA SHA-256: ${tls.fingerprint}\nWindows: certutil -user -addstore Root voidplayer-ca.crt` });
  if (guide) serverLog.info('service-http-guide', { message: `HTTP 入口: http://${address.includes(':') ? `[${address}]` : address}:${(guide.address() as { port: number }).port}/` });
  let closing: Promise<void> | undefined;
  return { server, library, tls, guide, close: () => closing ??= closeStack() };
}
