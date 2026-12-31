import { describe, it, expect, vi } from 'vitest';
import { PushNotificationService } from './push-notification.js';
import type { PushDelivery, PushSubscription, PushSubscriptionRecord, PushSender, SubscriptionStore, PushNotificationPayload } from './push-notification.js';

// In-memory test doubles

function makeSubscription(endpoint: string, p256dh = 'key-p256dh', auth = 'key-auth'): PushSubscriptionRecord {
  return { endpoint, keys: { p256dh, auth }, user: 'alice' };
}

function createMockStore(initial: Array<PushSubscriptionRecord> = []): SubscriptionStore & { saved: Array<Array<PushSubscriptionRecord>> } {
  const store = {
    data: [...initial],
    saved: [] as Array<Array<PushSubscriptionRecord>>,
    async load() {
      return [...store.data];
    },
    async save(subscriptions: Array<PushSubscriptionRecord>) {
      store.data = [...subscriptions];
      store.saved.push([...subscriptions]);
    },
  };
  return store;
}

function createMockSender(
  handler: (sub: PushSubscription, payload: string) => { statusCode: number } = () => ({ statusCode: 201 }),
): PushSender & { calls: Array<{ subscription: PushSubscription; payload: string; options: PushDelivery }> } {
  const sender = {
    calls: [] as Array<{ subscription: PushSubscription; payload: string; options: PushDelivery }>,
    async sendNotification(subscription: PushSubscription, payload: string, options: PushDelivery) {
      sender.calls.push({ subscription, payload, options });
      return handler(subscription, payload);
    },
  };
  return sender;
}

function profiles(hasOpenConversation: (user: string, conversationId: string) => boolean) {
  let id = 0;
  return {
    hasOpenConversation,
    recordNotification: () => ++id,
    retainDownloads() {},
    resolveInteraction() {},
    invalidateIdle() {},
    notificationState: (user: string) => ({
      type: 'notification_state' as const,
      user,
      version: id,
      pending: Array.from({ length: id }, (_, i) => ({ notificationId: i + 1, conversationId: 'conversation', reason: 'idle' as const })),
    }),
  };
}

function createService(opts: { initial?: Array<PushSubscriptionRecord>; senderHandler?: (sub: PushSubscription, payload: string) => { statusCode: number } } = {}) {
  const store = createMockStore(opts.initial ?? []);
  const sender = createMockSender(opts.senderHandler);
  const service = new PushNotificationService(
    sender,
    store,
    profiles((user) => user === 'alice'),
  );
  return { service, store, sender };
}

