/// <reference lib="webworker" />

// `renotify` is part of the Notification spec but missing from TypeScript's DOM lib.
// Augment NotificationOptions so showNotification() accepts it without error.
declare global {
  interface NotificationOptions {
    renotify?: boolean;
  }
}

import { clientsClaim } from 'workbox-core';
import { precacheAndRoute } from 'workbox-precaching';
import { planDownloadPushDelivery } from './lib/download-push.js';
import type { DownloadPushPayload } from './lib/download-push.js';

declare let self: ServiceWorkerGlobalScope;

// Activate immediately without delaying service-worker event registration.
// oxlint-disable-next-line unicorn/prefer-top-level-await -- install must keep registering handlers while skipWaiting settles.
void self.skipWaiting().catch((error: unknown) => {
  console.error('[ServiceWorker] Failed to skip waiting:', error);
});
clientsClaim();

// No precaching or routing — the app requires a network connection.
// The service worker exists solely for push notifications.
// Workbox injectManifest requires this token to exist; precacheAndRoute is a no-op with an empty manifest.
precacheAndRoute(self.__WB_MANIFEST);

// --- Client focus tracking (Windows workaround) ---
// On desktop Chrome (Windows), WindowClient.focused is unreliable in push
// event handlers — it returns false even when the tab is active and focused.
// The client sends focus_state messages on focus/blur/visibilitychange so the
// SW has an accurate picture. Default to false (show notification) if the SW
// restarts and loses state — that's the safe fallback.
const isWindows = /Windows/.test(self.navigator.userAgent);
let clientHasFocus = false;

interface ClientFocusState {
  hasFocus: boolean;
  connectionReady: boolean;
  subscribedSessionIds: Array<string>;
}

// Keep state per WindowClient: a focused tab can be reconnecting while another
// tab is subscribed and healthy, and a download push must only be suppressed
// when the focused client can actually receive that session's live event.
const clientFocusStates = new Map<string, ClientFocusState>();
let lastFocusState: ClientFocusState | null = null;

self.addEventListener('message', (event) => {
  const data: unknown = event.data;
  if (isFocusStateMessageCandidate(data) && 'type' in data && data.type === 'focus_state') {
    const state: ClientFocusState = {
      hasFocus: data.hasFocus === true,
      connectionReady: data.connectionReady === true,
      subscribedSessionIds:
        'subscribedSessionIds' in data && Array.isArray(data.subscribedSessionIds) ? data.subscribedSessionIds.filter((id): id is string => typeof id === 'string') : [],
    };
    clientHasFocus = state.hasFocus;
    lastFocusState = state;

    const source = event.source;
    const sourceId = source && 'id' in source && typeof source.id === 'string' ? source.id : undefined;
    if (sourceId) {
      clientFocusStates.set(sourceId, state);
    }
  }
});

// --- Web Share Target ---
// When the OS shares files to Pimote, it POSTs to /_share.
// We intercept here, stash images in a temporary cache, and either
// post them to an existing client or redirect so the app picks them up on load.

const SHARE_CACHE = 'pimote-share-target';

interface PushPayloadCandidate {
  projectName?: unknown;
  folderPath?: unknown;
  sessionId?: unknown;
  sessionName?: unknown;
  firstMessage?: unknown;
  reason?: unknown;
  lastAgentMessage?: unknown;
  interaction?: unknown;
  download?: unknown;
  method?: unknown;
  title?: unknown;
  options?: unknown;
  message?: unknown;
  openDownloads?: unknown;
}

interface FocusStateMessageCandidate {
  type?: unknown;
  hasFocus?: unknown;
  connectionReady?: unknown;
  subscribedSessionIds?: unknown;
}

