import { captureFrame } from '../presentation/presenter.ts';
import { DEFAULT_ANNOTATION_COLOR } from '../../shared/review/annotation.ts';
import { drawAnnotations } from './annotations/draw.ts';
import { log } from '../logging/log.ts';
import type { Slot } from '../../shared/review/model.ts';
import type { ReviewSession } from '../session.ts';
import { annotationThumbnails, thumbnailSignature } from './annotation-thumbnails.ts';
import { publishMarkPreview, type MarkPreview } from './mark-preview-publish.ts';

type StateTrack = ReturnType<ReviewSession['getState']>['tracks'][number];
type StateMark = ReturnType<ReviewSession['getState']>['marks'][number];
const short = (id: string) => id.slice(0, 8);
const summary = (url: string) => `${url.slice(0, 32)}…(${url.length})`;

/** The entry may reference an unreachable preview (service URL on a page
 * without the service, a corrupt cache row); confirm it decodes. */
function probeImage(url: string, signal: AbortSignal, timeoutMs = 5000): Promise<boolean> {
  return new Promise(resolve => {
    const image = new Image();
    const abort = () => finish(false);
    const timer = setTimeout(abort, timeoutMs);
    function finish(ok: boolean) {
      clearTimeout(timer);
      image.onload = image.onerror = null;
      signal.removeEventListener('abort', abort);
      if (!ok) image.removeAttribute('src');
      resolve(ok);
    }
    signal.addEventListener('abort', abort, { once: true });
    image.onload = () => finish(true);
    image.onerror = abort;
    image.src = url;
  });
}

/**
 * Backfill annotation thumbnails from the presented frame.
 * The editor only generates previews while it is open; marks restored from
 * workspaces, created by the agent, or synced without a preview otherwise
 * render "暂无预览" forever. When playback settles paused on a mark's frame,
 * capture that frame once and publish through the same map + event + DOM
 * contract as the editor, so IndexedDB persistence and server upload pick it
 * up identically. Matching mirrors the editor anchor (media + raw PTS).
 * Signed entries are kept only after their URL proves decodable; a stale
 * service URL or corrupt cache row is regenerated, not skipped.
 */
export function installMarkPreviewBackfill(session: ReviewSession, sources: Record<Slot, HTMLCanvasElement>, editing: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, rerun = false;
  const lifetime = new AbortController();
  const verified = new WeakSet<MarkPreview>();
  function schedule(state = session.getViewState()) {
    clearTimeout(timer);
    if (lifetime.signal.aborted || !state.marks.length || state.playing || state.busy
      || !state.tracks.some(track => track.visible && track.frame)) return;
    timer = setTimeout(() => void fill(), 300);
  }
  function current(track: StateTrack, mark: StateMark, signature: string) {
    if (lifetime.signal.aborted || editing()) return false;
    const state = session.getViewState();
    const presented = state.tracks.find(candidate => candidate.slot === track.slot);
    if (state.playing || state.busy || !presented?.visible || presented.id !== track.id || presented.frame?.ptsUs !== track.frame?.ptsUs) return false;
    const latest = state.marks.find(candidate => candidate.id === mark.id);
    return latest?.mediaId === track.id && thumbnailSignature(latest) === signature;
  }
  async function generate(track: StateTrack, mark: StateMark, signature: string): Promise<boolean> {
    if (!track.frame) return false;
    const source = captureFrame(sources[track.slot]);
    if (!source.width || !source.height) { log.debug('ui', '跳过标注缩略图补抓', { reason: 'empty-source', slot: track.slot }); return false; }
    const thumb = document.createElement('canvas');
    thumb.width = 320; thumb.height = Math.max(1, Math.round(320 * source.height / Math.max(1, source.width)));
    const ctx = thumb.getContext('2d')!;
    ctx.drawImage(source, 0, 0, thumb.width, thumb.height);
    const stageWidth = document.getElementById(`stage-${track.slot}`)?.clientWidth ?? thumb.width;
    drawAnnotations(ctx, (mark.drawings ?? []).filter(d => d.tool !== 'text' || d.text?.trim()), thumb.width, thumb.height, DEFAULT_ANNOTATION_COLOR, thumb.width / Math.max(1, stageWidth));
    const blob = await new Promise<Blob | null>(resolve => thumb.toBlob(resolve, 'image/jpeg', .78));
    if (!blob) { log.debug('ui', '跳过标注缩略图补抓', { reason: 'encode-missing', id: short(mark.id) }); return false; }
    if (blob.size > 128 * 1024) { log.debug('ui', '跳过标注缩略图补抓', { reason: 'oversize', id: short(mark.id), size: blob.size }); return false; }
    if (!current(track, mark, signature)) return false;
    const url = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob); });
    if (!current(track, mark, signature)) return false;
    const preview = { url, width: thumb.width, height: thumb.height, signature };
    verified.add(preview);
    publishMarkPreview(mark.id, preview);
    log.debug('ui', '补抓标注缩略图', { id: short(mark.id), slot: track.slot, size: blob.size });
    return true;
  }
  async function fill() {
    if (lifetime.signal.aborted) return;
    if (running) { rerun = true; return; }
    const state = session.getViewState();
    if (!state.marks.length || state.playing || state.busy || editing()) return;
    const anchored = state.tracks.flatMap(track => {
      if (!track.visible || !track.frame) return [];
      return state.marks
        .filter(mark => mark.mediaId === track.id && mark.frame.ptsUs === track.frame!.ptsUs)
        // Text-only marks already render their text in the card; previews are
        // for real graphics. This also keeps cache/upload contents to marks the
        // editor would generate for.
        .filter(mark => (mark.drawings ?? []).some(d => d.tool !== 'text' || d.text?.trim()))
        .map(mark => ({ track, mark }));
    });
    running = true;
    try {
      const job = anchored.find(({ mark }) => annotationThumbnails.get(mark.id)?.signature !== thumbnailSignature(mark));
      if (job) {
        if (await generate(job.track, job.mark, thumbnailSignature(job.mark))) schedule();
        return;
      }
      const verify = anchored.find(({ mark }) => {
        const entry = annotationThumbnails.get(mark.id);
        return !!entry && !verified.has(entry);
      });
      if (!verify) return;
      const entry = annotationThumbnails.get(verify.mark.id)!;
      const signature = thumbnailSignature(verify.mark);
      const valid = await probeImage(entry.url, lifetime.signal);
      if (!current(verify.track, verify.mark, signature) || annotationThumbnails.get(verify.mark.id) !== entry) return;
      if (valid) {
        verified.add(entry);
        publishMarkPreview(verify.mark.id, entry);
        schedule();
        return;
      }
      log.debug('ui', '标注缩略图损坏，重抓', { id: short(verify.mark.id), preview: summary(entry.url) });
      if (await generate(verify.track, verify.mark, signature)) schedule();
    } catch (error) {
      if (!lifetime.signal.aborted) log.warn('ui', '标注缩略图补抓失败', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
      if (rerun && !lifetime.signal.aborted) { rerun = false; schedule(); }
    }
  }
  return { schedule, dispose() { lifetime.abort(); clearTimeout(timer); } };
}
