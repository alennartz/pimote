<script lang="ts">
  import type { SessionInfo, TaskIndexRow, TaskSession } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Layers from '@lucide/svelte/icons/layers';
  import NewSessionButton from '#lib/home/NewSessionButton.svelte';
  import HomeSessions from '#lib/home/HomeSessions.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import SessionItem from '#lib/components/SessionItem.svelte';
  import { rotationGesture } from '#lib/components/rotation-gesture.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import { showHome } from '#lib/home/navigation.svelte.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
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
  let checkoutDetails = $state(false);
  const archived = $derived(task.state === 'archived');
  const ready = $derived(task.state === 'ready');
  const shared = $derived(task.checkouts.filter((row) => row.mode === 'shared'));
  const subtitle = $derived(archived ? ' · Archived' : task.basedOn ? ' · Stacked' : shared.length ? ' · Shared member' : '');
  const Chevron = $derived(expanded ? ChevronDown : ChevronRight);
  const SymbolIcon = $derived(archived ? Archive : task.basedOn ? GitFork : Layers);
  const details = { label: 'Checkout details…', icon: GitBranch, run: () => (checkoutDetails = true) };
  const items = $derived<ActionItem[]>(
    archived
      ? [details]
      : [
          details,
          { label: 'Stack task…', icon: GitFork, run: () => launchWorkspace({ view: 'create', primary: task.primary, stack: task.id }) },
          ...shared.map(({ name }) => ({ label: `Isolate ${name}…`, icon: GitBranch, run: () => onCheckout(name) })),
          { label: ready ? 'Undo ready' : 'Mark ready for cleanup', icon: ready ? Undo2 : Check, separator: true, run: onReady },
          ...(ready && !cleanup ? [{ label: 'Cleanup…', icon: Trash2, run: onCleanup }] : []),
        ],
  );
  const history = $derived((expanded ? sessions : task.matchedSessions) ?? []);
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
      {@attach openMenu}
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
      <span class="text-muted-foreground w-16 shrink-0 text-right text-xs max-md:hidden">{formatRelativeTime(new Date(task.lastActivity).toISOString())}</span>
    </button>
    {#if archived}
      <button
        class="text-primary hover:bg-accent flex h-11 cursor-pointer items-center justify-center gap-1 rounded-md text-[13px] max-md:w-[10%] max-md:max-w-11 md:px-2"
        title="Restore {task.name}"
        aria-label="Restore {task.name}"
        onclick={() => onCheckout()}
      >
        <RotateCcw class="size-4" /><span class="max-md:sr-only">Restore</span>
      </button>
    {:else if cleanup}
      <Button
        variant="ghost"
        class="text-muted-foreground gap-1 px-1.5 text-[13px] max-md:h-11 max-md:w-[10%] max-md:max-w-11 max-md:px-0"
        aria-label="Cleanup · {task.name}"
        onclick={onCleanup}
      >
        <Trash2 class="size-3.5" /><span class="max-md:hidden">Cleanup</span>
      </Button>
    {:else}
      <NewSessionButton name={task.name} onclick={() => onOpen()} />
    {/if}
    <ActionMenu class="max-md:w-[10%] max-md:max-w-11" bind:this={rowActions} label="Task actions for {task.name}" {items} />
  </div>
  {#if expanded && detailError}
    <p class="text-destructive py-2" role="alert">{detailError}</p>
  {:else if expanded && !sessions}
    <p class="text-muted-foreground py-2" role="status">Loading sessions…</p>
  {:else if expanded || history.length}
    <HomeSessions sessions={history} includeArchived={archived}>
      {#snippet children(session)}
        <SessionItem session={sessionInfo(session)} workspacePath={task.path} onOpen={() => onOpen(session)} readOnly={archived} hideDelete compact />
      {/snippet}
    </HomeSessions>
  {/if}
</div>

{#if checkoutDetails}
  <Dialog.Root bind:open={checkoutDetails}>
    <Dialog.Content>
      <Dialog.Header>
        <Dialog.Title>Checkout details</Dialog.Title>
        <Dialog.Description>{task.name}</Dialog.Description>
      </Dialog.Header>
      <div class="grid gap-3 text-sm wrap-anywhere">
        {#if task.basedOn}
          {@const base = task.basedOn}
          <button
            class="text-primary hover:bg-accent flex min-h-7 items-center gap-1 rounded-sm max-md:min-h-11"
            onclick={() => {
              checkoutDetails = false;
              showHome({ kind: 'task', primary: task.primary, id: base });
            }}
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
    </Dialog.Content>
  </Dialog.Root>
{/if}
