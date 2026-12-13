<script lang="ts">
  import type { TaskResult } from '@pimote/shared';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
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
  let report = $state<string[]>([]);
  const check = $derived(connection.status === 'connected' ? candidates(primary, ids) : null);

  async function candidates(path: string, selection: string[]) {
    const result = await taskWorkspace({ op: 'list', primary: path, id: selection.length === 1 ? selection[0] : undefined });
    const byId = new Map(result.tasks?.map((task) => [task.id, task]));
    return selection.map((id) => {
      const task = byId.get(id);
      const open = task?.sessions.filter((session) => session.openUsers?.length) ?? [];
      const names = open.map((session) => `${session.name || session.id} (${openUsersLabel(session.openUsers)})`);
      const blocked = task?.primary === path && task.state === 'ready' ? '' : 'No longer ready for cleanup.';
      return { id, task, blocked, names };
    });
  }

  async function archive(rows: Awaited<ReturnType<typeof candidates>>) {
    if (busy) return;
    const eligible = rows.flatMap((row) => (row.blocked ? [] : [row.id]));
    if (!eligible.length) return;
    busy = true;
    error = '';
    try {
      const { skipped = [] } = await taskWorkspace({ op: 'archive', primary, ids: eligible });
      const reasons = new Map(skipped.map(({ id, reason }) => [id, reason]));
      const details = rows.flatMap(({ id, task, blocked }) => {
        const reason = blocked || reasons.get(id);
        return reason ? [`${task?.name ?? id}: ${reason}`] : [];
      });
      report = [`Archived ${rows.length - details.length}. ${details.length} skipped.`, ...details];
      if (onComplete) {
        onComplete(report);
        onClose();
      }
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Cleanup failed.';
    } finally {
      busy = false;
    }
  }

  function worktrees(task: Task) {
    return task.checkouts
      .filter((row) => row.mode === 'worktree')
      .map((row) => row.name)
      .join(', ');
  }
</script>

<TaskDialog title="Cleanup" {busy} {error} {onClose}>
  {#if report.length}
    <div role="status" class="space-y-1">
      {#each report as line, i (i)}<p>{line}</p>{/each}
    </div>
    <Button class="mt-4 h-11" onclick={onClose}>Close</Button>
  {:else if check}
    {#await check}
      <p role="status">Checking tasks…</p>
    {:then rows}
      {@const count = rows.filter((row) => !row.blocked).length}
      <p class="leading-relaxed">
        {#if count}Archive {rows.length === 1 ? 'this task' : 'eligible tasks'} in <strong>{primary}</strong> and remove {rows.length === 1 ? 'its' : 'their'} dedicated worktrees?
        {:else}Cleanup is blocked in <strong>{primary}</strong>. No files have been removed.{/if}
      </p>
      <ul class="my-3 space-y-1.5">
        {#each rows as { task, blocked, id, names } (id)}
          <li class="bg-sidebar rounded-lg px-3 py-2.5">
            <strong class="font-semibold">{task?.name ?? id}</strong>
            {#if task}<p class="text-muted-foreground text-[13px]">Task worktrees: {worktrees(task)}</p>{/if}
            {#if names.length}<p class="text-status-reconnecting text-[13px]">Open: {names.join(', ')}. Close active sessions before cleanup.</p>{/if}
            {#if blocked}<p class="text-status-reconnecting text-[13px]">{blocked}</p>{/if}
          </li>
        {/each}
      </ul>
      {#if count}
        <p class="leading-relaxed">
          Primary files, shared files, commit IDs and conversation history stay. Git-ignored files in removed worktrees will be deleted. Tasks with active sessions, observers,
          uncommitted changes or unprotected commits are skipped.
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