interface DownloadCandidate {
  downloadId?: unknown;
  filename?: unknown;
  sizeBytes?: unknown;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isPushPayloadCandidate(value: unknown): value is PushPayloadCandidate {
  return isObject(value);
}

function isFocusStateMessageCandidate(value: unknown): value is FocusStateMessageCandidate {
  return isObject(value);
}

function isDownloadCandidate(value: unknown): value is DownloadCandidate {
  return isObject(value);
}

interface PushNotificationData {
  projectName?: string;
  folderPath?: string;
  sessionId?: string;
  sessionName?: string;
  firstMessage?: string;
  reason?: string;
  lastAgentMessage?: string;
  interaction?: { method: string; title: string; options?: Array<string>; message?: string };
  download?: unknown;
}

type PushStringField = 'projectName' | 'folderPath' | 'sessionId' | 'sessionName' | 'firstMessage' | 'reason' | 'lastAgentMessage' | 'method' | 'title' | 'message';

function stringField(record: PushPayloadCandidate, key: PushStringField): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function stringArrayField(record: PushPayloadCandidate, key: 'options'): Array<string> | undefined {
  const value = record[key];
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : undefined;
}

function parsePushNotificationData(value: unknown): PushNotificationData {
  // oxlint-disable-next-line quality/no-known-value-widening -- parse untrusted push JSON at the service-worker boundary.
  if (!isPushPayloadCandidate(value)) {
    return { projectName: 'Pimote', sessionId: '' };
  }
  const data: PushNotificationData = {};
  for (const key of ['projectName', 'folderPath', 'sessionId', 'sessionName', 'firstMessage', 'reason', 'lastAgentMessage'] as const) {
    const field = stringField(value, key);
    if (field !== undefined) {
      data[key] = field;
    }
  }
  if (isPushPayloadCandidate(value.interaction)) {
    const method = stringField(value.interaction, 'method');
    const title = stringField(value.interaction, 'title');
    if (method !== undefined && title !== undefined) {
      const interaction: NonNullable<PushNotificationData['interaction']> = { method, title };
      const options = stringArrayField(value.interaction, 'options');
      const message = stringField(value.interaction, 'message');
      if (options !== undefined) {
        interaction.options = options;
      }
      if (message !== undefined) {
        interaction.message = message;
      }
      data.interaction = interaction;
    }
  }
  if (Object.hasOwn(value, 'download')) {
    data.download = value.download;
  }
  return data;
}

/** Share-target file entries arrive as File objects; form fields arrive as strings. */
function isFileEntry(value: FormDataEntryValue): value is File {
  return typeof value === 'object' && value !== null && typeof value.name === 'string' && typeof value.arrayBuffer === 'function';
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/_share' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
  }
});

