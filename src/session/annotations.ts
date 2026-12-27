import type { MediaInfo } from '../../shared/media/types.ts';
import type { AnnotationDocument } from '../../shared/review/annotation-record.ts';
import { applyMarkEdit, buildMark, mergeStoredMarks, type MarkEdit, type MarkTrackSnapshot } from '../../shared/review/marks.ts';
import type { Mark } from '../../shared/review/model.ts';

type Listener = (id: string, document: AnnotationDocument | null) => void;

// Marks consist of validated plain data. Only newly admitted/edited marks
// need a traversal. The previous array remains valid for in-flight renders.
function freezeMarkData(value: unknown) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeMarkData(child);
}

/** Own mark snapshots and persistence notifications. Transport and frame
 * eligibility are checked by ReviewSession before a command reaches here. */
export class SessionAnnotations {
  private readonly listeners = new Set<Listener>();
  private readonly catalog: () => Map<string, MediaInfo>;
  private current: Mark[] = [];
  private version = 0;
  private author: { id: string; name: string } | null = null;

  constructor(catalog: () => Map<string, MediaInfo>) {
    this.catalog = catalog;
    Object.freeze(this.current);
  }

  get actor() { return this.author; }
  setActor(actor: { id: string; name: string } | null) { this.author = actor && { id: actor.id, name: actor.name }; }
  get marks() { return this.current; }
  get revision() { return this.version; }
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  replace(next: Mark[]) {
    if (next === this.current) return;
    freezeMarkData(next);
    this.current = next;
    this.version++;
  }

  merge(documents: AnnotationDocument[], removeIds: string[], loaded: MediaInfo[]) {
    const next = mergeStoredMarks(this.current, documents, removeIds, loaded, this.catalog());
    if (!next) return false;
    this.replace(next);
    return true;
  }

  add(input: Parameters<typeof buildMark>[0], track: MarkTrackSnapshot, peers: MarkTrackSnapshot[], positionUs: number) {
    const mark = buildMark(input, track, peers, positionUs, this.author);
    this.replace([...this.current, mark]);
    this.notify(mark.id, mark);
    return mark;
  }

  update(previous: Mark, edit: MarkEdit) {
    const mark = { ...previous };
    applyMarkEdit(mark, edit, this.author);
    this.replace(this.current.map(item => item === previous ? mark : item));
    this.notify(mark.id, mark);
    return mark;
  }

  remove(id: string) {
    const next = this.current.filter(item => item.id !== id);
    if (next.length === this.current.length) throw new Error('标注不存在。');
    this.replace(next);
    this.notify(id);
  }

  private notify(id: string, mark?: Mark) {
    if (!this.listeners.size) return;
    const ids = mark && new Set([mark.mediaId, ...mark.comparison.map(item => item.mediaId)]);
    const document = mark && ids ? structuredClone({ mark, media: [...this.catalog().values()].filter(media => ids.has(media.id)) }) : null;
    for (const listener of this.listeners) listener(id, document);
  }

  dispose() { this.listeners.clear(); }
}
