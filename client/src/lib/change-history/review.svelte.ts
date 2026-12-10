import type { ChangeHistoryData, ChangeHistoryPatch, ChangeHistoryRevision, CompareChangeHistoryResponseData, PimoteCommand, PimoteEvent, PimoteResponse } from '@pimote/shared';
import { readHistoryUpdate } from './review-response.js';
import type { HistoryUpdate } from './review-response.js';
import { ReviewReads } from './review-reads.js';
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
    summaryPane: 'patch',
    loading: false,
    comparing: false,
    patchLoading: false,
    error: null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to load session changes.';
}

function containsFile(comparison: Comparison | null, file: ReviewFile): boolean {
  return comparison?.repositories.some((repo) => repo.kind === 'available' && repo.checkoutId === file.repoId && repo.files.some((item) => item.key === file.fileKey)) ?? false;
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
  private revision?: ChangeHistoryRevision;
  private history: ChangeHistoryData | null = null;
  private reads: ReviewReads;
  private initialRepoIds: ReadonlyArray<string> | undefined;
  private historyVersion = 0;
  private historyRead: { version: number; pending: boolean; promise: Promise<void> } | null = null;
  private comparisonVersion = 0;
  private selectionVersion = 0;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly transport: ReviewTransport,
    target: ReviewTarget,
  ) {
    Object.assign(this.state, initialState(target));
    this.reads = new ReviewReads(transport);
    this.initialRepoIds = target.initialRepoIds ? [...target.initialRepoIds] : undefined;
    this.unsubscribe = transport.onEvent((event) => {
      if (event.type === 'change_history_changed' && event.sessionId === this.state.sessionId && event.historyId === this.state.historyId && this.connected) {
        void this.refresh();
      }
    });
  }

  capture(): ReviewSnapshot {
    const { sessionId, historyId, repoIds, mode, from, to, selectedFile, summaryPane } = this.state;
    return {
      sessionId,
      historyId,
      repoIds: [...repoIds],
      mode,
      from,
      to,
      selectedFile: selectedFile ? { ...selectedFile } : null,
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
    this.state.summaryPane = snapshot.summaryPane;
    if (history) {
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
      this.forgetReads();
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
    this.forgetReads();
    this.history = null;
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
        const known = this.revision;
        const ids = this.initialRepoIds;
        const initialComparison = !this.history && this.state.mode === 'summary' ? (ids ? { repoIds: [...ids] } : {}) : undefined;
        const response = await this.transport.send({ type: 'get_change_history', sessionId, historyId, ...(known && { known }), ...(initialComparison && { initialComparison }) });
        if (!this.currentHistory(version)) {
          break;
        }
        const update = readHistoryUpdate(response, historyId, this.history, known);
        if (!update.appended) {
          this.forgetReads();
        }
        if (!this.history) {
          const scope = update.history.scope.map((checkout) => checkout.id);
          const bundledIds = initialComparison ? selectedRepoIds(update.history, initialComparison.repoIds ?? scope) : null;
          const selected = selectedRepoIds(update.history, this.initialRepoIds ?? scope);
          if (!selected) {
            throw new Error('Unknown checkout.');
          }
          this.state.repoIds = selected;
          this.publishHistory(update);
          this.updateProjection();
          this.state.loading = false;
          await this.loadComparison(this.bundledComparison(update, selected, bundledIds));
        } else {
          await this.acceptRefresh(update, version);
        }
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

  private forgetReads(): void {
    this.reads = new ReviewReads(this.transport);
    this.revision = undefined;
  }

  private publishHistory(update: HistoryUpdate): void {
    this.revision = update.revision;
    this.history = update.history;
    this.state.history = update.history;
  }

  private bundledComparison(update: HistoryUpdate, ids: ReadonlyArray<string>, bundledIds: ReadonlyArray<string> | null): Comparison | undefined {
    return this.state.mode === 'summary' && bundledIds?.length === ids.length && ids.every((id, i) => bundledIds[i] === id) ? update.comparison : undefined;
  }

  private async acceptRefresh(update: HistoryUpdate, version: number): Promise<void> {
    const staged = new ReviewReads(this.transport);
    const stableThrough = update.appended ? this.revision?.through : undefined;
    while (this.currentHistory(version)) {
      const { sessionId, historyId, mode } = this.state;
      const ids = update.appended ? this.state.repoIds : update.history.scope.filter((repo) => this.state.repoIds.includes(repo.id)).map((repo) => repo.id);
      const projection = update.history === this.history && this.state.projection ? this.state.projection : projectHistory(update.history, ids);
      const { from, to } = projectedEndpoints(projection, mode, this.state.from, this.state.to);
      if (from === null || to === null) {
        return;
      }
      const comparisonVersion = this.comparisonVersion;
      const requested = comparisonRepoIds(projection, mode, from, to, ids);
      const reads = stableThrough !== undefined && from <= stableThrough && to <= stableThrough ? this.reads : staged;
      let selection: number | undefined;
      try {
        const comparison = await reads.comparison({ type: 'compare_change_history', sessionId, historyId, from, to, repoIds: requested }, ids);
        if (!this.currentHistory(version)) {
          return;
        }
        if (comparisonVersion !== this.comparisonVersion) {
          continue;
        }
        selection = this.selectionVersion;
        const file = this.state.selectedFile;
        const selected = file && containsFile(comparison, file) ? file : null;
        const patch = selected ? await reads.patch({ type: 'get_change_patch', sessionId, historyId, from, to, repoId: selected.repoId, fileKey: selected.fileKey }) : null;
        if (!this.currentHistory(version)) {
          return;
        }
        if (comparisonVersion !== this.comparisonVersion || selection !== this.selectionVersion) {
          continue;
        }
        this.comparisonVersion += 1;
        this.selectionVersion += 1;
        if (update.appended) {
          this.reads.merge(staged);
        } else {
          this.reads = staged;
        }
        this.publishHistory(update);
        Object.assign(this.state, { repoIds: ids, projection, from, to, comparison, selectedFile: selected, patch, comparing: false, patchLoading: false, error: null });
        return;
      } catch (error) {
        if (!this.currentHistory(version)) {
          return;
        }
        if (comparisonVersion !== this.comparisonVersion || (selection !== undefined && selection !== this.selectionVersion)) {
          continue;
        }
        throw error;
      }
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
    if (!history || !projection || this.disposed) {
      return;
    }
    if (mode !== 'range') {
      const stop = projection.stops.find((item) => item.point.id === pointId);
      if (!stop) {
        return;
      }
      if (mode === 'seek' && this.state.from === stop.from && this.state.to === stop.point.id && (this.state.comparing || this.state.comparison)) {
        return;
      }
      this.state.mode = 'seek';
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
      const { sessionId, historyId, from, to } = this.state;
      if (from === null || to === null) {
        throw new Error('No comparison selected.');
      }
      const patch = await this.reads.patch({ type: 'get_change_patch', sessionId, historyId, from, to, repoId, fileKey: fileKey_ });
      if (!this.currentComparison(comparison) || selection !== this.selectionVersion) {
        return;
      }
      this.state.patch = patch;
      this.state.patchLoading = false;
    } catch (error) {
      if (!this.currentComparison(comparison) || selection !== this.selectionVersion) {
        return;
      }
      this.state.patchLoading = false;
      this.state.error = errorMessage(error);
    }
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
    this.state.comparison = null;
    this.state.comparing = false;
    this.state.patch = null;
    this.state.patchLoading = false;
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

  private async loadComparison(initial?: Comparison): Promise<void> {
    this.invalidateComparison();
    const { sessionId, historyId, from, to, repoIds } = this.state;
    if (!this.connected || this.disposed || from === null || to === null) {
      return;
    }
    const version = this.comparisonVersion;
    const ids = [...repoIds];
    const requested = comparisonRepoIds(this.state.projection, this.state.mode, from, to, ids);
    this.state.comparing = true;
    this.state.error = null;
    try {
      const comparison = await this.reads.comparison({ type: 'compare_change_history', sessionId, historyId, from, to, repoIds: requested }, ids, initial);
      if (!this.currentComparison(version)) {
        return;
      }
      await this.presentComparison(comparison);
    } catch (error) {
      if (!this.currentComparison(version)) {
        return;
      }
      this.state.comparing = false;
      this.state.error = errorMessage(error);
    }
  }

  private async presentComparison(comparison: Comparison): Promise<void> {
    this.state.comparison = comparison;
    this.state.comparing = false;
    const selected = this.state.selectedFile;
    if (selected && !containsFile(comparison, selected)) {
      this.state.selectedFile = null;
    }
    if (selected && containsFile(comparison, selected)) {
      await this.selectFile(selected.repoId, selected.fileKey);
    }
  }
}
