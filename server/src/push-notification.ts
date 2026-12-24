import type { RegisterPushCommand } from '../../shared/dist/index.js';
import { qualifyId } from './federation/identity.js';
import type { UserProfiles } from './user-profiles.js';

type NotificationProfiles = Pick<UserProfiles, 'hasOpenSession' | 'recordNotification' | 'resolveInteraction' | 'retainDownloads'>;

export type PushSubscription = RegisterPushCommand['subscription'];
export type PushSubscriptionRecord = PushSubscription & { user: string };

// Abstraction for the underlying push delivery mechanism (web-push in production)
export interface PushSender {
  sendNotification(subscription: PushSubscription, payload: string): Promise<{ statusCode: number }>;
}

// Abstraction for subscription persistence (JSON file in production)
export interface SubscriptionStore {
  load(): Promise<Array<PushSubscriptionRecord>>;
  save(subscriptions: Array<PushSubscriptionRecord>): Promise<void>;
}

export interface PushNotificationPayload {
  workspaceName: string;
  workspacePath: string;
  sessionId: string;
  sessionName?: string;
  firstMessage?: string;
  reason: 'idle' | 'interaction' | 'download';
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

export class PushNotificationService {
  private readonly subscriptions = new Map<string, PushSubscriptionRecord>();
  private suppressionPredicate?: (sessionId: string) => boolean;

  constructor(
    private readonly sender: PushSender,
    private readonly store: SubscriptionStore,
    private readonly profiles: NotificationProfiles,
    private readonly serverId = '',
  ) {}

  /** Install a predicate that suppresses notifications for a given session.
   *  Used to silence pushes while a voice call owns the session — pushes
   *  resume automatically once the predicate stops returning true (call
   *  hangs up). Pass `undefined` to clear. */
  setSuppressionPredicate(predicate: ((sessionId: string) => boolean) | undefined): void {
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

  async addSubscription(user: string, { endpoint, keys }: PushSubscription): Promise<void> {
    this.subscriptions.set(endpoint, { endpoint, keys, user });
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

  resolveInteraction(sessionId: string, requestId: string): void {
    this.profiles.resolveInteraction(sessionId, requestId);
  }

  retainDownloads(sessionId: string, ids: ReadonlySet<string>): void {
    this.profiles.retainDownloads(sessionId, ids);
  }

  async notify(payload: PushNotificationPayload): Promise<void> {
    if (this.suppressionPredicate?.(payload.sessionId)) {
      return;
    }
    const { requestId, ...presentation } = payload;
    const { sessionId, reason } = presentation;
    const subs = this.getSubscriptions().filter((sub) => this.profiles.hasOpenSession(sub.user, sessionId));
    // Desktop windows receive the profile change even without a Web Push endpoint.
    const notificationId = this.profiles.recordNotification({ sessionId, reason, itemId: requestId ?? payload.download?.downloadId });
    const publicId = qualifyId(this.serverId, sessionId);
    const results = await Promise.allSettled(
      subs.map(({ endpoint, keys, user }) => this.sender.sendNotification({ endpoint, keys }, JSON.stringify({ ...presentation, sessionId: publicId, notificationId, user }))),
    );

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
