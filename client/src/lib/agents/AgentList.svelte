<script lang="ts">
  import { Ellipsis, Plus, Sparkles, UserRound, Users } from '@lucide/svelte';
  import WorkspaceSearch from '#lib/components/WorkspaceSearch.svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { conversations } from '#lib/stores/conversations.svelte.js';
  import { shareTarget } from '#lib/stores/share-target.svelte.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { matches, openConversation, subtitle, type DirectoryEntry } from './directory.js';

  let toolbar: WorkspaceSearch;
  let results = $state<HTMLDivElement>();
  let search = $state('');
  let error = $state('');
  let opening = $state(false);
  const groups = $derived([
    { title: 'Agents', kind: 'agent', entries: conversations.agents.filter((entry) => matches(entry, search)) },
    { title: 'Teams', kind: 'team', entries: conversations.teams.filter((entry) => matches(entry, search)) },
  ] as const);

  export function focus() {
    toolbar.focus();
  }
  async function open(entry: DirectoryEntry) {
    error = '';
    opening = true;
    try {
      await openConversation(entry);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not open conversation.';
    } finally {
      opening = false;
    }
  }
  const icon = 'grid size-8 max-md:size-11 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground';
</script>

<WorkspaceSearch agents bind:this={toolbar} bind:search {results} />
<div bind:this={results} inert={shareTarget.loading} class="min-h-0 flex-1 [scrollbar-width:thin] overflow-y-auto overscroll-contain px-2 pb-8 text-sm">
  {#if conversations.error}
    <div class="flex items-center justify-between gap-2 p-2">
      <span class="text-destructive" role="alert">{conversations.error}</span>
      <button type="button" class="underline" onclick={() => void conversations.load(sessionRegistry.viewedSessionId ?? undefined)}>Retry</button>
    </div>
  {/if}
  {#if error}<p role="alert" class="text-destructive p-2">{error}</p>{/if}
  {#if conversations.loading && !conversations.loaded}
    <p role="status" class="text-muted-foreground p-4 text-center">Loading…</p>
  {:else if search.trim() && !groups.some((group) => group.entries.length)}
    <p role="status" class="text-muted-foreground p-4 text-center">No matches</p>
  {:else}
    {#each groups as group (group.kind)}
      {#if !search.trim() || group.entries.length}
        <section class="mb-3" aria-label={group.title}>
          <div class="mb-1 flex min-h-9 items-center justify-between border-b pl-2">
            <h2 class="font-semibold">{group.title}</h2>
            <button type="button" class={icon} aria-label="New {group.kind}" title="New {group.kind}" onclick={() => (homeNavigation.dialog = { kind: group.kind })}>
              <Plus class="size-4" />
            </button>
          </div>
          {#each group.entries as entry (entry.id)}
            {@const id = connection.publicSessionId(entry.id)}
            {@const current = sessionRegistry.viewedSessionId === id}
            {@const Icon = 'members' in entry ? Users : entry.workspacePath === connection.managerRoot ? Sparkles : UserRound}
            <div class="flex items-center rounded-lg {current ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'}">
              <button
                type="button"
                data-home-result
                aria-current={current ? 'page' : undefined}
                class="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left max-md:py-2.5"
                disabled={opening}
                onclick={() => void open(entry)}
              >
                <Icon class="text-muted-foreground size-4 shrink-0 max-md:size-5" />
                <span class="min-w-0">
                  <span class="flex items-center gap-2">
                    <span class="truncate font-medium max-md:text-[15px]">{entry.name}</span>
                    {#if sessionRegistry.sessions[id]?.needsAttention}<span class="bg-primary size-1.5 shrink-0 rounded-full"><span class="sr-only">Unread</span></span>{/if}
                  </span>
                  <span class="text-muted-foreground block truncate text-xs">{subtitle(entry)}</span>
                </span>
              </button>
              <button
                type="button"
                class={icon}
                aria-label="Manage {entry.name}"
                title="Manage {entry.name}"
                onclick={() => (homeNavigation.dialog = { kind: 'manage', id: entry.id })}
              >
                <Ellipsis class="size-4 max-md:size-5" />
              </button>
            </div>
          {/each}
        </section>
      {/if}
    {/each}
  {/if}
</div>
