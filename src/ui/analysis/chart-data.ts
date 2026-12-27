import type { Slot } from '../../../shared/review/model.ts';
import type { AnalysisAxis } from '../../../shared/analysis/metadata/types.ts';
import type { ReviewSession } from '../../session.ts';

type ChartReader = Pick<ReviewSession, 'bitstreamChartRevision' | 'bitstreamChartDomain' | 'queryBitstreamChart'>;
type Snapshot = ReturnType<ChartReader['queryBitstreamChart']>;

/** The UI shares a read-only viewport snapshot across sibling plots, layout,
 * paint and hover. Public session queries still return independent snapshots.
 * The live AU is read separately; a cached anchor is never used for playback. */
export function chartData(session: ChartReader) {
  let revision = -1;
  const snapshots = new Map<Slot, { key: string; data: Snapshot }[]>();
  return {
    clear() { snapshots.clear(); },
    read(slot: Slot, from: number, to: number, width: number, axis: AnalysisAxis) {
      if (revision !== session.bitstreamChartRevision) {
        snapshots.clear();
        revision = session.bitstreamChartRevision;
      }
      const pixels = Math.max(32, Math.min(4096, Math.round(width)));
      const key = [axis, from, to, pixels].join('/');
      const entries = snapshots.get(slot) ?? [];
      const hit = entries.find(entry => entry.key === key);
      if (hit) return hit.data;
      const domain = session.bitstreamChartDomain(slot, axis);
      if (!domain) return null;
      const start = Math.max(from, domain.start), end = Math.min(to, domain.end);
      const data = session.queryBitstreamChart(slot, start < end ? start : domain.start,
        start < end ? end : Math.min(domain.end, domain.start + 1), pixels, axis);
      const snapshot = start < end || !data ? data : { ...data, pictures: [], buckets: [], aggregated: false, detailMissing: false };
      entries.unshift({ key, data: snapshot });
      // Overview and detail plots may have slightly different gutters.
      snapshots.set(slot, entries.slice(0, 2));
      return snapshot;
    },
  };
}
