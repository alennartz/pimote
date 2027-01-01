/// <reference lib="webworker" />

import { clientsClaim } from 'workbox-core';
import { isNotificationSnapshot, isNotificationState, NotificationTray } from './lib/notification-tray.js';
import type { NotificationSnapshot } from './lib/notification-tray.js';
import { planDownloadPushDelivery } from './lib/download-push.js';
import type { DownloadPushPayload } from './lib/download-push.js';

declare let self: ServiceWorkerGlobalScope;

// Activate immediately without delaying service-worker event registration.
// oxlint-disable-next-line unicorn/prefer-top-level-await -- install must keep registering handlers while skipWaiting settles.
void self.skipWaiting().catch((error: unknown) => {
  console.error('[ServiceWorker] Failed to skip waiting:', error);
});
clientsClaim();
const tray = new NotificationTray(self.registration);

// Client focus tracking (Windows workaround)
// On desktop Chrome (Windows), WindowClient.focused is unreliable in push
// event handlers — it returns false even when the tab is active and focused.
// The client sends focus_state messages on focus/blur/visibilitychange so the
// SW has an accurate picture. Default to false (show notification) if the SW
// restarts and loses state — that's the safe fallback.
const isWindows = /Windows/.test(self.navigator.userAgent);

interface ClientFocusState {
  user: string;
  viewedConversationId: string | null;
  hasFocus: boolean;
  connectionReady: boolean;
  subscribedConversationIds: Array<string>;
}

// Keep state per WindowClient: a focused tab can be reconnecting while another
// tab is subscribed and healthy, and a download push must only be suppressed
// when the focused client can actually receive that conversation's live event.
const clientFocusStates = new Map<string, ClientFocusState>();

function pruneExpired(event: ExtendableEvent) {
  const task = tray.pruneIfDue();
  if (task) {
    event.waitUntil(task);
  }
}

self.addEventListener('activate', pruneExpired);
self.addEventListener('notificationclose', pruneExpired);

self.addEventListener('message', (event) => {
  const data: unknown = event.data;
  if (isNotificationState(data)) {
    event.waitUntil(tray.reconcile(data));
    return;
  }
  pruneExpired(event);
  if (isFocusStateMessageCandidate(data) && 'type' in data && data.type === 'focus_state') {
    const source = event.source;
    if (!source || !('id' in source) || typeof source.id !== 'string') {
      return;
    }
    if (typeof data.user !== 'string') {
      clientFocusStates.delete(source.id);
      return;
    }
    clientFocusStates.set(source.id, {
      user: data.user,
      viewedConversationId: typeof data.viewedConversationId === 'string' ? data.viewedConversationId : null,
      hasFocus: data.hasFocus === true,
      connectionReady: data.connectionReady === true,
      subscribedConversationIds:
        'subscribedConversationIds' in data && Array.isArray(data.subscribedConversationIds)
          ? data.subscribedConversationIds.filter((id): id is string => typeof id === 'string')
          : [],
    });
  }
});

// Web Share Target
// When the OS shares files to Pimote, it POSTs to /_share.
// Keep the payload with the share navigation, not with another open window.

const SHARE_CACHE = 'pimote-share-target';

interface PushPayloadCandidate {
  user?: unknown;
  notificationId?: unknown;
  sentAt?: unknown;
  expiresAt?: unknown;
  state?: unknown;
  workspaceName?: unknown;
  workspacePath?: unknown;
  conversationId?: unknown;
  conversationName?: unknown;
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
  user?: unknown;
  viewedConversationId?: unknown;
  hasFocus?: unknown;
  connectionReady?: unknown;
  subscribedConversationIds?: unknown;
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
  user?: string;
  notificationId?: number;
  sentAt?: number;
  expiresAt?: number;
  state?: NotificationSnapshot;
  workspaceName?: string;
  workspacePath?: string;
  conversationId?: string;
  conversationName?: string;
  firstMessage?: string;
  reason?: string;
  lastAgentMessage?: string;
  interaction?: { method: string; title: string; options?: Array<string>; message?: string };
  download?: unknown;
}

type PushStringField =
  'user' | 'workspaceName' | 'workspacePath' | 'conversationId' | 'conversationName' | 'firstMessage' | 'reason' | 'lastAgentMessage' | 'method' | 'title' | 'message';

function stringField(record: PushPayloadCandidate, key: PushStringField): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function stringArrayField(record: PushPayloadCandidate, key: 'options'): Array<string> | undefined {
  const value = record[key];
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : undefined;
}

function parsePushNotificationData(value: unknown): PushNotificationData {
  if (!isPushPayloadCandidate(value)) {
    return { workspaceName: 'Pimote', conversationId: '' };
  }
  const data: PushNotificationData = {};
  for (const key of ['notificationId', 'sentAt', 'expiresAt'] as const) {
    const field = value[key];
    if (typeof field === 'number' && Number.isSafeInteger(field)) {
      data[key] = field;
    }
  }
  if (isNotificationSnapshot(value.state)) {
    data.state = value.state;
  }
  for (const key of ['user', 'workspaceName', 'workspacePath', 'conversationId', 'conversationName', 'firstMessage', 'reason', 'lastAgentMessage'] as const) {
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
  pruneExpired(event);
  const url = new URL(event.request.url);
  if (url.pathname === '/_share' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
  }
});

