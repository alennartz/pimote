<script lang="ts">
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import { DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import HarnessIcon from './HarnessIcon.svelte';

  let {
    open,
    fromHarnessId,
    fromHarnessLabel,
    fromModel,
    toHarnessId,
    toHarnessLabel,
    toModel,
    busy = false,
    error,
    onCancel,
    onConfirm,
  }: {
    open: boolean;
    fromHarnessId: string;
    fromHarnessLabel: string;
    fromModel?: string;
    toHarnessId: string;
    toHarnessLabel: string;
    toModel?: string;
    busy?: boolean;
    error?: string;
    onCancel: () => void;
    onConfirm: (compactionPrompt: string) => void | Promise<void>;
  } = $props();

  const promptId = $props.id();
  let compactionPrompt = $state(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
  let wasOpen = false;

  const isModified = $derived(compactionPrompt !== DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
  const fromIcon = $derived(serverCapabilities.harnessById(fromHarnessId)?.icon);
  const toIcon = $derived(serverCapabilities.harnessById(toHarnessId)?.icon);

  $effect(() => {
    if (open && !wasOpen) {
      compactionPrompt = DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT;
    }
    wasOpen = open;
  });

  function resetDefault() {
    compactionPrompt = DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT;
  }

  function handleConfirm() {
    if (busy) return;
    void onConfirm(compactionPrompt);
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
      <Dialog.Title>Switch to {toHarnessLabel}</Dialog.Title>
      <Dialog.Description>Compacts this conversation to seed a fresh {toHarnessLabel} session. Earlier branches stay intact.</Dialog.Description>
    </Dialog.Header>

    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="bg-secondary border-border inline-flex max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1">
        <HarnessIcon harnessId={fromHarnessId} icon={fromIcon} />
        <span class="font-medium">{fromHarnessLabel}</span>
        {#if fromModel}
          <span class="text-muted-foreground truncate">· {fromModel}</span>
        {/if}
      </span>
      <ArrowRight class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <span class="bg-secondary border-border inline-flex max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1">
        <HarnessIcon harnessId={toHarnessId} icon={toIcon} />
        <span class="font-medium">{toHarnessLabel}</span>
        {#if toModel}
          <span class="text-primary truncate font-medium">· {toModel}</span>
        {/if}
      </span>
    </div>

    <div class="flex flex-col gap-1.5">
      <div class="flex items-center justify-between gap-2">
        <label for={promptId} class="text-sm font-medium">Compaction prompt</label>
        {#if isModified}
          <button type="button" class="text-primary cursor-pointer text-xs hover:underline disabled:opacity-50" disabled={busy} onclick={resetDefault}> Reset default </button>
        {/if}
      </div>
      <textarea
        id={promptId}
        bind:value={compactionPrompt}
        disabled={busy}
        rows="7"
        class="border-input bg-background focus-visible:ring-ring w-full resize-y rounded-lg border px-3 py-2 text-sm leading-relaxed outline-none focus-visible:ring-2 disabled:opacity-50"
      ></textarea>
    </div>

    {#if error}
      <p role="alert" class="text-destructive text-xs">{error}</p>
    {/if}

    <Dialog.Footer>
      <Button type="button" variant="outline" disabled={busy} onclick={onCancel}>Cancel</Button>
      <Button type="button" disabled={busy} onclick={handleConfirm}>
        {#if busy}
          <Loader2 class="size-4 animate-spin" />
          Switching…
        {:else}
          Switch & compact
        {/if}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
