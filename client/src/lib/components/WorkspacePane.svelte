<script lang="ts">
  import { Folder, Users } from '@lucide/svelte';
  import AgentList from '#lib/agents/AgentList.svelte';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { tick, untrack } from 'svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { homeNavigation, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import HomeTasks, { type HomeTaskState } from '#lib/workspaces/HomeTasks.svelte';
  import { closeOpenSwipeCard } from './SwipeableCard.svelte';
  import WorkspaceSearch from './WorkspaceSearch.svelte';
  import WorkspaceList from './WorkspaceList.svelte';
  import CreateWorkspaceDialog from './CreateWorkspaceDialog.svelte';
  import ConversationItem from './ConversationItem.svelte';
  import AppTiles, { matchingApps } from './AppTiles.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { dismissShare, shareTarget } from '#lib/stores/share-target.svelte.js';

  let search = $state('');
  let tab = $state<HomeTaskState['tab']>('all');
  const archived = $derived(tab === 'archived');
  let scrollElement = $state<HTMLDivElement | null>(null);
  let toolbar: WorkspaceSearch;
  let agentToolbar = $state<AgentList>();
  const unread = $derived(
    [...conversationDirectory.agents, ...conversationDirectory.teams].some(({ id }) => conversationRegistry.conversations[connection.publicConversationId(id)]?.needsAttention),
  );
  let creating = $state(false);
  let target = $state.raw<HomeTarget>();
  let managerLoading = $state(false);
  let expandedIds = $state.raw<string[]>([]);
  let taskState = $state({ loading: false, count: 0 });
  let directoryState = $state({ loading: false, count: 0 });
  const managers = $derived(connection.managers);
  const term = $derived(search.trim().toLowerCase());
  const searching = $derived(!!term);
  const apps = $derived(!archived && searching && serverCapabilities.apps && appsStore.loaded ? matchingApps(appsStore.apps, term) : []);
  const managerConversations = $derived.by(() => {
    if (archived || !term) return [];
    return managers.flatMap(({ label, managerRoot }) => {
      const rows = workspaceStore.conversations.get(managerRoot) ?? [];
      const conversations = rows.filter(
        (row) => !row.durable && (workspaceStore.showArchived || !row.archived) && [label, row.name, row.firstMessage].some((text) => text?.toLowerCase().includes(term)),
      );
      return conversations.length ? [{ managerRoot, label, conversations }] : [];
    });
  });
  const waiting = $derived(directoryState.loading || taskState.loading || managerLoading);
  const empty = $derived(!taskState.count && !directoryState.count && !managerConversations.length && !apps.length);

  $effect(() => {
    if (archived || !searching || !connection.ready || !managers.length) return;
    managerLoading = true;
    let active = true;
    untrack(
      () =>
        void Promise.all(managers.map(({ managerRoot }) => workspaceStore.loadConversations(managerRoot))).finally(() => {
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
    if (next.kind === 'agents' || (next.kind === 'search' && next.query === undefined && homeNavigation.agents)) {
      homeNavigation.agents = true;
      void tick().then(() => agentToolbar?.focus());
      return;
    }
    homeNavigation.agents = false;
    if (next.kind === 'workspace') creating = true;
    else if (next.kind === 'search') {
      if (next.query !== undefined) {
        tab = 'all';
        search = next.query;
      }
      void tick().then(() => toolbar?.focus());
    } else {
      if (next.kind === 'directory') tab = 'all';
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
        <p role="status">Choose a conversation to attach {shareTarget.count === 1 ? 'the shared file' : `${shareTarget.count} shared files`}.</p>
      {/if}
      {#if !shareTarget.loading}<Button variant="ghost" size="sm" onclick={dismissShare}>{shareTarget.count ? 'Cancel' : 'Dismiss'}</Button>{/if}
    </div>
  {/if}
  <div class="bg-muted mx-2 mb-2 flex shrink-0 gap-1 rounded-lg p-0.5 max-md:mt-2 max-md:mb-0">
    {#each [{ agents: false, label: 'Workspaces', icon: Folder }, { agents: true, label: 'Agents', icon: Users }] as option (option.label)}
      <button
        type="button"
        aria-pressed={option.agents === homeNavigation.agents}
        class="text-muted-foreground hover:text-foreground aria-pressed:text-foreground aria-pressed:bg-background flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-sm font-medium aria-pressed:shadow-sm max-md:min-h-11"
        onclick={() => (homeNavigation.agents = option.agents)}
      >
        <option.icon class="size-4" />
        {option.label}
        {#if option.agents && !homeNavigation.agents && unread}<span class="bg-primary size-1.5 rounded-full"><span class="sr-only">Unread</span></span>{/if}
      </button>
    {/each}
  </div>
  {#if homeNavigation.agents}
    <AgentList bind:this={agentToolbar} />
  {/if}
  <div class={homeNavigation.agents ? 'hidden' : 'contents'}>
    <WorkspaceSearch bind:this={toolbar} bind:search {archived} results={scrollElement} />
    <div
      class="min-h-0 flex-1 scroll-py-3 [scrollbar-width:thin] overflow-y-auto overscroll-contain"
      bind:this={scrollElement}
      onscroll={closeOpenSwipeCard}
      inert={shareTarget.loading}
    >
      <div class="flex w-full min-w-0 flex-col gap-4 px-2 pb-8">
        <HomeTasks bind:search bind:tab {target} {expandedIds} onHandled={() => (target = undefined)} onSearchState={(value) => (taskState = value)}>
          {#snippet children(tasks)}
            <WorkspaceList {tasks} bind:expandedIds {search} {scrollElement} {target} onHandled={() => (target = undefined)} onSearchState={(value) => (directoryState = value)} />
          {/snippet}
        </HomeTasks>
        {#each managerConversations as { managerRoot, label, conversations } (managerRoot)}
          <section aria-label="{label} conversations">
            <h2 class="mx-2 mb-1 text-sm font-semibold">{label} <span class="text-muted-foreground text-xs font-normal">{conversations.length}</span></h2>
            {#each conversations as conversation (conversation.id)}<ConversationItem compact {conversation} workspacePath={managerRoot} />{/each}
          </section>
        {/each}
        {#if apps.length}
          <section>
            <h2 class="mx-2 mb-1 text-sm font-semibold">Apps</h2>
            <AppTiles {search} />
          </section>
        {/if}
        {#if !archived && searching && empty && connection.ready}
          <div class="text-muted-foreground flex flex-col items-center gap-3 py-6 text-center text-sm">
            {#if waiting}
              <p role="status">Searching…</p>
            {:else}
              <p role="status">No matching tasks, workspaces, conversations or apps.</p>
            {/if}
          </div>
        {/if}
      </div>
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
