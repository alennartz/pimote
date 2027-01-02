import { defaultAdvanceDelay, needsAttention } from '@pimote/shared';
import type { RotationAction, RotationEvent, RotationSnapshot } from '@pimote/shared';
import { queueKey, queueRows, queueState } from '../work-queue.js';
import type { QueueRow } from '../work-queue.js';
import { isObject } from '../wire-guards.js';
import { connection } from './connection.svelte.js';
import { closeConversation, conversationRegistry, switchToConversation } from './conversation-registry.svelte.js';
import type { PerConversationState } from './conversation-registry.svelte.js';

const expiryDelay = 5 * 60_000;

function hasDraft(conversation: PerConversationState): boolean {
  return !!(conversation.draftText || conversation.chatDraftImages?.length || conversation.draftFiles.items.length);
}

function inUse(conversation: PerConversationState): boolean {
  return conversationRegistry.viewedConversationId === conversation.conversationId || hasDraft(conversation);
}

function availableWork(row: QueueRow): boolean {
  if (row.park) {
    return false;
  }
  if (!('conversationId' in row)) {
    return true;
  }
  return !row.archived && !conversationRegistry.conversations[row.conversationId]?.archived && conversationRegistry.isActiveConversation(row.conversationId);
}

const empty: RotationSnapshot = { autoAdvance: true, rows: [], archives: [], tasks: [] };

type Advance = {
  sourceId: string;
  reason: Extract<RotationEvent, { type: 'rotation_advance' }>['reason'] | 'removed';
  visit: number;
  parkedDraft?: string;
};

type ArchiveAction = Extract<RotationAction, { op: 'archive' }>;
type ArchiveAttempt = { pending: number; accepted: boolean; outcome: PromiseWithResolvers<boolean> };

function isSnapshot(data: unknown): data is RotationSnapshot {
  return (
    isObject(data) &&
    'autoAdvance' in data &&
    typeof data.autoAdvance === 'boolean' &&
    'rows' in data &&
    Array.isArray(data.rows) &&
    (!('workItems' in data) || Array.isArray(data.workItems)) &&
    'archives' in data &&
    Array.isArray(data.archives) &&
    'tasks' in data &&
    Array.isArray(data.tasks)
  );
}

class RotationStore {
  snapshot = $state.raw<RotationSnapshot>(empty);
  private actionError = $state.raw<{ message: string; archiveKey?: string } | null>(null);
  private archiveAttempts = new Map<string, ArchiveAttempt>();

  get error(): string | null {
    return this.actionError?.message ?? null;
  }

  set error(message: string | null) {
    this.actionError = message === null ? null : { message };
  }

  preservation = $state.raw<Extract<RotationEvent, { type: 'rotation_error' }>>();
  launching = $state(false);
  workPanel = $state.raw<{ id?: string; automatic?: boolean } | null>(null);
  private advance = $state.raw<Advance>();
  private timer?: ReturnType<typeof setTimeout>;
  deadline = $state<number>();
  private submissions?: { visit: number; ids: Set<string | symbol> };
  readonly feedbackTab = crypto.randomUUID();
  private wakeObserver?: MutationObserver;
  private manualOverview?: { visit: number; ignored: Map<string, number> };
  private parking?: { visit: number; draft: string };
  private reading?: Promise<void>;
  private dirty = false;
  private generation = 0;
  private archiveVersion = 0;
  private pendingLocks = new Set<string>();
  private unusedSince = new Map<string, number>();
  private archiveViews = new Map<string, 'draft' | 'viewed' | 'away'>();

  /** A tab going away discards its private attachments; a connection loss alone doesn't. */
  releaseArchiveDrafts(): void {
    if (!connection.ready) {
      return;
    }
    for (const [conversationId, state] of this.archiveViews) {
      if (state === 'draft') {
        void connection.send({ type: 'archive_view_state', conversationId, protected: false }).catch(() => undefined);
      }
    }
    this.archiveViews.clear();
  }

