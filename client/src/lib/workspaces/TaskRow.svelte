<script lang="ts">
  import type { SessionInfo, TaskIndexRow, TaskSession } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Layers from '@lucide/svelte/icons/layers';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import SessionItem from '#lib/components/SessionItem.svelte';
  import { rotationGesture } from '#lib/components/rotation-gesture.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import WorkspaceActivity from '#lib/home/WorkspaceActivity.svelte';
  import { showHome } from '#lib/home/navigation.svelte.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { shortRef } from './TaskPicker.svelte';

  let {
    task,
    owner,
    expanded,
    cleanup,
    sessions,
    detailError,
    toggle,
    onCleanup,
    onCheckout,
    onReady,
    onOpen,
  }: {
    task: TaskIndexRow;
    owner: string;
    expanded: boolean;
    cleanup: boolean;
    sessions?: TaskSession[];
    detailError: string;
    toggle: () => void;
    onCleanup: () => void;
    onCheckout: (member?: string) => void;
    onReady: () => void;
    onOpen: (session?: TaskSession) => void;
  } = $props();

  let rowActions = $state<ActionMenu>();
  let limit = $state(6);
  let openOnly = $state(false);
  const archived = $derived(task.state === 'archived');
  const ready = $derived(task.state === 'ready');
  const shared = $derived(task.checkouts.filter((row) => row.mode === 'shared'));
  const subtitle = $derived(archived ? ' · Archived' : task.basedOn ? ' · Stacked' : shared.length ? ' · Shared member' : '');
  const Chevron = $derived(expanded ? ChevronDown : ChevronRight);
  const SymbolIcon = $derived(archived ? Archive : task.basedOn ? GitFork : Layers);
  const items = $derived<ActionItem[]>([
    { label: 'Stack task…', icon: GitFork, run: () => launchWorkspace({ view: 'create', primary: task.primary, stack: task.id }) },
    ...shared.map(({ name }) => ({ label: `Isolate ${name}…`, icon: GitBranch, run: () => onCheckout(name) })),
    { label: ready ? 'Undo ready' : 'Mark ready for cleanup', icon: ready ? Undo2 : Check, separator: true, run: onReady },
    ...(ready && !cleanup ? [{ label: 'Cleanup…', icon: Trash2, run: onCleanup }] : []),
  ]);
  const saved = $derived(sessions?.filter((session) => !session.archived) ?? []);
  const history = $derived(expanded ? (archived || workspaceStore.showArchived ? (sessions ?? []) : saved) : (task.matchedSessions ?? []));
  const open = $derived(history.filter((session) => session.openUsers?.length));
  const visible = $derived(expanded && openOnly ? open : history);
  const openMenu = rotationGesture('row', (anchor) => rowActions?.open(anchor));

  function sessionInfo(session: TaskSession): SessionInfo {
    const modified = new Date(session.updatedAt).toISOString();
    return { ...session, created: modified, modified, messageCount: session.messageCount ?? 0 };
  }
</script>

