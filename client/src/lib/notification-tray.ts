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

interface PushIdentity extends Partial<Workspace>, Partial<Identity> {
  reason?: string;
  sessionId?: string;
}

interface SystemNotification {
  title: string;
  body: string;
  data: { sessionId?: string; workspacePath?: string; openDownloads?: boolean };
}

type PlanDelivery = () => Promise<SystemNotification | undefined>;

interface IdleEntry {
  sessionId: string;
  notificationId: number;
  title: string;
  body: string;
}

interface IdleCard extends Workspace, Identity {
  members: Array<IdleEntry>;
}

function hasIdentity(value: unknown): value is Identity {
  return (
    typeof value === 'object' && value !== null && 'user' in value && typeof value.user === 'string' && 'notificationId' in value && Number.isSafeInteger(value.notificationId)
  );
}

function isIdleCard(value: unknown): value is IdleCard {
  return hasIdentity(value) && 'workspacePath' in value && typeof value.workspacePath === 'string' && 'members' in value && Array.isArray(value.members);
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
        'sessionId' in item &&
        typeof item.sessionId === 'string' &&
        'reason' in item &&
        (item.reason === 'idle' || item.reason === 'interaction' || item.reason === 'download'),
    )
  );
}

function isCleared(state: NotificationStateEvent, id: number): boolean {
  return id <= state.version && !state.pending.some((item) => item.notificationId === id);
}

function keepDisplayed(state: NotificationStateEvent, entry: IdleEntry): boolean {
  // A replacement snapshot can beat its push. Keep the old card in place
  // until we can replace it, or the session is no longer pending at all.
  return (
    entry.notificationId > state.version ||
    state.pending.some((item) => item.reason === 'idle' && item.sessionId === entry.sessionId && item.notificationId >= entry.notificationId)
  );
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
  readonly #states = new Map<string, NotificationStateEvent>();
  #tail = Promise.resolve();

  constructor(private readonly registration: ServiceWorkerRegistration) {}

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #latest(user: string): Promise<NotificationStateEvent | undefined> {
    const current = this.#states.get(user);
    if (current) {
      return current;
    }
    try {
      const cache = await caches.open(CACHE_NAME);
      const saved: unknown = await (await cache.match(cacheKey(user)))?.json();
      if (isNotificationState(saved) && saved.user === user) {
        this.#states.set(user, saved);
        return saved;
      }
    } catch (error) {
      console.warn('[ServiceWorker] Failed to read notification state:', error);
    }
    return undefined;
  }

  reconcile(state: NotificationStateEvent): Promise<void> {
    return this.#enqueue(async () => {
      const current = await this.#latest(state.user);
      if (current && current.version > state.version) {
        return;
      }
      if (current?.version !== state.version) {
        this.#states.set(state.user, state);
        try {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(cacheKey(state.user), Response.json(state));
        } catch (error) {
          console.warn('[ServiceWorker] Failed to save notification state:', error);
        }
      }
      for (const shown of await this.registration.getNotifications()) {
        const data: unknown = shown.data;
        if (isIdleCard(data) && data.user === state.user) {
          const remaining = data.members.filter((entry) => keepDisplayed(state, entry));
          if (remaining.length !== data.members.length) {
            await this.#renderIdle(data, [shown], remaining);
          }
        } else if (hasIdentity(data) && data.user === state.user && isCleared(state, data.notificationId)) {
          shown.close();
        }
      }
    });
  }

  deliver(push: PushIdentity, plan: PlanDelivery): Promise<void> {
    return this.#enqueue(async () => {
      const { user, notificationId, sessionId, reason, workspacePath, workspaceName } = push;
      if (user !== undefined && notificationId !== undefined) {
        const current = await this.#latest(user);
        if (current && isCleared(current, notificationId)) {
          return;
        }
        if (reason === 'idle' && sessionId && workspacePath) {
          return this.#updateIdle({ user, workspacePath, workspaceName }, sessionId, notificationId, plan);
        }
      }
      const notification = await plan();
      if (notification) {
        const { title, body, data } = notification;
        const tag = JSON.stringify([user, reason, sessionId, notificationId]);
        await this.#show(title, body, { ...data, user, notificationId, reason }, tag, false);
      }
    });
  }

  removeClicked(notification: Notification): Promise<void> {
    return this.#enqueue(async () => {
      const data: unknown = notification.data;
      if (!isIdleCard(data)) {
        notification.close();
        return;
      }
      // The event may refer to a card already replaced by a newer push or
      // snapshot. Remove just the clicked update from what's still visible.
      const { displayed, entries } = await this.#idleCards(data);
      const remaining = entries.filter((entry) => entry.notificationId !== data.notificationId);
      if (remaining.length !== entries.length) {
        await this.#renderIdle(data, displayed, remaining);
      }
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

  async #updateIdle(workspace: Workspace, sessionId: string, notificationId: number, plan: PlanDelivery): Promise<void> {
    const { displayed, entries } = await this.#idleCards(workspace);
    const existing = entries.find((entry) => entry.sessionId === sessionId);
    if (existing && existing.notificationId >= notificationId) {
      return;
    }
    const delivery = await plan();
    if (!delivery && !existing) {
      return;
    }
    const remaining = entries.filter((entry) => entry.sessionId !== sessionId);
    if (delivery) {
      remaining.push({ sessionId, notificationId, title: delivery.title, body: delivery.body });
    }
    await this.#renderIdle(workspace, displayed, remaining, !existing);
  }

  async #renderIdle(workspace: Workspace, displayed: Array<Notification>, entries: Array<IdleEntry>, alertNew = false): Promise<void> {
    const { user, workspacePath, workspaceName } = workspace;
    const groups = entries.length >= 3 ? [entries.sort((a, b) => b.notificationId - a.notificationId)] : entries.map((entry) => [entry]);
    const keep = new Set<string>();
    for (const members of groups) {
      const latest = members[0];
      const summary = members.length > 1;
      const tag = JSON.stringify([user, 'idle', workspacePath, summary ? null : latest.sessionId]);
      keep.add(tag);
      const current: unknown = displayed.find((n) => n.tag === tag)?.data;
      if (!summary && hasIdentity(current) && current.notificationId === latest.notificationId) {
        continue;
      }
      const title = summary ? `${workspaceName || workspacePath} — ${members.length} sessions updated` : latest.title;
      const body = summary ? summaryBody(members) : latest.body;
      const data = { user, workspacePath, workspaceName, reason: 'idle', members, sessionId: latest.sessionId, notificationId: latest.notificationId };
      await this.#show(title, body, data, tag, summary || !alertNew);
    }
    for (const previous of displayed) {
      if (!keep.has(previous.tag)) {
        previous.close();
      }
    }
  }

  #show(title: string, body: string, data: PushIdentity, tag: string, silent: boolean): Promise<void> {
    return this.registration.showNotification(title, { body, data, tag, silent, icon: '/pwa/icon-192.png', badge: '/pwa/badge-96.png' });
  }
}
