import type { RegisterPushCommand } from '../../shared/dist/index.js';
import { qualifyId } from './federation/identity.js';
import type { UserProfiles } from './user-profiles.js';

type NotificationProfiles = Pick<UserProfiles, 'hasOpenConversation' | 'recordNotification' | 'notificationState' | 'invalidateIdle' | 'resolveInteraction' | 'retainDownloads'>;

// Leave space for Web Push encryption overhead within the 4096-byte record.
const MAX_PAYLOAD_BYTES = 3800;

export interface PushDelivery {
  TTL: number;
  urgency?: 'normal' | 'high';
  topic?: string;
}

export type PushSubscription = RegisterPushCommand['subscription'];
export type PushSubscriptionRecord = PushSubscription & { user: string };

// Abstraction for the underlying push delivery mechanism (web-push in production)
export interface PushSender {
  sendNotification(subscription: PushSubscription, payload: string, options: PushDelivery): Promise<{ statusCode: number }>;
}

// Abstraction for subscription persistence (JSON file in production)
export interface SubscriptionStore {
  load(): Promise<Array<PushSubscriptionRecord>>;
  save(subscriptions: Array<PushSubscriptionRecord>): Promise<void>;
}

export interface PushNotificationPayload {
  workspaceName: string;
  workspacePath: string;
  conversationId: string;
  conversationName?: string;
  firstMessage?: string;
  reason: 'idle' | 'interaction' | 'download';
  expiresAt?: number;
  // For idle:
  lastAgentMessage?: string;
  // For interaction:
  requestId?: string;
  interaction?: {
    method: string; // 'select' | 'confirm' | 'input' | 'editor'
    title: string;
    options?: Array<string>;
    message?: string; // for confirm
  };
  // For download: presentation metadata only; never include the one-shot href.
  download?: {
    downloadId: string;
    filename: string;
    sizeBytes: number;
  };
}

type PushMessage = (Omit<PushNotificationPayload, 'requestId'> & { notificationId: number; sentAt: number; expiresAt: number }) | { type: 'notification_sync' };

export class PushNotificationService {
  private readonly subscriptions = new Map<string, PushSubscriptionRecord>();
  private readonly scheduled = new Set<string>();
  private suppressionPredicate?: (conversationId: string) => boolean;

  constructor(
    private readonly sender: PushSender,
    private readonly store: SubscriptionStore,
    private readonly profiles: NotificationProfiles,
    private readonly serverId = '',
  ) {}

  /** Install a predicate that suppresses notifications for a given conversation.
   *  Used to silence pushes while a voice call owns the conversation — pushes
   *  resume automatically once the predicate stops returning true (call
   *  hangs up). Pass `undefined` to clear. */
  setSuppressionPredicate(predicate: ((conversationId: string) => boolean) | undefined): void {
    this.suppressionPredicate = predicate;
  }

  /** Load subscriptions from store on startup */
  async initialize(): Promise<void> {
    const records = await this.store.load();
    this.subscriptions.clear();
    for (const record of records) {
      this.subscriptions.set(record.endpoint, record);
    }
  }

  async addSubscription(user: string, { endpoint, keys, nativeSync }: PushSubscription): Promise<void> {
    this.subscriptions.set(endpoint, { endpoint, keys, user, ...(nativeSync === true && { nativeSync: true }) });
    await this.store.save(this.getSubscriptions());
  }

  async removeSubscription(user: string, endpoint: string): Promise<void> {
    if (this.subscriptions.get(endpoint)?.user === user) {
      this.subscriptions.delete(endpoint);
      await this.store.save(this.getSubscriptions());
    }
  }

  getSubscriptions(): Array<PushSubscriptionRecord> {
    return [...this.subscriptions.values()];
  }

  invalidateIdle(conversationId: string): void {
    this.profiles.invalidateIdle(conversationId);
  }

  resolveInteraction(conversationId: string, requestId: string): void {
    this.profiles.resolveInteraction(conversationId, requestId);
  }

  retainDownloads(conversationId: string, ids: ReadonlySet<string>): void {
    this.profiles.retainDownloads(conversationId, ids);
  }

