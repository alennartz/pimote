<script lang="ts">
  import RotationTransition from '#lib/components/RotationTransition.svelte';
  import MessageList from '#lib/components/MessageList.svelte';
  import CatchMeUp from '#lib/components/CatchMeUp.svelte';
  import InlineSelect from '#lib/components/InlineSelect.svelte';
  import PendingSteeringMessages from '#lib/components/PendingSteeringMessages.svelte';
  import InputBar from '#lib/components/InputBar.svelte';
  import BrowserLink from '#lib/components/BrowserLink.svelte';
  import StatusBar from '#lib/components/StatusBar.svelte';
  import MobileRuntimeStatus from '#lib/components/MobileRuntimeStatus.svelte';
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import CallingMode from '#lib/components/CallingMode.svelte';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { navigating, page } from '$app/state';
  import { sessionRegistry, openExistingSession } from '#lib/stores/session-registry.svelte.js';
  import { decideSessionRoute } from '#lib/session-route.js';
  import { hasSessionFeature } from '#lib/session-harness.js';
  import { defaultTranscriptWidth } from '@pimote/shared';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { getExtensionEditorHost } from '#lib/stores/extension-editor-host.svelte.js';
  import ExtensionEditorWorkspaces from '#lib/components/ExtensionEditorWorkspaces.svelte';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { isActiveSince, localActivity } from '#lib/local-activity.svelte.js';
  import { mobileSessionNavigation } from '#lib/mobile-session-router.js';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import FilePenLine from '@lucide/svelte/icons/file-pen-line';
  import { workspaceKeyId, type EditorWorkspaceRecord } from '#lib/extension-editor-workspace.js';

  // The URL is the source of truth for which conversation is open on a real
  // navigation (back/forward, deep links, reloads). Adopt the route's session
  // into the registry; when the registry doesn't know it yet, trigger the load
  // and adopt it once it appears (the pending→real rekey can also land before
  // this effect runs, leaving the URL one step behind). Only after a failed
  // load — or when nothing can resolve the id — fall back to the first active
  // session or the dashboard. Never bounce home while the session can still be
  // loaded.
  //
  // Direction: the registry leads when it switches views (switchTo, the
  // pending→real rekey, close-and-remap) and navigates the URL one tick later.
  // On registry-driven re-runs the URL is stale — correcting toward it would
  // undo the user's click mid-flight (or fall back off a just-rekeyed
  // optimistic id, bouncing the user back to the first session). Those runs
  // wait for the URL to catch up.
  const routeSessionId = $derived(page.params.sessionId);

  // Loads triggered from this route that the registry still hasn't produced.
  // The optimistic add makes the next effect run adopt instead of re-triggering;
  // a failed load removes the session again and the guard forces the fallback
  // instead of looping. Deliberately a plain array (not a reactive Set): this is
  // a one-shot trigger log, not state the effect should re-run on.
  const attemptedLoads: string[] = [];

  // The URL param this effect last acted on — distinguishes a real navigation
  // (the URL leads) from a re-run caused by registry changes (the registry
  // leads). Plain like attemptedLoads: bookkeeping, not reactive state.
  let lastSeenRouteId: string | undefined;

  $effect(() => {
    const id = routeSessionId;
    if (id === undefined) return; // required param — unreachable, satisfies types

    const publicId = connection.publicSessionId(id);
    if (id !== publicId) {
      void goto(resolve(`sessions/${encodeURIComponent(publicId)}${page.url.search}${page.url.hash}`), { replace: true, reset: false, state: page.state });
      return;
    }
    const urlChanged = id !== lastSeenRouteId;
    lastSeenRouteId = id;

    if (sessionRegistry.viewedSessionId === id) {
      sessionRegistry.clearViewNavigation();
      return;
    }
    if (urlChanged) sessionRegistry.clearViewNavigation();

    const decision = decideSessionRoute({
      sessionId: id,
      inRegistry: sessionRegistry.isActiveSession(id),
      workspacePath: connection.subscribedSessions.get(id),
      loadAttempted: attemptedLoads.includes(id),
      activeSessionIds: sessionRegistry.activeSessions.map((session) => session.sessionId),
      urlChanged,
      viewNavigationPending: sessionRegistry.isViewNavigationPending(),
    });

    if (decision.action === 'wait') return;

    if (decision.action === 'load') {
      // The socket may still be handshaking (deep link, reload). Sending now
      // rejects with 'WebSocket not connected', the failure path drops the
      // session, and the next run falls back off a session the server could
      // have served. Wait: the effect re-runs when readiness flips, and the
      // connect burst's reconcile may adopt the session before that.
      if (!connection.ready) return;
      attemptedLoads.push(id);
      void openExistingSession(id, decision.workspacePath, { switchTo: false, reportFailure: true });
      return;
    }

    if (decision.action === 'adopt') {
      sessionRegistry.adoptRouteView(id);
      sessionRegistry.selectSession(id);
      return;
    }

    const fallback = decision.sessionId;
    if (fallback) {
      sessionRegistry.adoptRouteView(fallback);
      sessionRegistry.selectSession(fallback);
      void goto(resolve('/sessions/[sessionId]', { sessionId: encodeURIComponent(fallback) }), { replace: true });
    } else {
      sessionRegistry.adoptHomeRoute();
      void goto(resolve('/'), { replace: true });
    }
  });

  const mobileCallActive = $derived(
    isMobileViewport() &&
      !sessionRegistry.viewedSubagentAttachment &&
      !voiceCallStore.state.interpreter &&
      voiceCallStore.state.phase !== 'idle' &&
      voiceCallStore.state.sessionId === sessionRegistry.viewedSessionId,
  );

  const editorHost = getExtensionEditorHost();
  let editorWorkspaces = $state<readonly EditorWorkspaceRecord[]>([...editorHost.workspaces]);

  onMount(() => {
    const syncWorkspaces = () => {
      editorWorkspaces = [...editorHost.workspaces];
    };
    syncWorkspaces();
    return editorHost.subscribe(syncWorkspaces);
  });

  // Mobile mounts extension editors inside this page's scroll flow, ahead of
  // the session bar. Desktop keeps them as global session surfaces in
  // ExtensionDialog.
  let sessionColumnEl = $state<HTMLElement | null>(null);
  const activeEditor = $derived.by(() => {
    editorWorkspaces.length;
    const active = editorHost.active;
    return active ? { request: active.request, minimized: active.minimized } : null;
  });
  const activeEditorKey = $derived(activeEditor ? workspaceKeyId(activeEditor.request.key) : null);
  const mobileEditorActive = $derived(isMobileViewport() && activeEditor !== null && !activeEditor.minimized);

  let transcript = $state<MessageList>();
  let composer = $state<InputBar>();
  // A synced selection, automatic advance or restore must see a fresh local input.
  const inputAtOpen = $derived.by(() => {
    void routeSessionId;
    return untrack(() => localActivity.lastInput);
  });

  onDestroy(() => {
    sessionRegistry.localVisitAt = null;
  });

  $effect(() => {
    const interacted = localActivity.lastInput > inputAtOpen;
    const openedAt = sessionRegistry.localVisitAt;
    const sessionId = routeSessionId;
    if ((!interacted && openedAt === null) || !connection.ready || !sessionId || sessionId !== sessionRegistry.viewedSessionId) return;
    const idle = connection.notificationState?.pending.find((item) => item.sessionId === sessionId && item.reason === 'idle');
    if (!idle || sessionRegistry.viewedSubagentAttachment || (activeEditor && !activeEditor.minimized) || (isMobileViewport() && mobileSessionNavigation.screen)) return;
    const session = sessionRegistry.viewed;
    if (!session || session.isRestoring || session.isStreaming || !transcript?.showingLatest()) return;

    // Let a navigation or scroll gesture settle before treating the result as read.
    const timer = setTimeout(() => {
      if (!isActiveSince(openedAt) && !(interacted && localActivity.isActive())) return;
      if (!transcript?.showingLatest() || document.querySelector('[aria-modal="true"]')) return;
      void connection.send({ type: 'acknowledge_notification', sessionId, notificationId: idle.notificationId }).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  });

  const draft = $derived.by(() => {
    const session = sessionRegistry.viewed;
    if (isMobileViewport() || activeEditorKey || !session || sessionRegistry.viewedSubagentAttachment) return false;
    if (!session.workspace && !session.sessionId.startsWith('pending-')) return false;
    return (
      !session.isRestoring &&
      !session.isStreaming &&
      !session.isCompacting &&
      !session.isNavigatingTree &&
      !session.streamingMessage &&
      !session.chat?.kickoff &&
      !session.chat?.pending.length &&
      !session.pendingSteeringMessages.length &&
      !session.messages.some((message) => message.display !== false) &&
      !Object.keys(session.bashExecutions).length
    );
  });

  const transcriptWidth = $derived(draft ? defaultTranscriptWidth : (rotation.snapshot.transcriptWidth ?? defaultTranscriptWidth));

  // A newly active editor must own the first screen, even when the column was
  // last left scrolled down at the session bar.
  $effect(() => {
    if (!mobileEditorActive || activeEditorKey === null) return;
    sessionColumnEl?.scrollTo({ top: 0 });
  });

  let statusBarWrapEl = $state<HTMLElement | null>(null);
  const composerSideGap = 21;
  let browserPreview = $state(false);
  let sessionFooterEl = $state<HTMLElement | null>(null);

  // Keep the desktop editor between the status bar and the shared footer.
  $effect(() => {
    if (isMobileViewport()) return;
    const column = sessionColumnEl;
    const status = statusBarWrapEl;
    const footer = sessionFooterEl;
    if (!column || !status || !footer) return;
    const root = document.documentElement;
    const update = () => {
      const gutter = footer.getBoundingClientRect().left - column.getBoundingClientRect().left;
      browserPreview = gutter >= 126 + composerSideGap + 10;
      const top = Math.ceil(status.getBoundingClientRect().bottom);
      const bottom = Math.max(Math.ceil(window.innerHeight - footer.getBoundingClientRect().top), 0);
      root.style.setProperty('--pimote-session-surface-top', `${top}px`);
      root.style.setProperty('--pimote-session-surface-bottom', `${bottom}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(column);
    observer.observe(status);
    observer.observe(footer);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      root.style.removeProperty('--pimote-session-surface-top');
      root.style.removeProperty('--pimote-session-surface-bottom');
    };
  });

  function killConflicts() {
    const sessionId = sessionRegistry.viewedSessionId;
    const pids = sessionRegistry.viewed?.conflictingProcesses?.map((p) => p.pid) ?? [];
    if (!sessionId) return;
    connection
      .send({
        type: 'kill_conflicting_processes',
        sessionId,
        pids,
      })
      .catch(() => {});
    sessionRegistry.clearConflict(sessionId);
  }

  function dismissConflicts() {
    const sessionId = sessionRegistry.viewedSessionId;
    if (!sessionId) return;
    sessionRegistry.clearConflict(sessionId);
  }
</script>

<CatchMeUp hidden={mobileCallActive || mobileEditorActive} />
{#if mobileCallActive}
  <CallingMode />
{:else}
  <!-- Active session view -->
  <!-- While a mobile extension editor is active, this column becomes the
       scroll container: the editor fills the first screen and the session bar
       plus composer sit below the fold, reachable by scrolling to the
       bottom. -->
  <div
    bind:this={sessionColumnEl}
    class="session-column relative flex min-h-0 flex-1 flex-col"
    class:overflow-y-auto={mobileEditorActive}
    style:--transcript-width={isMobileViewport() || transcriptWidth.fullWidth ? '100%' : `${transcriptWidth.pixels}px`}
  >
    {#if !isMobileViewport()}
      <div class="min-w-0 shrink-0" bind:this={statusBarWrapEl}>
        <StatusBar {browserPreview} />
      </div>
    {/if}
    <div class={mobileEditorActive ? 'hidden' : 'contents'}>
      <MobileRuntimeStatus />
    </div>
    {#if sessionRegistry.viewed?.conflictingProcesses?.length && !mobileEditorActive}
      <div class="bg-destructive/10 border-destructive/30 text-destructive flex items-center gap-2 border-b px-4 py-2 text-sm">
        <span>External pi processes detected in this workspace.</span>
        <button class="bg-destructive text-primary-foreground hover:bg-destructive/80 ml-auto rounded px-3 py-1 text-xs font-medium" onclick={killConflicts}>
          Kill &amp; Continue
        </button>
        <button class="border-destructive/30 hover:bg-destructive/20 rounded border px-3 py-1 text-xs font-medium" onclick={() => dismissConflicts()}> Dismiss </button>
      </div>
    {/if}
    {#if isMobileViewport() && editorWorkspaces.length}
      <div data-rotation-protected={mobileEditorActive || undefined} class="h-full w-full shrink-0" hidden={!mobileEditorActive}>
        <ExtensionEditorWorkspaces flow />
      </div>
    {/if}
    <div class:queue-space={!draft} class="flex min-h-0 flex-1 flex-col max-md:contents">
      <!-- Keep the bottom-origin scroller laid out so it retains its reading position. -->
      <div class="flex min-h-0 flex-1 flex-col {mobileEditorActive ? 'invisible absolute inset-0' : 'relative'}" inert={mobileEditorActive}>
        {#if !draft}
          <MessageList bind:this={transcript} child={sessionRegistry.viewedSubagentAttachment} navigationPending={navigating.type !== null} onAddToReply={composer?.addToReply} />
        {/if}
        <RotationTransition />
      </div>
      <div bind:this={sessionFooterEl} class="session-composer shrink-0 max-md:contents" class:draft-composer={draft} style:--composer-side-gap="{composerSideGap}px">
        {#if draft}
          <h1>What are we working on?</h1>
        {/if}
        {#if activeEditor?.minimized}
          {@const request = activeEditor.request}
          <button
            type="button"
            class="border-border bg-muted/50 hover:bg-accent flex min-h-11 w-full min-w-0 shrink-0 items-center gap-2 border-y px-4 text-sm md:mb-2 md:min-h-10 md:rounded-lg md:border md:px-3"
            onclick={() => editorHost.setMinimized(request.key, false)}
          >
            <FilePenLine class="text-muted-foreground size-4 shrink-0" />
            <span class="min-w-0 flex-1 truncate text-left" title={request.title}>{request.title ?? 'Editor'}</span>
            <span class="text-primary shrink-0 font-medium">Reopen editor</span>
            <ChevronUp class="text-primary size-4 shrink-0" />
          </button>
        {/if}
        {#if hasSessionFeature(sessionRegistry.viewedConversation, 'queuedPrompts')}<PendingSteeringMessages />{/if}
        <ActiveSessionBar desktopQueue={draft ? 'draft' : 'auto'} />
        <InputBar bind:this={composer} {draft} showPassage={transcript?.showPassage}>
          {#snippet beforeComposer()}
            <InlineSelect />
          {/snippet}
        </InputBar>
        {#if browserPreview && !isMobileViewport()}
          <div class="relative"><BrowserLink preview /></div>
        {/if}
      </div>
      {#if draft}<div class="draft-space" aria-hidden="true"></div>{/if}
    </div>
  </div>
{/if}

<style>
  .session-column {
    --session-column: min(var(--transcript-width), 100% - 32px);
    --session-working-height: 0px;
  }

  @media (width >= 48rem) {
    .session-column {
      --session-working-height: 2rem;
    }

    /* Center when possible, then shift right just enough to clear the queue. */
    .queue-space:has(:global([data-desktop-queue='beside'])) {
      margin-left: clamp(0px, var(--transcript-width) + 2 * 310px - 100%, 310px - 16px);
    }

    .session-composer {
      width: var(--session-column);
      margin-inline: auto;
      padding-block: 12px 22px;
    }

    .draft-composer h1 {
      margin-bottom: 1.25rem;
      text-align: center;
      font-size: clamp(1.25rem, 2vw, 1.625rem);
      letter-spacing: -0.035em;
      font-weight: 500;
    }

    .draft-composer :global([data-desktop-queue]) {
      position: absolute;
      bottom: 8px;
      left: 12px;
    }

    .draft-space {
      flex: 1.4;
      min-height: 44px;
    }
  }
</style>