describe('PushNotificationService', () => {
  describe('initialization', () => {
    it('loads subscriptions from the store', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, store: _store } = createService({ initial: [sub] });

      await service.initialize();

      const subs = service.getSubscriptions();
      expect(subs).toHaveLength(1);
      expect(subs[0].endpoint).toBe('https://push.example.com/1');
    });

    it('returns loaded subscriptions after initialize()', async () => {
      const sub1 = makeSubscription('https://push.example.com/1');
      const sub2 = makeSubscription('https://push.example.com/2');
      const { service } = createService({ initial: [sub1, sub2] });

      await service.initialize();

      const subs = service.getSubscriptions();
      expect(subs).toHaveLength(2);
      expect(subs.map((s) => s.endpoint)).toEqual(['https://push.example.com/1', 'https://push.example.com/2']);
    });
  });

  describe('subscription management', () => {
    it('addSubscription() stores a new subscription and persists via store.save()', async () => {
      const { service, store } = createService();
      await service.initialize();

      const sub = makeSubscription('https://push.example.com/new');
      await service.addSubscription('alice', sub);

      expect(service.getSubscriptions()).toHaveLength(1);
      expect(service.getSubscriptions()[0].endpoint).toBe('https://push.example.com/new');

      // Verify persistence
      expect(store.saved).toHaveLength(1);
      expect(store.saved[0]).toHaveLength(1);
      expect(store.saved[0][0].endpoint).toBe('https://push.example.com/new');
    });

    it('addSubscription() with duplicate endpoint updates the existing entry', async () => {
      const original = makeSubscription('https://push.example.com/1', 'old-p256dh', 'old-auth');
      const { service, store } = createService({ initial: [original] });
      await service.initialize();

      const updated = makeSubscription('https://push.example.com/1', 'new-p256dh', 'new-auth');
      await service.addSubscription('alice', updated);

      const subs = service.getSubscriptions();
      expect(subs).toHaveLength(1);
      expect(subs[0].keys.p256dh).toBe('new-p256dh');
      expect(subs[0].keys.auth).toBe('new-auth');

      // Verify persistence happened
      expect(store.saved).toHaveLength(1);
    });

    it('removeSubscription() removes by endpoint and persists', async () => {
      const sub1 = makeSubscription('https://push.example.com/1');
      const sub2 = makeSubscription('https://push.example.com/2');
      const { service, store } = createService({ initial: [sub1, sub2] });
      await service.initialize();

      await service.removeSubscription('alice', 'https://push.example.com/1');

      const subs = service.getSubscriptions();
      expect(subs).toHaveLength(1);
      expect(subs[0].endpoint).toBe('https://push.example.com/2');

      // Verify persistence
      expect(store.saved).toHaveLength(1);
      expect(store.saved[0]).toHaveLength(1);
    });

    it('removeSubscription() with unknown endpoint does nothing', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, store: _store } = createService({ initial: [sub] });
      await service.initialize();

      // Should not throw
      await service.removeSubscription('alice', 'https://push.example.com/nonexistent');

      expect(service.getSubscriptions()).toHaveLength(1);
    });
  });

  describe('notification delivery', () => {
    it('bounds delayed delivery and display by the kind of alert and explicit question deadline', async () => {
      const { service, sender } = createService({ initial: [makeSubscription('device')] });
      await service.initialize();
      const conversation = { conversationId: 's', workspaceName: 'project', workspacePath: '/project' };
      const question = { ...conversation, reason: 'interaction' as const, interaction: { method: 'input', title: 'Which branch?' } };
      await service.notify({ ...conversation, reason: 'idle' });
      await service.notify({ ...conversation, reason: 'download' });
      await service.notify(question);
      const deadline = Date.now() + 45_000;
      await service.notify({ ...question, expiresAt: deadline });
      await service.notify({ ...question, expiresAt: Date.now() - 1 });
      expect(sender.calls.map(({ options }) => options.TTL)).toEqual([600, 600, 1800, expect.any(Number)]);
      const [idle, download, interaction, timed] = sender.calls.map(({ payload }) => JSON.parse(payload));
      expect(idle.expiresAt - idle.sentAt).toBe(7_200_000);
      expect(download.expiresAt - download.sentAt).toBe(7_200_000);
      expect(interaction.expiresAt - interaction.sentAt).toBe(43_200_000);
      expect(timed.expiresAt).toBe(deadline);
      expect(sender.calls[3].options.TTL).toBeLessThanOrEqual(45);
    });

    it('omits oversized state entirely, including on a native sync request', async () => {
      const sender = createMockSender();
      const profile = profiles(() => true);
      const pending = Array.from({ length: 500 }, (_, i) => ({ notificationId: Date.now() + i, conversationId: 's', reason: 'idle' as const }));
      profile.notificationState = (user) => ({ type: 'notification_state', user, version: pending[499].notificationId, pending });
      const service = new PushNotificationService(sender, createMockStore(), profile);
      await service.addSubscription('alice', { ...makeSubscription('phone'), nativeSync: true });
      await service.notify({ workspaceName: 'project', workspacePath: '/project', conversationId: 's', reason: 'idle', firstMessage: '🐈'.repeat(1200) });
      vi.useFakeTimers();
      try {
        service.scheduleSync('alice');
        await vi.runAllTimersAsync();
      } finally {
        vi.useRealTimers();
      }
      const [alert, sync] = sender.calls;
      expect(Buffer.byteLength(alert.payload)).toBeLessThan(4000);
      expect(JSON.parse(alert.payload)).toMatchObject({ conversationId: 's', reason: 'idle' });
      expect(JSON.parse(alert.payload)).not.toHaveProperty('state');
      expect(JSON.parse(sync.payload)).toEqual({ user: 'alice', type: 'notification_sync' });
    });

    it('routes a re-registered device to the new user even if the former user unregisters it', async () => {
      const device = makeSubscription('https://push.example.com/device');
      const store = createMockStore();
      const sender = createMockSender();
      const service = new PushNotificationService(
        sender,
        store,
        profiles((user, conversationId) => user === conversationId),
        'b75edf47-cadd-4fc6-a599-56a06d4c1d6c',
      );
      await service.initialize();
      await service.addSubscription('alice', device);
      await service.addSubscription('bob', device);
      await service.removeSubscription('alice', device.endpoint);

      const notification = { workspacePath: '/project', workspaceName: 'project', reason: 'idle' } as const;
      await service.notify({ ...notification, conversationId: 'alice' });
      expect(sender.calls).toHaveLength(0);
      await service.notify({ ...notification, conversationId: 'bob' });
      expect(sender.calls.map(({ subscription }) => subscription.endpoint)).toEqual([device.endpoint]);
      expect(JSON.parse(sender.calls[0].payload)).toMatchObject({ conversationId: 'b75edf47-cadd-4fc6-a599-56a06d4c1d6c~bob' });
    });

    it('notify() sends push to all subscriptions of a linked user', async () => {
      const sub1 = makeSubscription('https://push.example.com/1');
      const sub2 = makeSubscription('https://push.example.com/2');
      const { service, sender } = createService({ initial: [sub1, sub2] });
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'my-project',
        firstMessage: 'Hello world',
        conversationId: 'conversation-123',
        reason: 'idle',
      };

      await service.notify(payload);

      expect(sender.calls).toHaveLength(2);
      expect(sender.calls[0].subscription.endpoint).toBe('https://push.example.com/1');
      expect(sender.calls[1].subscription.endpoint).toBe('https://push.example.com/2');
    });

    it('notify() with no subscriptions succeeds silently', async () => {
      const { service, sender } = createService();
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'my-project',
        firstMessage: undefined,
        conversationId: 'conversation-456',
        reason: 'idle',
      };

      // Should not throw
      await service.notify(payload);

      expect(sender.calls).toHaveLength(0);
    });

    it('notify() removes subscriptions that get 410 response (expired) and persists', async () => {
      const sub1 = makeSubscription('https://push.example.com/active');
      const sub2 = makeSubscription('https://push.example.com/expired');
      const { service, store } = createService({
        initial: [sub1, sub2],
        senderHandler: (sub) => {
          if (sub.endpoint === 'https://push.example.com/expired') {
            return { statusCode: 410 };
          }
          return { statusCode: 201 };
        },
      });
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'test',
        firstMessage: 'hi',
        conversationId: 'conversation-789',
        reason: 'idle',
      };

      await service.notify(payload);

      // Expired subscription should be removed
      const subs = service.getSubscriptions();
      expect(subs).toHaveLength(1);
      expect(subs[0].endpoint).toBe('https://push.example.com/active');

      // Verify the removal was persisted
      const lastSave = store.saved.at(-1) ?? [];
      expect(lastSave).toHaveLength(1);
      expect(lastSave[0].endpoint).toBe('https://push.example.com/active');
    });

    it('notify() handles sender errors gracefully', async () => {
      const sub1 = makeSubscription('https://push.example.com/1');
      const sub2 = makeSubscription('https://push.example.com/2');
      let callCount = 0;
      const { service, sender } = createService({
        initial: [sub1, sub2],
        senderHandler: () => {
          callCount++;
          if (callCount === 1) {
            throw new Error('Network error');
          }
          return { statusCode: 201 };
        },
      });
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'test',
        firstMessage: 'hello',
        conversationId: 'conversation-err',
        reason: 'idle',
      };

      // Should not throw despite first subscription failing
      await service.notify(payload);

      // Should have attempted both subscriptions
      expect(sender.calls).toHaveLength(2);
    });

    it('payload JSON includes workspaceName, firstMessage, conversationId, and reason', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, sender } = createService({ initial: [sub] });
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'pimote',
        firstMessage: 'Fix the bug',
        conversationId: 'conversation-abc',
        reason: 'idle',
      };

      await service.notify(payload);

      expect(sender.calls).toHaveLength(1);
      const sentPayload = JSON.parse(sender.calls[0].payload);
      expect(sentPayload.workspaceName).toBe('pimote');
      expect(sentPayload.firstMessage).toBe('Fix the bug');
      expect(sentPayload.conversationId).toBe('conversation-abc');
      expect(sentPayload.reason).toBe('idle');
    });

    it('notify() skips delivery when suppression predicate returns true for conversationId', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, sender } = createService({ initial: [sub] });
      await service.initialize();

      const suppressed = new Set(['conversation-call-active']);
      service.setSuppressionPredicate((conversationId) => suppressed.has(conversationId));

      const suppressedPayload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'pimote',
        conversationId: 'conversation-call-active',
        reason: 'idle',
      };
      await service.notify(suppressedPayload);
      expect(sender.calls).toHaveLength(0);

      const allowedPayload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'pimote',
        conversationId: 'conversation-other',
        reason: 'idle',
      };
      await service.notify(allowedPayload);
      expect(sender.calls).toHaveLength(1);

      // Clearing the predicate (e.g. simulating call hangup wiring removal)
      // re-enables delivery for the previously-suppressed conversation.
      service.setSuppressionPredicate(undefined);
      await service.notify(suppressedPayload);
      expect(sender.calls).toHaveLength(2);
    });

    it('notify() resumes delivery once the predicate stops suppressing the conversation', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, sender } = createService({ initial: [sub] });
      await service.initialize();

      let callActive = true;
      service.setSuppressionPredicate((conversationId) => conversationId === 'conversation-x' && callActive);

      const payload: PushNotificationPayload = {
        workspacePath: '/home/user/project',
        workspaceName: 'pimote',
        conversationId: 'conversation-x',
        reason: 'idle',
      };

      await service.notify(payload);
      expect(sender.calls).toHaveLength(0);

      callActive = false; // call hangs up
      await service.notify(payload);
      expect(sender.calls).toHaveLength(1);
    });

    it('notify() sends download presentation metadata without a one-shot href', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, sender } = createService({ initial: [sub] });
      await service.initialize();

      await service.notify({
        workspaceName: 'project',
        workspacePath: '/home/user/project',
        conversationId: 'conversation-download',
        reason: 'download',
        download: { downloadId: 'opaque-1', filename: 'report.pdf', sizeBytes: 42 },
      });

      expect(sender.calls).toHaveLength(1);
      const sentPayload = JSON.parse(sender.calls[0].payload);
      expect(sentPayload).toMatchObject({
        reason: 'download',
        conversationId: 'conversation-download',
        download: { downloadId: 'opaque-1', filename: 'report.pdf', sizeBytes: 42 },
      });
      expect(JSON.stringify(sentPayload)).not.toContain('href');
    });

    it('notify() sends interaction payload correctly', async () => {
      const sub = makeSubscription('https://push.example.com/1');
      const { service, sender } = createService({ initial: [sub] });
      await service.initialize();

      const payload: PushNotificationPayload = {
        workspaceName: 'pimote',
        workspacePath: '/home/user/project',
        conversationId: 'conversation-int',
        conversationName: 'My Conversation',
        reason: 'interaction',
        interaction: {
          method: 'select',
          title: 'Pick one',
          options: ['a', 'b', 'c'],
        },
      };

      await service.notify(payload);

      expect(sender.calls).toHaveLength(1);
      const sentPayload = JSON.parse(sender.calls[0].payload);
      expect(sentPayload.reason).toBe('interaction');
      expect(sentPayload.conversationName).toBe('My Conversation');
      expect(sentPayload.interaction).toEqual({
        method: 'select',
        title: 'Pick one',
        options: ['a', 'b', 'c'],
      });
    });
  });
});
