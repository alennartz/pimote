import type { ChangeHistoryData, ChangeHistoryPatch, CompareChangeHistoryResponseData, PimoteCommand, PimoteEvent, PimoteResponse } from '@pimote/shared';
import { projectHistory } from './projection.js';
import type { HistoryProjection } from './projection.js';

export interface ReviewTransport {
  send(command: PimoteCommand): Promise<PimoteResponse>;
  onEvent(listener: (event: PimoteEvent) => void): () => void;
}

export interface ReviewTarget {
  sessionId: string;
  historyId: string;
  initialRepoIds?: ReadonlyArray<string>;
}

type ReviewFile = { repoId: string; fileKey: string };
type ExpandedPatch = ReviewFile & { patch: ChangeHistoryPatch | null; loading: boolean; error: string | null };
type Comparison = CompareChangeHistoryResponseData['comparison'];

export interface ReviewState {
  sessionId: string;
  historyId: string;
  history: ChangeHistoryData | null;
  repoIds: ReadonlyArray<string>;
  mode: 'summary' | 'seek' | 'range';
  from: number | null;
  to: number | null;
  projection: HistoryProjection | null;
  comparison: Comparison | null;
  selectedFile: ReviewFile | null;
  patch: ChangeHistoryPatch | null;
  expandedPatches: ReadonlyArray<ExpandedPatch>;
  summaryPane: 'files' | 'patch';
  loading: boolean;
  comparing: boolean;
  patchLoading: boolean;
  error: string | null;
}

export interface ReviewSnapshot {
  sessionId: string;
  historyId: string;
  repoIds: ReadonlyArray<string>;
  mode: ReviewState['mode'];
  from: number | null;
  to: number | null;
  selectedFile: ReviewFile | null;
  expandedFiles: ReadonlyArray<ReviewFile>;
  summaryPane: ReviewState['summaryPane'];
}

function initialState(target: ReviewTarget): ReviewState {
  return {
    sessionId: target.sessionId,
    historyId: target.historyId,
    history: null,
    repoIds: [],
    mode: 'summary',
    from: null,
    to: null,
    projection: null,
    comparison: null,
    selectedFile: null,
    patch: null,
    expandedPatches: [],
    summaryPane: 'files',
    loading: false,
    comparing: false,
    patchLoading: false,
    error: null,
  };
}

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
  return value.kind === 'available' && typeof value.sessionId === 'string' && typeof value.entryId === 'string' && (value.branch === 'current' || value.branch === 'abandoned');
}

function isDelta(value: unknown): boolean {
  if (!isRecord(value) || typeof value.checkoutId !== 'string') {
    return false;
  }
  return value.kind === 'unavailable' || (value.kind === 'available' && typeof value.incomplete === 'boolean' && isCounts(value.summary));
}

function isHistory(value: unknown, historyId: string): value is ChangeHistoryData {
  if (!isRecord(value) || value.id !== historyId || typeof value.baselineId !== 'number' || !isUnknownArray(value.scope) || !isUnknownArray(value.points)) {
    return false;
  }
  const scopeValid = value.scope.every((item) => isRecord(item) && typeof item.id === 'string' && typeof item.label === 'string');
  const pointsValid = value.points.every(
    (point) =>
      isRecord(point) &&
      typeof point.id === 'number' &&
      typeof point.timestamp === 'string' &&
      isAnchor(point.anchor) &&
      isRecord(point.availability) &&
      Object.values(point.availability).every((availability) => availability === 'available' || availability === 'unavailable') &&
      isRecord(point.deltas) &&
      Object.values(point.deltas).every(isDelta),
  );
  return scopeValid && pointsValid && value.points.some((point) => isRecord(point) && point.id === value.baselineId);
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
    throw new Error(response.error ?? 'Unable to load session changes.');
  }
  if (!isRecord(response.data) || !isValue(response.data[field])) {
    throw new Error('Invalid session change response.');
  }
  return response.data[field];
}

function readHistory(response: PimoteResponse, historyId: string): ChangeHistoryData {
  return responseField(response, 'history', (value): value is ChangeHistoryData => isHistory(value, historyId));
}

function readComparison(response: PimoteResponse, from: number, to: number): Comparison {
  return responseField(response, 'comparison', (value): value is Comparison => isComparison(value, from, to));
}

function readPatch(response: PimoteResponse): ChangeHistoryPatch {
  return responseField(response, 'patch', isPatch);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to load session changes.';
}

