<script lang="ts">
  import type { TaskArchiveDecision, TaskWorkspace } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskArchiveReview from './TaskArchiveReview.svelte';
  import TaskDialog from './TaskDialog.svelte';

  let {
    primary,
    id,
    onClose,
    onComplete,
  }: {
    primary: string;
    id: string;
    onClose: () => void;
    onComplete?: (report: string[]) => void;
  } = $props();

  let busy = $state(false);
  let error = $state('');
  let review = $state(0);
  const check = $derived(connection.status === 'connected' ? load(primary, id) : null);

  async function load(primary: string, id: string) {
    const result = await taskWorkspace({ op: 'list', primary, id });
    const task = result.tasks?.find((row) => row.id === id && row.primary === primary);
    if (task?.state !== 'active') throw new Error('This task is no longer active.');
    const open = task.conversations.filter((conversation) => conversation.openUsers?.length);
    const names = open.map((conversation) => `${conversation.name || conversation.id} (${openUsersLabel(conversation.openUsers)})`);
    const worktrees = task.checkouts.filter((row) => row.mode === 'worktree').map((row) => row.name);
    return { task, names, worktrees };
  }

  async function archive(task: TaskWorkspace, decision?: TaskArchiveDecision) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      const result = await taskWorkspace({ op: 'archive', primary: task.primary, ids: [task.id], ...decision });
      const skipped = result.skipped?.[0];
      if (skipped?.preserveToken) {
        review++;
      } else if (skipped) {
        error = skipped.reason;
      } else {
        onComplete?.([`Archived ${task.name}.`]);
        onClose();
      }
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Archive failed.';
    } finally {
      busy = false;
    }
  }
</script>

<TaskDialog title="Archive task" {busy} {error} {onClose}>
  {#if check}
    {#await check}
      <p role="status">Checking task…</p>
    {:then { task, names, worktrees }}
      {#if review}
        {#key review}
          <TaskArchiveReview taskId={task.id} taskName={task.name} bind:busy onConfirm={(decision) => archive(task, decision)} />
        {/key}
      {:else}
        <p>Archive <strong>{task.name}</strong> in <strong>{primary}</strong> and remove its dedicated worktrees?</p>
        <div class="bg-sidebar my-3 rounded-lg px-3 py-2.5">
          <p>Task worktrees: {worktrees.join(', ')}</p>
          {#if names.length}<p class="text-status-reconnecting">Open: {names.join(', ')}</p>{/if}
        </div>
        <p class="leading-relaxed">
          Git-ignored files in these worktrees will be deleted. Primary files, shared files and conversation history stay. Active conversations, observers or uncommitted changes
          block archiving. You can review unmerged commits before archiving.
        </p>
      {/if}
      <div class="mt-4 flex flex-wrap justify-end gap-2 border-t pt-3">
        <Button variant="ghost" class="h-11" onclick={onClose}>Cancel</Button>
        {#if !review}<Button class="h-11" onclick={() => archive(task)}><Archive /> Archive task</Button>{/if}
      </div>
    {:catch reason}
      <p class="text-destructive" role="alert">{reason instanceof Error ? reason.message : 'Could not check task.'}</p>
    {/await}
  {/if}
</TaskDialog>
