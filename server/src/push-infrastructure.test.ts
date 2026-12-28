import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateVAPIDKeys, sendNotification, WebPushError } from 'web-push';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FilePushSubscriptionStore, migratePushSubscriptionStore, WebPushSender } from './push-infrastructure.js';

vi.mock(import('web-push'), async (importOriginal) => ({
  ...(await importOriginal()),
  sendNotification: vi.fn(),
}));

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pimote-push-store-'));
  vi.mocked(sendNotification).mockReset();
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('migratePushSubscriptionStore()', () => {
  it('moves the legacy file to the XDG state location when the new file is missing', async () => {
    const oldPath = join(tempDir, 'config', 'push-subscriptions.json');
    const newPath = join(tempDir, 'state', 'push-subscriptions.json');
    const payload = [{ endpoint: 'https://push.example.com/1', keys: { p256dh: 'k1', auth: 'a1' } }];

    await mkdir(join(tempDir, 'config'), { recursive: true });
    await writeFile(oldPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

    await migratePushSubscriptionStore(oldPath, newPath);

    await expect(readFile(newPath, 'utf8')).resolves.toContain('https://push.example.com/1');
    await expect(readFile(oldPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does nothing when the new file already exists', async () => {
    const oldPath = join(tempDir, 'config', 'push-subscriptions.json');
    const newPath = join(tempDir, 'state', 'push-subscriptions.json');

    await mkdir(join(tempDir, 'config'), { recursive: true });
    await mkdir(join(tempDir, 'state'), { recursive: true });
    await writeFile(oldPath, JSON.stringify([{ endpoint: 'https://push.example.com/old', keys: { p256dh: 'old', auth: 'old' } }]) + '\n', 'utf8');
    await writeFile(newPath, JSON.stringify([{ endpoint: 'https://push.example.com/new', keys: { p256dh: 'new', auth: 'new' } }]) + '\n', 'utf8');

    await migratePushSubscriptionStore(oldPath, newPath);

    await expect(readFile(newPath, 'utf8')).resolves.toContain('https://push.example.com/new');
    await expect(readFile(oldPath, 'utf8')).resolves.toContain('https://push.example.com/old');
  });
});

describe('WebPushSender', () => {
  const subscription = { endpoint: 'https://push.example.com/1', keys: { p256dh: 'key', auth: 'auth' } };

  function sender() {
    const keys = generateVAPIDKeys();
    return new WebPushSender(keys.publicKey, keys.privateKey, 'test@example.com');
  }

  it('returns the delivery status', async () => {
    vi.mocked(sendNotification).mockResolvedValue({ statusCode: 201, headers: {}, body: '' });
    await expect(sender().sendNotification(subscription, 'message', { TTL: 600 })).resolves.toMatchObject({ statusCode: 201 });
    expect(sendNotification).toHaveBeenCalledWith(subscription, 'message', { TTL: 600 });
  });

  it('returns an expired subscription status for pruning', async () => {
    vi.mocked(sendNotification).mockRejectedValue(new WebPushError('Gone', 410, {}, '', subscription.endpoint));
    await expect(sender().sendNotification(subscription, 'message', { TTL: 600 })).resolves.toMatchObject({ statusCode: 410 });
  });

  it('preserves transport failures', async () => {
    const error = new Error('Connection failed');
    vi.mocked(sendNotification).mockRejectedValue(error);
    await expect(sender().sendNotification(subscription, 'message', { TTL: 600 })).rejects.toBe(error);
  });
});

describe('FilePushSubscriptionStore', () => {
  it('ignores legacy subscriptions without a user', async () => {
    const filePath = join(tempDir, 'push-subscriptions.json');
    const legacy = { endpoint: 'https://push.example.com/old', keys: { p256dh: 'k1', auth: 'a1' } };
    const registered = { endpoint: 'https://push.example.com/new', keys: { p256dh: 'k2', auth: 'a2' }, user: 'alice' };
    await writeFile(filePath, JSON.stringify([legacy, registered]));

    const store = new FilePushSubscriptionStore(filePath);
    await expect(store.load()).resolves.toEqual([registered]);
  });

  it('saves into a nested state directory and reloads the same subscriptions', async () => {
    const filePath = join(tempDir, 'state', 'pimote', 'push-subscriptions.json');
    const store = new FilePushSubscriptionStore(filePath);
    const subscriptions = [{ endpoint: 'https://push.example.com/1', keys: { p256dh: 'k1', auth: 'a1' }, user: 'alice' }];

    await store.save(subscriptions);

    await expect(store.load()).resolves.toEqual(subscriptions);
  });
});
