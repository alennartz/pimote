<script lang="ts">
  import type { TaskArchiveDecision, TaskArchiveReview, TaskGitStatus } from '@pimote/shared';
  import Check from '@lucide/svelte/icons/check';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { onMount } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';

  let {
    taskId,
    taskName,
    landed,
    archiveConversations = false,
    onConfirm,
    busy = $bindable(false),
  }: {
    taskId: string;
    taskName: string;
    landed?: Record<string, string>;
    archiveConversations?: boolean;
    onConfirm: (decision: TaskArchiveDecision) => void;
    busy?: boolean;
  } = $props();

  let review = $state.raw<TaskArchiveReview>();
  let error = $state('');
  let merged = $state('');
  let loading = $state(false);
  let discard = $state(false);
  const short = (hash: string) => hash.slice(0, 10);

  async function refresh() {
    discard = false;
    merged = '';
    loading = true;
    error = '';
    try {
      review = (await taskWorkspace({ op: 'archive_review', id: taskId, landed })).review;
    } catch (reason) {
      review = undefined;
      error = reason instanceof Error ? reason.message : 'Could not check Git status.';
    } finally {
      loading = false;
    }
  }

  async function merge(row: TaskGitStatus) {
    if (busy || !row.branch) return;
    busy = true;
    try {
      await taskWorkspace({ op: 'fast_forward', id: taskId, name: row.name, branch: row.branch, from: row.primary, to: row.head });
      await refresh();
      merged = `${row.name}: fast-forwarded ${row.branch} to ${short(row.head)}. Task still open.`;
    } catch (reason) {
      await refresh();
      error = reason instanceof Error ? reason.message : 'Fast-forward failed.';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void refresh();
  });
</script>

<div class="space-y-3">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <strong class="font-semibold">{taskName}</strong>
    <Button variant="outline" class="h-10" disabled={loading} onclick={refresh}><RefreshCw class={loading ? 'animate-spin' : ''} /> Refresh Git status</Button>
  </div>
  {#if merged}<p role="status">{merged}</p>{/if}
  {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
  {#if loading}
    <p role="status">Checking local Git status…</p>
  {:else if review}
    {@const token = review.token}
    <ul class="divide-y rounded-lg border">
      {#each review.checkouts as row (row.name)}
        {@const mergedTip = row.squash || (row.containedBy && !row.unmergedInto)}
        <li class="space-y-1.5 p-3">
          <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <strong class="font-semibold">{row.name}</strong>
            {#if row.unmergedInto}
              <span class="text-status-reconnecting font-medium">On {row.containedBy}, not merged into {row.unmergedInto}</span>
            {:else if mergedTip}
              <span class="inline-flex items-center gap-1"><Check class="size-4" />{row.squash ? `Verified squash ${short(row.squash)}` : `On ${row.containedBy}`}</span>
            {:else}
              <span class="text-status-reconnecting font-medium">Not on a branch</span>
            {/if}
          </div>
          <p class="line-clamp-2"><span class="text-muted-foreground">Task</span> <code title={row.head}>{short(row.head)}</code> {row.subject}</p>
          {#if !mergedTip}
            <p><span class="text-muted-foreground">Primary</span> {row.branch ?? 'Detached'} <code title={row.primary}>{short(row.primary)}</code></p>
            <p>Task is {row.ahead} ahead, {row.behind} behind.</p>
            {#if row.blocked}<p class="text-status-reconnecting">Primary: {row.blocked}</p>{/if}
            {#if row.unverifiedSquash}<p>Could not verify squash <code>{short(row.unverifiedSquash)}</code>.</p>{/if}
            {#if row.abandoned.length}
              <details><summary class="cursor-pointer">Earlier unpublished commits ({row.abandoned.length})</summary><code>{row.abandoned.map(short).join(', ')}</code></details>
            {/if}
            {#if !row.branch}
              <p>Check out a branch in the primary to fast-forward.</p>
            {:else if row.unmergedInto && row.branch !== row.unmergedInto}
              <p>Merge into {row.unmergedInto} manually, then refresh.</p>
            {:else if row.behind}
              <p>Histories diverged. Rebase or merge manually, then refresh.</p>
            {:else if row.ahead && !row.blocked}
              <Button class="h-auto min-h-11 w-full whitespace-normal" onclick={() => merge(row)}>Fast-forward {row.branch}</Button>
              <p class="text-muted-foreground text-[13px]">Updates this local branch and its files to the task commit. No push or archive.</p>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
    <p class="text-muted-foreground text-[13px]">
      Task worktrees are clean. Archiving removes them and their ignored files. {#if archiveConversations}It also archives all remaining task conversations.{/if}
    </p>
    {#if !token}
      <Button class="h-11 w-full" onclick={() => onConfirm({})}>Archive task</Button>
    {:else if review.checkouts.every((row) => row.containedBy || row.squash)}
      <Button class="h-11 w-full" onclick={() => onConfirm({ preserveToken: token })}>Archive without merging</Button>
    {:else if discard}
      <p role="alert">Without new Git refs, Git may permanently delete unpublished commits during garbage collection. You may not be able to restore this task.</p>
      <div class="flex flex-wrap gap-2">
        <Button class="h-11" variant="outline" onclick={() => (discard = false)}>Back</Button>
        <Button class="h-auto min-h-11 whitespace-normal" variant="destructive" onclick={() => onConfirm({ discardToken: token })}>Confirm archive without new Git refs</Button>
      </div>
    {:else}
      <div class="space-y-1 border-t pt-3">
        <p>Archive without merging</p>
        <p class="text-muted-foreground text-[13px]">
          Pimote can add local Git references under <code>refs/pimote/archived/</code> to keep unpublished commits recoverable. This doesn’t create a branch or push anything.
        </p>
        <div class="flex flex-wrap gap-2 pt-1">
          <Button variant="outline" class="h-11" onclick={() => onConfirm({ preserveToken: token })}>Add Git refs and archive</Button>
          <Button variant="ghost" class="h-11" onclick={() => (discard = true)}>Archive without new Git refs…</Button>
        </div>
      </div>
    {/if}
  {/if}
</div>
