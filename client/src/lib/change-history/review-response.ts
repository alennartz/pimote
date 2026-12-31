import type { ChangeHistoryData, ChangeHistoryPatch, ChangeHistoryRevision, CompareChangeHistoryResponseData, PimoteResponse } from '@pimote/shared';

type Comparison = CompareChangeHistoryResponseData['comparison'];

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Validate wire values before use.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isCounts(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const numbers = ['files', 'addedFiles', 'modifiedFiles', 'deletedFiles', 'renamedFiles', 'addedLines', 'removedLines'];
  return numbers.every((key) => typeof value[key] === 'number') && typeof value.unknownLines === 'boolean' && typeof value.unknownContents === 'boolean';
}

function isAnchor(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === 'none' || value.kind === 'unavailable') {
    return true;
  }
  return (
    value.kind === 'available' && typeof value.conversationId === 'string' && typeof value.entryId === 'string' && (value.branch === 'current' || value.branch === 'abandoned')
  );
}

function isDelta(value: unknown): boolean {
  if (!isRecord(value) || typeof value.checkoutId !== 'string') {
    return false;
  }
  return value.kind === 'unavailable' || (value.kind === 'available' && typeof value.incomplete === 'boolean' && isCounts(value.summary));
}

function isPoint(point: unknown): point is ChangeHistoryData['points'][number] {
  return (
    isRecord(point) &&
    typeof point.id === 'number' &&
    typeof point.timestamp === 'string' &&
    isAnchor(point.anchor) &&
    isRecord(point.availability) &&
    Object.values(point.availability).every((availability) => availability === 'available' || availability === 'unavailable') &&
    isRecord(point.deltas) &&
    Object.values(point.deltas).every(isDelta)
  );
}

function isHistory(value: unknown, historyId: string): value is ChangeHistoryData {
  if (!isRecord(value) || value.id !== historyId || typeof value.baselineId !== 'number' || !isUnknownArray(value.scope) || !isUnknownArray(value.points)) {
    return false;
  }
  const scopeValid = value.scope.every((item) => isRecord(item) && typeof item.id === 'string' && typeof item.label === 'string');
  return scopeValid && value.points.every(isPoint) && value.points.some((point) => isRecord(point) && point.id === value.baselineId);
}

function isFile(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.key === 'string' &&
    typeof value.path === 'string' &&
    (value.oldPath === undefined || typeof value.oldPath === 'string') &&
    (value.status === 'added' || value.status === 'modified' || value.status === 'deleted' || value.status === 'renamed') &&
    (value.content === 'text' || value.content === 'binary' || value.content === 'omitted') &&
    (typeof value.added === 'number' || value.added === null) &&
    (typeof value.removed === 'number' || value.removed === null)
  );
}

function isComparison(value: unknown, from: number, to: number): value is Comparison {
  if (!isRecord(value) || value.from !== from || value.to !== to || !isUnknownArray(value.repositories)) {
    return false;
  }
  return value.repositories.every(
    (repo) =>
      isRecord(repo) &&
      typeof repo.checkoutId === 'string' &&
      (repo.kind === 'unavailable' ||
        (repo.kind === 'available' && isUnknownArray(repo.files) && repo.files.every(isFile) && isCounts(repo.summary) && typeof repo.incomplete === 'boolean')),
  );
}

function isPatch(value: unknown): value is ChangeHistoryPatch {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.kind === 'binary' || value.kind === 'omitted' || value.kind === 'unavailable' || ((value.kind === 'text' || value.kind === 'preview') && typeof value.patch === 'string')
  );
}

function responseField<T>(response: PimoteResponse, field: string, isValue: (value: unknown) => value is T): T {
  if (!response.success) {
    throw new Error(response.error ?? 'Unable to load conversation changes.');
  }
  if (!isRecord(response.data) || !isValue(response.data[field])) {
    throw new Error('Invalid conversation change response.');
  }
  return response.data[field];
}

export interface HistoryUpdate {
  history: ChangeHistoryData;
  revision?: ChangeHistoryRevision;
  appended: boolean;
  comparison?: Comparison;
}

function isRevision(value: unknown): value is ChangeHistoryRevision {
  return isRecord(value) && typeof value.through === 'number' && Number.isSafeInteger(value.through) && typeof value.digest === 'string' && value.digest.length > 0;
}

export function readHistoryUpdate(response: PimoteResponse, historyId: string, previous: ChangeHistoryData | null, known?: ChangeHistoryRevision): HistoryUpdate {
  if (!response.success) {
    throw new Error(response.error ?? 'Unable to load conversation changes.');
  }
  const data = response.data;
  if (isRecord(data)) {
    const revision = data.revision;
    if ('history' in data && !('appendedPoints' in data) && isHistory(data.history, historyId)) {
      const latest = data.history.points.at(-1)?.id;
      if (
        latest !== undefined &&
        (revision === undefined || (isRevision(revision) && revision.through === latest)) &&
        (data.comparison === undefined || isComparison(data.comparison, data.history.baselineId, latest))
      ) {
        return { history: data.history, revision, appended: false, comparison: data.comparison };
      }
    } else if (!('history' in data) && known && previous && isRevision(revision) && isUnknownArray(data.appendedPoints) && data.appendedPoints.every(isPoint)) {
      const points = data.appendedPoints;
      if (
        revision.through === (points.at(-1)?.id ?? known.through) &&
        (points.length > 0 || revision.digest === known.digest) &&
        points.every((point, i) => point.id > (i > 0 ? points[i - 1].id : known.through))
      ) {
        return { history: points.length ? { ...previous, points: [...previous.points, ...points] } : previous, revision, appended: true };
      }
    }
  }
  throw new Error('Invalid conversation change response.');
}

export function readComparison(response: PimoteResponse, from: number, to: number): Comparison {
  return responseField(response, 'comparison', (value): value is Comparison => isComparison(value, from, to));
}

export function readPatch(response: PimoteResponse): ChangeHistoryPatch {
  return responseField(response, 'patch', isPatch);
}
