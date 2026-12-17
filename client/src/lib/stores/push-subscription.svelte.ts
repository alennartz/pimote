import { connection } from './connection.svelte.js';

/** What the device needs before it can receive pushes. */
export type PushStatus =
  /** No service worker or PushManager in this browser. */
  | 'unsupported'
  /** This browser opted out and no longer has a subscription. */
  | 'disabled'
  /** Permission is `denied`. Only the browser's site settings can change it. */
  | 'blocked'
  /** Permission is `default`. A user gesture is required to prompt. */
  | 'needs-permission'
  /** Permission is granted but no subscription exists and creation failed. */
  | 'needs-subscription'
  /** The device has a live subscription. */
  | 'subscribed';

const RECHECK_INTERVAL_MS = 60_000;
// A PushManager subscription belongs to the origin, not the active Pimote profile.
const OPT_OUT_KEY = 'pimote:pushDisabled';

function readOptOut(): boolean {
  return localStorage.getItem(OPT_OUT_KEY) === 'true';
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchVapidPublicKey(): Promise<string> {
  const res = await fetch('/api/vapid-key');
  const body: unknown = await res.json();
  return isObject(body) && 'publicKey' in body && typeof body.publicKey === 'string' ? body.publicKey : '';
}

async function createSubscription(reg: ServiceWorkerRegistration): Promise<PushSubscription | null> {
  const publicKey = await fetchVapidPublicKey();
  if (readOptOut()) {
    return null;
  }
  if (!publicKey) {
    throw new Error('Server returned no VAPID key. Push notifications are not configured.');
  }
  return reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });
}

async function registerWithServer(subscription: PushSubscription): Promise<void> {
  const sub = subscription.toJSON();
  if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new Error('Push subscription returned incomplete data.');
  }
  const res = await connection.send({
    type: 'register_push',
    subscription: {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    },
  });
  if (!res.success) {
    throw new Error(res.error ?? 'register_push failed');
  }
}

async function unsubscribeBrowser(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) {
    return;
  }
  const subscription = await reg.pushManager.getSubscription();
  if (!subscription || !readOptOut()) {
    return;
  }

  // Unsubscribing locally works even offline. The server also prunes expired endpoints on delivery.
  if (connection.status === 'connected') {
    void connection.send({ type: 'unregister_push', endpoint: subscription.endpoint }).catch((error: unknown) => {
      console.warn('[pimote] unregister_push failed:', error);
    });
  }
  if (!(await subscription.unsubscribe()) && (await reg.pushManager.getSubscription())) {
    throw new Error('The browser still has an active subscription.');
  }
}

function isPushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

// Convert a VAPID key from base64 URL to an ArrayBuffer.
function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray.buffer;
}

export class PushSubscriptionStore {
  status: PushStatus | null = $state(null);
  error = $state('');
  optedOut = $state(false);
  changing = $state(false);

  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Run a refresh now, then on a timer and on tab visibility. Returns the stop function. */
  start(): () => void {
    const tick = () => void this.refresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === OPT_OUT_KEY || event.key === null) {
        void this.syncPreference();
      }
    };
    tick();
    this.timer = setInterval(tick, RECHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('storage', onStorage);
    navigator.serviceWorker?.addEventListener('controllerchange', tick);
    return () => {
      if (this.timer) {
        clearInterval(this.timer);
      }
      this.timer = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('storage', onStorage);
      navigator.serviceWorker?.removeEventListener('controllerchange', tick);
    };
  }

  /** Reconcile the browser subscription with this origin's current preference. */
  refresh(): Promise<void> {
    // Coalesce overlapping calls onto the run already in flight.
    this.inFlight ??= this.runRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runRefresh(): Promise<void> {
    try {
      if (!isPushSupported()) {
        this.status = 'unsupported';
        return;
      }
      const disabled = readOptOut();
      this.optedOut = disabled;
      if (disabled) {
        await unsubscribeBrowser();
        this.status = 'disabled';
        this.error = '';
        return;
      }
      const permission = Notification.permission;
      if (permission === 'denied') {
        this.status = 'blocked';
        return;
      }
      if (permission === 'default') {
        this.status = 'needs-permission';
        return;
      }

      // A missing worker must not block a later opt-out on serviceWorker.ready.
      // controllerchange refreshes once the worker claims this tab.
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg?.active) {
        this.status = 'needs-subscription';
        return;
      }
      let subscription = await reg.pushManager.getSubscription();
      if (!subscription && !readOptOut()) {
        subscription = await createSubscription(reg);
      }
      if (!subscription || readOptOut()) {
        return;
      }

      this.status = 'subscribed';
      this.error = '';
      if (connection.status === 'connected') {
        void registerWithServer(subscription).catch((error: unknown) => {
          console.warn('[pimote] register_push failed, will retry on next refresh:', error);
        });
      }
    } catch (error) {
      if (this.optedOut) {
        this.status = null;
        this.error = `Notifications may still arrive. ${errorMessage(error)}`;
      } else {
        this.status = 'needs-subscription';
        this.error = errorMessage(error);
      }
      console.error('[pimote] Push refresh failed:', error);
    }
  }

  private async syncPreference(): Promise<void> {
    // A pending subscribe() cannot be cancelled. Re-read PushManager after it
    // settles, even if another tab already checked and found no subscription.
    await this.inFlight;
    await this.refresh();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.changing) {
      return;
    }
    this.changing = true;
    this.error = '';
    try {
      if (enabled) {
        localStorage.removeItem(OPT_OUT_KEY);
      } else {
        localStorage.setItem(OPT_OUT_KEY, 'true');
      }
      this.optedOut = !enabled;
      if (enabled && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
      await this.syncPreference();
    } catch (error) {
      this.error = `Could not change browser notifications. ${errorMessage(error)}`;
    } finally {
      this.changing = false;
    }
  }
}

export const pushSubscription = new PushSubscriptionStore();