function containsFile(comparison: Comparison | null, file: ReviewFile): boolean {
  return comparison?.repositories.some((repo) => repo.kind === 'available' && repo.checkoutId === file.repoId && repo.files.some((item) => item.key === file.fileKey)) ?? false;
}

function sameFile(a: ReviewFile | null, b: ReviewFile): boolean {
  return a?.repoId === b.repoId && a.fileKey === b.fileKey;
}

function fileKey(file: ReviewFile): string {
  return JSON.stringify([file.repoId, file.fileKey]);
}

function selectedRepoIds(history: ChangeHistoryData, ids: ReadonlyArray<string>): Array<string> | null {
  const requested = new Set(ids);
  const selected = history.scope.filter((checkout) => requested.has(checkout.id)).map((checkout) => checkout.id);
  return selected.length === requested.size ? selected : null;
}

function comparisonRepoIds(projection: HistoryProjection | null, mode: ReviewState['mode'], from: number, to: number, ids: ReadonlyArray<string>): Array<string> {
  if (mode !== 'seek') {
    return [...ids];
  }
  const stop = projection?.stops.find((item) => item.point.id === to && item.from === from);
  return stop ? ids.filter((id) => !stop.unknownDeltaRepoIds.includes(id)) : [...ids];
}

function completeComparison(comparison: Comparison, ids: ReadonlyArray<string>, requested: ReadonlyArray<string>): Comparison {
  return {
    ...comparison,
    repositories: ids.map(
      (checkoutId) => (requested.includes(checkoutId) ? comparison.repositories.find((repo) => repo.checkoutId === checkoutId) : undefined) ?? { kind: 'unavailable', checkoutId },
    ),
  };
}

function projectedEndpoints(projection: HistoryProjection, mode: ReviewState['mode'], from: number | null, to: number | null) {
  if (mode === 'summary') {
    return { from: projection.baseline?.id ?? null, to: projection.latest?.id ?? null };
  }
  if (mode === 'seek') {
    const preceding = to === null ? undefined : projection.stops.findLast((stop) => stop.point.id <= to);
    const stop = preceding ?? projection.stops[0];
    return { from: stop?.from ?? projection.baseline?.id ?? null, to: stop?.point.id ?? projection.latest?.id ?? null };
  }
  return { from, to };
}