async function handleShareTarget(request: Request): Promise<Response> {
  const formData = await request.formData();
  const files = formData.getAll('images').filter(isFileEntry);

  if (files.length === 0) {
    return Response.redirect('/', 303);
  }

  // Try to post directly to an already-open client
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (clients.length > 0) {
    // Convert files to base64 data URIs in the SW
    const dataUris: Array<string> = [];
    for (const file of files) {
      const buffer = await file.arrayBuffer();
      const base64 = arrayBufferToBase64(buffer);
      dataUris.push(`data:${file.type};base64,${base64}`);
    }

    const target = clients.find((c) => c.focused) ?? clients[0];
    target.postMessage({ type: 'share_images', images: dataUris });

    // Focus the existing client instead of opening a new tab
    if ('focus' in target) {
      await target.focus();
    }
    // Return a minimal response — the OS will close the share sheet.
    // A redirect here would open a duplicate tab on some browsers.
    return new Response('', { status: 204 });
  }

  // No client open — stash in cache and redirect to the app
  const cache = await caches.open(SHARE_CACHE);
  const dataUris: Array<string> = [];
  for (const file of files) {
    const buffer = await file.arrayBuffer();
    const base64 = arrayBufferToBase64(buffer);
    dataUris.push(`data:${file.type};base64,${base64}`);
  }
  await cache.put(
    '/_share/pending',
    new Response(JSON.stringify(dataUris), {
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  return Response.redirect('/?share=pending', 303);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// --- Push notifications ---

/** Runtime check for the download-only push payload the server sends. */
function isDownloadPushPayload(value: PushNotificationData): value is DownloadPushPayload {
  if (value.reason !== 'download' || typeof value.sessionId !== 'string' || typeof value.folderPath !== 'string') {
    return false;
  }
  const download = value.download;
  return (
    isDownloadCandidate(download) &&
    'downloadId' in download &&
    typeof download.downloadId === 'string' &&
    'filename' in download &&
    typeof download.filename === 'string' &&
    'sizeBytes' in download &&
    typeof download.sizeBytes === 'number'
  );
}

self.addEventListener('push', (event) => {
  // oxlint-disable-next-line quality/no-known-value-widening -- push JSON is untrusted until parsed.
  let rawData: unknown;
  try {
    rawData = event.data?.json();
  } catch {
    // oxlint-disable-next-line quality/no-known-value-widening -- preserve the unknown input type for the boundary parser.
    rawData = { projectName: 'Pimote', sessionId: '' };
  }
  const data = parsePushNotificationData(rawData);

  const title = data.sessionName || data.firstMessage || data.projectName || 'Pimote';

  let body: string;
  if (data.reason === 'interaction' && data.interaction) {
    const { method, title: interactionTitle, options, message: interactionMessage } = data.interaction;
    if (method === 'select' && options?.length) {
      body = `${interactionTitle}\n${options.map((o: string, i: number) => `${i + 1}. ${o}`).join('\n')}`;
    } else if (method === 'confirm' && interactionMessage) {
      body = `${interactionTitle}: ${interactionMessage}`;
    } else {
      body = interactionTitle;
    }
  } else {
    // idle
    body = data.lastAgentMessage || (data.firstMessage ? `Session idle: ${data.firstMessage}` : 'Session has finished working');
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      // On Windows, use the client-reported focus state (client.focused is
      // broken in push handlers on desktop Chrome). On other platforms,
      // use the native client.focused which works correctly.
      const appInFocus = isWindows ? clientHasFocus : clients.some((c) => c.focused);

      if (isDownloadPushPayload(data)) {
        // Suppress only when a focused window has a ready WebSocket and this
        // session is subscribed on that socket. A focused-but-reconnecting tab
        // otherwise loses the only actionable offer notification.
        const downloadSessionId = data.sessionId;
        const focusedReadyForDownload = clients.some((client) => {
          const state = clientFocusStates.get(client.id) ?? (clients.length === 1 ? lastFocusState : null);
          const focused = isWindows ? state?.hasFocus === true : client.focused;
          return focused && state?.connectionReady === true && state.subscribedSessionIds.includes(downloadSessionId);
        });

        // A live download_update owns the focused-client toast only when the
        // above readiness check succeeds. Background delivery opens the
        // session-local inbox; it never carries or follows the one-shot URL.
        const delivery = planDownloadPushDelivery({
          payload: data,
          appInFocus: focusedReadyForDownload,
        });
        if (delivery.kind === 'none') {
          return;
        }

        return self.registration.showNotification(delivery.title, {
          body: delivery.body,
          data: delivery.data,
          icon: '/pwa/icon-192.png',
          badge: '/pwa/badge-96.png',
          tag: delivery.tag,
          renotify: true,
        });
      }

      if (appInFocus && clients.length > 0) {
        // In-app: post message to client for in-app handling
        const target = clients.find((c) => c.focused) ?? clients[0];
        target.postMessage({
          type: 'push_notification',
          title,
          body,
          sessionId: data.sessionId,
          folderPath: data.folderPath,
          reason: data.reason,
          interaction: data.interaction,
        });
      } else {
        // Out-of-app: show OS notification
        return self.registration.showNotification(title, {
          body,
          data: { sessionId: data.sessionId, folderPath: data.folderPath },
          icon: '/pwa/icon-192.png',
          badge: '/pwa/badge-96.png',
          tag: `pimote-${data.sessionId}`,
          renotify: true,
        });
      }
    }),
  );
});

/** Notification-click payload posted to the app window. The receiver
 *  narrows it at runtime, so this type is the owner contract. */
interface NotificationClickMessage {
  type: 'notification_click';
  sessionId: string;
  folderPath?: string;
  openDownloads?: boolean;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notificationData: unknown = event.notification.data;
  const data: PushPayloadCandidate = isPushPayloadCandidate(notificationData) ? notificationData : {};
  const sessionId = stringField(data, 'sessionId');
  const folderPath = stringField(data, 'folderPath');
  const openDownloads = data.openDownloads === true;

  event.waitUntil(
    // includeUncontrolled matches windows this worker isn't controlling yet
    // (first load before activation, or pages left on a previous worker after
    // a skipWaiting update) — without it an already-open app is invisible here
    // and a duplicate window gets opened instead of routing the existing one.
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      if (clients.length > 0) {
        const client = clients.find((c) => c.focused) ?? clients[0];
        void client.focus().catch((error: unknown) => {
          console.warn('[ServiceWorker] Failed to focus notification target:', error);
        });
        if (sessionId) {
          const clickMessage: NotificationClickMessage = { type: 'notification_click', sessionId };
          if (folderPath !== undefined) {
            clickMessage.folderPath = folderPath;
          }
          if (openDownloads) {
            clickMessage.openDownloads = true;
          }
          client.postMessage(clickMessage);
        }
        return;
      }

      const params = new URLSearchParams();
      if (sessionId) {
        params.set('sessionId', sessionId);
      }
      if (folderPath) {
        params.set('folderPath', folderPath);
      }
      if (openDownloads) {
        params.set('openDownloads', 'true');
      }
      const query = params.toString();
      return self.clients.openWindow(query ? `/?${query}` : '/');
    }),
  );
});
