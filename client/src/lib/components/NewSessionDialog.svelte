<script lang="ts">
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession } from '#lib/stores/session-registry.svelte.js';
  import type { SessionHarness } from '#lib/session-harness.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import HarnessPicker from './HarnessPicker.svelte';

  let { workspacePath, onClose }: { workspacePath: string; onClose: () => void } = $props();
  let harness = $state<SessionHarness>();

  function start() {
    void openNewSession(workspacePath, harness);
    onClose();
  }
</script>

<Dialog.Root
  open
  onOpenChange={(value) => {
    if (!value) onClose();
  }}
>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Start a new session</Dialog.Title>
      <Dialog.Description class="break-all">{workspacePath}</Dialog.Description>
    </Dialog.Header>
    <HarnessPicker bind:harness />
    <Dialog.Footer>
      <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
      <Button type="button" disabled={connection.status !== 'connected'} onclick={start}>Start session</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
