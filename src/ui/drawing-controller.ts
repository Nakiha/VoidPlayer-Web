import { SLOTS, type Slot } from '../../shared/review/model.ts';
import type { Point } from '../../shared/review/annotation.ts';
import type { ReviewSession } from '../session.ts';
import type { installDrawingEditor, RectangleDrag } from './drawing-editor.ts';
import { annotationFrameRect, renderAnnotations } from './annotation-svg.ts';
import { annotationThumbnails } from './annotation-thumbnails.ts';
import { requireElement as $ } from './require-element.ts';

type State = ReturnType<ReviewSession['getViewState']>;
type Editor = ReturnType<typeof installDrawingEditor>;
type Intent = {
  slot: Slot;
  sourceGen: number;
  ptsUs: number;
  markId?: string;
  drawingId?: string;
  drag?: RectangleDrag;
};

/** Saved drawings need no toolbar or input handlers. Maintain them even if the editor never loads. */
function savedLayers(session: ReviewSession, canvases: Record<Slot, HTMLCanvasElement>) {
  let observedMarks = -1, signature = '', hidden = false;
  return (state: State, active: boolean) => {
    const changed = session.marksRevision !== observedMarks;
    if (changed) {
      observedMarks = session.marksRevision;
      const kept = new Set(state.marks.map(mark => mark.id));
      for (const id of annotationThumbnails.keys()) if (!kept.has(id)) annotationThumbnails.delete(id);
    }
    const next = state.marks.length
      ? state.tracks.map(t => `${t.slot}/${t.sourceGen}/${t.frame?.ptsUs}`).join('|') : 'empty';
    if (!changed && next === signature && hidden === active) return;
    signature = next;
    hidden = active;
    for (const slot of SLOTS) {
      const svg = $<SVGSVGElement>(`annotations-${slot}`), track = state.tracks.find(t => t.slot === slot);
      const shapes = state.marks.filter(m => m.mediaId === track?.id && m.frame.ptsUs === track?.frame?.ptsUs).flatMap(m => m.drawings ?? []);
      renderAnnotations(svg, shapes, canvases[slot].width / Math.max(1, canvases[slot].height));
      svg.toggleAttribute('hidden', active || !shapes.length);
    }
  };
}

