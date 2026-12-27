import {randomUUID} from 'node:crypto';
import {EXISTING_PATH} from './existing-pages.ts';
import type {StdioPageChannel} from './stdio.ts';

/** No redirect, DNS discovery, TLS exception, retries or owned server here. */
export class ExistingPageClient implements StdioPageChannel{
  client:{name:string;version:string}|null=null;clientRevision=0;ready=false;
  private stopped=false;
  private heartbeat?:ReturnType<typeof setInterval>;
  private calls=new Map<string,AbortController>();
  private chain=Promise.resolve();
  private lifetime = new AbortController();
  private active = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private origin:string;private id:string;private secret:string;
  private constructor(origin:string,id:string,secret:string){this.origin=origin;this.id=id;this.secret=secret;}
  static async create(value:string){
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Specify an exact loopback service origin, without credentials, path, query or fragment');
    const data=await ExistingPageClient.post(url.origin,'request',{});
    const channel=new ExistingPageClient(url.origin,data.id,data.secret);
    channel.heartbeat=setInterval(()=>{void channel.sync().catch(()=>channel.close());},1000);channel.heartbeat.unref();
    return {channel,pairingCode:data.pairingCode,expiresAt:data.expiresAt};
  }
  private static async post(origin:string,route:string,body:unknown,id?:string,secret?:string,signal?:AbortSignal){
    const response=await fetch(origin+EXISTING_PATH+'/'+route,{method:'POST',headers:{'content-type':'application/json',...(id?{'x-voidplayer-bridge-request':id,authorization:'Bearer '+secret}:{})},body:JSON.stringify(body),redirect:'error',signal:signal??AbortSignal.timeout(4000)});
    const reader=response.body!.getReader();let bytes=0;const chunks:Uint8Array[]=[];
    try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>128*1024){await reader.cancel();throw Error('channel-response-budget');}chunks.push(value);}}finally{reader.releaseLock();}
    const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!response.ok)throw Error(value.code??'channel-unavailable');return value;
  }
  private post(route: string, body: unknown = {}, signal?: AbortSignal) {
    if (this.stopped) return Promise.reject(Error('channel-closed'));
    const bounded = AbortSignal.any([this.lifetime.signal, signal ?? AbortSignal.timeout(4000)]);
    const operation = ExistingPageClient.post(this.origin, route, body, this.id, this.secret, bounded);
    this.active.add(operation);
    return operation.finally(() => this.active.delete(operation));
  }
  private enqueue(route: 'sync' | 'revoke', body?: unknown) {
    const operation = this.chain.then(() => this.post(route, body)).then(() => {});
    // Report a failed sync to its caller. Keep the queue usable for the next
    // revision, which must be confirmed by the service before dispatch.
    this.chain = operation.catch(() => {});
    return operation;
  }
  sync() { return this.enqueue('sync', { client: this.client, revision: this.clientRevision, ready: this.ready }); }
  status(){return this.post('status');}
  receipt(operationId:unknown){return this.post('receipt',{operationId});}
  call(name:unknown,args:unknown,onCorrelation:(v:string)=>void){
    const callId=randomUUID(),controller=new AbortController();this.calls.set(callId,controller);onCorrelation(callId);
    return this.post('call',{callId,name,args},AbortSignal.any([controller.signal,AbortSignal.timeout(18000)])).catch(()=>({isError:true,code:'outcome-unknown',automaticReplay:false,reason:'service-connection-lost',...(args&&typeof args==='object'?{epoch:(args as Record<string,unknown>).epoch,operationId:(args as Record<string,unknown>).operationId}:{})})).finally(()=>this.calls.delete(callId));
  }
  cancel(correlation:string){this.calls.get(correlation)?.abort();}
  revoke(_reason: string) { void this.enqueue('revoke'); }
  close() {
    if (this.closing) return this.closing;
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.lifetime.abort();
    const retire = ExistingPageClient.post(this.origin, 'close', {}, this.id, this.secret);
    // A lost close acknowledgement leaves the server's short lease in force.
    return this.closing = Promise.allSettled([this.chain, ...this.active, retire]).then(() => {});
  }
}
