<script lang="ts">
  import { getAbortSignal, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { ArchiveConversation, ArchiveIndexRequest, ArchiveRow, TaskWorkspace } from '@pimote/shared';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import ConversationItem from '#lib/components/ConversationItem.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';

  let {
    query,
    revision,
    revealId,
    onRevealed,
    onRestore,
    onSearchState,
  }: {
    query: string;
    revision: number;
    revealId?: string;
    onRevealed: () => void;
    onRestore: (task: TaskWorkspace) => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
  } = $props();

  let scope = $state<ArchiveIndexRequest['scope']>('mine');
  let rows = $state.raw<ArchiveRow[]>([]);
  let total = $state(0);
  let offset = $state(0);
  let loading = $state(true);
  let error = $state('');
  let retry = $state(0);
  let list: HTMLUListElement;
  const expanded = new SvelteMap<string, boolean>();
  const connected = $derived(connection.status === 'connected');
  const request = $derived<ArchiveIndexRequest>({ op: 'archives', scope, query: query || undefined });

  function key(row: ArchiveRow) {
    return row.kind === 'task' ? `task:${row.task.id}` : `conversation:${row.conversation.id}`;
  }

  $effect(() => {
    if (revealId) scope = 'all';
  });

  $effect(() => {
    void request;
    rows = [];
    total = 0;
    offset = 0;
    expanded.clear();
  });

  let loadMore = $state<() => void>();
  $effect(() => {
    void revision;
    void retry;
    if (!connected) return;
    const params = request;
    const signal = getAbortSignal();
    async function load(more: boolean) {
      loading = true;
      error = '';
      const results = new SvelteMap((more ? rows : []).map((row) => [key(row), row]));
      let start = more ? offset : 0;
      try {
        // Live updates refresh the whole visible window, not just its last page.
        do {
          const { archives } = await taskWorkspace({ ...params, offset: start, limit: 50 });
          if (signal.aborted) return;
          if (!archives) throw new Error('Archives unavailable.');
          for (const row of archives.rows) results.set(key(row), row);
          start += archives.rows.length;
          total = archives.rows.length ? archives.total : start;
          if (!archives.rows.length) break;
        } while (start < total && start < offset);
        offset = start;
        rows = [...results.values()];
      } catch (reason) {
        if (!signal.aborted) error = reason instanceof Error ? reason.message : 'Could not load archives.';
      } finally {
        if (!signal.aborted) loading = false;
      }
    }
    loadMore = () => void load(true);
    untrack(() => void load(false));
  });

  $effect(() => {
    const state = { loading: loading || !connected, count: total };
    untrack(() => onSearchState?.(state));
  });

  $effect(() => {
    if (!revealId || scope !== 'all' || loading || !connected) return;
    if (!error) {
      const id = revealId;
      const match = rows.findIndex((row) => row.kind === 'task' && row.task.id === id);
      if (match !== -1) {
        expanded.set(id, true);
        const button = list.children[match]?.querySelector('button');
        button?.focus({ preventScroll: true });
        button?.scrollIntoView({ block: 'nearest' });
      } else if (offset < total) {
        untrack(() => loadMore?.());
        return;
      } else {
        error = 'This task is no longer available.';
      }
    }
    onRevealed();
  });
</script>

{#snippet conversation(item: ArchiveConversation, context: string, readOnly: boolean)}
  {@const date = new Date(item.archivedAt).toISOString()}
  <ConversationItem
    conversation={{ ...item, created: date, modified: date, messageCount: item.messageCount ?? 0 }}
    workspacePath={item.cwd}
    archiveContext={context}
    {readOnly}
    hideDelete
    compact
  />
{/snippet}

<div class="flex items-center gap-1 py-1" role="group" aria-label="Archive scope">
  {#each ['mine', 'all'] as const as choice (choice)}
    <button
      class="hover:bg-accent text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground min-h-8 cursor-pointer rounded-md px-2 text-[13px] font-medium max-md:min-h-11"
      aria-label={choice === 'mine' ? 'Mine' : 'All archives'}
      aria-pressed={scope === choice}
      onclick={() => (scope = choice)}
    >
      {choice === 'mine' ? 'Mine' : 'All'}
    </button>
  {/each}
</div>
<ul bind:this={list} aria-label="Archived" aria-busy={loading}>
  {#each rows as row (key(row))}
    <li>
      {#if row.kind === 'conversation'}
        {@render conversation(row.conversation, row.task ? `${row.primaryName} / ${row.task.name}` : row.primaryName, false)}
      {:else}
        {@const task = row.task}
        {@const open = expanded.get(task.id) ?? !!query}
        {@const date = new Date(row.archivedAt).toISOString()}
        <div class="hover:bg-accent flex items-center rounded-lg">
          <button
            class="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-1 py-1.5 text-left text-[13px]"
            data-home-result
            aria-expanded={open}
            onclick={() => expanded.set(task.id, !open)}
          >
            <ChevronRight class="text-muted-foreground size-4 shrink-0 {open ? 'rotate-90' : ''}" />
            <span class="min-w-0 flex-1">
              <span class="line-clamp-2 font-medium wrap-anywhere">{task.name}</span>
              <span class="text-muted-foreground flex items-center gap-1.5 text-xs">
                <span class="truncate" title={row.primary}>{row.primaryName}</span>
                <time class="shrink-0 border-l pl-1.5 tabular-nums" datetime={date}>{formatRelativeTime(date)}</time>
              </span>
            </span>
          </button>
          <Button variant="ghost" size="icon" aria-label="Restore task {task.name}" title="Restore task" disabled={!connected} onclick={() => onRestore(task)}>
            <ArchiveRestore />
          </Button>
        </div>
        {#if open}
          <ul class="ml-3 border-l pl-1.5">
            {#each row.conversations as item (item.id)}
              <li>{@render conversation(item, row.primaryName, true)}</li>
            {:else}
              <li class="text-muted-foreground py-2 pl-2 text-[13px]">No conversations</li>
            {/each}
          </ul>
        {/if}
      {/if}
    </li>
  {/each}
</ul>
{#if error}
  <p class="text-destructive py-2 text-sm wrap-anywhere" role="alert">{error} <Button variant="ghost" onclick={() => retry++}>Retry</Button></p>
{:else if !connected || loading}
  <p class="text-muted-foreground py-5 text-sm" role="status">{connected ? 'Loading archives…' : 'Connecting to server…'}</p>
{:else if !rows.length}
  <p class="text-muted-foreground py-5 text-sm" role="status">{query ? 'No matching archives.' : 'No archived tasks or conversations.'}</p>
{:else if offset < total}
  <Button variant="ghost" class="w-full" onclick={loadMore}>Load more</Button>
{/if}
