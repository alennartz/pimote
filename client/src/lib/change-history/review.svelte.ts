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
  conversationId: string;
  historyId: string;
  initialRepoIds?: ReadonlyArray<string>;
}

type ReviewFile = { repoId: string; fileKey: string };
type Comparison = CompareChangeHistoryResponseData['comparison'];
type SelectionRequest = { kind: 'range'; initial?: Comparison } | { kind: 'file'; comparison: Comparison; file: ReviewFile } | { kind: 'refresh'; publish: () => void };

export interface ReviewState {
  conversationId: string;
  historyId: string;
  history: ChangeHistoryData | null;
  revision: ChangeHistoryRevision | undefined;
  repoIds: ReadonlyArray<string>;
  mode: 'summary' | 'seek' | 'range';
  from: number | null;
  to: number | null;
  projection: HistoryProjection | null;
  comparison: Comparison | null;
  selectedFile: ReviewFile | null;
  patch: ChangeHistoryPatch | null;
  loading: boolean;
  comparing: boolean;
  patchLoading: boolean;
  error: string | null;
}

export interface ReviewSnapshot {
  conversationId: string;
  historyId: string;
  repoIds: ReadonlyArray<string>;
  mode: ReviewState['mode'];
  from: number | null;
  to: number | null;
  selectedFile: ReviewFile | null;
}