  syncArchiveViews(): void {
    if (!connection.ready) {
      return;
    }
    for (const id of this.archiveViews.keys()) {
      if (!conversationRegistry.conversations[id]?.archived) {
        this.archiveViews.delete(id);
      }
    }
    for (const conversation of conversationRegistry.activeConversations) {
      if (!conversation.archived) {
        continue;
      }
      const { conversationId } = conversation;
      const state = hasDraft(conversation) ? 'draft' : conversationRegistry.viewedConversationId === conversationId ? 'viewed' : 'away';
      if (this.archiveViews.get(conversationId) === state) {
        continue;
      }
      this.archiveViews.set(conversationId, state);
      const retry = () => {
        if (this.archiveViews.get(conversationId) === state) {
          this.archiveViews.delete(conversationId);
        }
      };
      void connection.send({ type: 'archive_view_state', conversationId, protected: state !== 'away', ...(state === 'draft' && { draft: true as const }) }).then((response) => {
        if (!response.success) {
          retry();
        }
      }, retry);
    }
  }

  checkUnusedDrafts(): void {
    this.syncArchiveViews();
    if (!connection.ready) {
      return;
    }
    const now = Date.now();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- scratch index for this rotation pass
    const unused = new Map<string, number>();
    for (const { conversationId, phase, park, locked, task, durable, archived } of this.snapshot.rows) {
      const conversation = conversationRegistry.conversations[conversationId];
      if (
        phase !== 'new' ||
        archived ||
        durable ||
        park ||
        locked ||
        task ||
        !conversation ||
        conversation.archived ||
        inUse(conversation) ||
        Object.values(conversation.bashExecutions).some((execution) => execution.status === 'running')
      ) {
        continue;
      }
      const since = this.unusedSince.get(conversationId) ?? now;
      unused.set(conversationId, since);
      if (now - since >= expiryDelay) {
        // Wait for the authoritative profile update; the server can veto cleanup.
        void connection.send({ type: 'expire_draft', conversationId }).catch(() => undefined);
      }
    }
    this.unusedSince = unused;
  }

  private trackSubmission(id: string, key: string | symbol): void {
    if (conversationRegistry.viewedConversationId !== id || conversationRegistry.getSelectedSubagentPath(id)) {
      return;
    }
    const visit = conversationRegistry.viewVersion;
    if (this.submissions?.visit !== visit) {
      this.submissions = { visit, ids: new Set() };
    }
    this.submissions.ids.add(key);
  }

