<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import type { TaskIndexRow } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Layers from '@lucide/svelte/icons/layers';
  import NewConversationButton from '#lib/home/NewConversationButton.svelte';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Target from '@lucide/svelte/icons/target';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import { rotationGesture } from '#lib/components/rotation-gesture.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import { showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { shortRef } from './TaskPicker.svelte';

  let {
    task,
    expanded,
    cleanup,
    control,
    disabled,
    loading,
    detailError,
    toggle,
    onCleanup,
    onGoal,
    onCheckout,
    onReady,
    onOpen,
  }: {
    task: TaskIndexRow;
    expanded: boolean;
    cleanup: boolean;
    control: HTMLButtonAttributes;
    disabled: boolean;
    loading: boolean;
    detailError?: string;
    toggle: () => void;
    onCleanup: () => void;
    onGoal: () => void;
    onCheckout: (member?: string) => void;
    onReady: () => void;
    onOpen: () => void;
  } = $props();

  let rowActions = $state<ActionMenu>();
  let checkoutDetails = $state(false);
  const archived = $derived(task.state === 'archived');
  const ready = $derived(task.state === 'ready');
  const shared = $derived(task.checkouts.filter((row) => row.mode === 'shared'));
  const openUsers = $derived(openUsersLabel(task.openUsers));
  const Chevron = $derived(expanded ? ChevronDown : ChevronRight);
  const SymbolIcon = $derived(archived ? Archive : task.basedOn ? GitFork : Layers);
  const details = { label: 'Checkout details…', icon: GitBranch, run: () => (checkoutDetails = true) };
  const items = $derived<ActionItem[]>(
    archived
      ? [details]
      : [
          details,
          { label: task.goal ? 'Edit task goal…' : 'Add task goal…', icon: Target, run: onGoal },
          { label: 'Stack task…', icon: GitFork, run: () => launchWorkspace({ view: 'create', primary: task.primary, stack: task.id }) },
          ...shared.map(({ name }) => ({ label: `Isolate ${name}…`, icon: GitBranch, run: () => onCheckout(name) })),
          { label: ready ? 'Undo ready' : 'Mark ready for cleanup', icon: ready ? Undo2 : Check, separator: true, run: onReady },
          ...(ready && !cleanup ? [{ label: 'Cleanup…', icon: Trash2, run: onCleanup }] : []),
        ],
  );
  const openMenu = rotationGesture('row', (anchor) => rowActions?.open(anchor));
</script>

<div class="group hover:bg-accent flex min-w-0 items-center rounded-lg py-px">
  <button
    {...control}
    class="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-1 py-1 text-left text-[13px] font-medium select-none max-md:min-h-11 max-md:text-sm"
    aria-expanded={expanded}
    data-task-id={task.id}
    data-home-result
    onclick={toggle}
    {@attach openMenu}
  >
    <Chevron class="text-muted-foreground size-4 shrink-0" />
    <SymbolIcon class="size-4 shrink-0 text-(--link)" />
    <span class="min-w-0 flex-1">
      <span class="wrap-anywhere {expanded ? 'block' : 'md:line-clamp-2'}" title={task.name}>{task.name}</span>
      {#if ready || archived || task.openConversationCount}
        <span class="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs font-normal">
          {#if ready || archived}
            <span class="bg-muted rounded px-1 text-[11px]">{ready ? 'Ready' : 'Archived'}</span>
          {/if}
          {#if task.openConversationCount}
            <span>{task.openConversationCount} open</span>
            <span class="min-w-0 flex-1 truncate" title={openUsers}>{openUsers}</span>
          {/if}
        </span>
      {/if}
    </span>
  </button>
  <fieldset {disabled} class="contents">
    {#if archived}
      <button
        class="text-primary hover:bg-accent flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md max-md:h-11 max-md:w-9"
        title="Restore {task.name}"
        aria-label="Restore {task.name}"
        onclick={() => onCheckout()}
      >
        <RotateCcw class="size-4" />
      </button>
    {:else if cleanup}
      <Button variant="ghost" size="icon" class="text-muted-foreground max-md:h-11 max-md:w-9" title="Cleanup · {task.name}" aria-label="Cleanup · {task.name}" onclick={onCleanup}>
        <Trash2 class="size-4" />
      </Button>
    {:else}
      <NewConversationButton name={task.name} onclick={onOpen} />
    {/if}
    <ActionMenu class="size-8 max-md:h-11 max-md:w-9" bind:this={rowActions} label="Task actions for {task.name}" {items} />
  </fieldset>
</div>
{#if expanded && task.goal}
  <p class="text-muted-foreground ml-7 max-h-40 overflow-y-auto py-1 pr-2 text-[13px] wrap-anywhere whitespace-pre-wrap"><span class="font-medium">Goal:</span> {task.goal}</p>
{/if}
{#if expanded && detailError}
  <p class="text-destructive px-2 py-2 text-[13px] wrap-anywhere" role="alert">{detailError}</p>
{:else if expanded && loading}
  <p class="text-muted-foreground px-2 py-2 text-[13px]" role="status">Loading conversations…</p>
{/if}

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
              showWorkspaces({ kind: 'task', primary: task.primary, id: base });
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
              {row.mode === 'agent' ? 'Shared Agent' : 'Shared'}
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