export class ChangeHistoryReview {
  state: ReviewState = $state(initialState({ sessionId: '', historyId: '' }));
  private connected = false;
  private disposed = false;
  private initialized = false;
  private initialRepoIds: ReadonlyArray<string> | undefined;
  private historyVersion = 0;
  private historyRead: { version: number; pending: boolean; promise: Promise<void> } | null = null;
  private comparisonVersion = 0;
  private selectionVersion = 0;
  private expandedSequence = 0;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- request and cache bookkeeping is not rendered
  private readonly comparisons = new Map<string, Comparison>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- request and cache bookkeeping is not rendered
  private readonly patches = new Map<string, ChangeHistoryPatch>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping is not rendered
  private readonly expandedVersions = new Map<string, number>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly transport: ReviewTransport,
    target: ReviewTarget,
  ) {
    Object.assign(this.state, initialState(target));
    this.initialRepoIds = target.initialRepoIds ? [...target.initialRepoIds] : undefined;
    this.unsubscribe = transport.onEvent((event) => {
      if (event.type === 'change_history_changed' && event.sessionId === this.state.sessionId && event.historyId === this.state.historyId && this.connected) {
        void this.refresh();
      }
    });
  }

  capture(): ReviewSnapshot {
    const { sessionId, historyId, repoIds, mode, from, to, selectedFile, expandedPatches, summaryPane } = this.state;
    return {
      sessionId,
      historyId,
      repoIds: [...repoIds],
      mode,
      from,
      to,
      selectedFile: selectedFile ? { ...selectedFile } : null,
      expandedFiles: expandedPatches.map(({ repoId, fileKey: key }) => ({ repoId, fileKey: key })),
      summaryPane,
    };
  }

  restore(snapshot: ReviewSnapshot): void {
    if (this.disposed || snapshot.sessionId !== this.state.sessionId || snapshot.historyId !== this.state.historyId) {
      return;
    }
    const history = this.state.history;
    const repoIds = history ? selectedRepoIds(history, snapshot.repoIds) : [...snapshot.repoIds];
    if (!repoIds) {
      return;
    }
    this.initialRepoIds = repoIds;
    this.state.repoIds = repoIds;
    this.state.mode = snapshot.mode;
    this.state.from = snapshot.from;
    this.state.to = snapshot.to;
    this.state.selectedFile = snapshot.selectedFile ? { ...snapshot.selectedFile } : null;
    this.state.expandedPatches = snapshot.expandedFiles.map((file) => ({ ...file, patch: null, loading: false, error: null }));
    this.state.summaryPane = snapshot.summaryPane;
    if (history) {
      this.initialized = true;
      this.updateProjection();
      void this.loadComparison();
    }
  }

  setSummaryPane(pane: ReviewState['summaryPane']): void {
    this.state.summaryPane = pane;
  }

  async setConnectionState(connected: boolean): Promise<void> {
    if (this.disposed || this.connected === connected) {
      return;
    }
    this.connected = connected;
    if (connected) {
      await this.refresh();
    } else {
      this.historyVersion += 1;
      this.state.loading = false;
      this.invalidateComparison();
    }
  }

  async setTarget(target: ReviewTarget): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.historyVersion += 1;
    this.invalidateComparison();
    this.comparisons.clear();
    this.patches.clear();
    this.initialized = false;
    this.initialRepoIds = target.initialRepoIds ? [...target.initialRepoIds] : undefined;
    Object.assign(this.state, initialState(target));
    if (this.connected) {
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    if (!this.connected || this.disposed) {
      return;
    }
    const active = this.historyRead;
    if (active && this.currentHistory(active.version)) {
      active.pending = true;
      await active.promise;
      return;
    }
    const request = { version: ++this.historyVersion, pending: false, promise: Promise.resolve() };
    this.historyRead = request;
    request.promise = this.readHistory(request);
    await request.promise;
  }

  private async readHistory(request: { version: number; pending: boolean }): Promise<void> {
    const { version } = request;
    const { sessionId, historyId } = this.state;
    do {
      request.pending = false;
      this.state.loading = !this.state.history;
      this.state.error = null;
      try {
        const response = await this.transport.send({ type: 'get_change_history', sessionId, historyId });
        if (!this.currentHistory(version)) {
          break;
        }
        const history = readHistory(response, historyId);
        if (!this.initialized) {
          const initial = selectedRepoIds(history, this.initialRepoIds ?? history.scope.map((checkout) => checkout.id));
          if (!initial) {
            throw new Error('Unknown checkout.');
          }
          this.state.repoIds = initial;
          this.initialized = true;
        }
        await this.acceptHistory(history, version);
      } catch (error) {
        if (!this.currentHistory(version)) {
          break;
        }
        this.state.loading = false;
        this.state.error = errorMessage(error);
      }
    } while (request.pending && this.currentHistory(version));
    if (this.historyRead === request) {
      this.historyRead = null;
    }
  }

  private async acceptHistory(history: ChangeHistoryData, version: number): Promise<void> {
    if (!this.state.history) {
      this.state.history = history;
      this.updateProjection();
      this.state.loading = false;
      this.comparisons.clear();
      this.patches.clear();
      await this.loadComparison();
      return;
    }
    while (this.currentHistory(version)) {
      const { sessionId, historyId, mode } = this.state;
      const ids = [...this.state.repoIds];
      const projection = projectHistory(history, ids);
      const { from, to } = projectedEndpoints(projection, mode, this.state.from, this.state.to);
      if (from === null || to === null) {
        return;
      }
      const comparisonVersion = this.comparisonVersion;
      const requested = comparisonRepoIds(projection, mode, from, to, ids);
      let comparison: Comparison;
      try {
        const response = await this.transport.send({ type: 'compare_change_history', sessionId, historyId, from, to, repoIds: requested });
        comparison = completeComparison(readComparison(response, from, to), ids, requested);
      } catch (error) {
        if (!this.currentHistory(version)) {
          return;
        }
        if (comparisonVersion !== this.comparisonVersion) {
          continue;
        }
        throw error;
      }
      if (!this.currentHistory(version)) {
        return;
      }
      if (comparisonVersion !== this.comparisonVersion) {
        continue;
      }
      this.invalidateComparison();
      this.state.history = history;
      this.state.projection = projection;
      this.state.from = from;
      this.state.to = to;
      this.comparisons.clear();
      this.patches.clear();
      const key = JSON.stringify([sessionId, historyId, from, to, ids, requested]);
      void this.presentComparison(comparison, key);
      return;
    }
  }

  async setRepositories(repoIds: ReadonlyArray<string>): Promise<void> {
    const history = this.state.history;
    if (!history || this.disposed) {
      return;
    }
    const selected = selectedRepoIds(history, repoIds);
    if (!selected) {
      this.state.error = 'Unknown checkout.';
      return;
    }
    this.state.repoIds = selected;
    this.updateProjection();
    await this.loadComparison();
  }

  async explore(): Promise<void> {
    if (!this.state.projection || this.disposed) {
      return;
    }
    this.state.mode = 'seek';
    const first = this.state.projection.stops[0];
    this.state.from = first?.from ?? this.state.projection.baseline?.id ?? null;
    this.state.to = first?.point.id ?? this.state.projection.latest?.id ?? null;
    await this.loadComparison();
  }

  async showSummary(): Promise<void> {
    if (!this.state.projection || this.disposed) {
      return;
    }
    this.state.mode = 'summary';
    this.updateEndpoints();
    await this.loadComparison();
  }

  async seek(pointId: number): Promise<void> {
    const { history, projection, mode } = this.state;
    if (!history || !projection || this.disposed || mode === 'summary') {
      return;
    }
    if (mode === 'seek') {
      const stop = projection.stops.find((item) => item.point.id === pointId);
      if (!stop) {
        return;
      }
      if (this.state.from === stop.from && this.state.to === stop.point.id && (this.state.comparing || this.state.comparison)) {
        return;
      }
      this.state.from = stop.from;
      this.state.to = stop.point.id;
    } else {
      if (!history.points.some((point) => point.id === pointId)) {
        return;
      }
      if (this.state.to === pointId && (this.state.comparing || this.state.comparison)) {
        return;
      }
      this.state.to = pointId;
    }
    await this.loadComparison();
  }

  async pinRange(): Promise<void> {
    if (this.state.mode !== 'seek' || this.state.to === null || this.disposed) {
      return;
    }
    this.state.mode = 'range';
    this.state.from = this.state.to;
    await this.loadComparison();
  }

  async startAtBaseline(): Promise<void> {
    if (this.state.mode !== 'range' || !this.state.projection?.baseline || this.disposed) {
      return;
    }
    this.state.from = this.state.projection.baseline.id;
    await this.loadComparison();
  }

  async endAtLatest(): Promise<void> {
    if (this.state.mode !== 'range' || !this.state.projection?.latest || this.disposed) {
      return;
    }
    this.state.to = this.state.projection.latest.id;
    await this.loadComparison();
  }

  async browseChanges(): Promise<void> {
    if (!this.state.projection || this.disposed) {
      return;
    }
    this.state.mode = 'seek';
    this.updateEndpoints();
    await this.loadComparison();
  }

  async selectFile(repoId: string, fileKey_: string): Promise<void> {
    const file = { repoId, fileKey: fileKey_ };
    if (this.disposed || !containsFile(this.state.comparison, file)) {
      return;
    }
    this.state.selectedFile = file;
    this.state.patch = null;
    this.state.patchLoading = true;
    this.state.error = null;
    const selection = ++this.selectionVersion;
    const comparison = this.comparisonVersion;
    try {
      const result = await this.fetchPatch(file);
      if (!this.currentComparison(comparison) || selection !== this.selectionVersion) {
        return;
      }
      this.patches.set(result.key, result.patch);
      this.state.patch = result.patch;
      this.state.patchLoading = false;
    } catch (error) {
      if (!this.currentComparison(comparison) || selection !== this.selectionVersion) {
        return;
      }
      this.state.patchLoading = false;
      this.state.error = errorMessage(error);
    }
  }

  async expandFile(repoId: string, fileKey_: string): Promise<void> {
    const file = { repoId, fileKey: fileKey_ };
    if (this.disposed || !containsFile(this.state.comparison, file)) {
      return;
    }
    const key = fileKey(file);
    const version = ++this.expandedSequence;
    this.expandedVersions.set(key, version);
    this.replaceExpanded(file, { ...file, patch: null, loading: true, error: null });
    const comparison = this.comparisonVersion;
    try {
      const result = await this.fetchPatch(file);
      if (!this.currentComparison(comparison) || this.expandedVersions.get(key) !== version) {
        return;
      }
      this.patches.set(result.key, result.patch);
      this.replaceExpanded(file, { ...file, patch: result.patch, loading: false, error: null });
    } catch (error) {
      if (!this.currentComparison(comparison) || this.expandedVersions.get(key) !== version) {
        return;
      }
      this.replaceExpanded(file, { ...file, patch: null, loading: false, error: errorMessage(error) });
    }
  }

  collapseFile(repoId: string, fileKey_: string): void {
    const file = { repoId, fileKey: fileKey_ };
    this.expandedVersions.delete(fileKey(file));
    this.state.expandedPatches = this.state.expandedPatches.filter((entry) => !sameFile(entry, file));
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.historyVersion += 1;
    this.invalidateComparison();
    this.unsubscribe();
  }

  private currentHistory(version: number): boolean {
    return !this.disposed && this.connected && this.historyVersion === version;
  }

  private currentComparison(version: number): boolean {
    return !this.disposed && this.connected && this.comparisonVersion === version;
  }

  private invalidateComparison(): void {
    this.comparisonVersion += 1;
    this.selectionVersion += 1;
    this.expandedVersions.clear();
    this.state.comparison = null;
    this.state.comparing = false;
    this.state.patch = null;
    this.state.patchLoading = false;
    this.state.expandedPatches = this.state.expandedPatches.map((entry) => ({ ...entry, patch: null, loading: false, error: null }));
  }

  private updateProjection(): void {
    const history = this.state.history;
    if (!history) {
      return;
    }
    this.state.projection = projectHistory(history, this.state.repoIds);
    this.updateEndpoints();
  }

  private updateEndpoints(): void {
    const { history, projection, mode, to } = this.state;
    if (!history || !projection) {
      return;
    }
    const endpoints = projectedEndpoints(projection, mode, this.state.from, to);
    this.state.from = endpoints.from;
    this.state.to = endpoints.to;
  }

  private async loadComparison(): Promise<void> {
    this.invalidateComparison();
    const { sessionId, historyId, from, to, repoIds } = this.state;
    if (!this.connected || this.disposed || from === null || to === null) {
      return;
    }
    const version = this.comparisonVersion;
    const ids = [...repoIds];
    const requested = comparisonRepoIds(this.state.projection, this.state.mode, from, to, ids);
    const key = JSON.stringify([sessionId, historyId, from, to, ids, requested]);
    this.state.comparing = true;
    this.state.error = null;
    try {
      const comparison =
        this.comparisons.get(key) ??
        completeComparison(
          readComparison(await this.transport.send({ type: 'compare_change_history', sessionId, historyId, from, to, repoIds: requested }), from, to),
          ids,
          requested,
        );
      if (!this.currentComparison(version)) {
        return;
      }
      await this.presentComparison(comparison, key);
    } catch (error) {
      if (!this.currentComparison(version)) {
        return;
      }
      this.state.comparing = false;
      this.state.error = errorMessage(error);
    }
  }

  private async presentComparison(comparison: Comparison, key: string): Promise<void> {
    this.comparisons.set(key, comparison);
    this.state.comparison = comparison;
    this.state.comparing = false;
    const selected = this.state.selectedFile;
    const expanded = this.state.expandedPatches.filter((entry) => containsFile(comparison, entry));
    this.state.expandedPatches = expanded;
    if (selected && !containsFile(comparison, selected)) {
      this.state.selectedFile = null;
    }
    await Promise.all([
      ...(selected && containsFile(comparison, selected) ? [this.selectFile(selected.repoId, selected.fileKey)] : []),
      ...expanded.map((entry) => this.expandFile(entry.repoId, entry.fileKey)),
    ]);
  }

  private async fetchPatch(file: ReviewFile): Promise<{ key: string; patch: ChangeHistoryPatch }> {
    const { sessionId, historyId, from, to } = this.state;
    if (from === null || to === null) {
      throw new Error('No comparison selected.');
    }
    const key = JSON.stringify([sessionId, historyId, from, to, file.repoId, file.fileKey]);
    const cached = this.patches.get(key);
    if (cached) {
      return { key, patch: cached };
    }
    const response = await this.transport.send({ type: 'get_change_patch', sessionId, historyId, from, to, repoId: file.repoId, fileKey: file.fileKey });
    return { key, patch: readPatch(response) };
  }

  private replaceExpanded(file: ReviewFile, value: ExpandedPatch): void {
    const entries = this.state.expandedPatches.filter((entry) => !sameFile(entry, file));
    this.state.expandedPatches = [...entries, value];
  }
}
