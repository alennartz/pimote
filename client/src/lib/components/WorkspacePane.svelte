<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { homeNavigation, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import HomeTasks from '#lib/workspaces/HomeTasks.svelte';
  import { closeOpenSwipeCard } from './SwipeableCard.svelte';
  import WorkspaceSearch from './WorkspaceSearch.svelte';
  import WorkspaceList from './WorkspaceList.svelte';
  import CreateWorkspaceDialog from './CreateWorkspaceDialog.svelte';
  import SessionItem from './SessionItem.svelte';
  import AppTiles, { matchingApps } from './AppTiles.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { dismissShare, shareTarget } from '#lib/stores/share-target.svelte.js';

  let search = $state('');
  let scrollElement = $state<HTMLDivElement | null>(null);
  let toolbar: WorkspaceSearch;
  let creating = $state(false);
  let target = $state.raw<HomeTarget>();
  let managerLoading = $state(false);
  let expandedIds = $state.raw<string[]>([]);
  let taskState = $state({ loading: false, count: 0 });
  let directoryState = $state({ loading: false, count: 0 });
  const managers = $derived(connection.managers);
  const term = $derived(search.trim().toLowerCase());
  const searching = $derived(!!term);
  const apps = $derived(searching && serverCapabilities.apps && appsStore.loaded ? matchingApps(appsStore.apps, term) : []);
  const managerSessions = $derived.by(() => {
    if (!term) return [];
    return managers.flatMap(({ label, managerRoot }) => {
      const rows = workspaceStore.sessions.get(managerRoot) ?? [];
      const sessions = rows.filter(
        (row) => (workspaceStore.showArchived || !row.archived) && [label, row.name, row.firstMessage].some((text) => text?.toLowerCase().includes(term)),
      );
      return sessions.length ? [{ managerRoot, label, sessions }] : [];
    });
  });
  const waiting = $derived(directoryState.loading || taskState.loading || managerLoading);
  const empty = $derived(!taskState.count && !directoryState.count && !managerSessions.length && !apps.length);

  $effect(() => {
    if (!searching || !connection.ready || !managers.length) return;
    managerLoading = true;
    let active = true;
    untrack(
      () =>
        void Promise.all(managers.map(({ managerRoot }) => workspaceStore.loadSessions(managerRoot))).finally(() => {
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
    if (!isMobileViewport()) desktopPanes.showLeft();
    if (next.kind === 'workspace') creating = true;
    else if (next.kind === 'search') {
      if (next.query !== undefined) search = next.query;
      void tick().then(() => toolbar?.focus());
    } else {
      search = '';
      target = next;
    }
  });
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if shareTarget.loading || shareTarget.count || shareTarget.error}
    <div class="bg-primary/10 mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm">
      {#if shareTarget.error}
        <p role="alert">{shareTarget.error}</p>
      {:else if shareTarget.loading}
        <p role="status">Loading shared files…</p>
      {:else}
        <p role="status">Choose a session to attach {shareTarget.count === 1 ? 'the shared file' : `${shareTarget.count} shared files`}.</p>
      {/if}
      {#if !shareTarget.loading}<Button variant="ghost" size="sm" onclick={dismissShare}>{shareTarget.count ? 'Cancel' : 'Dismiss'}</Button>{/if}
    </div>
  {/if}
  <WorkspaceSearch bind:this={toolbar} bind:search results={scrollElement} />
  <div
    class="min-h-0 flex-1 scroll-py-3 [scrollbar-width:thin] overflow-y-auto overscroll-contain"
    bind:this={scrollElement}
    onscroll={closeOpenSwipeCard}
    inert={shareTarget.loading}
  >
    <div class="flex w-full min-w-0 flex-col gap-4 px-2 pb-8">
      <HomeTasks {search} {target} {expandedIds} onHandled={() => (target = undefined)} onSearchState={(value) => (taskState = value)}>
        {#snippet children(tasks)}
          <WorkspaceList {tasks} bind:expandedIds {search} {scrollElement} {target} onHandled={() => (target = undefined)} onSearchState={(value) => (directoryState = value)} />
        {/snippet}
      </HomeTasks>
      {#each managerSessions as { managerRoot, label, sessions } (managerRoot)}
        <section aria-label="{label} sessions">
          <h2 class="mx-2 mb-1 text-sm font-semibold">{label} <span class="text-muted-foreground text-xs font-normal">{sessions.length}</span></h2>
          {#each sessions as session (session.id)}<SessionItem compact {session} workspacePath={managerRoot} />{/each}
        </section>
      {/each}
      {#if apps.length}
        <section>
          <h2 class="mx-2 mb-1 text-sm font-semibold">Apps</h2>
          <AppTiles {search} />
        </section>
      {/if}
      {#if searching && empty && connection.ready}
        <div class="text-muted-foreground flex flex-col items-center gap-3 py-6 text-center text-sm">
          {#if waiting}
            <p role="status">Searching…</p>
          {:else}
            <p role="status">No matching tasks, workspaces, sessions or apps.</p>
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
