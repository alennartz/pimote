import type { NotificationStateEvent } from '@pimote/shared';

interface Workspace {
  user: string;
  workspacePath: string;
  workspaceName?: string;
}

interface Identity {
  user: string;
  notificationId: number;
}

export interface NotificationSnapshot {
  version: number;
  ids: Array<number>;
}

interface PushIdentity extends Partial<Workspace>, Partial<Identity> {
  reason?: string;
  conversationId?: string;
  sentAt?: number;
  expiresAt?: number;
  state?: NotificationSnapshot;
}

interface SystemNotification {
  title: string;
  body: string;
  data: { conversationId?: string; workspacePath?: string; openDownloads?: boolean };
}

type PlanDelivery = () => Promise<SystemNotification | (() => void) | undefined>;

interface IdleEntry {
  conversationId: string;
  notificationId: number;
  title: string;
  body: string;
  expiresAt?: number;
}

interface IdleCard extends Workspace, Identity {
  members: Array<IdleEntry>;
}

interface Receipt {
  id: number;
  idleConversation?: string;
  expiresAt: number;
}

interface DeliveryHistory {
  receipts: Array<Receipt>;
  silent: Array<number>;
}

function isReceipt(value: unknown): value is Receipt {
  return hasExpiry(value) && 'id' in value && Number.isSafeInteger(value.id) && (!('idleConversation' in value) || typeof value.idleConversation === 'string');
}

function hasExpiry(value: unknown): value is { expiresAt: number } {
  return typeof value === 'object' && value !== null && 'expiresAt' in value && Number.isFinite(value.expiresAt);
}

function hasIdentity(value: unknown): value is Identity {
  return (
    typeof value === 'object' && value !== null && 'user' in value && typeof value.user === 'string' && 'notificationId' in value && Number.isSafeInteger(value.notificationId)
  );
}

function isIdleCard(value: unknown): value is IdleCard {
  return hasIdentity(value) && 'workspacePath' in value && typeof value.workspacePath === 'string' && 'members' in value && Array.isArray(value.members);
}

export function isNotificationSnapshot(value: unknown): value is NotificationSnapshot {
  if (typeof value !== 'object' || value === null || !('version' in value) || !('ids' in value)) {
    return false;
  }
  const { version, ids } = value;
  return (
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    Array.isArray(ids) &&
    ids.every((id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id <= version)
  );
}

export function isNotificationState(value: unknown): value is NotificationStateEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'notification_state' &&
    'user' in value &&
    typeof value.user === 'string' &&
    'version' in value &&
    Number.isSafeInteger(value.version) &&
    'pending' in value &&
    Array.isArray(value.pending) &&
    value.pending.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        'notificationId' in item &&
        Number.isSafeInteger(item.notificationId) &&
        'conversationId' in item &&
        typeof item.conversationId === 'string' &&
        'reason' in item &&
        (item.reason === 'idle' || item.reason === 'interaction' || item.reason === 'download'),
    )
  );
}

function compact(state: NotificationStateEvent): NotificationSnapshot {
  return { version: state.version, ids: state.pending.map((item) => item.notificationId) };
}

function sentAt(push: PushIdentity): number | undefined {
  // Older servers use a monotonically increasing epoch-ms notification ID.
  return push.sentAt ?? (push.notificationId !== undefined && push.notificationId > 1e12 ? push.notificationId : undefined);
}

function expiry(data: PushIdentity): number {
  const lifetime = (data.reason === 'interaction' ? 12 : 2) * 60 * 60_000;
  return data.expiresAt ?? (sentAt(data) ?? Infinity) + lifetime;
}

function summaryBody(members: Array<IdleEntry>): string {
  const names = members.slice(0, 3).map((entry) => entry.title);
  if (members.length > names.length) {
    names.push(`and ${members.length - names.length} more`);
  }
  return names.join('\n');
}

const CACHE_NAME = 'pimote-notification-state';

function cacheKey(user: string): string {
  return `/_notification-state?user=${encodeURIComponent(user)}`;
}

/** Snapshots can remove displayed items but never populate the tray: a user
 * may already have dismissed a notification on this device. */
