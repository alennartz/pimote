<script lang="ts">
  import './layout.css';

  // Side-effect import: registers the registry's URL-sync navigator at app boot.
  // Lives in the layout (not the Manager draft) so deep links to /sessions/<id>
  // and reloads on a session route register it too — otherwise every
  // registry-driven navigation silently no-ops.
  import '#lib/nav.js';

  import TaskDialog from '#lib/workspaces/TaskDialog.svelte';
  import PreserveCommits from '#lib/workspaces/PreserveCommits.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import ExtensionDialog from '#lib/components/ExtensionDialog.svelte';
  import ConfigFileEditor from '#lib/components/ConfigFileEditor.svelte';
  import ExtensionStatus from '#lib/components/ExtensionStatus.svelte';
  import SessionInvitationBanner from '#lib/components/SessionInvitationBanner.svelte';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import InstallBanner from '#lib/components/InstallBanner.svelte';
  import NotificationBanner from '#lib/components/NotificationBanner.svelte';
  import UpdateBanner from '#lib/components/UpdateBanner.svelte';
  // Side-effect import: subscribes the voice-call store to server events at app boot.
  import '#lib/stores/voice-call-store.js';
  // Side-effect import: subscribes the login store to `login_step` events at app boot.
  import '#lib/stores/login-store.js';
  import '#lib/stores/apps-store.svelte.js';
  import BranchExplorer from '#lib/components/BranchExplorer.svelte';
  import GlobalLauncher from '#lib/components/GlobalLauncher.svelte';
  import GlobalSettings from '#lib/components/GlobalSettings.svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import BackToWorkspaces from '#lib/components/BackToWorkspaces.svelte';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import RotationRail from '#lib/components/RotationRail.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import ShortcutHelpDialog from '#lib/components/ShortcutHelpDialog.svelte';
  import LoginDialog from '#lib/components/LoginDialog.svelte';
  import { HotkeysProvider } from '@tanstack/svelte-hotkeys';
  import DesktopTeamPane from '#lib/components/DesktopTeamPane.svelte';
  import SubagentDialogs from '#lib/components/SubagentDialogs.svelte';
  import SessionChangesButton from '#lib/change-history/SessionChangesButton.svelte';
  import DesktopSidePane from '#lib/components/DesktopSidePane.svelte';
  import DownloadToast from '#lib/components/DownloadToast.svelte';
  import SessionControls from '#lib/components/SessionControls.svelte';
  import { mobileSessionNavigation } from '#lib/mobile-session-router.js';
  import BrowserLink from '#lib/components/BrowserLink.svelte';
  import { sessionBrowsers } from '#lib/stores/session-browsers.svelte.js';
  import MobileUsageChip from '#lib/components/MobileUsageChip.svelte';
  import MobileSessionHeading from '#lib/components/MobileSessionHeading.svelte';
  import { getAppName } from '#lib/branding.js';
  import X from '@lucide/svelte/icons/x';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { syncThemeConnection } from '#lib/stores/theme-store-runtime.svelte.js';
  import { routeNotificationIntent, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { pushSubscription } from '#lib/stores/push-subscription.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import { pushSharedImages, sharedImagesRequest } from '#lib/stores/input-bar.svelte.js';
  import { androidHost } from '#lib/host/index.js';
  import { hasHostDrafts } from '#lib/host/drafts.svelte.js';
  import { resolveAppViewportHeight } from '#lib/app-viewport.js';
  import { localActivity } from '#lib/local-activity.svelte.js';
  import { onMount, untrack } from 'svelte';
  import { afterNavigate } from '$app/navigation';
  import { navigating, page } from '$app/state';

  let { children } = $props();
  let appShellEl: HTMLDivElement | undefined = $state();
  let mobileHeaderEl: HTMLElement | undefined = $state();
  let appHeight = $state('100dvh');
  let mobileSurfaceTop = $state(48);
  let shellWidth = $state(0);
  const mobile = $derived(isMobileViewport());
  const widths = $derived(desktopPanes.widths);
  const browserRoute = $derived(page.route.id === '/browser/[sessionId]');
  $effect(() => {
    const id = browserRoute ? page.params.sessionId : page.route.id === '/sessions/[sessionId]' ? sessionRegistry.viewedSessionId : null;
    if (id && connection.ready && connection.subscribedSessions.has(id)) return sessionBrowsers.watch(id, browserRoute);
  });

  const homeRoute = $derived(page.route.id === '/');
  const rotationRoute = $derived(homeRoute || page.route.id === '/sessions' || page.route.id === '/sessions/[sessionId]');
  const isHistoryReview = $derived(page.route.id === '/change-history/[sessionId]/[historyId]');
  let mobilePaneOpen = $derived(!isHistoryReview && Boolean(mobile && mobileSessionNavigation.screen));

  // Adopt empty views only once navigation commits: the registry leads the URL
  // by one tick when a session is opened from either page.
  afterNavigate(() => {
    if (page.route.id === '/') sessionRegistry.adoptHomeRoute();
    if (page.route.id === '/sessions') rotation.adoptIdleRoute();
    if (page.route.id === '/sessions/[sessionId]' && page.params.sessionId === sessionRegistry.viewedSessionId) sessionRegistry.clearViewNavigation();
  });

  $effect(() => {
    const hasWorkspaceTree = mobile ? homeRoute : rotationRoute;
    if (!hasWorkspaceTree && homeNavigation.target) untrack(() => sessionRegistry.goHome());
  });

  // The workspace directory supplies the Manager root even when the tree isn't visible.
  $effect(() => {
    if (rotationRoute && connection.status === 'connected') untrack(() => void workspaceStore.ensureLoaded());
  });

  function focusShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.key !== '/' || event.altKey || event.shiftKey) return;
    if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]') && !event.ctrlKey && !event.metaKey) return;
    if (document.querySelector(':is([role="dialog"],[role="alertdialog"],[role="menu"],dialog[open]):not([hidden],[data-state="closed"])')) return;
    event.preventDefault();
    showWorkspaces({ kind: 'search' });
  }

  const openIds = $derived([...connection.subscribedSessions.keys()].join('\0'));
  $effect(() => {
    openIds;
    if (connection.ready) void rotation.refresh();
  });

  $effect(() => {
    if (shellWidth > 0) desktopPanes.containerWidth = shellWidth;
  });

  function syncNotifications() {
    const state = connection.notificationState;
    if (!state) return;
    if (androidHost) androidHost.reconcile(state);
    else navigator.serviceWorker?.controller?.postMessage(state);
  }

  $effect(syncNotifications);

  // Suppress a download alert only if the session can receive the live offer.
  function sendFocusState() {
    const focused = document.hasFocus() && document.visibilityState === 'visible';
    const ready = connection.ready;
    const sessionIds = [...connection.subscribedSessions.keys()];
    if (androidHost) {
      androidHost.focus({ focused, ready, sessionIds, dirty: hasHostDrafts() || sharedImagesRequest.images.length > 0 });
    } else {
      navigator.serviceWorker?.controller?.postMessage({ type: 'focus_state', hasFocus: focused, connectionReady: ready, subscribedSessionIds: sessionIds });
    }
  }

  function markAttention(sessionId: string) {
    const session = sessionRegistry.sessions[sessionId];
    if (session && Object.hasOwn(sessionRegistry.sessions, sessionId)) session.needsAttention = true;
  }

  // A focused tab can reconnect or restore sessions without a focus event.
  $effect(() => {
    if (androidHost && !androidHost.compatible) return;
    syncThemeConnection();
    if (typeof navigator !== 'undefined') sendFocusState();
  });

  // Banners sit above the mobile header in normal flow. Keep the fixed
  // session surface below their current combined height.
  $effect(() => {
    pushSubscription.status;
    updateStore.showBanner;
    appShellEl;
    if (typeof window !== 'undefined') requestAnimationFrame(updateMobileSurfaceTop);
  });

  // Register this device's push subscription with the server on every connect.
  // Also creates the subscription when permission is granted but none exists.
  $effect(() => {
    if (!androidHost && connection.status === 'connected') void pushSubscription.refresh();
  });

  onMount(() => {
    if (androidHost && !androidHost.compatible) return;
    const stopActivity = localActivity.start();
    const stopNotifications = androidHost
      ? androidHost.start({
          notification(intent) {
            if (connection.ready) void routeNotificationIntent(intent);
            else {
              connection.pendingAdopt = intent;
              connection.connect();
            }
          },
          push: markAttention,
          share: pushSharedImages,
        })
      : pushSubscription.start();
    const stopFeedback = rotation.listenForFeedback();
    const draftCheck = setInterval(() => rotation.checkUnusedDrafts(), 60_000);

    // A window opened from a notification must wait until persisted sessions
    // finish restoring before it adopts the notification's owner. The URL is
    // the intent's home: don't strip the params here — adoption navigates to
    // /sessions/<id> and drops them naturally, and a reload before adoption
    // completes re-reads them instead of losing the click.
    const urlParams = new URLSearchParams(window.location.search);
    const notificationSessionId = urlParams.get('sessionId');
    const notificationWorkspacePath = urlParams.get('workspacePath');
    const openDownloads = urlParams.get('openDownloads') === 'true';
    if (!androidHost && notificationSessionId) {
      const workspacePath = notificationWorkspacePath ?? connection.subscribedSessions.get(notificationSessionId);
      if (workspacePath) {
        connection.pendingAdopt = {
          sessionId: notificationSessionId,
          workspacePath,
          ...(openDownloads ? { openDownloads: true } : {}),
        };
      } else {
        // Nothing can resolve this intent — drop the dead query string.
        window.history.replaceState({}, '', window.location.pathname);
      }
    }

    connection.connect();

    let delayedAppHeightUpdate: ReturnType<typeof setTimeout> | null = null;
    const updateAppHeight = () => {
      appHeight = resolveAppViewportHeight(window);
      updateMobileSurfaceTop();
    };
    const scheduleAppHeightUpdate = () => {
      requestAnimationFrame(updateAppHeight);
      if (delayedAppHeightUpdate) clearTimeout(delayedAppHeightUpdate);
      delayedAppHeightUpdate = setTimeout(updateAppHeight, 100);
    };

    scheduleAppHeightUpdate();

    let mobileLayoutObserver: ResizeObserver | null = null;
    let mobileLayoutMutationObserver: MutationObserver | null = null;
    let observedMobileChrome: HTMLElement[] = [];
    const observeMobileLayout = () => {
      const layoutRoot = appShellEl?.firstElementChild;
      if (!layoutRoot || typeof ResizeObserver === 'undefined') return;
      const nextChrome: HTMLElement[] = [];
      for (const child of layoutRoot.children) {
        if (child instanceof HTMLElement && (child.hasAttribute('data-mobile-layout-banner') || child.hasAttribute('data-mobile-session-navigation'))) {
          nextChrome.push(child);
        }
      }
      if (mobileLayoutObserver && nextChrome.length === observedMobileChrome.length && nextChrome.every((element, index) => element === observedMobileChrome[index])) {
        return;
      }
      mobileLayoutObserver?.disconnect();
      observedMobileChrome = nextChrome;
      mobileLayoutObserver = new ResizeObserver(() => requestAnimationFrame(updateMobileSurfaceTop));
      for (const element of nextChrome) {
        mobileLayoutObserver.observe(element);
      }
      updateMobileSurfaceTop();
    };
    observeMobileLayout();
    const layoutRoot = appShellEl?.firstElementChild;
    if (layoutRoot && typeof MutationObserver !== 'undefined') {
      // Banners and the mobile header are direct children of layoutRoot; avoid
      // subtree observation so transcript/main mutations never fire this hook.
      mobileLayoutMutationObserver = new MutationObserver(observeMobileLayout);
      mobileLayoutMutationObserver.observe(layoutRoot, { childList: true });
    }

    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', scheduleAppHeightUpdate);
    viewport?.addEventListener('scroll', scheduleAppHeightUpdate);
    window.addEventListener('resize', scheduleAppHeightUpdate);
    window.addEventListener('orientationchange', scheduleAppHeightUpdate);
    window.addEventListener('pageshow', scheduleAppHeightUpdate);
    window.addEventListener('focus', scheduleAppHeightUpdate);
    window.addEventListener('focusin', scheduleAppHeightUpdate);
    window.addEventListener('focusout', scheduleAppHeightUpdate);

    // Handle ?share=pending from Web Share Target (app was not open)
    if (!androidHost && urlParams.get('share') === 'pending') {
      window.history.replaceState({}, '', window.location.pathname);
      caches.open('pimote-share-target').then(async (cache) => {
        const response = await cache.match('/_share/pending');
        if (response) {
          const images: string[] = await response.json();
          await cache.delete('/_share/pending');
          if (images.length > 0) {
            pushSharedImages(images);
          }
        }
      });
    }

    if (androidHost || 'serviceWorker' in navigator) {
      window.addEventListener('focus', sendFocusState);
      window.addEventListener('blur', sendFocusState);
      document.addEventListener('visibilitychange', sendFocusState);
      window.addEventListener('focus', syncNotifications);
      document.addEventListener('visibilitychange', syncNotifications);
    }

    if (androidHost) {
      sendFocusState();
      syncNotifications();
    } else if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => console.log('[pimote] Service worker registered:', reg))
        .catch((err) => console.warn('[pimote] Service worker registration failed:', err));

      navigator.serviceWorker.addEventListener('controllerchange', syncNotifications);
      navigator.serviceWorker.ready.then(() => {
        sendFocusState();
        syncNotifications();
      });

      // Handle messages from service worker
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'push_notification') {
          const sid = event.data.sessionId;
          if (sid) markAttention(sid);
        } else if (event.data?.type === 'share_images') {
          const images: string[] = event.data.images;
          if (images?.length > 0) {
            pushSharedImages(images);
          }
        } else if (event.data?.type === 'notification_click') {
          const sessionId = event.data.sessionId;
          const workspacePath = event.data.workspacePath;
          if (typeof sessionId === 'string' && sessionId) {
            void routeNotificationIntent({
              sessionId,
              ...(typeof workspacePath === 'string' && workspacePath ? { workspacePath } : {}),
              ...(event.data.openDownloads === true ? { openDownloads: true } : {}),
            });
          }
        }
      });
    }

    return () => {
      stopActivity();
      stopFeedback?.();
      clearInterval(draftCheck);
      stopNotifications();
      connection.disconnect();
      viewport?.removeEventListener('resize', scheduleAppHeightUpdate);
      viewport?.removeEventListener('scroll', scheduleAppHeightUpdate);
      window.removeEventListener('resize', scheduleAppHeightUpdate);
      window.removeEventListener('orientationchange', scheduleAppHeightUpdate);
      window.removeEventListener('pageshow', scheduleAppHeightUpdate);
      window.removeEventListener('focus', scheduleAppHeightUpdate);
      window.removeEventListener('focusin', scheduleAppHeightUpdate);
      window.removeEventListener('focusout', scheduleAppHeightUpdate);
      if (delayedAppHeightUpdate) clearTimeout(delayedAppHeightUpdate);
      mobileLayoutObserver?.disconnect();
      observedMobileChrome = [];
      mobileLayoutMutationObserver?.disconnect();
      document.documentElement.style.removeProperty('--pimote-mobile-surface-top');
      if (!androidHost) navigator.serviceWorker?.removeEventListener('controllerchange', syncNotifications);
      window.removeEventListener('focus', syncNotifications);
      document.removeEventListener('visibilitychange', syncNotifications);
      window.removeEventListener('focus', sendFocusState);
      window.removeEventListener('blur', sendFocusState);
      document.removeEventListener('visibilitychange', sendFocusState);
    };
  });

  const appName = getAppName();

  let browserTitle = $derived.by(() => {
    if (browserRoute) return `Browser — ${appName}`;
    const extensionTitle = sessionRegistry.viewed?.extensionTitle ?? null;
    return extensionTitle ? `${appName} — ${extensionTitle}` : appName;
  });

  let mobileChild = $derived(sessionRegistry.viewedSubagentAttachment);
  function updateMobileSurfaceTop(): void {
    const header = mobileHeaderEl ?? appShellEl?.querySelector<HTMLElement>('[data-mobile-session-navigation]');
    if (!header) return;
    const bottom = header.getBoundingClientRect().bottom;
    if (bottom <= 0) return;
    mobileSurfaceTop = Math.ceil(bottom);
    document.documentElement.style.setProperty('--pimote-mobile-surface-top', `${mobileSurfaceTop}px`);
  }

  async function closeSelectedChildView(): Promise<void> {
    const rootId = sessionRegistry.viewedSessionId;
    const path = rootId ? sessionRegistry.getSelectedSubagentPath?.(rootId) : null;
    if (!rootId || !path) return;
    await sessionRegistry.closeSubagentView(rootId, path);
    sessionRegistry.selectSubagentView(rootId, null);
  }

  $effect(() => {
    document.title = browserTitle;
  });
