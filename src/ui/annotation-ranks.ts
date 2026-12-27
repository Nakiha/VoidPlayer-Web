import type { Slot } from '../../shared/review/model.ts';
import type { ReviewSession } from '../session.ts';

type RankGroup = {
  slot: Slot;
  ptsUs: number;
  key: string;
  labels: Set<Element>;
  visible: Set<Element>;
  running: boolean;
  text?: string;
};

/** Only mounted, visible labels need a frame number. A preview and a strip
 * entry on the same frame share the query and its result. Work already
 * dispatched to a decoder retains its slot until the actual reply. */
export function createAnnotationRanks(session: Pick<ReviewSession, 'rankAnalysisFrame'>) {
  const labels = new Map<Element, RankGroup>(), groups = new Map<string, RankGroup>();
  const pending = new Set<RankGroup>();
  let running = 0;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const group = labels.get(entry.target);
      if (!group || group.text) continue;
      if (entry.isIntersecting) group.visible.add(entry.target);
      else group.visible.delete(entry.target);
      if (!group.visible.size) pending.delete(group);
      else if (!group.running) pending.add(group);
    }
    pump();
  });

  function pump() {
    while (running < 2 && pending.size) {
      const group = pending.values().next().value!;
      pending.delete(group);
      running++;
      group.running = true;
      void query(group);
    }
  }
  async function query(group: RankGroup) {
    let text = '· —';
    try {
      const result = await session.rankAnalysisFrame(group.slot, group.ptsUs);
      if ('rank' in result) text = `· #${result.rank}${result.complete ? '' : '~'}`;
    } catch { /* A late decoder failure must not prevent subsequent labels. */ }
    group.text = text;
    group.running = false;
    running--;
    for (const label of group.labels) {
      observer.unobserve(label);
      if (label.isConnected) label.textContent = text;
    }
    if (!group.labels.size) groups.delete(group.key);
    group.visible.clear();
    pump();
  }
  return {
    attach(label: Element, slot: Slot, ptsUs: number, generation: string) {
      const key = `${slot}/${generation}/${ptsUs}`;
      let group = groups.get(key);
      if (!group) {
        group = { slot, ptsUs, key, labels: new Set(), visible: new Set(), running: false };
        groups.set(key, group);
      }
      labels.set(label, group);
      group.labels.add(label);
      if (group.text) label.textContent = group.text;
      else observer.observe(label);
    },
    release(container: Element) {
      for (const label of container.querySelectorAll('.mark-frame-number')) {
        const group = labels.get(label);
        if (!group) continue;
        observer.unobserve(label);
        labels.delete(label);
        group.labels.delete(label);
        group.visible.delete(label);
        if (!group.visible.size) pending.delete(group);
        if (!group.running && !group.labels.size) groups.delete(group.key);
      }
    },
    dispose() {
      observer.disconnect();
      pending.clear();
      labels.clear();
      for (const group of groups.values()) { group.labels.clear(); group.visible.clear(); }
      groups.clear();
    },
  };
}
