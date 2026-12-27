import type { Slot } from '../../shared/review/model.ts';
import type { ReviewSession } from '../session.ts';

type RankGroup = {
  slot: Slot;
  ptsUs: number;
  key: string;
  labels: Set<Element>;
  visible: Set<Element>;
  running: boolean;
  complete: boolean;
  finalAttempt: boolean;
  retries: number;
  retry?: ReturnType<typeof setTimeout>;
  text?: string;
};

/** Only visible labels share a query. Outstanding work keeps its slot until
 * the decoder replies, even when a preview is replaced during the query. */
export function createAnnotationRanks(session: Pick<ReviewSession, 'rankAnalysisFrame' | 'getAnalysisCapabilities'>) {
  const labels = new Map<Element, RankGroup>(), groups = new Map<string, RankGroup>();
  const pending = new Set<RankGroup>(), provisional = new Set<RankGroup>();
  let running = 0;

  function stopWaiting(group: RankGroup) {
    pending.delete(group);
    provisional.delete(group);
    clearTimeout(group.retry);
    group.retry = undefined;
  }

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const group = labels.get(entry.target);
      if (!group || group.complete) continue;
      if (entry.isIntersecting) {
        if (!group.visible.size && !group.running) {
          group.retries = 0;
          group.finalAttempt = false;
          pending.add(group);
        }
        group.visible.add(entry.target);
      } else {
        group.visible.delete(entry.target);
        if (!group.visible.size) stopWaiting(group);
      }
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

  // Native metadata enumeration advances independently of the playback index.
  // A query can return a provisional result after the final progress signal.
  function refresh() {
    if (!provisional.size) return;
    const states = session.getAnalysisCapabilities();
    for (const group of provisional) {
      if (states.find(state => state.slot === group.slot)?.capability.indexState !== 'complete') continue;
      provisional.delete(group);
      group.finalAttempt = true;
      pending.add(group);
    }
    pump();
  }

  async function query(group: RankGroup) {
    let text = '· —', failed = true;
    try {
      const result = await session.rankAnalysisFrame(group.slot, group.ptsUs);
      if ('rank' in result) {
        failed = false;
        group.complete = result.complete;
        text = `· #${result.rank}${result.complete ? '' : '~'}`;
      }
    } catch { /* A late decoder failure must not prevent subsequent labels. */ }
    group.text = text;
    group.running = false;
    running--;
    for (const label of group.labels) {
      if (group.complete) observer.unobserve(label);
      if (label.isConnected) label.textContent = text;
    }
    if (!group.labels.size) groups.delete(group.key);
    if (group.complete) group.visible.clear();
    else if (group.visible.size) {
      if (failed && group.retries < 2) {
        group.retry = setTimeout(() => {
          group.retry = undefined;
          pending.add(group);
          pump();
        }, group.retries++ ? 2500 : 500);
      } else if (!group.finalAttempt) {
        provisional.add(group);
        refresh();
      }
    }
    pump();
  }
  return {
    refresh,
    attach(label: Element, slot: Slot, ptsUs: number, generation: string) {
      const key = `${slot}/${generation}/${ptsUs}`;
      let group = groups.get(key);
      if (!group) {
        group = { slot, ptsUs, key, labels: new Set(), visible: new Set(), running: false, complete: false, finalAttempt: false, retries: 0 };
        groups.set(key, group);
      }
      labels.set(label, group);
      group.labels.add(label);
      if (group.text) label.textContent = group.text;
      if (!group.complete) observer.observe(label);
    },
    release(container: Element) {
      for (const label of container.querySelectorAll('.mark-frame-number')) {
        const group = labels.get(label);
        if (!group) continue;
        observer.unobserve(label);
        labels.delete(label);
        group.labels.delete(label);
        group.visible.delete(label);
        if (!group.visible.size) stopWaiting(group);
        if (!group.running && !group.labels.size) groups.delete(group.key);
      }
    },
    dispose() {
      observer.disconnect();
      labels.clear();
      for (const group of groups.values()) {
        stopWaiting(group);
        group.labels.clear();
        group.visible.clear();
      }
      groups.clear();
    },
  };
}
