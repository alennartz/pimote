<script lang="ts">
  import { ChevronDown, Network } from '@lucide/svelte';
  import type { TeamBoards } from '#lib/stores/team-boards.svelte.js';
  import BoardThread from './BoardThread.svelte';

  let { boards }: { boards: TeamBoards } = $props();
  const current = $derived(boards.current);
  const nextUnread = $derived(boards.teams.find((team) => team !== current && team.unread));
</script>

{#if current}
  <div class="flex shrink-0 items-center gap-2 px-4 pt-2">
    {#if boards.teams.length > 1}
      <label class="relative flex min-w-0 flex-1 items-center">
        <Network class="text-primary pointer-events-none absolute left-3 size-4" aria-hidden="true" />
        <select
          class="border-input bg-background focus-visible:ring-ring w-full min-w-0 appearance-none truncate rounded-lg border py-2 pr-8 pl-9 font-medium outline-none focus-visible:ring-2 max-md:min-h-11"
          aria-label="Team"
          title={current.label}
          value={current.boardId}
          onchange={(event) => (boards.selectedId = event.currentTarget.value)}
        >
          {#each boards.teams as team (team.boardId)}
            <option value={team.boardId}>{team.label}{team.unread ? ` · ${team.unread} unread` : ''}</option>
          {/each}
        </select>
        <ChevronDown class="text-muted-foreground pointer-events-none absolute right-3 size-4" aria-hidden="true" />
      </label>
      {#if nextUnread}
        <button
          class="text-primary bg-primary/10 hover:bg-primary/15 focus-visible:ring-ring shrink-0 rounded-lg px-2 py-2 text-xs font-semibold tabular-nums outline-none focus-visible:ring-2 max-md:min-h-11"
          type="button"
          aria-label={`Go to ${nextUnread.label}, ${nextUnread.unread} unread`}
          title={`Go to ${nextUnread.label}`}
          onclick={() => (boards.selectedId = nextUnread.boardId)}
        >
          {boards.unread - current.unread} unread
        </button>
      {/if}
    {:else}
      <Network class="text-primary size-4 shrink-0" aria-hidden="true" />
      <h3 class="font-semibold [overflow-wrap:anywhere]">{current.label}</h3>
    {/if}
  </div>
  {#key current}
    <BoardThread board={current} />
  {/key}
{/if}
