import { defaultAdvanceDelay } from '@pimote/shared';
import type { RotationAction, RotationEvent, RotationSnapshot } from '@pimote/shared';
import { isObject } from '../wire-guards.js';
import { connection } from './connection.svelte.js';
import { closeSession, sessionRegistry, switchToSession } from './session-registry.svelte.js';

const empty: RotationSnapshot = { autoAdvance: true, rows: [], archives: [], tasks: [] };

type Advance =
  | { sourceId: null; reason: 'overview'; visit: number; parkedDraft?: never }
  | {
      sourceId: string;
      reason: Extract<RotationEvent, { type: 'rotation_advance' }>['reason'] | 'removed';
      visit: number;
      parkedDraft?: string;
    };

function isSnapshot(data: unknown): data is RotationSnapshot {
  return (
    isObject(data) &&
    'autoAdvance' in data &&
    typeof data.autoAdvance === 'boolean' &&
    'rows' in data &&
    Array.isArray(data.rows) &&
    'archives' in data &&
    Array.isArray(data.archives) &&
    'tasks' in data &&
    Array.isArray(data.tasks)
  );
}

class RotationStore {
  snapshot = $state.raw<RotationSnapshot>(empty);
  error = $state<string | null>(null);
  preservation = $state.raw<Extract<RotationEvent, { type: 'rotation_error' }>>();
  private advance = $state.raw<Advance>();
  private timer?: ReturnType<typeof setTimeout>;
  deadline = $state<number>();
  private submissions?: { visit: number; ids: Set<string | symbol> };
  readonly feedbackTab = crypto.randomUUID();
  private wakeObserver?: MutationObserver;
  private manualOverview?: { visit: number; ignored: Map<string, number> };
  private lockedOverviewVisit?: number;
  private parking?: { visit: number; draft: string };
  private reading?: Promise<void>;
  private dirty = false;
  private generation = 0;
  private archiveVersion = 0;
  private pendingLocks = new Set<string>();
  private unusedSince = new Map<string, number>();

  checkUnusedDrafts(): void {
    if (!connection.ready) {
      return;
    }
    const now = Date.now();
    const unused = new Map<string, number>();
    for (const { sessionId, phase, park, locked, task } of this.snapshot.rows) {
      const session = sessionRegistry.sessions[sessionId];
      if (
        phase !== 'draft' ||
        park ||
        locked ||
        task ||
        !session ||
        sessionRegistry.viewedSessionId === sessionId ||
        session.draftText ||
        session.chatDraftImages?.length ||
        Object.values(session.bashExecutions).some((execution) => execution.status === 'running')
      ) {
        continue;
      }
      const since = this.unusedSince.get(sessionId) ?? now;
      unused.set(sessionId, since);
      if (now - since >= 5 * 60_000) {
        // Wait for the authoritative profile update; the server can veto cleanup.
        void connection.send({ type: 'expire_draft', sessionId }).catch(() => undefined);
      }
    }
    this.unusedSince = unused;
  }

