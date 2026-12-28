import { readFile, writeFile, mkdir, rename, copyFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sendNotification, setVapidDetails, WebPushError } from 'web-push';
import type { PushDelivery, PushSubscription, PushSubscriptionRecord, SubscriptionStore, PushSender } from './push-notification.js';

function isStoredSubscription(value: unknown): value is PushSubscription & { user?: string } {
  if (typeof value !== 'object' || value === null || !('endpoint' in value) || !('keys' in value)) {
    return false;
  }
  const keys = value.keys;
  return (
    typeof value.endpoint === 'string' &&
    (!('user' in value) || (typeof value.user === 'string' && value.user.length > 0)) &&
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
  private pendingSave = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<Array<PushSubscriptionRecord>> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every(isStoredSubscription)) {
        return parsed.filter((record): record is PushSubscriptionRecord => record.user !== undefined);
      }
      throw new Error('Push subscription file must contain valid subscription records');
    } catch (error: unknown) {
      if (hasErrorCode(error, 'ENOENT')) {
        return [];
      }
      throw new Error('Failed to load push subscriptions', { cause: error });
    }
  }

  save(subscriptions: Array<PushSubscriptionRecord>): Promise<void> {
    const contents = JSON.stringify(subscriptions, null, 2) + '\n';
    const write = async () => {
      try {
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmpPath = this.filePath + '.tmp';
        await writeFile(tmpPath, contents, 'utf8');
        await rename(tmpPath, this.filePath);
      } catch (error) {
        throw new Error('Failed to save push subscriptions', { cause: error });
      }
    };
    this.pendingSave = this.pendingSave.then(write, write);
    return this.pendingSave;
  }
}

export class WebPushSender implements PushSender {
  constructor(vapidPublicKey: string, vapidPrivateKey: string, vapidEmail: string) {
    setVapidDetails('mailto:' + vapidEmail, vapidPublicKey, vapidPrivateKey);
  }

  updateVapidDetails(vapidPublicKey: string, vapidPrivateKey: string, vapidEmail: string): void {
    setVapidDetails('mailto:' + vapidEmail, vapidPublicKey, vapidPrivateKey);
  }

  async sendNotification(subscription: PushSubscription, payload: string, options: PushDelivery): Promise<{ statusCode: number }> {
    try {
      const response = await sendNotification(subscription, payload, options);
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