  private withState(user: string, payload: PushMessage): string {
    const { version, pending } = this.profiles.notificationState(user);
    const state = { version, ids: pending.map((item) => item.notificationId) };
    const full = JSON.stringify({ ...payload, user, state });
    // Missing IDs mean removal. Never truncate the list or send a version without its IDs.
    return Buffer.byteLength(full) <= MAX_PAYLOAD_BYTES ? full : JSON.stringify({ ...payload, user });
  }

  scheduleSync(user: string): void {
    if (this.scheduled.has(user) || !this.getSubscriptions().some((sub) => sub.user === user && sub.nativeSync === true)) {
      return;
    }
    this.scheduled.add(user);
    // Coalesce bursts, then look up both the current recipients and current state.
    setTimeout(() => {
      this.scheduled.delete(user);
      const subs = this.getSubscriptions().filter((sub) => sub.user === user && sub.nativeSync === true);
      if (!subs.length) {
        return;
      }
      const payload = this.withState(user, { type: 'notification_sync' });
      void this.deliver(subs, () => payload, { TTL: 12 * 3600, urgency: 'normal', topic: 'pimote-sync' }).catch((error: unknown) => {
        console.warn('[PushNotificationService] Failed to persist subscription cleanup:', error);
      });
    }, 1000).unref();
  }

  async notify(payload: PushNotificationPayload): Promise<void> {
    if (this.suppressionPredicate?.(payload.conversationId)) {
      return;
    }
    const sentAt = Date.now();
    const { requestId, expiresAt: deadline, ...presentation } = payload;
    if (deadline !== undefined && deadline <= sentAt) {
      return;
    }
    const { conversationId, reason } = presentation;
    const subs = this.getSubscriptions().filter((sub) => this.profiles.hasOpenConversation(sub.user, conversationId));
    if (!subs.length) {
      return;
    }
    const notificationId = this.profiles.recordNotification({ conversationId, reason, itemId: requestId ?? payload.download?.downloadId });
    const publicId = qualifyId(this.serverId, conversationId);
    const expiresAt = Math.min(deadline ?? Infinity, sentAt + (reason === 'interaction' ? 12 : 2) * 3_600_000);
    const TTL = Math.min(reason === 'interaction' ? 1800 : 600, Math.floor((expiresAt - sentAt) / 1000));
    const alert = { ...presentation, conversationId: publicId, notificationId, sentAt, expiresAt };
    const byUser = new Map<string, string>();
    await this.deliver(
      subs,
      (user) => {
        const cached = byUser.get(user);
        if (cached) {
          return cached;
        }
        let message = this.withState(user, alert);
        if (Buffer.byteLength(message) > MAX_PAYLOAD_BYTES) {
          const interaction = alert.interaction && { method: alert.interaction.method, title: alert.interaction.title.slice(0, 160) };
          message = this.withState(user, { ...alert, firstMessage: undefined, lastAgentMessage: undefined, conversationName: alert.conversationName?.slice(0, 100), interaction });
        }
        byUser.set(user, message);
        return message;
      },
      { TTL, urgency: 'high' },
    );
  }

  private async deliver(subs: Array<PushSubscriptionRecord>, message: (user: string) => string, options: PushDelivery): Promise<void> {
    const results = await Promise.allSettled(subs.map(({ endpoint, keys, user }) => this.sender.sendNotification({ endpoint, keys }, message(user), options)));

    let pruned = false;
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        // 404 Not Found and 410 Gone both mean the subscription is dead.
        if (result.value.statusCode === 404 || result.value.statusCode === 410) {
          const sub = subs[i];
          if (this.subscriptions.get(sub.endpoint) === sub) {
            this.subscriptions.delete(sub.endpoint);
            pruned = true;
          }
        }
      } else {
        console.warn('[PushNotificationService] Failed to send notification:', result.reason instanceof Error ? result.reason.message : result.reason);
      }
    });

    if (pruned) {
      await this.store.save(this.getSubscriptions());
    }
  }
}