</script>

<svelte:document
  onvisibilitychange={() => {
    if (document.visibilityState === 'visible' && rotation.idle) void rotation.refresh();
  }}
/>

<svelte:window
  onkeydown={(event) => {
    if (!navigating.to && rotationRoute) {
      focusShortcut(event);
    }
  }}
/>

<HotkeysProvider>
  <div
    bind:this={appShellEl}
    bind:clientWidth={shellWidth}
    class="bg-background flex overflow-hidden"
    style={`height: ${appHeight}; --pimote-mobile-surface-top: ${mobileSurfaceTop}px;`}
  >
    {#if androidHost && !androidHost.compatible}
      <main class="m-auto max-w-sm p-6 text-sm" role="alert">Update Pimote for Android or open this server in your browser.</main>
    {:else if browserRoute}
      <main class="h-full w-full overflow-hidden">{@render children()}</main>
    {:else}
      <!-- Main content -->
      <div class="flex flex-1 flex-col overflow-hidden" inert={mobilePaneOpen} aria-hidden={mobilePaneOpen ? 'true' : undefined}>
        {#if androidHost?.unavailable}
          <div data-mobile-layout-banner role="status" class="bg-muted shrink-0 px-4 py-2 text-xs">Update Pimote for Android to use: {androidHost.unavailable}.</div>
        {:else if !androidHost && !isHistoryReview}
          <NotificationBanner />
        {/if}
        {#key userIdentity.connectionName}<SessionInvitationBanner />{/key}
        <UpdateBanner />

        <!-- Mobile header -->
        {#if mobile && !isHistoryReview && !homeRoute && page.route.id !== '/sessions'}
          <header
            bind:this={mobileHeaderEl}
            data-session-navigation
            data-mobile-session-navigation
            class="border-border relative z-30 flex min-h-12 shrink-0 items-center gap-0.5 border-b px-2 pt-[max(env(safe-area-inset-top),0.25rem)] md:hidden"
          >
            {#if mobileChild}
              <button
                class="text-muted-foreground hover:text-foreground -ml-1 flex size-8 shrink-0 items-center justify-center rounded-md transition-colors max-md:size-11"
                title="Close child view"
                aria-label="Close child view"
                onclick={() => void closeSelectedChildView()}
              >
                <X class="size-5" />
              </button>
            {:else}
              <BackToWorkspaces />
            {/if}
            <MobileSessionHeading />
            <BrowserLink />

            {#if sessionRegistry.viewedSessionId}
              <MobileUsageChip />
              <SessionChangesButton />
              {#key sessionRegistry.viewedSessionId}
                <SessionControls navigation={mobileSessionNavigation} viewportHeight={appHeight} />
              {/key}
            {/if}
          </header>
        {/if}

        <div class="flex min-h-0 flex-1">
          {#if !mobile && rotationRoute}
            <DesktopSidePane side="left" collapsed={!desktopPanes.leftOpen} width={widths.left} maxWidth={widths.leftMax} onresize={(width) => (desktopPanes.leftWidth = width)}>
              <RotationRail />
            </DesktopSidePane>
          {/if}
          <main class={rotationRoute && desktopPanes.rightOpen && desktopPanes.expanded ? 'hidden' : 'flex flex-1 flex-col overflow-hidden'}>
            {@render children()}
          </main>
          <DesktopTeamPane visible={!mobile && rotationRoute} />
        </div>

        <!-- Extension status bar & widgets -->
        <ExtensionStatus />
      </div>

      {#if page.route.id === '/sessions/[sessionId]'}
        <SubagentDialogs />
      {/if}

      <!-- Download offer prompt (global overlay) -->
      <DownloadToast />

      <!-- File editor shared by workspace and session actions -->
      <ConfigFileEditor />

      <!-- Extension UI dialogs (global overlay) -->
      <ExtensionDialog />

      <!-- Branch explorer -->
      <BranchExplorer />

      <!-- Global launcher (Mod+K) -->
      <GlobalLauncher />
      <GlobalSettings />

      {#if rotation.preservation?.retry}
        {@const retry = rotation.preservation.retry}
        {@const cancel = () => (rotation.preservation = undefined)}
        <TaskDialog title="Unpublished commits" busy={false} error="" onClose={cancel}>
          <PreserveCommits
            taskName={retry.taskName}
            reason={rotation.preservation.message}
            onConfirm={() => {
              cancel();
              void rotation.act(retry.action);
            }}
          />
          <Button variant="ghost" class="mt-2 h-11" onclick={cancel}>Cancel</Button>
        </TaskDialog>
      {/if}

      {#if rotation.error}
        <div
          role="alert"
          class="bg-popover text-popover-foreground border-destructive fixed top-[max(1rem,env(safe-area-inset-top))] left-1/2 z-[100] flex max-w-[90vw] -translate-x-1/2 items-center gap-3 rounded-lg border py-1 pr-1 pl-3 text-sm shadow-lg"
        >
          <span class="min-w-0 break-words">{rotation.error}</span>
          <button class="hover:bg-accent flex size-10 shrink-0 items-center justify-center rounded" aria-label="Dismiss error" onclick={() => rotation.dismissError()}>
            <X class="size-4" />
          </button>
        </div>
      {/if}

      <!-- Keyboard shortcuts cheat sheet (?) -->
      <ShortcutHelpDialog />

      <!-- Provider login dialog -->
      <LoginDialog />

      <!-- PWA install prompt (mobile only) -->
      {#if !androidHost}<InstallBanner />{/if}
    {/if}
  </div>
</HotkeysProvider>
