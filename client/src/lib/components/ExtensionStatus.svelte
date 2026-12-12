<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { widgetLinesToCard } from '#lib/widget-cards.js';
  import type { ExtensionUiRequestEvent } from '@pimote/shared';
  import AnsiText from './AnsiText.svelte';

  // Extensions assume a terminal and may emit ANSI color codes in status text.
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import Info from '@lucide/svelte/icons/info';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

  // Status entries (sessionId → key → text) and notify banners are scoped
  // per session. Every extension_ui_request carries the owning session's id;
  // without this scoping a banner from a background session (e.g. its quota
  // notice) would render on whichever session is currently viewed.
  let statuses = new SvelteMap<string, SvelteMap<string, string>>();

  // Notifications with auto-dismiss
  interface Notification {
    id: number;
    sessionId: string;
    text: string;
    notificationType: 'info' | 'warning' | 'error';
  }
  let notifications: Notification[] = $state([]);
  let nextNotifId = 0;

  function addNotification(sessionId: string, text: string, type: 'info' | 'warning' | 'error' = 'info') {
    const id = nextNotifId++;
    notifications = [...notifications, { id, sessionId, text, notificationType: type }];
    setTimeout(() => {
      notifications = notifications.filter((n) => n.id !== id);
    }, 5000);
  }

  function dismissNotification(id: number) {
    notifications = notifications.filter((n) => n.id !== id);
  }

  function clearSession(sessionId: string) {
    statuses.delete(sessionId);
    notifications = notifications.filter((n) => n.sessionId !== sessionId);
  }

  onMount(() => {
    const unsubscribeEvents = connection.onEvent((event) => {
      if (event.type === 'session_closed') {
        clearSession(event.sessionId);
        return;
      }
      if (event.type === 'session_replaced') {
        clearSession(event.oldSessionId);
        return;
      }
      if (event.type !== 'extension_ui_request') return;
      const req = event as ExtensionUiRequestEvent;

      if (req.method === 'setStatus') {
        const key = req.key as string;
        const text = req.text as string | undefined;
        let sessionStatuses = statuses.get(req.sessionId);
        if (!sessionStatuses) {
          sessionStatuses = new SvelteMap<string, string>();
          statuses.set(req.sessionId, sessionStatuses);
        }
        if (text) {
          sessionStatuses.set(key, text);
        } else {
          sessionStatuses.delete(key);
          if (sessionStatuses.size === 0) statuses.delete(req.sessionId);
        }
      } else if (req.method === 'setWidget') {
        const key = req.key as string;
        const lines = req.lines as string[] | undefined;
        const targetSessionId = req.sessionId as string | undefined;
        if (targetSessionId) {
          const session = sessionRegistry.sessions[targetSessionId];
          if (session) {
            if (lines && lines.length > 0) {
              session.widgetCards[key] = widgetLinesToCard(key, lines);
            } else {
              delete session.widgetCards[key];
            }
            if (targetSessionId === sessionRegistry.viewedSessionId) {
              sessionRegistry.syncViewedPanelStore();
            }
          }
        }
      } else if (req.method === 'notify') {
        const text = (req.text as string) ?? (req.message as string) ?? '';
        const type = (req.notifyType as 'info' | 'warning' | 'error') ?? (req.notificationType as 'info' | 'warning' | 'error') ?? 'info';
        addNotification(req.sessionId, text, type);
      } else if (req.method === 'setEditorText') {
        const text = (req.text as string) ?? '';
        const targetSessionId = req.sessionId as string | undefined;
        if (targetSessionId) {
          sessionRegistry.setDraftText(targetSessionId, text);
        }
      } else if (req.method === 'setTitle') {
        const title = (req.title as string) ?? '';
        const targetSessionId = req.sessionId as string | undefined;
        if (targetSessionId) {
          const session = sessionRegistry.sessions[targetSessionId];
          if (session) {
            session.extensionTitle = title || null;
          }
        }
      }
    });
    const unsubscribeUnavailable = connection.onSessionUnavailable?.((sessionId) => {
      clearSession(sessionId);
    });
    return () => {
      unsubscribeEvents();
      unsubscribeUnavailable?.();
    };
  });

  const statusEntries = $derived.by(() => {
    const surfaceId = sessionRegistry.viewedSurfaceSessionId;
    if (!surfaceId) return [];
    return [...(statuses.get(surfaceId)?.entries() ?? [])];
  });

  const visibleNotifications = $derived.by(() => {
    const surfaceId = sessionRegistry.viewedSurfaceSessionId;
    if (!surfaceId) return [];
    return notifications.filter((n) => n.sessionId === surfaceId);
  });
</script>

<!-- Status bar -->
{#if statusEntries.length > 0}
  <div class="border-border bg-muted/50 text-muted-foreground flex items-center gap-3 border-t px-4 py-1.5 text-xs">
    {#each statusEntries as [key, text] (key)}
      <span class="truncate"><AnsiText {text} /></span>
    {/each}
  </div>
{/if}

<!-- Toast notifications -->
{#if visibleNotifications.length > 0}
  <div class="pointer-events-none fixed top-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
    {#each visibleNotifications as notif (notif.id)}
      <button
        class="pointer-events-auto flex items-center gap-2 rounded-lg border px-4 py-2.5 text-sm shadow-lg transition-opacity
					{notif.notificationType === 'error'
          ? 'border-destructive/30 bg-destructive/10 text-foreground'
          : notif.notificationType === 'warning'
            ? 'border-warning/30 bg-warning/10 text-foreground'
            : 'border-border bg-background text-foreground'}"
        onclick={() => dismissNotification(notif.id)}
      >
        {#if notif.notificationType === 'error'}
          <CircleAlert class="size-4 shrink-0" />
        {:else if notif.notificationType === 'warning'}
          <TriangleAlert class="size-4 shrink-0" />
        {:else}
          <Info class="size-4 shrink-0" />
        {/if}
        <span>{notif.text}</span>
      </button>
    {/each}
  </div>
{/if}