  listenForFeedback() {
    if (typeof BroadcastChannel === 'undefined') {
      return;
    }
    const channel = new BroadcastChannel('pimote-feedback-' + this.feedbackTab);
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!isObject(data) || !('id' in data) || typeof data.id !== 'string') {
        return;
      }
      if ('failed' in data && data.failed) {
        this.submissions?.ids.delete(data.id);
      } else if ('conversationId' in data && typeof data.conversationId === 'string') {
        this.trackSubmission(data.conversationId, data.id);
        channel.postMessage({ acknowledged: data.id });
      }
    };
    return () => channel.close();
  }

  async submitFeedback(from: string | null, conversationId: string, send: (id: string) => Promise<void>) {
    const id = crypto.randomUUID();
    if (!from || typeof BroadcastChannel === 'undefined') {
      return send(id);
    }
    const channel = new BroadcastChannel('pimote-feedback-' + from);
    try {
      // Register before dispatch can arrive, but never require the opener to still be alive.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200);
        channel.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (isObject(data) && 'acknowledged' in data && data.acknowledged === id) {
            clearTimeout(timer);
            resolve();
          }
        };
        channel.postMessage({ conversationId, id });
      });
      await send(id);
    } catch (error) {
      channel.postMessage({ id, failed: true });
      throw error;
    } finally {
      channel.close();
    }
  }

  constructor() {
    conversationRegistry.onViewedConversationRemoved = (sourceId) => {
      this.cancelAdvance();
      if (!connection.ready) {
        this.showQueueOrHome();
        return;
      }
      // Resolve the destination from a post-removal read, not the old task membership.
      this.advance = { sourceId, reason: 'removed', visit: conversationRegistry.viewVersion };
      void this.refresh();
    };
    conversationRegistry.onConversationLeave = (conversationId) => {
      this.unusedSince.delete(conversationId);
      if (this.pendingLocks.has(conversationId) || this.snapshot.rows.some((row) => row.conversationId === conversationId && row.locked)) {
        void this.act({ op: 'lock', conversationId, locked: false, leaving: true });
      }
    };
    connection.onConversationRestoreComplete(() => {
      void this.refresh();
    });
    connection.onSubmission = (id, outcome) => {
      const key = Symbol();
      this.trackSubmission(id, key);
      void outcome.then(
        (response) => {
          if (!response.success || (isObject(response.data) && 'outcome' in response.data && response.data.outcome === 'handled')) {
            this.submissions?.ids.delete(key);
          }
        },
        () => this.submissions?.ids.delete(key),
      );
    };
    connection.onDisconnect(() => {
      this.fallbackAfterRemoval();
      this.generation++;
      this.pendingLocks.clear();
      for (const attempt of this.archiveAttempts.values()) {
        attempt.outcome.resolve(false);
      }
      this.archiveAttempts.clear();
      this.unusedSince.clear();
      this.archiveViews.clear();
      this.submissions = undefined;
      this.stopWakeObserver();
      this.reading = undefined;
      this.cancelAdvance();
      this.parking = undefined;
      // Keep the last queue visible through reconnect, but retire live archive countdowns.
      this.snapshot = { ...this.snapshot, archives: [], guestRuns: undefined };
      this.error = null;
      this.preservation = undefined;
    });
    connection.onEvent((event) => {
      switch (event.type) {
        case 'rotation_archives':
          this.archiveVersion++;
          this.snapshot = { ...this.snapshot, archives: event.archives };
          break;
        case 'rotation_error':
          if (event.retry) {
            this.preservation = event;
          } else {
            this.error = event.message;
          }
          break;
        case 'rotation_advance': {
          if (event.sourceId !== conversationRegistry.viewedConversationId || !conversationRegistry.isActiveConversation(event.sourceId)) {
            return;
          }
          // Profile-wide receipts only advance the submitting visit, including
          // submissions from a browser opened by this conversation tab.
          if (event.reason === 'dispatch' && (this.submissions?.visit !== conversationRegistry.viewVersion || !this.submissions.ids.size)) {
            return;
          }
          this.cancelAdvance();
          if (event.reason === 'dispatch' || event.reason === 'unlock') {
            this.submissions = undefined;
          }
          const advance: Advance = { ...event, visit: conversationRegistry.viewVersion };
          if (event.reason === 'park' && this.parking?.visit === advance.visit) {
            advance.parkedDraft = this.parking.draft;
          }
          this.advance = advance;
          if (event.reason === 'dispatch') {
            this.startCountdown(advance);
          }
          void this.refresh();
          break;
        }
        case 'rotation_changed':
          void this.refresh();
          break;
        default:
          return;
      }
    });
  }

  private showQueueOrHome(): void {
    if (this.snapshot.rows.some(availableWork) || this.snapshot.workItems?.some(availableWork)) {
      conversationRegistry.goIdle();
    } else if (this.launching) {
      this.launching = false;
    } else {
      conversationRegistry.goHome({ replace: true });
    }
  }

  private fallbackAfterRemoval(): void {
    if (this.advance?.reason === 'removed' && this.advance.visit === conversationRegistry.viewVersion) {
      this.showQueueOrHome();
    }
  }

  private startCountdown(advance: Advance): void {
    const delay = this.snapshot.delaySeconds ?? defaultAdvanceDelay;
    if (!delay) {
      return;
    }
    this.deadline = Date.now() + delay * 1000;
    this.timer = setTimeout(() => {
      this.deadline = undefined;
      // Require a new queue read even if an older request is still in flight.
      this.advance = { ...advance };
      void this.refresh();
    }, delay * 1000);
  }

  lockHere(): void {
    if (!this.countingDown || !this.advance) {
      return;
    }
    void this.act({ op: 'lock', conversationId: this.advance.sourceId, locked: true });
  }

  private cancelAdvance(): void {
    clearTimeout(this.timer);
    this.deadline = undefined;
    this.advance = undefined;
  }

  get countingDown(): boolean {
    return this.deadline !== undefined && this.advance?.visit === conversationRegistry.viewVersion && this.advance.sourceId === conversationRegistry.viewedConversationId;
  }

  get readyRows() {
    const source = conversationRegistry.viewedConversationId;
    return queueRows(this.snapshot).filter((row) => (!('conversationId' in row) || row.conversationId !== source) && needsAttention(queueState(row)) && availableWork(row));
  }

  get idle(): boolean {
    return conversationRegistry.idle;
  }

  openOverview(): void {
    this.cancelAdvance();
    this.stopWakeObserver();
    conversationRegistry.goIdle();
    this.manualOverview = { visit: conversationRegistry.viewVersion, ignored: new Map(this.readyRows.map((row) => [queueKey(row), row.since])) };
  }

  adoptIdleRoute(): void {
    conversationRegistry.adoptHomeRoute();
    void this.refresh();
  }

  openWork(id?: string): void {
    this.cancelAdvance();
    this.stopWakeObserver();
    this.workPanel = { id };
  }

  completeWorkVisit(id: string, locked?: boolean): boolean {
    if (this.workPanel?.id !== id || !this.workPanel.automatic || !this.idle || !this.snapshot.autoAdvance || locked) {
      return false;
    }
    this.workPanel = null;
    this.manualOverview = undefined;
    void this.refresh();
    return true;
  }

  select(id: string): void {
    if (!conversationRegistry.isActiveConversation(id)) {
      return;
    }
    conversationRegistry.selectSubagentView(id, null);
    switchToConversation(id);
  }

  close(id: string): void {
    closeConversation(id);
  }

  dismissError(): void {
    this.error = null;
  }

  private async archive(action: ArchiveAction): Promise<boolean> {
    const { conversationId, scope } = action;
    const taskId = scope === 'task' ? this.snapshot.rows.find((row) => row.conversationId === conversationId)?.task?.id : undefined;
    const key = `${scope}:${taskId ?? conversationId}`;
    if (this.actionError?.archiveKey === key) {
      this.dismissError();
    }
    const attempt = this.archiveAttempts.get(key) ?? { pending: 0, accepted: false, outcome: Promise.withResolvers<boolean>() };
    this.archiveAttempts.set(key, attempt);
    attempt.pending++;

    let message: string | undefined;
    try {
      const response = await connection.send({ type: 'rotation_action', action });
      if (!response.success) {
        message = response.error || 'Could not archive.';
      }
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    if (this.archiveAttempts.get(key) !== attempt) {
      return false;
    }

    if (message === undefined) {
      attempt.accepted = true;
      attempt.outcome.resolve(true);
    }
    if (--attempt.pending === 0) {
      this.archiveAttempts.delete(key);
      if (!attempt.accepted && message !== undefined) {
        this.actionError = { message, archiveKey: key };
        attempt.outcome.resolve(false);
      }
    }
    if (message !== undefined) {
      void this.refresh();
    } else {
      await (this.reading ?? this.refresh());
    }
    return attempt.outcome.promise;
  }

  async act(action: RotationAction): Promise<boolean> {
    if (action.op === 'archive') {
      return this.archive(action);
    }
    const generation = this.generation;
    if (action.op === 'lock' && action.locked) {
      this.pendingLocks.add(action.conversationId);
      if (this.advance?.sourceId === action.conversationId) {
        this.cancelAdvance();
      }
    }
    const parking =
      action.op === 'park' && action.park && action.conversationId === conversationRegistry.viewedConversationId
        ? { visit: conversationRegistry.viewVersion, draft: conversationRegistry.viewed?.draftText ?? '' }
        : undefined;
    if (parking) {
      this.parking = parking;
    }
    try {
      const response = await connection.send({ type: 'rotation_action', action });
      if (generation !== this.generation) {
        return false;
      }
      if (!response.success) {
        this.error = response.error || 'Could not update the work queue.';
        void this.refresh();
        return false;
      }
      await (this.reading ?? this.refresh());
      return true;
    } catch (error) {
      if (generation === this.generation) {
        this.error = error instanceof Error ? error.message : String(error);
      }
      return false;
    } finally {
      if (action.op === 'lock' && action.locked && generation === this.generation) {
        this.pendingLocks.delete(action.conversationId);
      }
      if (parking && this.parking === parking) {
        this.parking = undefined;
      }
    }
  }

  /** Coalesce invalidations into one trailing read without blocking callers on a quiet queue. */
  refresh(): Promise<void> {
    if (!connection.ready) {
      return Promise.resolve();
    }
    if (this.reading) {
      this.dirty = true;
      return this.reading;
    }
    this.reading = this.readSnapshot(this.generation, false);
    return this.reading;
  }

  private async readSnapshot(generation: number, retry: boolean): Promise<void> {
    this.dirty = false;
    const advance = this.advance;
    const visit = conversationRegistry.viewVersion;
    const archiveVersion = this.archiveVersion;
    try {
      const response = await connection.send({ type: 'get_rotation' });
      // An advance can only use a read that began after its dispatch receipt.
      if (generation !== this.generation || advance !== this.advance) {
        return;
      }
      if (!response.success || !isSnapshot(response.data)) {
        throw new Error(response.error || 'Could not load the work queue.');
      }
      this.snapshot = archiveVersion === this.archiveVersion ? response.data : { ...response.data, archives: this.snapshot.archives };
      if (advance && advance.visit !== conversationRegistry.viewVersion) {
        this.cancelAdvance();
      }
      if (this.advance?.reason === 'dispatch') {
        const current = this.snapshot.rows.find((row) => row.conversationId === advance?.sourceId);
        if (!this.snapshot.autoAdvance || current?.locked || current?.phase === 'blocked' || current?.phase === 'done') {
          this.cancelAdvance();
        }
      }
      // Give an invalidated queue head one retry, not an indefinite veto.
      if (!this.deadline && visit === conversationRegistry.viewVersion && (retry || !this.dirty)) {
        this.navigate(this.advance);
        this.cancelAdvance();
      }
    } catch (error) {
      if (generation === this.generation && advance === this.advance) {
        this.launching = false;
        this.fallbackAfterRemoval();
        this.cancelAdvance();
        this.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (generation === this.generation) {
        this.reading = this.dirty && connection.ready ? this.readSnapshot(generation, true) : undefined;
      }
    }
  }

  private stopWakeObserver(): void {
    this.wakeObserver?.disconnect();
    this.wakeObserver = undefined;
  }

  private retryAfterDialog(): void {
    if (typeof MutationObserver === 'undefined') {
      return;
    }
    this.wakeObserver = new MutationObserver(() => {
      if (!this.idle) {
        this.stopWakeObserver();
      } else if (conversationRegistry.canAutoAdvance()) {
        this.stopWakeObserver();
        void this.refresh();
      }
    });
    this.wakeObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'data-state'] });
  }

  private get nextReady() {
    const manual = this.manualOverview?.visit === conversationRegistry.viewVersion ? this.manualOverview : undefined;
    return this.readyRows.find((row) => manual?.ignored.get(queueKey(row)) !== row.since);
  }

  private navigate(advance?: Advance): void {
    this.stopWakeObserver();
    if (this.workPanel) {
      return;
    }
    if (this.launching) {
      if (conversationRegistry.isViewNavigationPending()) {
        return;
      }
    } else if (!this.snapshot.autoAdvance || (!advance && !this.idle)) {
      this.fallbackAfterRemoval();
      return;
    }
    const source = conversationRegistry.viewedConversationId;
    if (advance && (source !== advance.sourceId || conversationRegistry.viewVersion !== advance.visit)) {
      return;
    }
    const next = this.nextReady;
    if (!this.launching && advance?.reason !== 'removed' && !conversationRegistry.canAutoAdvance(advance?.parkedDraft)) {
      if (next && this.idle) {
        this.retryAfterDialog();
      }
      return;
    }
    if (next && !('conversationId' in next)) {
      this.openOverview();
      this.workPanel = { id: next.id, automatic: true };
    } else if (next) {
      conversationRegistry.selectSubagentView(next.conversationId, null);
      conversationRegistry.switchTo(next.conversationId, { replace: true, automatic: true });
      conversationRegistry.selectConversation(next.conversationId, { automatic: true });
    } else if (source || this.launching) {
      this.showQueueOrHome();
    }
  }
}

export const rotation = new RotationStore();
