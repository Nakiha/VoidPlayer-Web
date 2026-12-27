import { referenceVersion } from '../../shared/media/io/media-reference.ts';
import { apiError } from '../services/api-error.ts';
import { currentActor } from '../services/identity.ts';
import type { AnnotationOperation, AnnotationPage, AnnotationRecord } from '../../shared/review/annotation-record.ts';
import { parseAnnotationOperation } from '../../shared/review/annotation-command.ts';
import type { AnnotationEventPage } from '../../shared/review/annotation-events.ts';
export class AnnotationClient {
  private signal: AbortSignal;
  constructor(signal: AbortSignal) { this.signal=signal; }
  async request<T>(url: string, method='GET', body?: unknown, actor=currentActor()?.id): Promise<T> {
    const response=await fetch(url,{method,cache:'no-store',headers:{...(actor?{'x-voidplayer-actor':actor}:{}),...(method==='GET'?{}:{'x-voidplayer-action':'annotation','content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.any([this.signal,AbortSignal.timeout(10000)])});
    const result=await response.json(); if(!response.ok)throw apiError(response.status, result);return result;
  }
  spaces(){return this.request<{id:string;name:string;source?:{id:string;version:string;url:string}}[]>('/api/annotations/media');}
  changes(space:string,after=0){return this.request<AnnotationPage>(`/api/annotations/media/${space}?after=${after}`);}
  async mutate(space: string, operation: AnnotationOperation, actor?: string) {
    const record = await this.request<AnnotationRecord>(`/api/annotations/media/${space}`, 'POST', parseAnnotationOperation(operation), actor);
    if (typeof window !== 'undefined') {
      const media = record.document?.media?.find(item => item.id === record.document.mark?.mediaId);
      const version = referenceVersion(media?.source?.url);
      const detail = version && media?.source ? media.source.id + '.' + version : undefined;
      window.dispatchEvent(new CustomEvent('voidplayer:annotation-committed', { detail }));
    }
    return record;
  }
  events(space:string,after?:number){return this.request<AnnotationEventPage>(`/api/annotations/events/${space}${after===undefined?'':`?after=${after}`}`);}
  read(space:string,id:string){return this.request<AnnotationRecord>(`/api/annotations/media/${space}/${id}`);}
}