export function installDrawingController(session: ReviewSession, canvases: Record<Slot, HTMLCanvasElement>, signal: AbortSignal,
  showError: (error: unknown) => void) {
  const button = $<HTMLButtonElement>('toggle-annotations');
  const saved = savedLayers(session, canvases);
  let editor: Editor | undefined, pending: Intent | undefined;
  const active = () => !!pending || !!editor?.active();
  function cancelPending() {
    pending = undefined;
    button.removeAttribute('aria-busy');
  }
  function current(state: State, request: Intent) {
    const track = state.tracks.find(t => t.slot === request.slot);
    if (state.playing || state.busy || !track || track.sourceGen !== request.sourceGen || track.frame?.ptsUs !== request.ptsUs) return false;
    return !request.markId || state.marks.some(m => m.id === request.markId && m.mediaId === track.id && m.frame.ptsUs === request.ptsUs);
  }
  function render(state: State) {
    const available = state.tracks.some(track => track.frame && !track.failure);
    button.disabled = !available;
    const disabled = String(!available || state.busy);
    if (button.getAttribute('aria-disabled') !== disabled) button.setAttribute('aria-disabled', disabled);
    if (pending && !current(state, pending)) cancelPending();
    if (editor) editor.render(state);
    else saved(state, false);
  }
  async function load(request: Intent) {
    pending = request;
    button.setAttribute('aria-busy', 'true');
    try {
      const module = await import('./drawing-editor.ts');
      if (signal.aborted || pending !== request || !current(session.getViewState(), request) || document.querySelector('dialog[open]')) return;
      editor = module.installDrawingEditor(session, canvases, saved);
      cancelPending();
      editor.open(request.slot, request.markId, request.drawingId);
      if (request.drag) editor.beginRectangle(request.slot, request.drag);
    } catch (error) {
      if (!signal.aborted) showError(error);
    } finally {
      if (pending === request) cancelPending();
    }
  }
  function open(slot: Slot, markId?: string, drawingId?: string, drag?: RectangleDrag) {
    if (signal.aborted || session.getViewState().busy) return;
    if (editor) {
      editor.open(slot, markId, drawingId);
      if (drag) editor.beginRectangle(slot, drag);
      return;
    }
    session.pause();
    const track = session.getViewState().tracks.find(t => t.slot === slot);
    if (track?.frame) void load({ slot, sourceGen: track.sourceGen, ptsUs: track.frame.ptsUs, markId, drawingId, drag });
  }
  document.addEventListener('keydown', event => {
    if (pending && event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      cancelPending();
    }
  }, { signal });

  for (const slot of SLOTS) {
    const stage = $(`stage-${slot}`), svg = $<SVGSVGElement>(`drawing-${slot}`);
    const point = (e: Pick<PointerEvent, 'clientX' | 'clientY'>, rect = annotationFrameRect(svg)): Point =>
      ({ x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height });
    let press: { id: number; x: number; y: number; drawingId?: string } | undefined;
    const pendingDrag = (e: PointerEvent) => pending?.slot === slot && pending.drag?.pointer === e.pointerId ? pending.drag : undefined;
    stage.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch' || e.button !== 0 || active() || session.getViewState().busy ||
        !(e.target instanceof Element) || e.target.closest('button, input, label') ||
        !session.getViewState().tracks.some(t => t.slot === slot && t.frame)) return;
      const drawingId = e.target.closest<SVGElement>(`#annotations-${slot} [data-shape-id]`)?.dataset.shapeId;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, drawingId };
      stage.setPointerCapture(e.pointerId);
    }, { signal });
    stage.addEventListener('pointermove', e => {
      const drag = pendingDrag(e);
      if (drag && !drag.released) { drag.current = point(e); return; }
      if (!press || e.pointerId !== press.id || Math.hypot(e.clientX - press.x, e.clientY - press.y) < 3) return;
      const rect = annotationFrameRect(svg);
      if (!rect.width || !rect.height) { press = undefined; return; }
      const start = point({ clientX: press.x, clientY: press.y }, rect);
      press = undefined;
      open(slot, undefined, undefined, { start, current: point(e, rect), pointer: e.pointerId, released: false });
    }, { signal });
    stage.addEventListener('pointerup', e => {
      // While the chunk is in flight, retain just the source-space endpoints.
      // A released pointer can no longer be captured by the editor.
      const drag = pendingDrag(e);
      if (drag) { drag.current = point(e); drag.released = true; return; }
      if (!press || e.pointerId !== press.id) return;
      const { drawingId, x, y } = press;
      press = undefined;
      if (!drawingId || Math.hypot(e.clientX - x, e.clientY - y) >= 3) return;
      const state = session.getViewState(), track = state.tracks.find(t => t.slot === slot);
      const mark = state.marks.find(m => m.mediaId === track?.id && m.frame.ptsUs === track.frame?.ptsUs && m.drawings?.some(d => d.id === drawingId));
      if (mark) open(slot, mark.id, drawingId);
    }, { signal });
    const cancel = (e: PointerEvent) => {
      if (press?.id === e.pointerId) press = undefined;
      if (pendingDrag(e)?.released === false) cancelPending();
    };
    stage.addEventListener('pointercancel', cancel, { signal });
    stage.addEventListener('lostpointercapture', cancel, { signal });
  }
  return {
    active, open, render,
    viewChanged() { editor?.viewChanged(); },
    close() { cancelPending(); editor?.close(); },
    cancelGesture() { cancelPending(); editor?.cancelGesture(); },
    dispose() { cancelPending(); editor?.dispose(); },
  };
}
