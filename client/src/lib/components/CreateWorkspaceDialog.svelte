<script lang="ts">
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import * as Dialog from './ui/dialog/index.js';
  import WorkspaceCreatorWizard from './WorkspaceCreatorWizard.svelte';

  let { kind, onClose }: { kind?: 'persona'; onClose: () => void } = $props();
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) onClose();
  }}
>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>{kind === 'persona' ? 'New agent' : 'Create workspace'}</Dialog.Title>
    </Dialog.Header>
    {#if workspaceStore.roots.length}
      <WorkspaceCreatorWizard {kind} onDone={onClose} />
    {:else if workspaceStore.loading}
      <p role="status">Loading workspace locations…</p>
    {:else}
      <p role="alert">Set up a scan root in Settings before creating a workspace.</p>
    {/if}
  </Dialog.Content>
</Dialog.Root>
