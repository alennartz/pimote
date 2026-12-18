import type { HistoryPoint, HistoryProjection, HistoryStop } from './projection.js';
import type { ReviewState } from './review.svelte.js';

export interface TimelineRange {
  mode: ReviewState['mode'];
  from: number;
  to: number;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function changeMetrics(stop: HistoryStop) {
  const { files, addedLines, removedLines, unknownContents, unknownLines } = stop.summary;
  const partial = stop.unknownDeltaRepoIds.length > 0 || unknownContents;
  const suffix = partial || unknownLines ? '?' : '';
  return {
    description: `${files} ${partial ? 'known ' : ''}${files === 1 ? 'file' : 'files'}`,
    added: `+${addedLines}${suffix}`,
    removed: `−${removedLines}${suffix}`,
  };
}

export function timelineRows(points: ReadonlyArray<HistoryPoint>, projection: HistoryProjection, repoIds: ReadonlyArray<string>) {
  const changes = new Map(projection.stops.map((stop, index) => [stop.point.id, { stop, index }]));
  const gaps = new Set(projection.gaps.map(({ point }) => point.id));
  const unknown = new Set(projection.unknownDeltas.map(({ point }) => point.id));
  const labels = new Map<string, number>();
  const rows = points.map((point) => {
    const { id, anchor } = point;
    const change = changes.get(id);
    const baseline = id === projection.baseline?.id;
    const time = Date.parse(point.timestamp);
    const label = Number.isFinite(time) ? clock.format(time) : `S${id}`;
    labels.set(label, (labels.get(label) ?? 0) + 1);
    const fullTime = Number.isFinite(time) ? timestamp.format(time) : point.timestamp;
    const name = baseline ? 'Baseline' : change ? `Change ${change.index + 1}` : `Capture ${id}`;
    const abandoned = anchor.kind === 'available' && anchor.branch === 'abandoned';
    const metrics = change && changeMetrics(change.stop);
    const imprecise =
      unknown.has(id) ||
      repoIds.some((repoId) => {
        const delta = point.deltas[repoId];
        return delta?.kind === 'available' && (delta.incomplete || delta.summary.unknownContents || delta.summary.unknownLines);
      });
    const description = metrics?.description ?? (gaps.has(id) ? 'Capture unavailable' : baseline ? 'Session start' : imprecise ? 'Changes unknown' : 'No changes');
    const unchanged = !change && !baseline && !imprecise && !gaps.has(id) && id !== projection.latest?.id;
    const title = [
      name,
      fullTime,
      `Snapshot ${id}`,
      description,
      metrics && `${metrics.added} ${metrics.removed}`,
      change?.stop.incomplete && 'Some changes are unknown or span unavailable captures',
      abandoned && 'Abandoned branch',
    ]
      .filter(Boolean)
      .join(' · ');
    return { id, point, change, label, title, description, metrics, abandoned, unchanged };
  });
  return rows.map((row) => (labels.get(row.label) === 1 ? row : { ...row, label: `S${row.id}` }));
}

export type TimelineRow = ReturnType<typeof timelineRows>[number];
