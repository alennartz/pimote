<script lang="ts">
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import { SvelteSet } from 'svelte/reactivity';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import UnifiedModelPicker, { type UnifiedModelSelection } from './UnifiedModelPicker.svelte';
  import type { SessionHarnessDescriptor } from '@pimote/shared';

  export interface HandoffDialogPayload {
    prompt: string;
    harnessId: string;
    provider: string;
    modelId: string;
    workspacePath: string;
    openInComposer: boolean;
  }

  let {
    open,
    initialPrompt = '',
    initialHarnessId,
    initialProvider,
    initialModelId,
    currentWorkspacePath,
    workspaces = [],
    harnesses,
    busy = false,
    error,
    onCancel,
    onConfirm,
  }: {
    open: boolean;
    initialPrompt?: string;
    initialHarnessId?: string;
    initialProvider?: string;
    initialModelId?: string;
    currentWorkspacePath: string;
    workspaces?: ReadonlyArray<{ path: string; name: string }>;
    harnesses?: ReadonlyArray<SessionHarnessDescriptor>;
    busy?: boolean;
    error?: string;
    onCancel: () => void;
    onConfirm: (payload: HandoffDialogPayload) => void | Promise<void>;
  } = $props();

  const baseId = $props.id();
  const workspaceSelectId = `${baseId}-workspace`;
  const promptId = `${baseId}-prompt`;
  const reviewId = `${baseId}-review`;

  const availableHarnesses = $derived(harnesses ?? serverCapabilities.harnesses);

  let prompt = $state('');
  let selectedHarnessId = $state('');
  let selectedProvider = $state('');
  let selectedModelId = $state('');
  let workspacePath = $state('');
  let openInComposer = $state(true);
  let wasOpen = false;

  function basename(path: string): string {
    const trimmed = path.replace(/\/+$/, '');
    const index = trimmed.lastIndexOf('/');
    return index >= 0 ? trimmed.slice(index + 1) : trimmed || path;
  }

  const workspaceOptions = $derived.by(() => {
    const options: Array<{ path: string; label: string }> = [];
    const seen = new SvelteSet<string>();
    const currentMatch = workspaces.find((ws) => ws.path === currentWorkspacePath);
    if (currentWorkspacePath) {
      seen.add(currentWorkspacePath);
      options.push({
        path: currentWorkspacePath,
        label: `${currentMatch?.name ?? basename(currentWorkspacePath)} (current)`,
      });
    }
    for (const ws of workspaces) {
      if (seen.has(ws.path)) continue;
      seen.add(ws.path);
      options.push({ path: ws.path, label: ws.name });
    }
    return options;
  });

  $effect(() => {
    if (open && !wasOpen) {
      prompt = initialPrompt;
      workspacePath = currentWorkspacePath;
      openInComposer = true;
      const fallbackHarness = availableHarnesses.find((h) => h.id === initialHarnessId) ?? availableHarnesses.find((h) => h.default) ?? availableHarnesses[0];
      const targetHarnessId = initialHarnessId ?? fallbackHarness?.id ?? 'pi';
      const targetHarness = availableHarnesses.find((h) => h.id === targetHarnessId);
      const matchedModel =
        (initialModelId
          ? (targetHarness?.models?.find((m) => m.id === initialModelId && (!initialProvider || m.provider === initialProvider)) ??
            targetHarness?.models?.find((m) => m.id === initialModelId))
          : undefined) ?? targetHarness?.models?.[0];

      selectedHarnessId = targetHarnessId;
      selectedProvider = initialProvider ?? matchedModel?.provider ?? '';
      selectedModelId = initialModelId ?? matchedModel?.id ?? '';
    }
    wasOpen = open;
  });

  const canSubmit = $derived(!busy && prompt.trim().length > 0);

  function handleModelSelect(selection: UnifiedModelSelection | null) {
    if (!selection) return;
    selectedHarnessId = selection.harnessId;
    selectedProvider = selection.provider;
    selectedModelId = selection.modelId;
  }

  function handleConfirm() {
    if (!canSubmit) return;
    void onConfirm({
      prompt: prompt.trim(),
      harnessId: selectedHarnessId,
      provider: selectedProvider,
      modelId: selectedModelId,
      workspacePath,
      openInComposer,
    });
  }

  function handlePromptKeydown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
      event.preventDefault();
      handleConfirm();
    }
  }
</script>

<Dialog.Root
  {open}
  onOpenChange={(value) => {
    if (!value && !busy) onCancel();
  }}
>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Handoff to new conversation</Dialog.Title>
      <Dialog.Description>Generates a fresh brief from your prompt and opens a new linked conversation.</Dialog.Description>
    </Dialog.Header>

    <div class="grid gap-3 sm:grid-cols-2">
      <div class="flex min-w-0 flex-col gap-1.5">
        <span class="text-sm font-medium">Model</span>
        <UnifiedModelPicker
          harnesses={availableHarnesses}
          activeHarnessId={selectedHarnessId || undefined}
          selectedHarnessId={selectedHarnessId || undefined}
          selectedProvider={selectedProvider || undefined}
          selectedModelId={selectedModelId || undefined}
          variant="field"
          showSwitchCue={false}
          disabled={busy}
          ariaLabel="Model"
          onSelect={handleModelSelect}
        />
      </div>

      <div class="flex min-w-0 flex-col gap-1.5">
        <label for={workspaceSelectId} class="text-sm font-medium">Workspace</label>
        <select
          id={workspaceSelectId}
          bind:value={workspacePath}
          disabled={busy}
          class="border-input bg-background focus-visible:ring-ring h-9 w-full min-w-0 truncate rounded-lg border px-3 text-sm outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11"
        >
          {#each workspaceOptions as option (option.path)}
            <option value={option.path}>{option.label}</option>
          {/each}
        </select>
      </div>
    </div>

    <div class="flex flex-col gap-1.5">
      <label for={promptId} class="text-sm font-medium">Prompt</label>
      <textarea
        id={promptId}
        bind:value={prompt}
        disabled={busy}
        rows="4"
        placeholder="What should the handoff brief capture?"
        onkeydown={handlePromptKeydown}
        class="border-input bg-background focus-visible:ring-ring w-full resize-y rounded-lg border px-3 py-2 text-sm leading-relaxed outline-none focus-visible:ring-2 disabled:opacity-50"
      ></textarea>
    </div>

    <label for={reviewId} class="flex cursor-pointer items-center gap-2 text-sm select-none">
      <input id={reviewId} type="checkbox" bind:checked={openInComposer} disabled={busy} class="accent-primary size-4 rounded" />
      <span>Open in composer to review before sending</span>
    </label>

    {#if error}
      <p role="alert" class="text-destructive text-xs">{error}</p>
    {/if}

    <Dialog.Footer>
      <Button type="button" variant="outline" disabled={busy} onclick={onCancel}>Cancel</Button>
      <Button type="button" disabled={!canSubmit} onclick={handleConfirm}>
        {#if busy}
          <Loader2 class="size-4 animate-spin" />
          Creating handoff…
        {:else}
          Create handoff
        {/if}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
