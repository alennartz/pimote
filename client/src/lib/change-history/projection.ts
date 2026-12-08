import type { ChangeHistoryCounts, ChangeHistoryData } from '@pimote/shared';

export type HistoryPoint = ChangeHistoryData['points'][number];

export interface HistoryStop {
  point: HistoryPoint;
  from: number;
  summary: ChangeHistoryCounts;
  incomplete: boolean;
  unknownDeltaRepoIds: ReadonlyArray<string>;
  notComparableRepoIds: ReadonlyArray<string>;
}

export interface HistoryProjection {
  baseline: HistoryPoint | null;
  latest: HistoryPoint | null;
  stops: ReadonlyArray<HistoryStop>;
  gaps: ReadonlyArray<{ point: HistoryPoint; repoIds: ReadonlyArray<string> }>;
  unknownDeltas: ReadonlyArray<{ point: HistoryPoint; repoIds: ReadonlyArray<string> }>;
}

function emptyCounts(): ChangeHistoryCounts {
  return { files: 0, addedFiles: 0, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, addedLines: 0, removedLines: 0, unknownLines: false, unknownContents: false };
}

function addCounts(a: ChangeHistoryCounts, b: ChangeHistoryCounts): ChangeHistoryCounts {
  return {
    files: a.files + b.files,
    addedFiles: a.addedFiles + b.addedFiles,
    modifiedFiles: a.modifiedFiles + b.modifiedFiles,
    deletedFiles: a.deletedFiles + b.deletedFiles,
    renamedFiles: a.renamedFiles + b.renamedFiles,
    addedLines: a.addedLines + b.addedLines,
    removedLines: a.removedLines + b.removedLines,
    unknownLines: a.unknownLines || b.unknownLines,
    unknownContents: a.unknownContents || b.unknownContents,
  };
}

export function projectHistory(history: ChangeHistoryData, repoIds: ReadonlyArray<string>): HistoryProjection {
  const baseline = history.points.find((point) => point.id === history.baselineId) ?? null;
  const latest = history.points.at(-1) ?? null;
  const selected = new Set(repoIds);
  const checkoutIds = history.scope.filter((checkout) => selected.has(checkout.id)).map((checkout) => checkout.id);
  const stops: Array<HistoryStop> = [];
  const gaps: Array<{ point: HistoryPoint; repoIds: ReadonlyArray<string> }> = [];
  const unknownDeltas: Array<{ point: HistoryPoint; repoIds: ReadonlyArray<string> }> = [];
  if (!baseline) {
    return { baseline, latest, stops, gaps, unknownDeltas };
  }

  let preceding: Array<{ point: HistoryPoint; index: number }> = [{ point: baseline, index: 0 }];
  const equivalentFrom = new Map<string, number>();
  for (const [index, point] of history.points.entries()) {
    const unavailable = checkoutIds.filter((repoId) => point.availability[repoId] !== 'available');
    if (unavailable.length) {
      gaps.push({ point, repoIds: unavailable });
    }
    if (point.id !== baseline.id) {
      const unknown = checkoutIds.filter((repoId) => point.deltas[repoId]?.kind !== 'available');
      if (unknown.length) {
        unknownDeltas.push({ point, repoIds: unknown });
      }
      const changed = checkoutIds.some((repoId) => {
        const delta = point.deltas[repoId];
        return delta?.kind === 'available' && delta.summary.files > 0;
      });
      if (changed) {
        function comparable(candidate: { point: HistoryPoint; index: number }, repoId: string): boolean {
          const firstEquivalent = equivalentFrom.get(repoId);
          return (
            point.deltas[repoId]?.kind === 'available' &&
            candidate.point.availability[repoId] === 'available' &&
            firstEquivalent !== undefined &&
            candidate.index >= firstEquivalent
          );
        }
        function score(candidate: { point: HistoryPoint; index: number }): [number, number] {
          const matched = checkoutIds.filter((repoId) => comparable(candidate, repoId));
          const changedCount = matched.filter((repoId) => {
            const delta = point.deltas[repoId];
            return delta?.kind === 'available' && delta.summary.files > 0;
          }).length;
          return [changedCount, matched.length];
        }
        let from = preceding[0];
        let best = score(from);
        for (const candidate of preceding.slice(1)) {
          const next = score(candidate);
          if (next[0] > best[0] || (next[0] === best[0] && next[1] > best[1])) {
            from = candidate;
            best = next;
          }
        }
        let summary = emptyCounts();
        let incomplete = false;
        const unknownDeltaRepoIds: Array<string> = [];
        const notComparableRepoIds: Array<string> = [];
        for (const repoId of checkoutIds) {
          const delta = point.deltas[repoId];
          if (delta?.kind === 'available' && comparable(from, repoId)) {
            summary = addCounts(summary, delta.summary);
            incomplete ||= delta.incomplete;
          } else {
            unknownDeltaRepoIds.push(repoId);
            if (point.availability[repoId] === 'available' && from.point.availability[repoId] === 'available') {
              notComparableRepoIds.push(repoId);
            }
          }
        }
        stops.push({ point, from: from.point.id, summary, incomplete: incomplete || unknownDeltaRepoIds.length > 0, unknownDeltaRepoIds, notComparableRepoIds });
        preceding = [{ point, index }];
      } else {
        preceding.push({ point, index });
      }
    }
    for (const repoId of checkoutIds) {
      if (point.availability[repoId] !== 'available') {
        continue;
      }
      const delta = point.deltas[repoId];
      if (!equivalentFrom.has(repoId) || delta?.kind !== 'available' || delta.summary.files > 0 || delta.summary.unknownContents) {
        equivalentFrom.set(repoId, index);
      }
    }
  }
  return { baseline, latest, stops, gaps, unknownDeltas };
}