  private trackSubmission(id: string, key: string | symbol): void {
    if (sessionRegistry.viewedSessionId !== id || sessionRegistry.getSelectedSubagentPath(id)) {
      return;
    }
    const visit = sessionRegistry.viewVersion;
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
      } else if ('sessionId' in data && typeof data.sessionId === 'string') {
        this.trackSubmission(data.sessionId, data.id);
        channel.postMessage({ acknowledged: data.id });
      }
    };
    return () => channel.close();
  }

  async submitFeedback(from: string | null, sessionId: string, send: (id: string) => Promise<void>) {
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
        channel.postMessage({ sessionId, id });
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
    sessionRegistry.onViewedSessionRemoved = (sourceId) => {
      this.cancelAdvance();
      if (!connection.ready) {
        sessionRegistry.goIdle();
        return;
      }
      // Resolve the destination from a post-removal read, not the old task membership.
      this.advance = { sourceId, reason: 'removed', visit: sessionRegistry.viewVersion };
      void this.refresh();
    };
    sessionRegistry.onSessionLeave = (sessionId) => {
      this.unusedSince.delete(sessionId);
      if (this.pendingLocks.has(sessionId) || this.snapshot.rows.some((row) => row.sessionId === sessionId && row.locked)) {
        void this.act({ op: 'lock', sessionId, locked: false, leaving: true });
      }
    };
    connection.onSessionRestoreComplete(() => {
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
      this.unusedSince.clear();
      this.submissions = undefined;
      this.stopWakeObserver();
      this.reading = undefined;
      this.cancelAdvance();
      this.parking = undefined;
      // Keep the last queue visible through reconnect, but retire live archive countdowns.
      this.snapshot = { ...this.snapshot, archives: [] };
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
          if (event.sourceId !== sessionRegistry.viewedSessionId || !sessionRegistry.isActiveSession(event.sourceId)) {
            return;
          }
          // Profile-wide receipts only advance the submitting visit, including
          // submissions from a browser opened by this conversation tab.
          if (event.reason === 'dispatch' && (this.submissions?.visit !== sessionRegistry.viewVersion || !this.submissions.ids.size)) {
            return;
          }
          this.cancelAdvance();
          if (event.reason === 'dispatch' || event.reason === 'unlock') {
            this.submissions = undefined;
          }
          const advance: Advance = { ...event, visit: sessionRegistry.viewVersion };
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

  private fallbackAfterRemoval(): void {
    if (this.advance?.reason === 'removed' && this.advance.visit === sessionRegistry.viewVersion) {
      sessionRegistry.goIdle();
    }
  }

  private startCountdown(advance: Advance): void {
    const delay = this.snapshot.delaySeconds ?? defaultAdvanceDelay;
    if (!delay) {
      return;
    }
    this.advance = advance;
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
    if (this.advance.reason === 'overview') {
      this.lockedOverviewVisit = this.advance.visit;
      this.cancelAdvance();
    } else {
      void this.act({ op: 'lock', sessionId: this.advance.sourceId, locked: true });
    }
  }

  private cancelAdvance(): void {
    clearTimeout(this.timer);
    this.deadline = undefined;
    this.advance = undefined;
  }

  get countingDown(): boolean {
    return this.deadline !== undefined && this.advance?.visit === sessionRegistry.viewVersion && this.advance.sourceId === sessionRegistry.viewedSessionId;
  }

  get readyRows() {
    const source = sessionRegistry.viewedSessionId;
    return this.snapshot.rows.filter((row) => row.sessionId !== source && !row.park && row.phase !== 'working' && sessionRegistry.isActiveSession(row.sessionId));
  }

  get idle(): boolean {
    return sessionRegistry.idle;
  }

  openOverview(): void {
    this.cancelAdvance();
    this.stopWakeObserver();
    sessionRegistry.goIdle();
    this.manualOverview = { visit: sessionRegistry.viewVersion, ignored: new Map(this.readyRows.map((row) => [row.sessionId, row.since])) };
  }

  adoptIdleRoute(): void {
    sessionRegistry.adoptHomeRoute();
    void this.refresh();
  }

  select(id: string): void {
    if (!sessionRegistry.isActiveSession(id)) {
      return;
    }
    sessionRegistry.selectSubagentView(id, null);
    switchToSession(id);
  }

  close(id: string): void {
    closeSession(id);
  }

  dismissError(): void {
    this.error = null;
  }

  async act(action: RotationAction): Promise<boolean> {
    const generation = this.generation;
    if (action.op === 'lock' && action.locked) {
      this.pendingLocks.add(action.sessionId);
      if (this.advance?.sourceId === action.sessionId) {
        this.cancelAdvance();
      }
    }
    const parking =
      action.op === 'park' && action.park && action.sessionId === sessionRegistry.viewedSessionId
        ? { visit: sessionRegistry.viewVersion, draft: sessionRegistry.viewed?.draftText ?? '' }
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
        this.error = response.error || 'Could not update session rotation.';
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
        this.pendingLocks.delete(action.sessionId);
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
    const visit = sessionRegistry.viewVersion;
    const archiveVersion = this.archiveVersion;
    try {
      const response = await connection.send({ type: 'get_rotation' });
      // An advance can only use a read that began after its dispatch receipt.
      if (generation !== this.generation || advance !== this.advance) {
        return;
      }
      if (!response.success || !isSnapshot(response.data)) {
        throw new Error(response.error || 'Could not load session rotation.');
      }
      this.snapshot = archiveVersion === this.archiveVersion ? response.data : { ...response.data, archives: this.snapshot.archives };
      if (advance && advance.visit !== sessionRegistry.viewVersion) {
        this.cancelAdvance();
      }
      if (this.advance?.reason === 'dispatch') {
        const current = this.snapshot.rows.find((row) => row.sessionId === advance?.sourceId);
        if (!this.snapshot.autoAdvance || current?.locked || current?.phase === 'waiting' || current?.phase === 'done') {
          this.cancelAdvance();
        }
      }
      if (this.advance?.reason === 'overview' && (!this.snapshot.autoAdvance || !this.idle || !this.nextReady)) {
        this.cancelAdvance();
      }
      // Give an invalidated queue head one retry, not an indefinite veto.
      if (!this.deadline && visit === sessionRegistry.viewVersion && (retry || !this.dirty)) {
        this.navigate(this.advance);
        if (!this.deadline) {
          this.cancelAdvance();
        }
      }
    } catch (error) {
      if (generation === this.generation && advance === this.advance) {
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
      } else if (sessionRegistry.canAutoAdvance()) {
        this.stopWakeObserver();
        void this.refresh();
      }
    });
    this.wakeObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'data-state'] });
  }

  private get nextReady() {
    const manual = this.manualOverview?.visit === sessionRegistry.viewVersion ? this.manualOverview : undefined;
    return this.readyRows.find((row) => manual?.ignored.get(row.sessionId) !== row.since);
  }

  private navigate(advance?: Advance): void {
    this.stopWakeObserver();
    if (!this.snapshot.autoAdvance || (!advance && !this.idle)) {
      this.fallbackAfterRemoval();
      return;
    }
    const source = sessionRegistry.viewedSessionId;
    if (advance && (source !== advance.sourceId || sessionRegistry.viewVersion !== advance.visit)) {
      return;
    }
    if (this.lockedOverviewVisit === sessionRegistry.viewVersion) {
      return;
    }
    const next = this.nextReady;
    if (advance?.reason !== 'removed' && !sessionRegistry.canAutoAdvance(advance?.parkedDraft)) {
      if (next && this.idle) {
        this.retryAfterDialog();
      }
      return;
    }
    if (next) {
      if (!advance) {
        this.startCountdown({ sourceId: null, reason: 'overview', visit: sessionRegistry.viewVersion });
        if (this.deadline) {
          return;
        }
      }
      sessionRegistry.selectSubagentView(next.sessionId, null);
      sessionRegistry.switchTo(next.sessionId, { replace: true, automatic: true });
      sessionRegistry.selectSession(next.sessionId, { automatic: true });
    } else if (source) {
      sessionRegistry.goIdle();
    }
  }
}

export const rotation = new RotationStore();
