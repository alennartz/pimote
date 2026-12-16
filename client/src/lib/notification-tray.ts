import type { NotificationStateEvent } from '@pimote/shared';

interface PushIdentity {
  user?: string;
  notificationId?: number;
  reason?: string;
}

interface SystemNotification {
  title: string;
  body: string;
  data: { sessionId?: string; workspacePath?: string; openDownloads?: boolean };
}

function hasIdentity(value: unknown): value is { user: string; notificationId: number } {
  return (
    typeof value === 'object' && value !== null && 'user' in value && typeof value.user === 'string' && 'notificationId' in value && Number.isSafeInteger(value.notificationId)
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

const CACHE_NAME = 'pimote-notification-state';

function cacheKey(user: string): string {
  return `/_notification-state?user=${encodeURIComponent(user)}`;
}

/** Snapshots can remove displayed items but never create them: a user may
 * already have dismissed a notification on this device. */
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
        if (hasIdentity(data) && data.user === state.user && isCleared(state, data.notificationId)) {
          shown.close();
        }
      }
    });
  }

  deliver(push: PushIdentity, plan: () => Promise<SystemNotification | undefined>): Promise<void> {
    return this.#enqueue(async () => {
      if (push.user !== undefined && push.notificationId !== undefined) {
        const current = await this.#latest(push.user);
        if (current && isCleared(current, push.notificationId)) {
          return;
        }
      }
      const notification = await plan();
      if (!notification) {
        return;
      }
      const { title, body, data } = notification;
      const { user, notificationId, reason } = push;
      await this.registration.showNotification(title, {
        body,
        data: { ...data, user, notificationId, reason },
        icon: '/pwa/icon-192.png',
        badge: '/pwa/badge-96.png',
        tag: `pimote-${JSON.stringify([user, data.sessionId])}`,
        renotify: true,
      });
    });
  }
}
