import { diagnosticMessage } from './diagnostic-message.ts';
import { t, onLanguageChange, msg } from '../i18n.ts';
import { randomUUID } from '../../shared/utils/uuid.ts';
import { captureFrame } from '../presentation/presenter.ts';
import { annotationThumbnails, thumbnailSignature } from './annotation-thumbnails.ts';
import { publishMarkPreview } from './mark-preview-publish.ts';
import { installColorMenu } from './color-menu.ts';
import { installChoiceMenu, strokePreview } from './choice-menu.ts';
import { matchesShortcut } from './shortcuts.ts';
import type { Shortcut } from './shortcuts.ts';
import { SLOTS } from '../../shared/review/model.ts';
import type { Slot } from '../../shared/review/model.ts';
import { DEFAULT_ANNOTATION_COLOR, annotationAnchorsCurrent, drawingStrokeWidth } from '../../shared/review/annotation.ts';
import { drawAnnotations } from './annotations/draw.ts';
import type { Drawing, Point } from '../../shared/review/annotation.ts';
import { drawingBounds, moveDrawing, resizeDrawing, eraseAt } from '../../shared/review/annotation-geometry.ts';
import { extendPenStroke, renderAnnotations, svgElement, textElement, annotationFrameRect } from './annotation-svg.ts';
import type { ReviewSession } from '../session.ts';


import { requireElement as $ } from './require-element.ts';
type Group = { markId?: string; drawings: Drawing[] };
type Draft = { mediaId: string; ptsUs: number; groups: Group[] };
type Tool = Drawing['tool'] | 'select' | 'eraser';
type Snapshot = [Slot, Draft][];