async function handleShareTarget(request: Request): Promise<Response> {
  const formData = await request.formData();
  // Previously installed manifests still post their files under "images".
  const files = [...formData.values()].filter(isFileEntry);
  const app = new URL('/', request.url);

  if (files.length === 0) {
    return Response.redirect(app, 303);
  }

  // Concurrent shares must not overwrite one another.
  const cache = await caches.open(SHARE_CACHE);
  const shareId = crypto.randomUUID();
  await cache.put(`/_share/${shareId}`, new Response(formData));
  app.searchParams.set('share', shareId);
  return Response.redirect(app, 303);
}

// Push notifications

/** Runtime check for the download-only push payload the server sends. */
function isDownloadPushPayload(value: PushNotificationData): value is DownloadPushPayload {
  if (value.reason !== 'download' || typeof value.conversationId !== 'string' || typeof value.workspacePath !== 'string') {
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
  let rawData: unknown;
  try {
    rawData = event.data?.json();
  } catch {
    // oxlint-disable-next-line quality/no-known-value-widening -- preserve the unknown input type for the boundary parser.
    rawData = { workspaceName: 'Pimote', conversationId: '' };
  }
  const data = parsePushNotificationData(rawData);

  const title = data.conversationName || data.firstMessage || data.workspaceName || 'Pimote';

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
    body = data.lastAgentMessage || (data.firstMessage ? `Conversation idle: ${data.firstMessage}` : 'Conversation has finished working');
  }

  event.waitUntil(
    tray.deliver(data, async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const target = clients.find((client) => {
        const state = clientFocusStates.get(client.id);
        return (
          state?.hasFocus &&
          (isWindows || client.focused) &&
          client.visibilityState === 'visible' &&
          state.connectionReady &&
          state.user === data.user &&
          data.conversationId &&
          state.viewedConversationId === data.conversationId &&
          state.subscribedConversationIds.includes(data.conversationId)
        );
      });

      if (isDownloadPushPayload(data)) {
        // A live download_update owns the focused-client toast only when the
        // above readiness check succeeds. Background delivery opens the
        // conversation-local inbox; it never carries or follows the one-shot URL.
        const delivery = planDownloadPushDelivery({
          payload: data,
          appInFocus: !!target,
        });
        return delivery.kind === 'system' ? delivery : undefined;
      }

      if (target) {
        return () =>
          target.postMessage({
            type: 'push_notification',
            user: data.user,
            title,
            body,
            conversationId: data.conversationId,
            workspacePath: data.workspacePath,
            reason: data.reason,
            interaction: data.interaction,
          });
      }
      return { title, body, data: { conversationId: data.conversationId, workspacePath: data.workspacePath } };
    }),
  );
});

/** Notification-click payload posted to the app window. The receiver
 *  narrows it at runtime, so this type is the owner contract. */
interface NotificationClickMessage {
  type: 'notification_click';
  user?: string;
  conversationId: string;
  workspacePath?: string;
  openDownloads?: boolean;
}

self.addEventListener('notificationclick', (event) => {
  event.waitUntil(handleNotificationClick(event.notification));
});

async function handleNotificationClick(notification: Notification) {
  if (!(await tray.consumeClick(notification))) {
    return;
  }
  const notificationData: unknown = notification.data;
  const data: PushPayloadCandidate = isPushPayloadCandidate(notificationData) ? notificationData : {};
  const user = stringField(data, 'user');
  const conversationId = stringField(data, 'conversationId');
  const workspacePath = stringField(data, 'workspacePath');
  const openDownloads = data.openDownloads === true;

  // includeUncontrolled matches windows this worker isn't controlling yet
  // (first load before activation, or pages left on a previous worker after
  // a skipWaiting update) — without it an already-open app is invisible here
  // and a duplicate window gets opened instead of routing the existing one.
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const matches = clients.filter((client) => user === undefined || clientFocusStates.get(client.id)?.user === user);
  const targets = matches.length ? matches : clients.filter((client) => !clientFocusStates.has(client.id));
  const client = targets.find((target) => target.focused) ?? targets[0];
  if (client) {
    void client.focus().catch((error: unknown) => {
      console.warn('[ServiceWorker] Failed to focus notification target:', error);
    });
    if (conversationId) {
      const clickMessage: NotificationClickMessage = { type: 'notification_click', user, conversationId };
      if (workspacePath !== undefined) {
        clickMessage.workspacePath = workspacePath;
      }
      if (openDownloads) {
        clickMessage.openDownloads = true;
      }
      client.postMessage(clickMessage);
    }
    return;
  }

  const params = new URLSearchParams();
  if (user !== undefined) {
    params.set('notificationUser', user);
  }
  if (clients.length) {
    // Every open window explicitly belongs to another profile.
    return self.clients.openWindow(`/?${params}`);
  }
  if (conversationId) {
    params.set('conversationId', conversationId);
  }
  if (workspacePath) {
    params.set('workspacePath', workspacePath);
  }
  if (openDownloads) {
    params.set('openDownloads', 'true');
  }
  const query = params.toString();
  return self.clients.openWindow(query ? `/?${query}` : '/');
}
