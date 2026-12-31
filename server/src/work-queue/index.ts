import { compareWork, needsAttention } from '../../../shared/dist/index.js';
import type { WorkItem, WorkItemState } from '../../../shared/dist/index.js';

/** The source persists its lifecycle. The queue never infers completion from a missing item or a successful command. */
export interface WorkSource<T> {
  readonly key: string;
  items(user: string): Iterable<WorkItem<T>>;
}

export interface QueueSchedule {
  /** Infinity means parked until the source releases a dependency or the user unparks. */
  parkedUntil?: number;
  locked?: boolean;
  dispatched?: boolean;
}

export interface QueueEntry<T> extends WorkItem<T> {
  source: string;
  parked: boolean;
  locked: boolean;
}

export function compareEntries<T>(a: QueueEntry<T>, b: QueueEntry<T>): number {
  return compareWork(a.state, b.state) || a.since - b.since || a.source.localeCompare(b.source) || a.id.localeCompare(b.id);
}

/** Explicit Next wraps in queue order; automatic advancement returns to the highest priority alternative. */
export function nextReady<T extends { parked: boolean }>(
  items: ReadonlyArray<T>,
  state: (item: T) => WorkItemState,
  current?: T,
  mode: 'priority' | 'cycle' = 'priority',
): T | undefined {
  const ready = items.filter((item) => !item.parked && needsAttention(state(item)));
  if (current && mode === 'cycle') {
    const next = ready[ready.indexOf(current) + 1];
    if (next) {
      return next;
    }
  }
  return ready.find((item) => item !== current);
}

/** Schedule changes are written through the host so they share its existing transaction and restart semantics. */
export interface QueuePreferences {
  schedule(user: string, source: string): ReadonlyMap<string, QueueSchedule>;
  lock(user: string, source: string, id: string, locked: boolean, dispatched: boolean): Promise<void>;
  changed(user: string): void;
}

export class WorkQueue<T> {
  private readonly wakes = new Map<string, { at: number; timer: NodeJS.Timeout }>();

  constructor(
    private readonly sources: ReadonlyArray<WorkSource<T>>,
    private readonly preferences: QueuePreferences,
  ) {
    if (new Set(sources.map((source) => source.key)).size !== sources.length) {
      throw new Error('Duplicate work queue source');
    }
  }

  items(user: string): Array<QueueEntry<T>> {
    return this.snapshot(user).items;
  }

  snapshot(user: string) {
    const now = Date.now();
    const entries: Array<QueueEntry<T>> = [];
    const completed: Array<QueueEntry<T>> = [];
    let wake = Infinity;
    for (const source of this.sources) {
      const prefs = this.preferences.schedule(user, source.key);
      for (const item of source.items(user)) {
        const pref = prefs.get(item.id);
        const until = pref?.parkedUntil ?? 0;
        const entry = { ...item, source: source.key, parked: until > now, locked: !!pref?.locked };
        if (item.state === 'completed') {
          completed.push(entry);
        } else {
          if (until > now) {
            wake = Math.min(wake, until);
          }
          entries.push(entry);
        }
      }
    }
    this.wakeAt(user, wake);
    return { items: entries.sort(compareEntries), completed };
  }

  private wakeAt(user: string, at: number) {
    const current = this.wakes.get(user);
    if (current?.at === at) {
      return;
    }
    clearTimeout(current?.timer);
    this.wakes.delete(user);
    if (!Number.isFinite(at)) {
      return;
    }
    const timer = setTimeout(
      () => {
        this.wakes.delete(user);
        this.preferences.changed(user);
      },
      Math.min(2_147_483_647, Math.max(0, at - Date.now())),
    ).unref();
    this.wakes.set(user, { at, timer });
  }

  /** Return whether the caller should advance now. Multiple dispatches under one lock earn only one advance. */
  async dispatch(user: string, source: string, id: string): Promise<boolean> {
    const pref = this.preferences.schedule(user, source).get(id);
    if (!pref?.locked) {
      return true;
    }
    if (!pref.dispatched) {
      await this.preferences.lock(user, source, id, true, true);
    }
    return false;
  }

  async lock(user: string, source: string, id: string, locked: boolean, leaving = false): Promise<boolean> {
    const pref = this.preferences.schedule(user, source).get(id);
    if (!!pref?.locked === locked) {
      return false;
    }
    await this.preferences.lock(user, source, id, locked, false);
    this.preferences.changed(user);
    return !locked && !leaving && !!pref?.dispatched;
  }

  dispose() {
    for (const { timer } of this.wakes.values()) {
      clearTimeout(timer);
    }
    this.wakes.clear();
  }
}
