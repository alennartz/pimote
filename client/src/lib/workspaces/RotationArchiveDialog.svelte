<script lang="ts">
  import type { TaskArchiveDecision } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import TaskArchiveReview from './TaskArchiveReview.svelte';
  import TaskDialog from './TaskDialog.svelte';

  let busy = $state(false);

  function close() {
    rotation.preservation = undefined;
  }

  function archive(decision: TaskArchiveDecision) {
    const action = rotation.preservation?.retry?.action;
    if (!action) return;
    close();
    void rotation.act({ ...action, preserveToken: undefined, discardToken: undefined, ...decision });
  }
</script>

{#if rotation.preservation?.retry}
  {@const retry = rotation.preservation.retry}
  {#key retry}
    <TaskDialog title="Archive entire task" {busy} error="" onClose={close}>
      <TaskArchiveReview taskId={retry.taskId} taskName={retry.taskName} landed={retry.landed} archiveConversations bind:busy onConfirm={archive} />
      <Button variant="ghost" class="mt-2 h-11" onclick={close}>Cancel</Button>
    </TaskDialog>
  {/key}
{/if}