export class NotificationTray {
  readonly #snapshots = new Map<string, NotificationSnapshot>();
  readonly #history = new Map<string, DeliveryHistory>();
  #nextExpiry = 0;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly registration: ServiceWorkerRegistration) {}

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  // Observe before queueing: a newer snapshot can arrive while a delivery is
  // waiting for Cache Storage or clients.matchAll().
  #observe(user: string, snapshot: NotificationSnapshot): void {
    const previous = this.#snapshots.get(user);
    if (!previous || previous.version < snapshot.version) {
      this.#snapshots.set(user, snapshot);
    }
  }

  #cleared(user: string, id: number): boolean {
    const current = this.#snapshots.get(user);
    return !!current && id <= current.version && !current.ids.includes(id);
  }

  async #load(user: string): Promise<DeliveryHistory> {
    const current = this.#history.get(user);
    if (current) {
      return current;
    }
    const history: DeliveryHistory = { receipts: [], silent: [] };
    try {
      const cache = await caches.open(CACHE_NAME);
      const saved: unknown = await (await cache.match(cacheKey(user)))?.json();
      if (isNotificationState(saved) && saved.user === user) {
        this.#observe(user, compact(saved));
      } else if (typeof saved === 'object' && saved !== null) {
        if ('state' in saved && isNotificationSnapshot(saved.state)) {
          this.#observe(user, saved.state);
        }
        if ('silent' in saved && Array.isArray(saved.silent)) {
          history.silent = saved.silent.filter((id: unknown): id is number => Number.isSafeInteger(id));
        }
        if ('receipts' in saved && Array.isArray(saved.receipts)) {
          history.receipts = saved.receipts.filter(isReceipt);
        }
      }
    } catch (error) {
      console.warn('[ServiceWorker] Failed to read notification state:', error);
    }
    this.#history.set(user, history);
    return history;
  }

  async #save(user: string, history: DeliveryHistory): Promise<void> {
    history.receipts = history.receipts.filter((item) => item.expiresAt > Date.now() && !this.#cleared(user, item.id));
    history.silent = history.silent.filter((id) => !this.#cleared(user, id));
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(cacheKey(user), Response.json({ state: this.#snapshots.get(user), ...history }));
    } catch (error) {
      console.warn('[ServiceWorker] Failed to save notification state:', error);
    }
  }

  reconcile(state: NotificationStateEvent): Promise<void> {
    this.#observe(state.user, compact(state));
    return this.#enqueue(async () => {
      const removed = await this.#prune(state.user);
      const history = await this.#load(state.user);
      for (const item of state.pending) {
        if (item.reason === 'idle' && removed.has(item.conversationId)) {
          history.silent.push(item.notificationId);
        }
      }
      await this.#save(state.user, history);
    });
  }

  pruneIfDue(): Promise<void> | undefined {
    if (Date.now() < this.#nextExpiry) {
      return undefined;
    }
    return this.#enqueue(async () => {
      if (Date.now() >= this.#nextExpiry) {
        await this.#prune();
      }
    });
  }

  async #prune(user?: string): Promise<Set<string>> {
    // Keep the replacement silent without keeping obsolete text in the tray.
    const removed = new Set<string>();
    const displayed = await this.registration.getNotifications();
    this.#nextExpiry = Infinity;
    for (const shown of displayed) {
      const data: unknown = shown.data;
      if (hasIdentity(data)) {
        await this.#load(data.user);
      }
      if (isIdleCard(data)) {
        const remaining = data.members.filter((entry) => {
          if (expiry(entry) <= Date.now()) {
            return false;
          }
          if (!this.#cleared(data.user, entry.notificationId)) {
            return true;
          }
          if (data.user === user) {
            removed.add(entry.conversationId);
          }
          return false;
        });
        for (const entry of remaining) {
          this.#nextExpiry = Math.min(this.#nextExpiry, expiry(entry));
        }
        if (remaining.length !== data.members.length) {
          await this.#renderIdle(data, [shown], remaining);
        }
      } else if (hasIdentity(data) || hasExpiry(data)) {
        const expiresAt = expiry(data);
        if (expiresAt <= Date.now() || (hasIdentity(data) && this.#cleared(data.user, data.notificationId))) {
          shown.close();
        } else {
          this.#nextExpiry = Math.min(this.#nextExpiry, expiresAt);
        }
      }
    }
    return removed;
  }

  deliver(push: PushIdentity, plan: PlanDelivery): Promise<void> {
    const { user, notificationId, conversationId, reason, workspacePath, workspaceName, state } = push;
    if (user !== undefined && state) {
      this.#observe(user, state);
    }
    return this.#enqueue(async () => {
      const sent = sentAt(push) ?? Date.now();
      const expiresAt = Math.min(push.expiresAt ?? Infinity, expiry({ reason, sentAt: sent }));
      const deadline = sent + (reason === 'interaction' ? 30 : 10) * 60_000;
      const fresh = () => {
        const now = Date.now();
        return now < expiresAt && now <= deadline && !(user !== undefined && notificationId !== undefined && this.#cleared(user, notificationId));
      };
      const idleConversation = reason === 'idle' ? conversationId : undefined;
      const removed = state || Date.now() >= this.#nextExpiry ? await this.#prune(user) : undefined;
      let silent = !!idleConversation && !!removed?.has(idleConversation);
      let duplicate = false;
      if (user !== undefined) {
        const history = await this.#load(user);
        if (notificationId !== undefined && fresh()) {
          duplicate = history.receipts.some((item) => item.id === notificationId || (idleConversation && item.idleConversation === idleConversation && item.id > notificationId));
          if (!duplicate) {
            silent ||= history.silent.includes(notificationId);
            history.silent = history.silent.filter((id) => id !== notificationId);
            history.receipts.push({ id: notificationId, idleConversation, expiresAt });
          }
        }
        if (state || !duplicate) {
          await this.#save(user, history);
        }
      }
      if (duplicate) {
        return;
      }

      // Even a delayed completion supersedes older text for that conversation
      // when the server could not fit a snapshot in the push.
      let notification = fresh() ? await plan() : undefined;
      if (!fresh()) {
        notification = undefined;
      }
      if (typeof notification === 'function') {
        notification();
        notification = undefined;
      }
      if (user !== undefined && notificationId !== undefined && idleConversation && workspacePath) {
        await this.#updateIdle({ user, workspacePath, workspaceName }, { conversationId: idleConversation, notificationId, expiresAt }, silent, fresh, notification);
      } else if (notification) {
        const { title, body, data } = notification;
        const tag = JSON.stringify([user, reason, conversationId, notificationId]);
        await this.#show(title, body, { ...data, user, notificationId, reason, expiresAt }, tag, false);
      }
    });
  }

  consumeClick(notification: Notification): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#prune();
      const data: unknown = notification.data;
      if (!hasIdentity(data)) {
        notification.close();
        return !hasExpiry(data) || data.expiresAt > Date.now();
      }
      const history = await this.#load(data.user);
      if (!isIdleCard(data)) {
        notification.close();
        return expiry(data) > Date.now() && !this.#cleared(data.user, data.notificationId);
      }
      // A click may refer to a summary that the browser has already removed
      // or replaced. Consume only the original target, not the latest card.
      const clicked = data.members.find((entry) => entry.notificationId === data.notificationId);
      const { displayed, entries } = await this.#idleCards(data);
      const remaining = entries.filter((entry) => entry.notificationId !== data.notificationId);
      if (remaining.length !== entries.length) {
        await this.#renderIdle(data, displayed, remaining);
      }
      return (
        !!clicked &&
        expiry(clicked) > Date.now() &&
        !this.#cleared(data.user, clicked.notificationId) &&
        !history.receipts.some((entry) => entry.idleConversation === clicked.conversationId && entry.id > clicked.notificationId)
      );
    });
  }

  async #idleCards(workspace: Workspace) {
    const displayed: Array<Notification> = [];
    const entries: Array<IdleEntry> = [];
    for (const notification of await this.registration.getNotifications()) {
      const data: unknown = notification.data;
      if (isIdleCard(data) && data.user === workspace.user && data.workspacePath === workspace.workspacePath) {
        displayed.push(notification);
        entries.push(...data.members);
      }
    }
    return { displayed, entries };
  }

  async #updateIdle(
    workspace: Workspace,
    update: Pick<IdleEntry, 'conversationId' | 'notificationId' | 'expiresAt'>,
    silent: boolean,
    fresh: () => boolean,
    delivery?: SystemNotification,
  ): Promise<void> {
    const { conversationId, notificationId } = update;
    const { displayed, entries } = await this.#idleCards(workspace);
    const existing = entries.find((entry) => entry.conversationId === conversationId);
    if ((existing && existing.notificationId >= notificationId) || (!delivery && !existing) || this.#cleared(workspace.user, notificationId)) {
      return;
    }
    const remaining = entries.filter((entry) => entry.conversationId !== conversationId);
    if (delivery && fresh()) {
      remaining.push({ ...update, title: delivery.title, body: delivery.body });
    }
    await this.#renderIdle(workspace, displayed, remaining, !existing && !silent);
  }

  async #renderIdle(workspace: Workspace, displayed: Array<Notification>, entries: Array<IdleEntry>, alertNew = false): Promise<void> {
    const { user, workspacePath, workspaceName } = workspace;
    const groups = entries.length >= 3 ? [entries.sort((a, b) => b.notificationId - a.notificationId)] : entries.map((entry) => [entry]);
    const keep = new Set<string>();
    for (const members of groups) {
      const latest = members[0];
      const summary = members.length > 1;
      const tag = JSON.stringify([user, 'idle', workspacePath, summary ? null : latest.conversationId]);
      keep.add(tag);
      const current: unknown = displayed.find((n) => n.tag === tag)?.data;
      if (!summary && hasIdentity(current) && current.notificationId === latest.notificationId) {
        continue;
      }
      const title = summary ? `${workspaceName || workspacePath} — ${members.length} conversations updated` : latest.title;
      const body = summary ? summaryBody(members) : latest.body;
      const expiresAt = Math.min(...members.map((entry) => expiry(entry)));
      const data = { user, workspacePath, workspaceName, reason: 'idle', members, conversationId: latest.conversationId, notificationId: latest.notificationId, expiresAt };
      await this.#show(title, body, data, tag, summary || !alertNew);
    }
    for (const previous of displayed) {
      if (!keep.has(previous.tag)) {
        previous.close();
      }
    }
  }

  #show(title: string, body: string, data: PushIdentity, tag: string, silent: boolean): Promise<void> {
    this.#nextExpiry = Math.min(this.#nextExpiry, data.expiresAt ?? Infinity);
    return this.registration.showNotification(title, { body, data, tag, silent, icon: '/pwa/icon-192.png', badge: '/pwa/badge-96.png' });
  }
}
