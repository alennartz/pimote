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
