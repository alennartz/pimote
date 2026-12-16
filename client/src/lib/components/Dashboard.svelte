<script lang="ts">
  import { tick, untrack } from 'svelte';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { homeNavigation, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { isPlaceholderSessionId, submitManagerMessage, type ManagerSubmitPorts } from '#lib/manager-composer.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import HomeTasks from '#lib/workspaces/HomeTasks.svelte';
  import { closeOpenSwipeCard } from './SwipeableCard.svelte';
  import HomeToolbar from './HomeToolbar.svelte';
  import WorkspaceList from './WorkspaceList.svelte';
  import CreateWorkspaceDialog from './CreateWorkspaceDialog.svelte';
  import SessionItem from './SessionItem.svelte';
  import AppTiles, { matchingApps } from './AppTiles.svelte';

  let search = $state('');
  let scrollElement = $state<HTMLDivElement | null>(null);
  let toolbar: HomeToolbar;
  let creating = $state(false);
  let target = $state.raw<HomeTarget>();
  let managerBusy = $state(false);
  let managerError = $state('');
  let managerLoading = $state(false);
  let expandedIds = $state.raw<string[]>([]);
  let taskState = $state({ loading: false, count: 0 });
  let directoryState = $state({ loading: false, count: 0 });
  const managerRoot = $derived(connection.managerRoot);
  const managerReady = $derived(connection.ready && managerRoot !== null);
  const term = $derived(search.trim().toLowerCase());
  const searching = $derived(!!term);
  const apps = $derived(searching && serverCapabilities.apps && appsStore.loaded ? matchingApps(appsStore.apps, term) : []);
  const managerSessions = $derived.by(() => {
    if (!term || !managerRoot) return [];
    const rows = workspaceStore.sessions.get(managerRoot) ?? [];
    return rows.filter((row) => (workspaceStore.showArchived || !row.archived) && ['manager', row.name, row.firstMessage].some((text) => text?.toLowerCase().includes(term)));
  });
  const waiting = $derived(directoryState.loading || taskState.loading || managerLoading);
  const empty = $derived(!taskState.count && !directoryState.count && !managerSessions.length && !apps.length);

  const managerPorts: ManagerSubmitPorts = {
    openManagerSession: async (root) => {
      const response = await openNewSession(root);
      const sessionId = (response.data as { sessionId?: string } | undefined)?.sessionId;
      return { success: response.success, sessionId };
    },
    sendMessage: async (sessionId, message) => {
      try {
        const response = await connection.send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer' });
        if (response.success) return true;
        managerError = response.error || 'Could not send to Manager.';
      } catch {
        managerError = 'Could not reach Manager.';
      }
      // Opening the session can navigate away from Home before the send completes.
      const session = sessionRegistry.sessions[sessionId];
      if (session && !session.draftText) sessionRegistry.setDraftText(sessionId, message);
      return false;
    },
    switchToSession,
  };

  async function askManager(text: string) {
    if (!managerRoot || !managerReady || managerBusy || !text.trim()) return;
    managerBusy = true;
    managerError = '';
    try {
      const viewed = sessionRegistry.viewed;
      const sent = await submitManagerMessage(
        {
          viewed: viewed ? { sessionId: viewed.sessionId } : undefined,
          viewedIsManager: viewed != null && !isPlaceholderSessionId(viewed.sessionId) && viewed.workspacePath === managerRoot,
          managerRoot,
          text,
        },
        managerPorts,
      );
      if (sent) search = '';
      else if (!managerError) managerError = 'Could not open Manager. Try again.';
    } finally {
      managerBusy = false;
    }
  }

  $effect(() => {
    if (connection.status === 'connected') {
      untrack(() => void workspaceStore.ensureLoaded());
    }
  });

  $effect(() => {
    const path = managerRoot;
    if (!searching || !path || !managerReady) return;
    managerLoading = true;
    let active = true;
    untrack(
      () =>
        void workspaceStore.loadSessions(path).finally(() => {
          if (active) managerLoading = false;
        }),
    );
    return () => {
      active = false;
      managerLoading = false;
    };
  });

  let unfilteredScroll = 0;
  $effect.pre(() => {
    const scroller = scrollElement;
    if (!scroller) return;
    if (searching) {
      unfilteredScroll = scroller.scrollTop;
      scroller.scrollTop = 0;
    } else {
      void tick().then(() => {
        if (!searching && !target) scroller.scrollTop = unfilteredScroll;
      });
    }
  });

  $effect(() => {
    const next = homeNavigation.target;
    if (!next) return;
    homeNavigation.target = undefined;
    if (next.kind === 'workspace') creating = true;
    else if (next.kind === 'manager') {
      if (next.history) search = 'Manager';
      void tick().then(() => toolbar.focus());
    } else {
      search = '';
      target = next;
    }
  });
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <HomeToolbar
    bind:this={toolbar}
    bind:search
    results={scrollElement}
    {managerReady}
    showGettingStarted={managerReady && connection.freshProfile}
    busy={managerBusy}
    onSubmitManager={askManager}
  />
  <div class="min-h-0 flex-1 scroll-py-3 overflow-y-auto overscroll-contain" bind:this={scrollElement} onscroll={closeOpenSwipeCard}>
    <div class="mx-auto flex w-full max-w-[66rem] min-w-0 flex-col gap-6 px-4 pt-4 pb-12 md:px-[3vw] md:pt-6">
      {#if managerError}<div role="alert" class="text-destructive text-sm">{managerError}</div>{/if}
      {#if !serverCapabilities.apps && appsStore.loaded && appsStore.sync.status === 'error'}
        <div class="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm" role="alert">
          <AlertTriangle class="mt-0.5 size-4 shrink-0" />
          <span>Apps are disabled, but existing routes can still be reachable. Cleanup will retry.</span>
        </div>
      {/if}
      <HomeTasks {search} {target} {expandedIds} onHandled={() => (target = undefined)} onSearchState={(value) => (taskState = value)}>
        {#snippet children(tasks)}
          <WorkspaceList {tasks} bind:expandedIds {search} {scrollElement} {target} onHandled={() => (target = undefined)} onSearchState={(value) => (directoryState = value)} />
        {/snippet}
      </HomeTasks>
      {#if managerRoot && managerSessions.length}
        <section aria-label="Manager sessions">
          <h2 class="mb-2 text-lg font-semibold tracking-tight">Manager <span class="text-muted-foreground text-xs font-normal">{managerSessions.length}</span></h2>
          {#each managerSessions as session (session.id)}<SessionItem {session} workspacePath={managerRoot} />{/each}
        </section>
      {/if}
      {#if apps.length}
        <section>
          <h2 class="mb-2 text-lg font-semibold tracking-tight">Apps</h2>
          <AppTiles {search} />
        </section>
      {/if}
      {#if searching && empty && connection.ready}
        <div class="text-muted-foreground flex flex-col items-center gap-3 py-6 text-center text-sm">
          {#if waiting}
            <p role="status">Searching…</p>
          {:else}
            <p role="status">No matching tasks, workspaces, sessions or apps.</p>
            {#if managerReady}
              <button
                type="button"
                class="bg-primary/10 text-primary hover:bg-primary/15 inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-lg px-4 py-2.5 text-left font-medium disabled:opacity-50"
                disabled={managerBusy}
                onclick={() => void askManager(search)}
              >
                <Sparkles class="size-4 shrink-0" /><span class="line-clamp-3 wrap-anywhere">Ask Manager “{search.trim()}”</span><kbd class="hidden md:block">↵</kbd>
              </button>
            {/if}
          {/if}
        </div>
      {/if}
    </div>
  </div>
</div>
{#if creating}<CreateWorkspaceDialog onClose={() => (creating = false)} />{/if}

<style>
  :global([data-home-result][data-home-selected]) {
    background: var(--accent);
    box-shadow: inset 0 0 0 1px var(--ring);
  }
</style>
