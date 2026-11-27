import { readFile, writeFile, mkdir, rename, copyFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import webpush from 'web-push';
import type { PushSubscriptionRecord, SubscriptionStore, PushSender } from './push-notification.js';

const WebPushError = webpush.WebPushError;

function isPushSubscriptionRecord(value: unknown): value is PushSubscriptionRecord {
  if (typeof value !== 'object' || value === null || !('endpoint' in value) || !('keys' in value)) {
    return false;
  }
  const keys = value.keys;
  return (
    typeof value.endpoint === 'string' &&
    typeof keys === 'object' &&
    keys !== null &&
    'p256dh' in keys &&
    'auth' in keys &&
    typeof keys.p256dh === 'string' &&
    typeof keys.auth === 'string'
  );
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (error: unknown) {
    if (hasErrorCode(error, 'ENOENT')) {
      return false;
    }
    throw error;
  }
}

export async function migratePushSubscriptionStore(oldPath: string, newPath: string): Promise<void> {
  if (oldPath === newPath) {
    return;
  }
  if (await exists(newPath)) {
    return;
  }
  if (!(await exists(oldPath))) {
    return;
  }

  await mkdir(dirname(newPath), { recursive: true });

  try {
    await rename(oldPath, newPath);
  } catch (error: unknown) {
    if (hasErrorCode(error, 'EXDEV')) {
      await copyFile(oldPath, newPath);
      await unlink(oldPath);
      return;
    }
    throw new Error('Failed to migrate push subscriptions', { cause: error });
  }
}

export class FilePushSubscriptionStore implements SubscriptionStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<Array<PushSubscriptionRecord>> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every(isPushSubscriptionRecord)) {
        return parsed;
      }
      throw new Error('Push subscription file must contain valid subscription records');
    } catch (error: unknown) {
      if (hasErrorCode(error, 'ENOENT')) {
        return [];
      }
      throw new Error('Failed to load push subscriptions', { cause: error });
    }
  }

  async save(subscriptions: Array<PushSubscriptionRecord>): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = this.filePath + '.tmp';
      await writeFile(tmpPath, JSON.stringify(subscriptions, null, 2) + '\n', 'utf8');
      await rename(tmpPath, this.filePath);
    } catch {
      throw new Error('Failed to save push subscriptions');
    }
  }
}

export class WebPushSender implements PushSender {
  constructor(vapidPublicKey: string, vapidPrivateKey: string, vapidEmail: string) {
    webpush.setVapidDetails('mailto:' + vapidEmail, vapidPublicKey, vapidPrivateKey);
  }

  updateVapidDetails(vapidPublicKey: string, vapidPrivateKey: string, vapidEmail: string): void {
    webpush.setVapidDetails('mailto:' + vapidEmail, vapidPublicKey, vapidPrivateKey);
  }

  async sendNotification(subscription: PushSubscriptionRecord, payload: string): Promise<{ statusCode: number }> {
    try {
      const response = await webpush.sendNotification(subscription, payload);
      return { statusCode: response.statusCode };
    } catch (error) {
      // web-push rejects with a WebPushError for any non-2xx status (including
      // 404/410 for dead subscriptions). Surface the status code so callers can
      // prune expired subscriptions; rethrow anything that isn't an HTTP error.
      if (error instanceof WebPushError) {
        return { statusCode: error.statusCode };
      }
      throw error;
    }
  }
}