function initialState(target: ReviewTarget): ReviewState {
  return {
    conversationId: target.conversationId,
    historyId: target.historyId,
    history: null,
    revision: undefined,
    repoIds: [],
    mode: 'summary',
    from: null,
    to: null,
    projection: null,
    comparison: null,
    selectedFile: null,
    patch: null,
    loading: false,
    comparing: false,
    patchLoading: false,
    error: null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to load conversation changes.';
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
  state: ReviewState = $state(initialState({ conversationId: '', historyId: '' }));
  private connected = false;
  private disposed = false;
  private revision?: ChangeHistoryRevision;
  private history: ChangeHistoryData | null = null;
  private reads: ReviewReads;
  private initialRepoIds: ReadonlyArray<string> | undefined;
  private historyVersion = 0;
  private historyRead: { version: number; pending: boolean; promise: Promise<void> } | null = null;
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
      if (event.type === 'change_history_changed' && event.conversationId === this.state.conversationId && event.historyId === this.state.historyId && this.connected) {
        void this.refresh();
      }
    });
  }

  capture(): ReviewSnapshot {
    const { conversationId, historyId, repoIds, mode, from, to, selectedFile } = this.state;
    return {
      conversationId,
      historyId,
      repoIds: [...repoIds],
      mode,
      from,
      to,
      selectedFile: selectedFile ? { ...selectedFile } : null,
    };
  }

  restore(snapshot: ReviewSnapshot): void {
    if (this.disposed || snapshot.conversationId !== this.state.conversationId || snapshot.historyId !== this.state.historyId) {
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
    if (history) {
      this.updateProjection();
      void this.loadComparison();
    }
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
    const { conversationId, historyId } = this.state;
    do {
      request.pending = false;
      this.state.loading = !this.state.history;
      this.state.error = null;
      try {
        const known = this.revision;
        const ids = this.initialRepoIds;
        const initialComparison = !this.history && this.state.mode === 'summary' ? (ids ? { repoIds: [...ids] } : {}) : undefined;
        const response = await this.transport.send({
          type: 'get_change_history',
          conversationId,
          historyId,
          ...(known && { known }),
          ...(initialComparison && { initialComparison }),
        });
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
    this.state.revision = update.revision;
  }

  private bundledComparison(update: HistoryUpdate, ids: ReadonlyArray<string>, bundledIds: ReadonlyArray<string> | null): Comparison | undefined {
    return this.state.mode === 'summary' && bundledIds?.length === ids.length && ids.every((id, i) => bundledIds[i] === id) ? update.comparison : undefined;
  }

  private async acceptRefresh(update: HistoryUpdate, version: number): Promise<void> {
    const staged = new ReviewReads(this.transport);
    const stableThrough = update.appended ? this.revision?.through : undefined;
    while (this.currentHistory(version)) {
      const { mode } = this.state;
      const ids = update.appended ? this.state.repoIds : update.history.scope.filter((repo) => this.state.repoIds.includes(repo.id)).map((repo) => repo.id);
      const projection = update.history === this.history && this.state.projection ? this.state.projection : projectHistory(update.history, ids);
      const { from, to } = projectedEndpoints(projection, mode, this.state.from, this.state.to);
      if (from === null || to === null) {
        return;
      }
      const reads = stableThrough !== undefined && from <= stableThrough && to <= stableThrough ? this.reads : staged;
      const applied = await this.resolveSelection({ from, to, projection, repoIds: ids }, reads, {
        kind: 'refresh',
        publish: () => {
          if (update.appended) {
            this.reads.merge(staged);
          } else {
            this.reads = staged;
          }
          this.publishHistory(update);
        },
      });
      if (applied) {
        return;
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
    if (this.state.mode === 'range' && this.state.from !== null) {
      await this.compareRange(this.state.from, pointId);
    } else {
      await this.seekChange(pointId);
    }
  }

  async seekChange(pointId: number): Promise<void> {
    const stop = this.state.projection?.stops.find((item) => item.point.id === pointId);
    if (stop) {
      await this.selectRange('seek', stop.from, pointId);
    }
  }

  async compareRange(from: number, to: number): Promise<void> {
    const points = this.state.history?.points;
    if (points?.some((point) => point.id === from) && points.some((point) => point.id === to)) {
      await this.selectRange('range', from, to);
    }
  }

  private async selectRange(mode: ReviewState['mode'], from: number, to: number): Promise<void> {
    const state = this.state;
    if (this.disposed || (state.mode === mode && state.from === from && state.to === to && (state.comparing || state.comparison))) {
      return;
    }
    Object.assign(state, { mode, from, to });
    await this.loadComparison();
  }

  async previewComparison(mode: ReviewState['mode'], from: number, to: number): Promise<Comparison | null> {
    if (!this.connected || this.disposed) {
      return null;
    }
    const { conversationId, historyId, projection, repoIds } = this.state;
    return this.reads.comparison({ type: 'compare_change_history', conversationId, historyId, from, to, repoIds: comparisonRepoIds(projection, mode, from, to, repoIds) }, repoIds);
  }

  async pinRange(): Promise<void> {
    if (this.state.mode !== 'seek' || this.state.to === null || this.disposed) {
      return;
    }
    await this.compareRange(this.state.to, this.state.to);
  }

  async startAtBaseline(): Promise<void> {
    if (this.state.mode !== 'range' || this.state.to === null || !this.state.projection?.baseline || this.disposed) {
      return;
    }
    await this.compareRange(this.state.projection.baseline.id, this.state.to);
  }

  async endAtLatest(): Promise<void> {
    if (this.state.mode !== 'range' || this.state.from === null || !this.state.projection?.latest || this.disposed) {
      return;
    }
    await this.compareRange(this.state.from, this.state.projection.latest.id);
  }

  async selectFile(repoId: string, fileKey: string): Promise<void> {
    const file = { repoId, fileKey };
    const { comparison, from, to, projection, repoIds } = this.state;
    if (this.disposed || !comparison || from === null || to === null || !containsFile(comparison, file)) {
      return;
    }
    await this.resolveSelection({ from, to, projection, repoIds }, this.reads, { kind: 'file', comparison, file });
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

  private invalidateComparison(): void {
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
    const { from, to, projection, repoIds } = this.state;
    if (!this.connected || this.disposed || from === null || to === null) {
      return;
    }
    await this.resolveSelection({ from, to, projection, repoIds }, this.reads, { kind: 'range', initial });
  }

  // A refresh publishes the entire view together. Interactive reads show the file list before the patch arrives.
  private async resolveSelection(
    range: Pick<ReviewState, 'projection' | 'repoIds'> & { from: number; to: number },
    reads: ReviewReads,
    request: SelectionRequest,
  ): Promise<boolean> {
    const refresh = request.kind === 'refresh';
    const version = refresh ? this.selectionVersion : ++this.selectionVersion;
    const { conversationId, historyId, mode } = this.state;
    const { from, to, projection, repoIds } = range;
    const target = { conversationId, historyId, from, to };
    if (!refresh) {
      this.state.comparing = request.kind === 'range';
      this.state.error = null;
    }
    try {
      const comparison =
        request.kind === 'file'
          ? request.comparison
          : await reads.comparison(
              { type: 'compare_change_history', ...target, repoIds: comparisonRepoIds(projection, mode, from, to, repoIds) },
              repoIds,
              request.kind === 'range' ? request.initial : undefined,
            );
      if (version !== this.selectionVersion) {
        return false;
      }
      const file = request.kind === 'file' ? request.file : this.state.selectedFile;
      const selectedFile = file && containsFile(comparison, file) ? file : null;
      const selection = { comparison, selectedFile, comparing: false };
      if (!refresh) {
        Object.assign(this.state, selection, { patch: null, patchLoading: !!selectedFile });
      }
      const patch = selectedFile ? await reads.patch({ type: 'get_change_patch', ...target, ...selectedFile }) : null;
      if (version !== this.selectionVersion) {
        return false;
      }
      if (refresh) {
        this.selectionVersion += 1;
        request.publish();
        Object.assign(this.state, range, selection, { error: null });
      }
      Object.assign(this.state, { patch, patchLoading: false });
    } catch (error) {
      if (version !== this.selectionVersion) {
        return false;
      }
      if (refresh) {
        throw error;
      }
      Object.assign(this.state, { comparing: false, patchLoading: false, error: errorMessage(error) });
    }
    return true;
  }
}
