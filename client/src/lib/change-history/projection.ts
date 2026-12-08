import type { ChangeHistoryCounts, ChangeHistoryData } from '@pimote/shared';

export type HistoryPoint = ChangeHistoryData['points'][number];

export interface HistoryStop {
  point: HistoryPoint;
  from: number;
  summary: ChangeHistoryCounts;
  incomplete: boolean;
  unknownDeltaRepoIds: ReadonlyArray<string>;
}

export interface HistoryProjection {
  baseline: HistoryPoint | null;
  latest: HistoryPoint | null;
  stops: ReadonlyArray<HistoryStop>;
  gaps: ReadonlyArray<{ point: HistoryPoint; repoIds: ReadonlyArray<string> }>;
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
  if (!baseline) {
    return { baseline, latest, stops, gaps };
  }

  let previous = baseline.id;
  for (const point of history.points) {
    if (point.id === baseline.id) {
      continue;
    }
    let summary = emptyCounts();
    let incomplete = false;
    const unknownDeltaRepoIds: Array<string> = [];
    for (const repoId of checkoutIds) {
      const delta = point.deltas[repoId];
      if (!delta || delta.kind === 'unavailable') {
        unknownDeltaRepoIds.push(repoId);
      } else {
        summary = addCounts(summary, delta.summary);
        incomplete ||= delta.incomplete;
      }
    }
    if (unknownDeltaRepoIds.length) {
      gaps.push({ point, repoIds: unknownDeltaRepoIds });
    }
    if (summary.files > 0) {
      stops.push({ point, from: previous, summary, incomplete: incomplete || unknownDeltaRepoIds.length > 0, unknownDeltaRepoIds });
      previous = point.id;
    }
  }
  return { baseline, latest, stops, gaps };
}