/** Objects remain editable after every autosave; video pixels are never edited. */
export function installDrawingEditor(session: ReviewSession, sources: Record<Slot, HTMLCanvasElement>) {
  const bar = $('annotation-toolbar'), error = $('drawing-error');
  const life = new AbortController(), drafts = new Map<Slot, Draft>();
  const undo: Snapshot[] = [], redo: Snapshot[] = [];
  let active = false, saving = false, closing = false, tool: Tool = 'pen', selectedSlot: Slot = 'A', selectedId: string | undefined;
  let text: { slot: Slot; drawing: Drawing; box: SVGForeignObjectElement; div: HTMLDivElement; before: Snapshot; observer?: ResizeObserver } | undefined;
  let gesture: { slot: Slot; pointer: number; start: Point; previous: Point; before: Snapshot; original?: Drawing; originalBox?: { x: number; y: number; width: number; height: number }; mode: 'pending' | 'draw' | 'move' | 'resize' | 'erase'; corner?: string; clickId?: string; drawingTool?: Drawing['tool']; liveText?: boolean } | undefined;
  let lastTap: { id: string; slot: Slot; time: number; x: number; y: number } | undefined;
  let positioned = false, savedSignature = '', observedMarks = -1, viewSignature = '', thumbTimer: ReturnType<typeof setTimeout> | undefined;
  const layer = (slot: Slot) => $<SVGSVGElement>(`drawing-${slot}`);
  const aspect = (slot: Slot) => sources[slot].width / Math.max(1, sources[slot].height);
  const all = (slot: Slot) => drafts.get(slot)?.groups.flatMap(g => g.drawings) ?? [];
  const snapshot = (): Snapshot => structuredClone([...drafts]);
  const find = (slot: Slot, id?: string) => all(slot).find(d => d.id === id);
  const selected = () => find(selectedSlot, selectedId);
  const replace = (slot: Slot, d: Drawing) => { for (const g of drafts.get(slot)?.groups ?? []) g.drawings = g.drawings.map(old => old.id === d.id ? d : old); };
  function history(before: Snapshot) {
    if (JSON.stringify(before) !== JSON.stringify(snapshot())) { undo.push(before); if (undo.length > 80) undo.shift(); redo.length = 0; }
  }
  function ensure(slot: Slot) {
    if (!drafts.has(slot)) {
      const state = session.getViewState();
      const track = state.tracks.find(t => t.slot === slot);
      if (!track?.frame) return null;
      const groups = state.marks.filter(m => m.mediaId === track.id && m.frame.ptsUs === track.frame!.ptsUs).map(mark => {
        const drawings = structuredClone(mark.drawings ?? []).map(d => ({ ...d, id: d.id ?? randomUUID() }));
        if (mark.text && !drawings.some(d => d.tool === 'text')) drawings.push({ id: randomUUID(), tool: 'text', text: mark.text, points: [{ x: .05, y: .05 }] });
        return { markId: mark.id, drawings };
      });
      drafts.set(slot, { mediaId: track.id, ptsUs: track.frame.ptsUs, groups: groups.length ? groups : [{ drawings: [] }] });
    }
    return drafts.get(slot)!;
  }
  function selectionStyle() {
    const d = selected(); if (!d) return;
    $<HTMLInputElement>('drawing-color').value = d.color ?? DEFAULT_ANNOTATION_COLOR;
    const width = annotationFrameRect(layer(selectedSlot)).width;
    $<HTMLInputElement>('drawing-width').value = String(drawingStrokeWidth(d));
    $<HTMLInputElement>('drawing-font').value = String(Math.round((d.fontSize ?? 1 / 42) * width * 10) / 10);
    syncStyleMenus();
  }
  function controls() {
    $<HTMLButtonElement>('drawing-undo').disabled = !undo.length;
    $<HTMLButtonElement>('drawing-redo').disabled = !redo.length;
    $<HTMLButtonElement>('drawing-delete').disabled = !selected();
    for (const button of bar.querySelectorAll<HTMLElement>('[data-drawing-tool]')) button.setAttribute('aria-pressed', String(button.dataset.drawingTool === tool));
  }
  function measureSelectionBounds(svg: SVGSVGElement, slot: Slot, d: Drawing) {
    const fallback = drawingBounds(d, aspect(slot));
    if (d.tool !== 'text') return fallback;
    const rect = annotationFrameRect(svg);
    if (rect.width <= 1 || rect.height <= 1) return fallback;
    const el = text?.slot === slot && text.drawing.id === d.id
      ? text.div
      : [...svg.querySelectorAll<SVGElement>('[data-shape-id]')].find(n => n.dataset.shapeId === d.id)?.querySelector<HTMLElement>('.annotation-text') ?? null;
    if (!el || !el.isConnected) return fallback;
    const box = el.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return fallback;
    return {
      x: (box.left - rect.left) / rect.width,
      y: (box.top - rect.top) / rect.height,
      width: Math.max(fallback.width * 0.5, box.width / rect.width),
      height: Math.max(fallback.height * 0.5, box.height / rect.height),
    };
  }
  function showSelection(svg: SVGSVGElement, slot: Slot, d: Drawing) {
    svg.querySelector('.annotation-selection')?.remove();
    if (tool !== 'eraser') {
      const b = measureSelectionBounds(svg, slot, d), W = 1000, H = W / aspect(slot), rect = annotationFrameRect(svg);
      const isText = d.tool === 'text';
      const padX = isText ? 6 * W / Math.max(1, rect.width) : 0;
      const padY = isText ? 4 * H / Math.max(1, rect.height) : 0;
      const bx = b.x * W - padX, by = b.y * H - padY;
      const bw = Math.max(.001, b.width) * W + padX * 2, bh = Math.max(.001, b.height) * H + padY * 2;
      const group = svgElement('g', { class: 'annotation-selection' });
      const bounds = { x: bx, y: by, width: bw, height: bh, fill: 'none', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' };
      if (isText) {
        // Snipaste-style border grab ring lets users drag-move a text box even while actively typing inside it.
        const grab = svgElement('rect', { x: bx, y: by, width: bw, height: bh, fill: 'none', stroke: 'transparent', 'stroke-width': 14, 'vector-effect': 'non-scaling-stroke' });
        grab.dataset.textMove = 'true';
        group.append(grab);
      }
      group.append(svgElement('rect', { ...bounds, stroke: 'var(--annotation-outline-dark)' }));
      group.append(svgElement('rect', { ...bounds, class: 'annotation-selection-dashes', stroke: 'var(--annotation-outline-light)', 'stroke-dasharray': '4 4' }));
      const corners = isText ? ['nw', 'ne', 'se', 'sw'] : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
      const handleRadius = isText ? 3.5 : 4.5;
      for (const corner of corners) {
        const cx = bx + (corner.includes('w') ? 0 : corner.includes('e') ? bw : bw / 2);
        const cy = by + (corner.includes('n') ? 0 : corner.includes('s') ? bh : bh / 2);
        // Hit target and visible ring both stay constant in screen pixels.
        const handle = svgElement('g'); handle.dataset.corner = corner;
        handle.append(svgElement('ellipse', { cx, cy, rx: 9 * W / Math.max(1, rect.width), ry: 9 * H / Math.max(1, rect.height), fill: 'transparent' }));
        handle.append(svgElement('ellipse', { cx, cy, rx: handleRadius * W / Math.max(1, rect.width), ry: handleRadius * H / Math.max(1, rect.height), fill: 'var(--annotation-handle)', stroke: 'var(--annotation-outline-light)', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }));
        group.append(handle);
      }
      svg.append(group);
    }
  }
  let gestureFrame: number | null = null;
  function renderDraft(slot: Slot, incremental = false) {
    const svg = layer(slot);
    svg.toggleAttribute('hidden', !active || !drafts.has(slot));
    if (text?.slot === slot) { showSelection(svg, slot, text.drawing); return; } // Keep live DOM and IME selection.
    const d = selectedSlot === slot ? selected() : undefined;
    const ratio = aspect(slot);
    if (!incremental || gesture?.mode !== 'draw' || d?.tool !== 'pen' || !extendPenStroke(svg, d, ratio)) {
      renderAnnotations(svg, all(slot), ratio);
      svg.dataset.tool = tool;
    }
    if (d) showSelection(svg, slot, d);
  }
  function scheduleDraft() {
    if (gestureFrame !== null) return;
    gestureFrame = requestAnimationFrame(() => {
      gestureFrame = null;
      if (!gesture || !active) return;
      renderDraft(gesture.slot, true);
      controls();
    });
  }
  function cancelDraftFrame() {
    if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
    gestureFrame = null;
  }
  function redraw() {
    cancelDraftFrame();
    for (const slot of SLOTS) renderDraft(slot);
    controls();
  }
  let encodingThumbnail = false;
  async function refreshThumbnails() {
    if (encodingThumbnail) { thumbnails(); return; }
    const state = session.getViewState();
    if (state.playing || state.busy || !annotationAnchorsCurrent([...drafts].map(([slot, draft]) => ({ slot, ...draft })), state.tracks)) return;
    const jobs = [...drafts].flatMap(([slot, draft]) => draft.groups.map(group => ({slot, group: structuredClone(group)})));
    encodingThumbnail = true;
    try {
      for (const {slot, group: g} of jobs) {
        const mark = state.marks.find(mark=>mark.id===g.markId);
        if (!mark || !g.drawings.length) continue;
        const signature = thumbnailSignature(mark);
        if (annotationThumbnails.get(mark.id)?.url.startsWith('data:') && annotationThumbnails.get(mark.id)?.signature === signature) continue;
        const current = session.getViewState();
        if (current.playing || current.busy || current.tracks.find(track=>track.slot===slot)?.frame?.ptsUs!==mark.frame.ptsUs) break;
        const source = captureFrame(sources[slot]), thumb = document.createElement('canvas'); thumb.width = 320; thumb.height = Math.max(1, Math.round(320 / aspect(slot)));
        const ctx = thumb.getContext('2d')!; ctx.drawImage(source, 0, 0, thumb.width, thumb.height);
        drawAnnotations(ctx, g.drawings.filter(d=>d.tool!=='text'||d.text?.trim()), thumb.width, thumb.height, DEFAULT_ANNOTATION_COLOR, thumb.width / annotationFrameRect(layer(slot)).width);
        const blob = await new Promise<Blob|null>(resolve=>thumb.toBlob(resolve,'image/jpeg',.78));
        if (!blob || blob.size>128*1024) continue;
        const latest = session.getViewState().marks.find(candidate=>candidate.id===mark.id);
        if (!latest || thumbnailSignature(latest)!==signature) continue;
        const url = await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);});
        const preview = {url,width:thumb.width,height:thumb.height,signature}; publishMarkPreview(mark.id,preview);
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    } catch { /* Preview generation never interrupts drawing or persistence. */ }
    finally {encodingThumbnail=false;}
  }
  function thumbnails() { clearTimeout(thumbTimer); thumbTimer = setTimeout(refreshThumbnails, 180); }
  function persist() {
    if (!active || saving) return;
    saving = true;
    try {
      const state = session.getViewState();
      if (!annotationAnchorsCurrent([...drafts].map(([slot, d]) => ({ slot, ...d })), state.tracks) || state.playing || state.busy) throw new Error(t(msg("drawing.changed", "画面已变化，未将编辑写入其他帧")));
      for (const [slot, draft] of drafts) for (const group of draft.groups) {
        const drawings = group.drawings.filter(d => d.tool !== 'text' || d.text?.trim());
        const exists = session.getViewState().marks.find(m => m.id === group.markId);
        if (!drawings.length) { if (exists) session.deleteMark(exists.id); group.markId = undefined; continue; }
        const value = { text: drawings.filter(d => d.tool === 'text').map(d => d.text).join('\n').slice(0, 2000), drawings };
        if (exists) { if (JSON.stringify(exists.drawings) !== JSON.stringify(drawings) || exists.text !== value.text) session.updateMark(exists.id, value); }
        else group.markId = session.addMark({ slot, ...value }).id;
      }
      $('drawing-status').textContent = t(msg("shell.recorded", "已记录")); error.hidden = true; thumbnails();
    } catch (e) { error.hidden = false; error.textContent = diagnosticMessage(e instanceof Error ? e.message : String(e)); $('drawing-status').textContent = t(msg("drawing.notRecorded", "未记录")); }
    finally { saving = false; }
  }
  function finishText() {
    if (!text) return;
    const editing = text; text = undefined;
    editing.observer?.disconnect();
    editing.drawing.text = editing.div.innerText.replace(/\r/g, '').slice(0, 2000);
    if (!editing.drawing.text.trim()) for (const g of drafts.get(editing.slot)!.groups) g.drawings = g.drawings.filter(d => d !== editing.drawing);
    history(editing.before); persist(); redraw();
  }
  function syncLiveTextBox() {
    if (!text) return;
    const { slot, drawing, box, div } = text;
    const W = 1000, H = W / aspect(slot);
    box.setAttribute('x', String(drawing.points[0].x * W));
    box.setAttribute('y', String(drawing.points[0].y * H));
    div.style.color = drawing.color ?? DEFAULT_ANNOTATION_COLOR;
    div.style.fontSize = `${(drawing.fontSize ?? 1 / 42) * W}px`;
    showSelection(layer(slot), slot, drawing);
  }
  function startText(slot: Slot, drawing: Drawing, before = snapshot()) {
    finishText(); selectedSlot = slot; selectedId = drawing.id;
    renderAnnotations(layer(slot), all(slot), aspect(slot), drawing.id);
    const { box, div } = textElement(drawing, 1000, 1000 / aspect(slot), true);
    layer(slot).append(box);
    const observer = new ResizeObserver(() => {
      if (text?.div === div && div.isConnected) showSelection(layer(slot), slot, drawing);
    });
    observer.observe(div);
    text = { slot, drawing, box, div, before, observer };
    selectionStyle();
    showSelection(layer(slot), slot, drawing);
    div.onpointerdown = e => e.stopPropagation();
    const syncInput = () => {
      const value = div.innerText.replace(/\r/g, '').slice(0, 2000);
      // WebKit/Chromium may leave a stray <br> when cleared; remove it so the placeholder reappears cleanly.
      if (!value.replace(/\n/g, '') && div.innerHTML) div.replaceChildren();
      drawing.text = value;
      if (!div.isConnected) return;
      showSelection(layer(slot), slot, drawing);
      persist();
    };
    div.oninput = syncInput;
    div.addEventListener('compositionupdate', () => { if (div.isConnected) showSelection(layer(slot), slot, drawing); });
    div.addEventListener('compositionend', syncInput);
    div.onkeydown = e => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault(); finishText(); layer(slot).focus();
      }
    };
    div.onpaste = e => { e.preventDefault(); const value = e.clipboardData?.getData('text/plain') ?? ''; document.execCommand('insertText', false, value.slice(0, 2000)); };
    div.focus(); const selection = window.getSelection(); selection?.selectAllChildren(div); selection?.collapseToEnd(); controls();
  }
  function choose(next: Tool) { finishText(); tool = next; redraw(); }
  function cancelGesture() {
    if (!gesture) return;
    if (gesture.liveText && text && gesture.original) {
      text.drawing.points = gesture.original.points;
      text.drawing.fontSize = gesture.original.fontSize;
      gesture = undefined;
      syncLiveTextBox();
      selectionStyle();
      return;
    }
    const before = gesture.before;
    gesture = undefined; selectedId = undefined; lastTap = undefined;
    drafts.clear();
    for (const [slot, draft] of before) drafts.set(slot, draft);
    redraw();
  }
  function close() {
    if (!active || closing) return;
    closing = true; finishText(); clearTimeout(thumbTimer); refreshThumbnails(); active = false; gesture = undefined; drafts.clear(); undo.length = redo.length = 0; selectedId = undefined;
    styleMenus.forEach(menu => menu.sync('', '', false));
    bar.hidden = true; $('toggle-annotations').setAttribute('aria-expanded','false'); document.body.classList.remove('annotating'); redraw(); savedSignature = ''; render(session.getViewState()); closing = false;
  }
  function positionBar() {
    if (!active) return;
    const viewport = document.querySelector<HTMLElement>('.viewport-surface')!.getBoundingClientRect();
    const transport = document.querySelector<HTMLElement>('.transport')!.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    const x = positioned ? r.left - viewport.left : (viewport.width - r.width) / 2;
    const y = positioned ? r.top - viewport.top : transport.top - viewport.top - r.height - 12;
    bar.style.left = `${Math.max(8, Math.min(viewport.width - r.width - 8, x))}px`;
    bar.style.top = `${Math.max(8, Math.min(viewport.height - r.height - 8, y))}px`;
  }
  for (const button of bar.querySelectorAll<HTMLElement>('[data-drawing-tool]')) button.onclick = () => choose(button.dataset.drawingTool as Tool);
  $('mark-close').onclick = close;
  $('drawing-delete').onclick = () => { finishText(); const before = snapshot(); for (const g of drafts.get(selectedSlot)?.groups ?? []) g.drawings = g.drawings.filter(d => d.id !== selectedId); selectedId = undefined; history(before); persist(); redraw(); };
  const restore = (stack: Snapshot[], other: Snapshot[]) => {
    finishText(); const value = stack.pop(); if (!value) return; other.push(snapshot());
    // Mark IDs are assigned by autosave after the history snapshot. Carry the
    // current IDs forward so undoing the first stroke also deletes its mark.
    for (const [slot, draft] of value) draft.groups.forEach((group, i) => { group.markId = drafts.get(slot)?.groups[i]?.markId; });
    drafts.clear(); for (const [slot, draft] of value) drafts.set(slot, draft);
    selectedId = undefined; persist(); redraw();
  };
  $('drawing-undo').onclick = () => restore(undo, redo); $('drawing-redo').onclick = () => restore(redo, undo);
  const styleMenus = [
    installChoiceMenu('drawing-width-choice', () => [{ value: '1', label: '1 px' }, { value: '2', label: t(msg("drawing.thin", "细 · 2 px")) }, { value: '4', label: t(msg("drawing.mediumStroke", "中 · 4 px")) }, { value: '6', label: '6 px' }, { value: '8', label: t(msg("drawing.thick", "粗 · 8 px")) }, { value: '12', label: '12 px' }], value => setStyle('drawing-width', value), undefined, strokePreview),
    installChoiceMenu('drawing-font-choice', () => [{ value: '18', label: t(msg("drawing.smallText", "小 · 18 px")) }, { value: '24', label: t(msg("drawing.mediumText", "中 · 24 px")) }, { value: '36', label: t(msg("drawing.largeText", "大 · 36 px")) }], value => setStyle('drawing-font', value), 'text'),
    installColorMenu('drawing-color-choice', value => setStyle('drawing-color', value)),
  ];
  function setStyle(id: string, value: string) { const input = $<HTMLInputElement>(id); input.value = value; input.dispatchEvent(new Event('change')); syncStyleMenus(); }
  onLanguageChange(() => {
    for(const element of document.querySelectorAll<HTMLElement>('.annotation-text[contenteditable]')) { element.setAttribute('aria-label',t(msg('drawing.frameText', '画面文字'))); element.dataset.placeholder=t(msg('drawing.enterText', '输入文字')); }
    syncStyleMenus(); $('drawing-status').textContent = error.hidden ? t(msg("shell.recorded", "已记录")) : t(msg("drawing.notRecorded", "未记录")); }, life.signal);
  function syncStyleMenus() { styleMenus[0].sync($<HTMLInputElement>('drawing-width').value, t(msg("shell.strokeWidth", "笔画粗细")), true); styleMenus[1].sync($<HTMLInputElement>('drawing-font').value, t(msg("shell.textSize", "文字大小")), true); styleMenus[2].sync($<HTMLInputElement>('drawing-color').value, t(msg("shell.annotationColor", "标注颜色")), true); }
  syncStyleMenus();
  for (const id of ['drawing-color', 'drawing-width', 'drawing-font']) $<HTMLInputElement>(id).onchange = () => {
    if (text && (id === 'drawing-color' || id === 'drawing-font')) {
      const width = annotationFrameRect(layer(text.slot)).width;
      if (id === 'drawing-color') text.drawing.color = $<HTMLInputElement>(id).value;
      if (id === 'drawing-font') text.drawing.fontSize = Math.min(1, Number($<HTMLInputElement>(id).value) / Math.max(1, width));
      syncLiveTextBox();
      if (text.drawing.text?.trim()) persist();
      text.div.focus();
      return;
    }
    finishText(); const d = selected(); if (!d) return;
    const before = snapshot(), width = annotationFrameRect(layer(selectedSlot)).width;
    if (id === 'drawing-color') d.color = $<HTMLInputElement>(id).value;
    if (id === 'drawing-width') d.strokeWidth = Number($<HTMLInputElement>(id).value);
    if (id === 'drawing-font') d.fontSize = Math.min(1, Number($<HTMLInputElement>(id).value) / width);
    history(before); persist(); redraw();
  };
  for (const slot of SLOTS) {
    const svg = layer(slot);
    const point = (e: PointerEvent): Point => { const r = annotationFrameRect(svg); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
    const erase = (from: Point, to: Point) => {
      const r = annotationFrameRect(svg), count = Math.max(1, Math.ceil(Math.hypot((to.x - from.x) * r.width, (to.y - from.y) * r.height) / 6));
      for (let i = 1; i <= count; i++) for (const g of drafts.get(slot)!.groups) {
        const updated = eraseAt(g.drawings, { x: from.x + (to.x - from.x) * i / count, y: from.y + (to.y - from.y) * i / count }, 12, r.width, r.height);
        if (updated.length <= 200) g.drawings = updated;
      }
    };
    function beginDrawing(next: Drawing['tool'], p: Point, before: Snapshot, pointer: number) {
      if (all(slot).length >= 200) return;
      const w = annotationFrameRect(svg).width;
      const fontSize = Math.min(1, Number($<HTMLInputElement>('drawing-font').value) / Math.max(1, w));
      // Vertically center new text on the pointer click like Snipaste.
      const origin = next === 'text' ? { x: p.x, y: p.y - fontSize * 0.6 * aspect(slot) } : p;
      const drawing: Drawing = { id: randomUUID(), tool: next, points: next === 'text' || next === 'pen' ? [origin] : [p, p], color: $<HTMLInputElement>('drawing-color').value, strokeWidth: Number($<HTMLInputElement>('drawing-width').value), fontSize, ...(next === 'text' ? { text: '' } : {}) };
      ensure(slot)!.groups[0].drawings.push(drawing); selectedId = drawing.id;
      if (next === 'text') { startText(slot, drawing, before); return; }
      gesture = { slot, pointer, start: p, previous: p, before, mode: 'draw' };
    }
    svg.onpointerdown = e => {
      if (e.button !== 0 || !active || session.getViewState().busy) return;
      e.preventDefault(); e.stopPropagation();
      const target = e.target as Element, id = target.closest<SVGElement>('[data-shape-id]')?.dataset.shapeId;
      const corner = target.closest<SVGElement>('[data-corner]')?.dataset.corner;
      const textMove = Boolean(target.closest<SVGElement>('[data-text-move]'));
      if (text) {
        if (text.slot === slot && (corner || textMove)) {
          const p = point(e);
          gesture = {
            slot, pointer: e.pointerId, start: p, previous: p, before: text.before,
            original: structuredClone(text.drawing),
            originalBox: measureSelectionBounds(svg, slot, text.drawing),
            mode: corner ? 'resize' : 'move', corner, liveText: true,
          };
          svg.setPointerCapture(e.pointerId);
          return;
        }
        finishText(); selectedId = undefined; redraw(); return;
      }
      selectedSlot = slot; ensure(slot); const p = point(e), before = snapshot();
      if ((corner || textMove) && selected()) {
        gesture = {
          slot, pointer: e.pointerId, start: p, previous: p, before,
          original: structuredClone(selected()),
          originalBox: measureSelectionBounds(svg, slot, selected()!),
          mode: corner ? 'resize' : 'move', corner,
        };
      } else if (tool === 'eraser') { selectedId = undefined; gesture = { slot, pointer: e.pointerId, start: p, previous: p, before, mode: 'erase' }; erase(p, p); }
      else if (id && (tool === 'select' || (tool === 'text' && find(slot, id)?.tool === 'text'))) {
        selectedId = id; selectionStyle();
        const d = selected();
        const second = lastTap?.id === id && lastTap.slot === slot && performance.now() - lastTap.time < 450 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 6;
        lastTap = { id, slot, time: performance.now(), x: e.clientX, y: e.clientY };
        if (second && d?.tool === 'text') { gesture = undefined; lastTap = undefined; startText(slot, d); return; }
        gesture = { slot, pointer: e.pointerId, start: p, previous: p, before, original: structuredClone(selected()), mode: 'move' };
      } else if (tool === 'select') selectedId = undefined;
      else {
        if (id) gesture = { slot, pointer: e.pointerId, start: p, previous: p, before, mode: 'pending', clickId: id, drawingTool: tool };
        else { beginDrawing(tool, p, before, e.pointerId); if (text) return; }
      }
      if (gesture) svg.setPointerCapture(e.pointerId); svg.focus(); redraw();
    };
    svg.onpointermove = e => {
      if (!gesture || gesture.slot !== slot || gesture.pointer !== e.pointerId) return;
      e.stopPropagation(); const p = point(e);
      if (gesture.mode === 'pending') {
        const r = annotationFrameRect(svg);
        if (Math.hypot((p.x - gesture.start.x) * r.width, (p.y - gesture.start.y) * r.height) < 3) return;
        // Decide once from travel distance: a drag keeps the drawing tool,
        // even if the pointer later returns to its starting position.
        const pending = gesture; gesture = undefined;
        beginDrawing(pending.drawingTool!, pending.start, pending.before, pending.pointer);
        if (!gesture) return;
      }
      const d = selected();
      if (gesture.mode === 'erase') erase(gesture.previous, p);
      else if (gesture.mode === 'move' && gesture.original) {
        const moved = moveDrawing(gesture.original, p.x - gesture.start.x, p.y - gesture.start.y);
        if (gesture.liveText && text) {
          text.drawing.points = moved.points;
          syncLiveTextBox();
          gesture.previous = p;
          return;
        }
        replace(slot, moved);
      } else if (gesture.mode === 'resize' && gesture.original) {
        const old = gesture.originalBox ?? drawingBounds(gesture.original, aspect(slot)), c = gesture.corner!;
        if (gesture.original.tool === 'text') {
          const ax = c.includes('w') ? old.x + old.width : old.x, ay = c.includes('n') ? old.y + old.height : old.y;
          const oldW = Math.max(.005, old.width), oldH = Math.max(.005, old.height);
          const nextW = Math.max(oldW * .25, c.includes('w') ? ax - p.x : p.x - ax);
          const nextH = Math.max(oldH * .25, c.includes('n') ? ay - p.y : p.y - ay);
          const rawScale = Math.max(nextW / oldW, nextH / oldH);
          const baseFont = gesture.original.fontSize ?? 1 / 42;
          const nextFont = Math.max(.008, Math.min(.35, baseFont * rawScale));
          const actualScale = nextFont / baseFont;
          const originX = c.includes('w') ? ax - oldW * actualScale : gesture.original.points[0].x;
          const originY = c.includes('n') ? ay - oldH * actualScale : gesture.original.points[0].y;
          const resized: Drawing = { ...gesture.original, fontSize: nextFont, points: [{ x: originX, y: originY }] };
          if (gesture.liveText && text) {
            text.drawing.fontSize = nextFont;
            text.drawing.points = resized.points;
            syncLiveTextBox();
            selectionStyle();
            gesture.previous = p;
            return;
          }
          replace(slot, resized);
        } else {
          const ax = c.includes('w') ? old.x + old.width : old.x, ay = c.includes('n') ? old.y + old.height : old.y;
          const box = { ...old };
          if (/[we]/.test(c)) { box.x = Math.min(ax, p.x); box.width = Math.abs(p.x - ax); }
          if (/[ns]/.test(c)) { box.y = Math.min(ay, p.y); box.height = Math.abs(p.y - ay); }
          replace(slot, resizeDrawing(gesture.original, box, aspect(slot)));
        }
      } else if (d) { if (d.tool === 'pen') { if (d.points.length < 4000) d.points.push(p); } else d.points[1] = p; }
      gesture.previous = p;
      scheduleDraft();
    };
    svg.onpointerup = e => {
      if (!gesture || gesture.slot !== slot || gesture.pointer !== e.pointerId) return;
      e.stopPropagation();
      if (gesture.mode === 'pending') {
        selectedId = gesture.clickId; tool = 'select'; selectionStyle();
        lastTap = { id: selectedId!, slot, time: performance.now(), x: e.clientX, y: e.clientY };
        gesture = undefined; svg.releasePointerCapture(e.pointerId); redraw(); return;
      }
      if (gesture.liveText && text) {
        gesture = undefined; svg.releasePointerCapture(e.pointerId);
        if (text.drawing.text?.trim()) persist();
        syncLiveTextBox();
        selectionStyle();
        text.div.focus();
        return;
      }
      const d = selected(), r = annotationFrameRect(svg);
      if (gesture.mode === 'draw' && d && d.tool !== 'pen' && d.tool !== 'text' && Math.hypot((d.points[1].x-d.points[0].x)*r.width, (d.points[1].y-d.points[0].y)*r.height) < 3) {
        for (const group of drafts.get(slot)!.groups) group.drawings = group.drawings.filter(shape => shape !== d);
        selectedId = undefined;
      }
      history(gesture.before); gesture = undefined; svg.releasePointerCapture(e.pointerId); persist(); redraw();
    };
    svg.onpointercancel = cancelGesture;
    svg.onlostpointercapture = cancelGesture;
    svg.ondblclick = e => { e.preventDefault(); e.stopPropagation(); const id = (e.target as Element).closest<SVGElement>('[data-shape-id]')?.dataset.shapeId; const d = find(slot, id); if (d?.tool === 'text') startText(slot, d); };
  }
  const grip = $('drawing-grip');
  grip.onpointerdown = e => {
    const left = parseFloat(bar.style.left), top = parseFloat(bar.style.top), x = e.clientX, y = e.clientY; grip.setPointerCapture(e.pointerId); positioned = true;
    grip.onpointermove = event => { bar.style.left = `${left + event.clientX - x}px`; bar.style.top = `${top + event.clientY - y}px`; positionBar(); };
    grip.onpointerup = event => { grip.releasePointerCapture(event.pointerId); grip.onpointermove = null; };
  };
  window.addEventListener('resize', () => { positionBar(); if (active) redraw(); }, { signal: life.signal });
  document.addEventListener('keydown', e => {
    if (!active || (e.target as Element)?.closest?.('.viewport-options-panel, [popover]:popover-open') || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || (e.target as HTMLElement)?.isContentEditable) return;
    if (matchesShortcut(e, 'close')) { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    else if (matchesShortcut(e, 'undo') || matchesShortcut(e, 'redo')) { e.preventDefault(); $(matchesShortcut(e, 'redo') ? 'drawing-redo' : 'drawing-undo').click(); }
    else if (matchesShortcut(e, 'delete') || e.key === 'Backspace') { e.preventDefault(); $('drawing-delete').click(); }
    else {
      const next = (['select', 'pen', 'rect', 'ellipse', 'line', 'text', 'eraser'] as Shortcut[]).find(id => matchesShortcut(e, id));
      if (next) { e.preventDefault(); choose(next as Tool); }
    }
  }, { capture: true, signal: life.signal });
  function render(state: ReturnType<ReviewSession['getState']>) {
    const button = $<HTMLButtonElement>('toggle-annotations');
    const available = state.tracks.some(track => track.frame && !track.failure);
    // Decode preparation must not flash the control or discard its focus/hover.
    button.disabled = !available;
    const disabled = String(!available || state.busy);
    if (button.getAttribute('aria-disabled') !== disabled) button.setAttribute('aria-disabled', disabled);
    if (active && !saving && !closing && (state.playing || !annotationAnchorsCurrent([...drafts].map(([slot, d]) => ({ slot, ...d })), state.tracks))) { close(); }
    const changed = session.marksRevision !== observedMarks;
    if (active && !saving && !closing && observedMarks >= 0 && changed) {
      // A panel or Agent edit is authoritative; stale draft objects must not
      // recreate a deleted mark or overwrite an external update on the next gesture.
      text?.observer?.disconnect();
      text = undefined; gesture = undefined; drafts.clear(); undo.length = redo.length = 0; selectedId = undefined;
      for (const track of state.tracks) ensure(track.slot);
      redraw();
    }
    if (changed) {
      observedMarks = session.marksRevision;
      const kept = new Set(state.marks.map(mark => mark.id));
      for (const id of annotationThumbnails.keys()) if (!kept.has(id)) annotationThumbnails.delete(id);
    }
    const signature = state.marks.length
      ? state.tracks.map(t => `${t.slot}/${t.sourceGen}/${t.frame?.ptsUs}`).join('|') : 'empty';
    if (changed || signature !== savedSignature) {
      savedSignature = signature;
      for (const slot of SLOTS) {
        const svg = $<SVGSVGElement>(`annotations-${slot}`), track = state.tracks.find(t => t.slot === slot);
        const shapes = state.marks.filter(m => m.mediaId === track?.id && m.frame.ptsUs === track?.frame?.ptsUs).flatMap(m => m.drawings ?? []);
        renderAnnotations(svg, shapes, aspect(slot)); svg.toggleAttribute('hidden', active || !shapes.length);
      }
    }
    if (!active) return;
    for (const slot of SLOTS) $<SVGSVGElement>(`annotations-${slot}`).setAttribute('hidden', '');
  }
  return {
    active: () => active,
    cancelGesture,
    beginRectangle(slot: Slot, event: PointerEvent, current: PointerEvent) {
      this.open(slot); choose('rect');
      layer(slot).onpointerdown?.call(layer(slot), event);
      layer(slot).onpointermove?.call(layer(slot), current);
    },
    viewChanged() {
      if (!active) return;
      const signature = SLOTS.map(slot => { const r = annotationFrameRect(layer(slot)); return `${r.width}:${r.height}`; }).join('/');
      if (signature !== viewSignature) { viewSignature = signature; redraw(); }
      positionBar();
    },
    render,
    dispose() { cancelDraftFrame(); close(); clearTimeout(thumbTimer); life.abort(); styleMenus.forEach(menu => menu.dispose()); },
    open(slot: Slot, markId?: string, drawingId?: string) {
      if (session.getViewState().busy) return;
      if (active) close(); session.pause();
      const state = session.getViewState(); if (!state.tracks.some(t => t.slot === slot && t.frame)) return;
      for (const track of state.tracks) ensure(track.slot);
      $<HTMLInputElement>('drawing-color').value = DEFAULT_ANNOTATION_COLOR;
      active = true; syncStyleMenus(); selectedSlot = slot; selectedId = undefined; positioned = false; bar.hidden = false; $('toggle-annotations').setAttribute('aria-expanded','true'); error.hidden = true; document.body.classList.add('annotating');
      if (markId) {
        const group = drafts.get(slot)?.groups.find(g => g.markId === markId);
        selectedId = group?.drawings.find(d => d.id === drawingId)?.id ?? group?.drawings[0]?.id;
      }
      tool = all(slot).length ? 'select' : 'pen'; selectionStyle(); redraw(); savedSignature = ''; render(session.getViewState()); positionBar();
    },
  };
}
