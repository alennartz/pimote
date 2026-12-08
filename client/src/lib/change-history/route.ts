import type { ChangeHistoryAnchor } from '@pimote/shared';

export function showTranscript(
  target: { sessionId: string; historyId: string; pointId: number; anchor: ChangeHistoryAnchor },
  actions: { showEntry(sessionId: string, entryId: string): boolean; navigate(url: string): void },
): void {
  if (target.anchor.kind !== 'available') {
    return;
  }
  if (actions.showEntry(target.anchor.sessionId, target.anchor.entryId)) {
    return;
  }
  actions.navigate(`${reviewHref(target.sessionId, target.historyId)}/transcript/${target.pointId}`);
}

export function reviewHref(sessionId: string, historyId: string, repoIds?: ReadonlyArray<string>): string {
  const path = `/change-history/${encodeURIComponent(sessionId)}/${encodeURIComponent(historyId)}`;
  if (repoIds === undefined) {
    return path;
  }
  const params = new URLSearchParams();
  if (repoIds.length === 0) {
    params.append('repo', '');
  }
  for (const id of repoIds) {
    params.append('repo', id);
  }
  return `${path}?${params.toString()}`;
}

export function repoIdsFromSearchParams(params: URLSearchParams): ReadonlyArray<string> | undefined {
  if (!params.has('repo')) {
    return undefined;
  }
  return params.getAll('repo').filter((id) => id !== '');
}
