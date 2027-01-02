<script lang="ts">
  // Side-effect import: registers the registry's URL-sync navigator at app boot.
  // Lives in the layout (not the Manager draft) so deep links to /conversations/<id>
  // and reloads on a conversation route register it too — otherwise every
  // registry-driven navigation silently no-ops.
  import '#lib/nav.js';
  import { phone } from '#lib/phone.svelte.js';

  import RotationArchiveDialog from '#lib/workspaces/RotationArchiveDialog.svelte';
  import ExtensionDialog from '#lib/components/ExtensionDialog.svelte';
  import ConfigFileEditor from '#lib/components/ConfigFileEditor.svelte';
  import ExtensionStatus from '#lib/components/ExtensionStatus.svelte';
  import ConversationInvitationBanner from '#lib/components/ConversationInvitationBanner.svelte';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import InstallBanner from '#lib/components/InstallBanner.svelte';
  import NotificationBanner from '#lib/components/NotificationBanner.svelte';
  import UpdateBanner from '#lib/components/UpdateBanner.svelte';
  import VoiceCallBar from '#lib/components/VoiceCallBar.svelte';
  // Side-effect import: subscribes the login store to `login_step` events at app boot.
  import '#lib/stores/login-store.js';
  import '#lib/stores/apps-store.svelte.js';
  import BranchExplorer from '#lib/components/BranchExplorer.svelte';
  import ConversationDialogs from '#lib/agents/ConversationDialogs.svelte';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import GlobalLauncher from '#lib/components/GlobalLauncher.svelte';
  import GlobalSettings from '#lib/components/GlobalSettings.svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import BackToWorkspaces from '#lib/components/BackToWorkspaces.svelte';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import BacklogDialog from '#lib/components/BacklogDialog.svelte';
  import RotationRail from '#lib/components/RotationRail.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import ShortcutHelpDialog from '#lib/components/ShortcutHelpDialog.svelte';
  import LoginDialog from '#lib/components/LoginDialog.svelte';
  import { HotkeysProvider } from '@tanstack/svelte-hotkeys';
  import DesktopTeamPane from '#lib/components/DesktopTeamPane.svelte';
  import SubagentDialogs from '#lib/components/SubagentDialogs.svelte';
  import ConversationChangesButton from '#lib/change-history/ConversationChangesButton.svelte';
  import DesktopSidePane from '#lib/components/DesktopSidePane.svelte';
  import DownloadToast from '#lib/components/DownloadToast.svelte';
  import ConversationControls from '#lib/components/ConversationControls.svelte';
  import { mobileConversationNavigation } from '#lib/mobile-conversation-router.js';
  import BrowserLink from '#lib/components/BrowserLink.svelte';
  import { conversationBrowsers } from '#lib/stores/conversation-browsers.svelte.js';
  import MobileUsageChip from '#lib/components/MobileUsageChip.svelte';
  import MobileConversationHeading from '#lib/components/MobileConversationHeading.svelte';
  import { getAppName } from '#lib/branding.js';
  import X from '@lucide/svelte/icons/x';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { syncThemeConnection } from '#lib/stores/theme-store-runtime.svelte.js';
  import { routeNotificationIntent, conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { pushSubscription } from '#lib/stores/push-subscription.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import { queueSharedFiles, queueSharedImages, restorePendingShare, shareTarget } from '#lib/stores/share-target.svelte.js';
  import { resolveAppViewportHeight } from '#lib/app-viewport.js';
  import { localActivity } from '#lib/local-activity.svelte.js';
  import { onMount, untrack } from 'svelte';
  import { afterNavigate, replaceState } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { navigating, page } from '$app/state';

  let { children } = $props();
  let appShellEl: HTMLDivElement | undefined = $state();
  let mobileHeaderEl: HTMLElement | undefined = $state();
  let appHeight = $state('100dvh');
  let mobileSurfaceTop = $state(48);
  let shellWidth = $state(0);
  const mobile = $derived(isMobileViewport());
  const widths = $derived(desktopPanes.widths);
  const browserRoute = $derived(page.route.id === '/browser/[conversationId]');
  $effect(() => {
    const id = browserRoute
      ? connection.publicConversationId(page.params.conversationId ?? '')
      : page.route.id === '/conversations/[conversationId]'
        ? conversationRegistry.viewedConversationId
        : null;
    if (id && connection.ready && connection.subscribedConversations.has(id) && !conversationRegistry.conversations[id]?.archived)
      return conversationBrowsers.watch(id, browserRoute);
  });

  const homeRoute = $derived(page.route.id === '/');
  const rotationRoute = $derived(homeRoute || page.route.id === '/conversations' || page.route.id === '/conversations/[conversationId]');
  const teamMaximized = $derived(!mobile && rotationRoute && desktopPanes.rightOpen && desktopPanes.expanded);
  const isHistoryReview = $derived(page.route.id === '/change-history/[conversationId]/[historyId]');
  let mobilePaneOpen = $derived(!isHistoryReview && Boolean(mobile && mobileConversationNavigation.screen));

  // Adopt empty views only once navigation commits: the registry leads the URL
  // by one tick when a conversation is opened from either page.
  afterNavigate(({ type }) => {
    rotation.launching = type === 'enter' && mobile && homeRoute && !page.url.search && !page.url.hash && !shareTarget.loading && !shareTarget.count && !shareTarget.error;
    if (homeRoute) conversationRegistry.adoptHomeRoute();
    if (page.route.id === '/conversations') rotation.adoptIdleRoute();
    if (page.route.id === '/conversations/[conversationId]' && page.params.conversationId === conversationRegistry.viewedConversationId) conversationRegistry.clearViewNavigation();
  });

  $effect(() => {
    const hasWorkspaceTree = mobile ? homeRoute : rotationRoute;
    if (!hasWorkspaceTree && homeNavigation.target) untrack(() => conversationRegistry.goHome());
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

  const openIds = $derived([...connection.subscribedConversations.keys()].join('\0'));
  $effect(() => {
    openIds;
    if (connection.ready) void rotation.refresh();
  });

  $effect(() => {
    if (shellWidth > 0) desktopPanes.containerWidth = shellWidth;
  });

  function matchesNotificationProfile(user: unknown) {
    if (typeof user !== 'string' || user === userIdentity.connectionName) return true;
    rotation.error = 'This alert belongs to another profile. Switch profiles in Settings to view the conversation.';
    return false;
  }

  function syncNotifications() {
    const state = connection.notificationState;
    if (state) navigator.serviceWorker?.controller?.postMessage(state);
  }

  $effect(syncNotifications);

  // WindowClient.focused alone is unreliable on Windows and says nothing about the active conversation.
  function sendFocusState() {
    const hasFocus = document.hasFocus() && document.visibilityState === 'visible';
    const id = conversationRegistry.viewedConversationId;
    const viewedConversationId =
      hasFocus &&
      connection.ready &&
      id &&
      page.route.id === '/conversations/[conversationId]' &&
      page.params.conversationId === id &&
      !mobilePaneOpen &&
      !teamMaximized &&
      !conversationRegistry.viewedSubagentAttachment &&
      !conversationRegistry.viewed?.isRestoring &&
      connection.subscribedConversations.has(id)
        ? id
        : null;
    phone.syncNotifications(connection.notificationState, viewedConversationId);
    navigator.serviceWorker?.controller?.postMessage({
      type: 'focus_state',
      user: userIdentity.connectionName,
      viewedConversationId,
      hasFocus,
      // A focused window may still be reconnecting. The service worker uses
      // these conversation-level facts before suppressing a download push.
      connectionReady: connection.ready,
      subscribedConversationIds: [...connection.subscribedConversations.keys()],
    });
  }

  $effect(() => rotation.syncArchiveViews());
  $effect(syncThemeConnection);
  $effect(sendFocusState);

  $effect(() => {
    if (!connection.ready || browserRoute) return;
    const id = conversationRegistry.viewedConversationId;
    const reload = () => untrack(() => void conversationDirectory.load(id ?? ''));
    reload();
    return connection.onEvent((event) => {
      if (event.type === 'conversations_changed' && !event.origin) reload();
      if (event.type === 'workspaces_changed') {
        const affectsAgent = event.changed.some((row) => row.nature === 'agent' || conversationDirectory.agents.some((agent) => agent.workspacePath === row.path));
        if (event.removedPaths.length || affectsAgent) reload();
      }
    });
  });

  $effect(() => {
    for (const team of conversationDirectory.teams) {
      const conversation = conversationRegistry.conversations[connection.publicConversationId(team.id)];
      if (conversation && conversation.conversationName !== team.name) conversation.conversationName = team.name;
    }
  });

  // Banners sit above the mobile header in normal flow. Keep the fixed
  // conversation surface below their current combined height.
  $effect(() => {
    pushSubscription.status;
    updateStore.showBanner;
    appShellEl;
    if (typeof window !== 'undefined') requestAnimationFrame(updateMobileSurfaceTop);
  });

  // Register this device's push subscription with the server on every connect.
  // Also creates the subscription when permission is granted but none exists.
  $effect(() => {
    if (connection.status === 'connected') void pushSubscription.refresh();
  });

  function openSharePicker() {
    rotation.launching = false;
    if (!mobile) desktopPanes.showLeft();
    if (!homeRoute) conversationRegistry.goHome();
  }

  onMount(() => {
    const stopActivity = localActivity.start();
    const stopPushSubscription = pushSubscription.start();
    const stopFeedback = rotation.listenForFeedback();
    const draftCheck = setInterval(() => rotation.checkUnusedDrafts(), 60_000);

    // A window opened from a notification must wait until persisted conversations
    // finish restoring before it adopts the notification's owner. The URL is
    // the intent's home: don't strip the params here — adoption navigates to
    // /conversations/<id> and drops them naturally, and a reload before adoption
    // completes re-reads them instead of losing the click.
    const urlParams = new URLSearchParams(window.location.search);
    const notificationConversationId = urlParams.get('conversationId');
    const notificationWorkspacePath = urlParams.get('workspacePath');
    const openDownloads = urlParams.get('openDownloads') === 'true';
    if (!matchesNotificationProfile(urlParams.get('notificationUser'))) {
      window.history.replaceState({}, '', window.location.pathname);
    } else if (notificationConversationId) {
      const workspacePath = notificationWorkspacePath ?? connection.subscribedConversations.get(notificationConversationId);
      if (workspacePath) {
        connection.pendingAdopt = {
          conversationId: notificationConversationId,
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
        if (child instanceof HTMLElement && (child.hasAttribute('data-mobile-layout-banner') || child.hasAttribute('data-mobile-conversation-navigation'))) {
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

    const shareId = urlParams.get('share');
    if (homeRoute && shareId) {
      void restorePendingShare(shareId);
      const url = new URL(window.location.href);
      url.searchParams.delete('share');
      void replaceState(resolve(url.search ? `/?${url.searchParams}${url.hash}` : url.hash ? `/#${url.hash.slice(1)}` : '/'), page.state);
      openSharePicker();
    }

    window.addEventListener('focus', sendFocusState);
    window.addEventListener('blur', sendFocusState);
    document.addEventListener('visibilitychange', sendFocusState);

    // Register service worker for push notifications and PWA
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => console.log('[pimote] Service worker registered:', reg))
        .catch((err) => console.warn('[pimote] Service worker registration failed:', err));

      navigator.serviceWorker.addEventListener('controllerchange', sendFocusState);
      navigator.serviceWorker.addEventListener('controllerchange', syncNotifications);
      window.addEventListener('focus', syncNotifications);
      document.addEventListener('visibilitychange', syncNotifications);
      navigator.serviceWorker.ready.then(() => {
        sendFocusState();
        syncNotifications();
      });

      // Handle messages from service worker
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'push_notification') {
          if (event.data.user && event.data.user !== userIdentity.connectionName) return;
          if (typeof event.data.conversationId === 'string' && event.data.conversationId) {
            const conversationId = connection.publicConversationId(event.data.conversationId);
            const conversation = conversationRegistry.conversations[conversationId];
            if (conversation && Object.hasOwn(conversationRegistry.conversations, conversationId)) conversation.needsAttention = true;
          }
        } else if (event.data?.type === 'share_files' && Array.isArray(event.data.files) && event.data.files.length) {
          queueSharedFiles(event.data.files);
          openSharePicker();
        } else if (event.data?.type === 'share_images' && Array.isArray(event.data.images) && event.data.images.length) {
          queueSharedImages(event.data.images);
          openSharePicker();
        } else if (event.data?.type === 'notification_click' && matchesNotificationProfile(event.data.user)) {
          const conversationId = event.data.conversationId;
          const workspacePath = event.data.workspacePath;
          if (typeof conversationId === 'string' && conversationId) {
            void routeNotificationIntent({
              conversationId,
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
      stopPushSubscription();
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
      navigator.serviceWorker?.removeEventListener('controllerchange', sendFocusState);
      navigator.serviceWorker?.removeEventListener('controllerchange', syncNotifications);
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
    const extensionTitle = conversationRegistry.viewed?.extensionTitle ?? null;
    return extensionTitle ? `${appName} — ${extensionTitle}` : appName;
  });

  let mobileChild = $derived(conversationRegistry.viewedSubagentAttachment);
  function updateMobileSurfaceTop(): void {
    const header = mobileHeaderEl ?? appShellEl?.querySelector<HTMLElement>('[data-mobile-conversation-navigation]');
    if (!header) return;
    const bottom = header.getBoundingClientRect().bottom;
    if (bottom <= 0) return;
    mobileSurfaceTop = Math.ceil(bottom);
    document.documentElement.style.setProperty('--pimote-mobile-surface-top', `${mobileSurfaceTop}px`);
  }

  async function closeSelectedChildView(): Promise<void> {
    const rootId = conversationRegistry.viewedConversationId;
    const path = rootId ? conversationRegistry.getSelectedSubagentPath?.(rootId) : null;
    if (!rootId || !path) return;
    await conversationRegistry.closeSubagentView(rootId, path);
    conversationRegistry.selectSubagentView(rootId, null);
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
  onpagehide={(event) => {
    if (!event.persisted) rotation.releaseArchiveDrafts();
  }}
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
    {#if browserRoute}
      <div class="flex min-w-0 flex-1 flex-col">
        <VoiceCallBar />
        <main class="min-h-0 flex-1 overflow-hidden">{@render children()}</main>
      </div>
    {:else}
      <!-- Main content -->
      <div class="flex flex-1 flex-col overflow-hidden" inert={mobilePaneOpen} aria-hidden={mobilePaneOpen ? 'true' : undefined}>
        <VoiceCallBar />
        {#if !isHistoryReview && !phone.connected}<NotificationBanner />{/if}
        {#key userIdentity.connectionName}<ConversationInvitationBanner />{/key}
        <UpdateBanner />
        {#if conversationRegistry.openError}
          <div data-mobile-layout-banner class="bg-destructive/10 text-destructive flex shrink-0 items-center gap-2 px-3 py-2 text-sm">
            <p role="alert" class="flex-1 wrap-anywhere">{conversationRegistry.openError}</p>
            <button type="button" aria-label="Dismiss conversation error" class="p-1" onclick={() => (conversationRegistry.openError = null)}><X class="size-4" /></button>
          </div>
        {/if}

        <!-- Mobile header -->
        {#if mobile && !isHistoryReview && !homeRoute && page.route.id !== '/conversations'}
          <header
            bind:this={mobileHeaderEl}
            data-conversation-navigation
            data-mobile-conversation-navigation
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
            <MobileConversationHeading />
            {#if !conversationRegistry.viewed?.archived}<BrowserLink />{/if}

            {#if conversationRegistry.viewedConversationId}
              {#if !conversationRegistry.viewed?.archived}<MobileUsageChip />{/if}
              <ConversationChangesButton />
              {#if !conversationRegistry.viewed?.archived}
                {#key conversationRegistry.viewedConversationId}
                  <ConversationControls navigation={mobileConversationNavigation} viewportHeight={appHeight} />
                {/key}
              {/if}
            {/if}
          </header>
        {/if}

        <div class="flex min-h-0 flex-1">
          <div class={teamMaximized ? 'hidden' : 'contents'}>
            {#if !mobile && rotationRoute}
              <DesktopSidePane side="left" collapsed={!desktopPanes.leftOpen} width={widths.left} maxWidth={widths.leftMax} onresize={(width) => (desktopPanes.leftWidth = width)}>
                <RotationRail />
              </DesktopSidePane>
            {/if}
            <main class="flex flex-1 flex-col overflow-hidden">
              {#if homeRoute && rotation.launching}
                <p class="text-muted-foreground m-auto text-sm" role="status">{connection.ready ? 'Loading queue…' : connection.phaseLabel}</p>
              {:else}
                {@render children()}
              {/if}
            </main>
          </div>
          <DesktopTeamPane visible={!mobile && rotationRoute} />
        </div>

        <!-- Extension status bar & widgets -->
        <ExtensionStatus />
      </div>

      {#if page.route.id === '/conversations/[conversationId]'}
        <SubagentDialogs />
      {/if}

      <!-- Download offer prompt (global overlay) -->
      <DownloadToast />

      <!-- File editor shared by workspace and conversation actions -->
      <ConfigFileEditor />

      <!-- Extension UI dialogs (global overlay) -->
      <ExtensionDialog />

      <!-- Branch explorer -->
      <BranchExplorer />

      <!-- Global launcher (Mod+K) -->
      <GlobalLauncher />
      <ConversationDialogs />
      <GlobalSettings />

      <RotationArchiveDialog />
      {#if rotation.workPanel}<BacklogDialog />{/if}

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
      {#if !phone.connected}<InstallBanner />{/if}
    {/if}
  </div>
</HotkeysProvider>
