<script lang="ts">
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession } from '#lib/stores/session-registry.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import UnifiedModelPicker, { type UnifiedModelSelection } from './UnifiedModelPicker.svelte';
  import type { SessionHarnessDescriptor } from '@pimote/shared';

  let { workspacePath, onClose }: { workspacePath: string; onClose: () => void } = $props();

  const defaultHarness = $derived(serverCapabilities.defaultHarness ?? serverCapabilities.harnesses[0]);
  const pickerHarnesses = $derived.by((): ReadonlyArray<SessionHarnessDescriptor> =>
    serverCapabilities.harnesses.map((harness) =>
      harness.models && harness.models.length > 0
        ? harness
        : {
            ...harness,
            models: [{ provider: '', id: '', name: harness.label }],
          },
    ),
  );
  const showPicker = $derived(serverCapabilities.harnesses.length > 1 || serverCapabilities.harnesses.some((harness) => (harness.models?.length ?? 0) > 0));

  let selection = $state<UnifiedModelSelection | null>(null);

  const selectedHarnessId = $derived(selection?.harnessId ?? defaultHarness?.id);
  const selectedProvider = $derived(selection?.provider || undefined);
  const selectedModelId = $derived(selection?.modelId || undefined);

  function handleSelect(next: UnifiedModelSelection | null) {
    selection = next;
  }

  function start() {
    if (selectedHarnessId) {
      void openNewSession(workspacePath, {
        harnessId: selectedHarnessId,
        ...(selectedProvider ? { provider: selectedProvider } : {}),
        ...(selectedModelId ? { modelId: selectedModelId } : {}),
      });
    } else {
      void openNewSession(workspacePath);
    }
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
    {#if showPicker}
      <div class="flex flex-col gap-1.5">
        <span class="text-sm font-medium">Model</span>
        <UnifiedModelPicker
          harnesses={pickerHarnesses}
          activeHarnessId={selectedHarnessId}
          {selectedHarnessId}
          {selectedProvider}
          {selectedModelId}
          variant="field"
          showSwitchCue={false}
          ariaLabel="Model"
          onSelect={handleSelect}
        />
      </div>
    {/if}
    <Dialog.Footer>
      <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
      <Button type="button" disabled={connection.status !== 'connected'} onclick={start}>Start session</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
