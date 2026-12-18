import type { CompareChangeHistoryResponseData } from '@pimote/shared';

export function comparisonTotals(comparison: CompareChangeHistoryResponseData['comparison'], notComparableRepoIds: ReadonlyArray<string> = []) {
  const total = { files: 0, added: 0, removed: 0, unknown: false, unknownContents: false, unavailable: false, notComparable: false, available: 0 };
  for (const repo of comparison.repositories) {
    if (repo.kind === 'unavailable') {
      if (notComparableRepoIds.includes(repo.checkoutId)) {
        total.notComparable = true;
      } else {
        total.unavailable = true;
      }
      continue;
    }
    total.available += 1;
    total.files += repo.summary.files;
    total.added += repo.summary.addedLines;
    total.removed += repo.summary.removedLines;
    total.unknown ||= repo.summary.unknownLines || repo.summary.unknownContents;
    total.unknownContents ||= repo.summary.unknownContents;
  }
  return total;
}
