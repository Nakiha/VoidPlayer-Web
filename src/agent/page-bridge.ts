import {BRIDGE_PATH,PAGE_BRIDGE_LIMITS as L,PAGE_TOOLS,pageBridgeResult} from '../../shared/service/page-bridge.ts';
import type {PageCommand,PageScope} from '../../shared/service/page-bridge.ts';
import {validateToolInput} from './tool-input.ts';
import {currentActor} from '../services/identity.ts';
import {t,msg} from '../i18n.ts';
import type {ReviewSession} from '../session.ts';
import type {reviewTools} from '../agent.ts';

/** Owned hosts use a document credential. Ordinary loopback pages require explicit pairing. */
export function installPageBridge(session:ReviewSession,tools:ReturnType<typeof reviewTools>,signal:AbortSignal){
  if (window.top !== window || signal.aborted) return;
  const meta=document.querySelector<HTMLMetaElement>('meta[name="voidplayer-page-bridge"]');
  const existing=!meta;
  if(existing&&!['localhost','127.0.0.1','[::1]'].includes(location.hostname))return;
  let documentToken=meta?.content??'',requestId='',expiresAt=0;meta?.remove();
  const pageId=crypto.randomUUID();
  const settings=document.querySelector<HTMLDialogElement>('#settings')!;
  const pane=document.getElementById('page-bridge-settings')!;
  const $=<T extends HTMLElement=HTMLElement>(id:string)=>pane.querySelector<T>('#page-bridge-'+id)!;
  pane.hidden=false;
  document.getElementById('settings-tab-experimental')!.hidden = false;
  $('command').textContent = `node scripts/mcp-page-bridge.ts --existing-origin ${location.origin}`;
  const codeInput = $<HTMLInputElement>('code');
  let pairingOpen = false, closed = false, suspended = false;
  const read=$<HTMLInputElement>('read');
  read.checked=read.disabled=!existing;
  let grant:{token:string;epoch:string;scopes:PageScope[];binding:string;clientClaim:unknown}|undefined;
  let generation=0,refreshSequence=0,inFlight=0,connecting=false,stopped=false,descriptor:unknown,reviewedRevision:number|undefined,reviewedReady=false;
  let controller=new AbortController();
  // URI view parameters change during authorized seek/pan operations. The
  // grant follows this document's actual identity and opened source generations.
  const binding=()=>JSON.stringify([location.pathname,currentActor()?.id??null,session.getViewState().tracks.map(x=>[x.slot,x.id,x.sourceGen])]);
  const workspaceLabel=()=>session.getViewState().tracks.map(x=>`${x.slot}: ${x.name}`).join(' / ')||t(msg('pageBridge.empty','空工作区'));
  const workspace=()=>`${pageId} · ${workspaceLabel()}`.slice(0,300);
  const note=(s:string)=>{$('status').textContent=s;};
  const render=()=>{
    const review = !existing || !!requestId;
    const showPair = !review && pairingOpen;
    $('start').hidden = review || pairingOpen;
    $('start').setAttribute('aria-expanded', String(showPair));
    $('pairing').hidden = !showPair;
    $('cancel').toggleAttribute('disabled', connecting);
    if (!showPair) {
      $('guide').hidden = true;
      $('help').setAttribute('aria-expanded', 'false');
    }
    for (const id of ['target','permissions','actions']) $(id).hidden = !review;
    $('pair').toggleAttribute('disabled', review || connecting || stopped || !codeInput.value.trim());
    $('reset').hidden = !existing || !requestId || closed;
    $('connect').hidden = !!grant;
    $('revoke').hidden = !grant;
    if (review) {
      const client = grant?.clientClaim ?? descriptor;
      $('client').textContent = typeof client === 'string' ? client : client && typeof client === 'object' && 'name' in client
        ? [client.name, 'version' in client && client.version].filter(Boolean).join(' · ') : '—';
      $('workspace').textContent = workspaceLabel();
    }
    $('connect').toggleAttribute('disabled',!!grant||inFlight>0||connecting||stopped||!reviewedReady||!['read','view','annotate'].some(id=>$<HTMLInputElement>(id).checked));
    $('revoke').toggleAttribute('disabled',!grant);
    for(const id of (existing?['read','view','annotate']:['view','annotate']))$(id).toggleAttribute('disabled',!!grant||connecting);
    pane.dataset.connected=String(!!grant);
  };
  async function post(route: string, body: unknown, token: string, abort?: AbortSignal, keepalive = false, request = requestId) {
    const response=await fetch(BRIDGE_PATH+'/'+route,{method:'POST',headers:{'content-type':'application/json','x-voidplayer-bridge':'1',authorization:'Bearer '+token,...(request?{'x-voidplayer-bridge-request':request}:{})},body:JSON.stringify(body),cache:'no-store',signal:abort,keepalive});
    const reader=response.body!.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>L.stdioBytes){await reader.cancel();throw Error('channel-response-budget');}chunks.push(value);}}finally{reader.releaseLock();}
    const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.byteLength;}
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));if(!response.ok)throw Error(value.code??'channel-disconnected');return value;
  }
  function retire(token: string, request: string) {
    void post('retire', {}, token, undefined, true, request).catch(() => {});
  }
  function retireDocument() {
    if (!documentToken) return;
    const token = documentToken;
    documentToken = '';
    retire(token, requestId);
  }
  function revoke(message:string,retire=false){
    const old = grant;
    ++generation;
    grant = undefined;
    connecting = false;
    controller.abort();
    controller = new AbortController();
    // Retiring the owning document revokes its grant in the same action.
    if (retire && documentToken) retireDocument();
    else if (old) void post('revoke', { epoch: old.epoch }, old.token, undefined, true).catch(() => {});
    note(message);render();
  }
  async function execute(command:PageCommand,g:NonNullable<typeof grant>,epoch:number){
    if(epoch!==generation||grant!==g||g.binding!==binding())return;
    const d=PAGE_TOOLS[command.name];
    if(!d||!Object.hasOwn(PAGE_TOOLS,command.name)||!g.scopes.includes(d.scope)||command.epoch!==g.epoch){revoke(t(msg('pageBridge.invalid','收到不符合授权范围的命令，连接已撤销')));return;}
    const tool=tools.find(t=>t.name===command.name);if(!tool){revoke('unknown-tool');return;}
    inFlight++;render();let executing=true;
    const physicallyFinished=()=>{if(executing){executing=false;inFlight--;render();}};
    try{
      validateToolInput(d.inputSchema,command.input);
      let result:unknown;
      try{result=await tool.execute(command.input)??{completed:true};}
      catch{result={isError:true,code:'page-operation-failed',correlation:command.correlation,operationId:command.operationId??null};}
      // The facade has settled. Waiting for the delivery ACK is not an active
      // domain operation: the server may already dispatch the next command.
      physicallyFinished();
      result=pageBridgeResult(command.name,result,g.scopes);
      if(epoch!==generation||grant!==g||g.binding!==binding())return;
      if(new TextEncoder().encode(JSON.stringify(result)??'').byteLength>L.resultBytes){revoke(t(msg('pageBridge.large','结果超过通道预算，写入结果可能未知；请保留原 correlation，勿自动重试')));return;}
      await post('reply',{epoch:g.epoch,correlation:command.correlation,result},g.token,controller.signal);
    }catch{if(epoch===generation)revoke(t(msg('pageBridge.lost','通道已断开；已派发写入的结果可能未知，不会自动重放')));}
    finally{physicallyFinished();}
  }
  async function poll(g:NonNullable<typeof grant>,epoch:number){
    try{while(epoch===generation&&grant===g&&!signal.aborted){
      const value=await post('poll',{epoch:g.epoch},g.token,controller.signal);
      if(epoch!==generation||grant!==g)return;
      if(g.binding!==binding()){revoke(t(msg('pageBridge.changed','身份或工作区来源已改变，请重新明确授权')));return;}
      if(value.command){if(inFlight){revoke('concurrent-command');return;}void execute(value.command,g,epoch);}
    }}catch{if(epoch===generation)revoke(t(msg('pageBridge.lost','通道已断开；已派发写入的结果可能未知，不会自动重放')));}
  }
  async function refresh(){
    if (stopped || signal.aborted) return null;
    if(existing&&!requestId){reviewedReady=false;render();return null;}
    const seq=++refreshSequence,owner=generation;
    try{const r=await fetch(BRIDGE_PATH+'/descriptor',{cache:'no-store',headers:existing?{authorization:'Bearer '+documentToken,'x-voidplayer-bridge-request':requestId}:{},signal:AbortSignal.timeout(3000)});if(!r.ok)throw Error('host-unavailable');const d=await r.json();if(seq!==refreshSequence||owner!==generation||signal.aborted)return null;reviewedRevision=d.clientRevision;reviewedReady=d.ready;descriptor=d.clientClaim??t(msg('pageBridge.noClient','MCP 客户端尚未初始化'));render();return d;}
    catch{if(seq===refreshSequence&&owner===generation&&!signal.aborted){reviewedReady=false;descriptor=t(msg('pageBridge.unavailable','本机桥进程不可用；普通 HTTP 后台任务不受页面连接影响'));render();}return null;}
  }
  for(const id of ['read','view','annotate'])$(id).onchange=render;
  $('start').onclick = () => { pairingOpen = true; render(); codeInput.focus(); };
  $('cancel').onclick = () => {
    pairingOpen = false; codeInput.value = ''; note(''); render(); $('start').focus();
  };
  $('help').onclick = () => {
    $('guide').hidden = !$('guide').hidden;
    $('help').setAttribute('aria-expanded', String(!$('guide').hidden));
  };
  codeInput.oninput = render;
  function clearPairing() {
    ++refreshSequence;
    requestId = '';
    expiresAt = 0;
    reviewedReady = false;
    reviewedRevision = undefined;
    descriptor = undefined;
    connecting = pairingOpen = false;
    codeInput.value = '';
    codeInput.toggleAttribute('disabled', false);
    for (const id of ['read', 'view', 'annotate']) $<HTMLInputElement>(id).checked = false;
  }
  if (existing) $('pair').onclick = async event => {
    if (!event.isTrusted || !navigator.userActivation.isActive || grant || connecting || inFlight || stopped || requestId) return;
    connecting = true;
    const current = ++generation, code = codeInput.value;
    codeInput.value = '';
    render();
    try {
      const issued = await post('existing/document', {}, '', AbortSignal.timeout(4000));
      if (current !== generation || stopped || signal.aborted) {
        retire(issued.documentToken, '');
        return;
      }
      // Track ownership before pairing. Retirement also covers a lost pair
      // response, when the service knows the request ID but the page does not.
      documentToken = issued.documentToken;
      const paired = await post('existing/pair', { code }, documentToken, AbortSignal.timeout(4000));
      if (current !== generation || stopped || signal.aborted) return;
      requestId = paired.id;
      expiresAt = paired.expiresAt;
      codeInput.toggleAttribute('disabled', true);
      await refresh();
      if (current !== generation || stopped || signal.aborted) return;
      note(t(msg('pageBridge.pairReviewTarget','请核对此页面：{page}；配对信息已单次消费，临时授权最晚于 {expiry} 到期'),
        { page: location.origin + location.pathname + ' · ' + pageId, expiry: new Date(expiresAt).toLocaleTimeString() }));
    } catch {
      if (current === generation && !stopped) {
        retireDocument();
        note(t(msg('pageBridge.pairUnavailable','配对不可用：信息不符、已到期、已消费或客户端尚未就绪，请发起新请求，页面数据尚未分享')));
      }
    } finally {
      if (current === generation) { connecting = false; render(); }
    }
  };
  if(existing)$('reset').onclick=event=>{
    if(!event.isTrusted||!navigator.userActivation.isActive||inFlight||connecting||signal.aborted||closed)return;
    revoke(t(msg('pageBridge.pairCleared','已清除配对，请输入新的一次性信息，并重新选择权限')),true);
    clearPairing();
    stopped = false;
    pairingOpen = true; render(); codeInput.focus();
  };
  settings.addEventListener('settings-pane-change',event=>{
    if((event as CustomEvent<string>).detail!=='experimental')return;
    void refresh();render();
  },{signal});
  settings.addEventListener('close',()=>{ pairingOpen=false; codeInput.value=''; if (existing && !requestId) note(''); render(); },{signal});
  $('revoke').onclick=()=>revoke(t(msg('pageBridge.revoked','已撤销；已开始的操作可能仍会完成，重新连接必须再次确认')));
  $('connect').onclick=async event=>{
    if(!event.isTrusted||!navigator.userActivation.isActive||grant||inFlight||connecting||stopped)return;
    connecting=true;render();
    const current=++generation,original=binding(),clientClaim=descriptor,request=requestId;
    try{
      if(!reviewedReady)throw Error('client-not-ready');
      const scopes:PageScope[]=[];if($<HTMLInputElement>('read').checked)scopes.push('read');if($<HTMLInputElement>('view').checked)scopes.push('view');if($<HTMLInputElement>('annotate').checked)scopes.push('annotate');
      const accepted=await post('connect',{context:pageId,workspace:workspace(),scopes,clientRevision:reviewedRevision},documentToken,AbortSignal.timeout(4000));
      if (current !== generation || original !== binding() || signal.aborted) {
        void post('revoke', { epoch: accepted.epoch }, accepted.token, undefined, true, request).catch(() => {});
        return;
      }
      grant={token:accepted.token,epoch:accepted.epoch,scopes,binding:original,clientClaim};
      note(t(msg('pageBridge.connected','已连接此页面，关闭设置后授权仍有效，可在此撤销')));void poll(grant,current);
    } catch {
      if (current !== generation) return;
      await refresh();
      if (current === generation) note(t(msg('pageBridge.connectFailed','未能确认连接，请检查客户端及目标页面；不会自动重连或跟随其他标签')));
    }
    finally { if (current === generation) { connecting = false; render(); } }
  };
  render();
  const expiry=setInterval(()=>{if(existing&&expiresAt&&Date.now()>=expiresAt){expiresAt=0;stopped=true;revoke(t(msg('pageBridge.pairExpired','临时授权已到期')),true);}},500);
  const unsubscribe=session.subscribe(()=>{if(grant&&grant.binding!==binding())revoke(t(msg('pageBridge.changed','身份或工作区来源已改变，请重新明确授权')));});
  window.addEventListener('voidplayer-identity-change',()=>{if(grant)revoke(t(msg('pageBridge.changed','身份或工作区来源已改变，请重新明确授权')));},{signal});
  for(const name of ['popstate','hashchange'])window.addEventListener(name,()=>{if(grant&&grant.binding!==binding())revoke(t(msg('pageBridge.changed','身份或工作区来源已改变，请重新明确授权')));},{signal});
  function closeDocument() {
    if (closed) return;
    closed = stopped = true;
    clearInterval(expiry);
    unsubscribe();
    revoke('', true);
  }
  window.addEventListener('pagehide', event => {
    if (!event.persisted || !existing) { closeDocument(); return; }
    if (closed || suspended) return;
    suspended = stopped = true;
    revoke('', true);
    clearPairing();
    render();
  }, { signal });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || signal.aborted) return;
    if (!existing) {
      note(t(msg('pageBridge.resumeHost', '临时页面已从历史记录恢复，请刷新页面后重新确认授权')));
      return;
    }
    if (closed || !suspended) return;
    suspended = stopped = false;
    note(t(msg('pageBridge.resumePair', '页面已从历史记录恢复，请重新配对并确认权限')));
    render();
  }, { signal });
  signal.addEventListener('abort', closeDocument, { once: true });
}
