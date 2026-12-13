/**
 * Tracks which client submitted each message in a session's pi queues.
 *
 * For queue entries without submission IDs, the ledger matches text in Pi's
 * queue order. Chat entries resolve by ID when the queue drains.
 */

export const QUEUE_KINDS = ['steering', 'followUp'] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

/** Queued message texts, in pi's queue order, per queue kind. */
export interface QueueTexts {
  steering: Array<string>;
  followUp: Array<string>;
}

export interface OwnedEntry {
  /** Submitting client, or undefined for input the server queues itself (voice, extensions). */
  clientId: string | undefined;
  username?: string;
  text: string;
}

export type QueueOwners = Record<QueueKind, Array<OwnedEntry>>;

/** One client submission that pi may still queue. Returned by {@link QueueOwnership.intend}. */
export interface Intent extends OwnedEntry {
  kind: QueueKind;
}

function takeFirst<T>(items: Array<T>, matches: (item: T) => boolean): T | undefined {
  const index = items.findIndex(matches);
  return index === -1 ? undefined : items.splice(index, 1)[0];
}

export class QueueOwnership {
  private owners: QueueOwners = { steering: [], followUp: [] };
  /** Submissions the server made that pi has not yet reported as queued. */
  private intents: Array<Intent> = [];
  private discarding = false;
  private undeliveredDrafts = new Map<string, QueueTexts>();

  /** Record a client submission before pi queues it. Cancel the returned
   *  intent when pi reports any outcome other than `queued`. */
  intend(kind: QueueKind, clientId: string | undefined, text: string, username?: string): Intent {
    const intent: Intent = { kind, clientId, text, username };
    this.intents.push(intent);
    return intent;
  }

  /** Drop one submission that pi did not queue (started, handled, or rejected). */
  cancel(intent: Intent): void {
    this.intents = this.intents.filter((candidate) => candidate !== intent);
  }

  /** Pi emits the same synchronous queue update on explicit removal as it does on delivery. */
  discard<T>(remove: () => T): T {
    this.discarding = true;
    try {
      return remove();
    } finally {
      this.discarding = false;
    }
  }

  /** Reconcile pi's legacy queue and return the authors whose messages it took. */
  syncFromPi(kind: QueueKind, texts: ReadonlyArray<string>): Array<string> {
    const budget = new Map<string, number>();
    for (const text of texts) {
      budget.set(text, (budget.get(text) ?? 0) + 1);
    }

    // Pi takes the earliest occurrence of a text but dequeues the latest one.
    const survivors: Array<OwnedEntry> = [];
    const taken: Array<string> = [];
    for (const entry of this.discarding ? this.owners[kind] : [...this.owners[kind]].reverse()) {
      const count = budget.get(entry.text) ?? 0;
      if (count === 0) {
        if (!this.discarding && entry.username) {
          taken.push(entry.username);
        }
        continue;
      }
      budget.set(entry.text, count - 1);
      survivors.push(entry);
    }
    if (!this.discarding) {
      survivors.reverse();
    }

    // Pi appends new messages at the end of its queue. Pi queues the text
    // after input handlers and skill or template expansion, so an exact match
    // can fail; fall back to the oldest submission of the same kind.
    const additions = texts.slice(survivors.length).map((text): OwnedEntry => {
      const intent = takeFirst(this.intents, (candidate) => candidate.kind === kind && candidate.text === text) ?? takeFirst(this.intents, (candidate) => candidate.kind === kind);
      return { clientId: intent?.clientId, username: intent?.username, text };
    });
    this.owners[kind] = [...survivors, ...additions];
    return taken.reverse();
  }

  /** Drop submissions that pi never queued, such as input a handler consumed. */
  clearIntents(): void {
    this.intents = [];
  }

  holdDrafts(clientId: string, texts: QueueTexts): void {
    const previous = this.undeliveredDrafts.get(clientId) ?? { steering: [], followUp: [] };
    this.undeliveredDrafts.set(clientId, { steering: [...previous.steering, ...texts.steering], followUp: [...previous.followUp, ...texts.followUp] });
  }

  deliverDrafts(clientId: string, deliver: (texts: QueueTexts) => boolean): void {
    const texts = this.undeliveredDrafts.get(clientId);
    if (texts && deliver(texts)) {
      this.undeliveredDrafts.delete(clientId);
    }
  }

  /** Copy of the current owners. Read it before pi clears its queue. */
  snapshot(): QueueOwners {
    return { steering: [...this.owners.steering], followUp: [...this.owners.followUp] };
  }
}

type DrainedQueue = Record<QueueKind, ReadonlyArray<string | { text: string; submissionId?: string }>>;

/** Group drained entries by sender in Pi's queue order. */
export function attributeDrained(
  owners: QueueOwners,
  drained: DrainedQueue,
  fallbackClientId: string,
  findSubmission?: (id: string) => OwnedEntry | undefined,
): Map<string, QueueTexts> {
  const groups = new Map<string, QueueTexts>();
  for (const kind of QUEUE_KINDS) {
    const entries = [...owners[kind]];
    for (const message of drained[kind]) {
      const text = typeof message === 'string' ? message : message.text;
      const submissionId = typeof message === 'string' ? undefined : message.submissionId;
      const entry = submissionId === undefined ? takeFirst(entries, (candidate) => candidate.text === text) : findSubmission?.(submissionId);
      const clientId = entry?.clientId ?? (submissionId === undefined ? fallbackClientId : undefined);
      if (clientId === undefined) {
        continue;
      }
      const group = groups.get(clientId) ?? { steering: [], followUp: [] };
      group[kind].push(entry?.text ?? text);
      groups.set(clientId, group);
    }
  }
  return groups;
}