<div class="border-b {expanded ? 'bg-sidebar/70 rounded-lg' : ''}">
  <div class="flex items-center">
    <button
      class="hover:bg-foreground/5 flex min-h-[60px] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-0.5 py-3 text-left text-[15px] select-none md:gap-2.5 md:px-2 md:py-2.5 md:text-sm"
      aria-expanded={expanded}
      data-task-id={task.id}
      data-home-result
      onclick={toggle}
      {@attach archived ? undefined : openMenu}
    >
      <Chevron class="text-muted-foreground size-4 shrink-0" />
      <SymbolIcon class="text-muted-foreground size-4 shrink-0 max-md:hidden" />
      <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span class="block leading-5 font-medium md:truncate" title={task.name}>{task.name}</span>
        <span class="text-muted-foreground mt-0.5 block text-xs md:truncate" title={task.primary}>
          {owner}{subtitle}{#if ready}
            · <span class="text-status-connected font-medium">Ready</span>{/if}
        </span>
      </span>
      <WorkspaceActivity count={task.openSessionCount} users={task.openUsers} />
      <span class="text-muted-foreground w-16 shrink-0 text-right text-xs max-md:hidden">{formatRelativeTime(new Date(task.lastActivity).toISOString())}</span>
    </button>
    {#if cleanup}
      <Button variant="ghost" class="text-muted-foreground gap-1 px-1.5 text-[13px] max-md:size-11" aria-label="Cleanup · {task.name}" onclick={onCleanup}>
        <Trash2 class="size-3.5" /><span class="max-md:hidden">Cleanup</span>
      </Button>
    {/if}
    {#if archived}
      <Button variant="ghost" class="text-primary gap-1 px-1.5 text-[13px] max-md:h-11" aria-label="Restore {task.name}" onclick={() => onCheckout()}>
        <RotateCcw class="size-3.5" />Restore
      </Button>
    {:else}
      <ActionMenu bind:this={rowActions} label="Task actions for {task.name}" {items} />
    {/if}
  </div>
  {#if expanded || history.length}
    <div class="min-w-0 [overflow-wrap:anywhere] {expanded ? 'pr-3 pb-3 pl-3 md:pl-14' : 'pl-4 md:pl-9'}">
      {#if expanded}
        <div class="text-muted-foreground mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
          {#if task.basedOn}
            {@const base = task.basedOn}
            <button
              class="text-primary hover:bg-accent flex min-h-7 items-center gap-1 rounded-sm max-md:min-h-11"
              onclick={() => showHome({ kind: 'task', primary: task.primary, id: base })}
            >
              <GitFork class="size-3.5" />Based on {task.basedOnName ?? base}
            </button>
          {/if}
          {#if archived}<span>Checkouts removed</span>{/if}
          {#each task.checkouts as row (row.name)}
            <span title={row.source}>
              {row.name} ·
              {#if row.mode !== 'worktree'}
                {row.mode === 'persona' ? 'Shared persona' : 'Shared'}
              {:else if archived && row.finalCommit}
                Final <code title={row.finalCommit}>{shortRef(row.finalCommit)}</code>
              {:else}
                Worktree · {row.startBranch || shortRef(row.startCommit ?? '')}
              {/if}
              {#if row.landedCommit}
                · Landed <code title={row.landedCommit}>{shortRef(row.landedCommit)}</code>{/if}
            </span>
          {/each}
        </div>
        <div class="flex min-h-9 flex-wrap items-center gap-1 border-b max-md:min-h-11">
          <h3 class="mr-auto text-[13px] font-semibold">
            Sessions {#if sessions}<span class="text-muted-foreground ml-1 text-xs font-normal">{saved.length}</span>{/if}
          </h3>
          {#if openOnly || (open.length && open.length < history.length)}
            <Button class="text-muted-foreground px-1.5 text-xs max-md:h-11" variant="ghost" aria-pressed={openOnly} onclick={() => (openOnly = !openOnly)}>
              {openOnly ? 'Show all' : 'Open only'}
            </Button>
          {/if}
          {#if !archived}
            <Button variant="ghost" class="text-primary h-8 gap-1 px-1.5 text-[13px] max-md:h-11" aria-label="New session in {task.name}" onclick={() => onOpen()}>
              <Plus class="size-3.5" />New session
            </Button>
          {/if}
        </div>
        {#if detailError}
          <p class="text-destructive py-2" role="alert">{detailError}</p>
        {:else if !sessions}
          <p class="text-muted-foreground py-2" role="status">Loading sessions…</p>
        {:else if openOnly && !open.length}
          <p class="text-muted-foreground py-2 text-[13px]">No open sessions.</p>
        {:else if !openOnly && history.length > saved.length}
          <p class="text-muted-foreground py-2 text-[13px]">Also showing {history.length - saved.length} archived</p>
        {:else if !history.length}
          <p class="text-muted-foreground py-2 text-[13px]">{sessions.length ? 'Only archived sessions.' : 'No sessions yet.'}</p>
        {/if}
      {/if}
      <div class="mt-1 grid gap-1">
        {#each visible.slice(0, limit) as session (session.id)}
          <SessionItem session={sessionInfo(session)} workspacePath={task.path} onOpen={() => onOpen(session)} readOnly={archived} hideDelete />
        {/each}
      </div>
      {#if visible.length > limit}
        <Button variant="ghost" class="text-muted-foreground h-11 text-xs" onclick={() => (limit += 20)}>Show more sessions</Button>
      {/if}
    </div>
  {/if}
</div>
