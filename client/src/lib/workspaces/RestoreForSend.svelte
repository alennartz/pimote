<script lang="ts">
  import { onMount } from 'svelte';
  import type { TaskRequest, TaskWorkspace } from '@pimote/shared';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskDialog from './TaskDialog.svelte';
  import CheckoutForm from './CheckoutForm.svelte';

  let { task, ready, cancel }: { task: Pick<TaskWorkspace, 'id' | 'primary' | 'name'>; ready: (path: string) => void; cancel: () => void } = $props();
  let saved = $state.raw<TaskWorkspace>();
  let busy = $state(false);
  let error = $state('');

  onMount(() => {
    void taskWorkspace({ op: 'list', primary: task.primary, id: task.id })
      .then(({ tasks }) => {
        const current = tasks?.find((item) => item.id === task.id);
        if (!current) throw new Error('Task no longer available.');
        if (current.state === 'active') ready(current.path);
        else saved = current;
      })
      .catch((reason) => (error = reason.message));
  });

  async function restore(request: Extract<TaskRequest, { op: 'restore' | 'isolate' }>) {
    if (busy || request.op !== 'restore') return;
    busy = true;
    error = '';
    try {
      const result = await taskWorkspace(request);
      if (result.task?.state !== 'active') throw new Error('Task not restored.');
      ready(result.task.path);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Could not restore the task.';
    } finally {
      busy = false;
    }
  }
</script>

<TaskDialog title="Restore {task.name} and send" {busy} {error} onClose={cancel}>
  {#if saved}
    <CheckoutForm task={saved} submit={restore} {cancel} />
  {:else if !error}
    <p role="status">Loading task…</p>
  {/if}
</TaskDialog>
