<script lang="ts">
  import type { TaskArchiveDecision, TaskResult } from '@pimote/shared';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskArchiveReview from './TaskArchiveReview.svelte';
  import TaskDialog from './TaskDialog.svelte';

  let {
    primary,
    ids,
    onClose,
    onComplete,
  }: {
    primary: string;
    ids: string[];
    onClose: () => void;
    onComplete?: (report: string[]) => void;
  } = $props();

  type Task = NonNullable<TaskResult['tasks']>[number];
  let busy = $state(false);
  let error = $state('');
  type Skip = NonNullable<TaskResult['skipped']>[number] & { name: string };
  let skipped = $state.raw<Skip[]>();
  const check = $derived(connection.status === 'connected' ? candidates(primary, ids) : null);

  async function candidates(path: string, selection: string[]) {
    const result = await taskWorkspace({ op: 'list', primary: path, id: selection.length === 1 ? selection[0] : undefined });
    const byId = new Map(result.tasks?.map((task) => [task.id, task]));
    return selection.map((id) => {
      const task = byId.get(id);
      const open = task?.conversations.filter((conversation) => conversation.openUsers?.length) ?? [];
      const names = open.map((conversation) => `${conversation.name || conversation.id} (${openUsersLabel(conversation.openUsers)})`);
      const blocked = task?.primary === path && task.state === 'ready' ? '' : 'No longer ready for cleanup.';
      return { id, task, name: task?.name ?? id, reason: blocked, names };
    });
  }

  async function archive(rows: Skip[], retry?: Skip, decision?: TaskArchiveDecision) {
    if (busy) return;
    const eligible = new Set(retry ? [retry.id] : rows.filter((row) => !row.reason).map((row) => row.id));
    if (!eligible.size) return;
    busy = true;
    error = '';
    try {
      const result = await taskWorkspace({ op: 'archive', primary, ids: [...eligible], ...decision });
      const reasons = new Map(result.skipped?.map((row) => [row.id, row]));
      skipped = rows.flatMap((row) => {
        if (!eligible.has(row.id)) return [row];
        const failure = reasons.get(row.id);
        return failure ? [{ ...failure, name: row.name }] : [];
      });
      if (onComplete && !skipped.some((row) => row.preserveToken)) {
        onComplete([summary(skipped), ...skipped.map((row) => `${row.name}: ${row.reason}`)]);
        onClose();
      }
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Cleanup failed.';
    } finally {
      busy = false;
    }
  }

  function summary(failures: Skip[]) {
    return `Archived ${ids.length - failures.length}. ${failures.length} skipped.`;
  }

  function worktrees(task: Task) {
    return task.checkouts
      .filter((row) => row.mode === 'worktree')
      .map((row) => row.name)
      .join(', ');
  }
</script>

<TaskDialog title="Cleanup" {busy} {error} {onClose}>
  {#if skipped}
    {@const failures = skipped}
    <p role="status">{summary(failures)}</p>
    {#each failures as row (row.id)}
      <div class="mt-3 border-t pt-3">
        {#if row.preserveToken}
          {#key row}
            <TaskArchiveReview taskId={row.id} taskName={row.name} bind:busy onConfirm={(decision) => archive(failures, row, decision)} />
          {/key}
        {:else}
          <p>{row.name}: {row.reason}</p>
        {/if}
      </div>
    {/each}
    <Button variant="ghost" class="mt-4 h-11" onclick={onClose}>Close</Button>
  {:else if check}
    {#await check}
      <p role="status">Checking tasks…</p>
    {:then rows}
      {@const count = rows.filter((row) => !row.reason).length}
      <p class="leading-relaxed">
        {#if count}Archive {rows.length === 1 ? 'this task' : 'eligible tasks'} in <strong>{primary}</strong> and remove {rows.length === 1 ? 'its' : 'their'} dedicated worktrees?
        {:else}Cleanup is blocked in <strong>{primary}</strong>. No files have been removed.{/if}
      </p>
      <ul class="my-3 space-y-1.5">
        {#each rows as { task, name, reason, id, names } (id)}
          <li class="bg-sidebar rounded-lg px-3 py-2.5">
            <strong class="font-semibold">{name}</strong>
            {#if task}<p class="text-muted-foreground text-[13px]">Task worktrees: {worktrees(task)}</p>{/if}
            {#if names.length}<p class="text-status-reconnecting text-[13px]">Open: {names.join(', ')}. Close active conversations before cleanup.</p>{/if}
            {#if reason}<p class="text-status-reconnecting text-[13px]">{reason}</p>{/if}
          </li>
        {/each}
      </ul>
      {#if count}
        <p class="leading-relaxed">
          Primary files, shared files, commit IDs and conversation history stay. Git-ignored files in removed worktrees will be deleted. Tasks with active conversations, observers,
          or uncommitted changes are skipped. You can review unpublished commits before archiving.
        </p>
      {/if}
      <div class="mt-4 flex flex-wrap justify-end gap-2 border-t pt-3">
        <Button variant="ghost" class="h-11" onclick={onClose}>{count ? 'Cancel' : 'Close'}</Button>
        {#if count}<Button class="h-11" onclick={() => archive(rows)}><Trash2 /> Clean up {count} task{count === 1 ? '' : 's'}</Button>{/if}
      </div>
    {:catch reason}
      <p class="text-destructive" role="alert">{reason instanceof Error ? reason.message : 'Could not check tasks.'}</p>
    {/await}
  {/if}
</TaskDialog>
