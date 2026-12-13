<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  let {
    title,
    busy,
    error,
    onClose,
    children,
  }: {
    title: string;
    busy: boolean;
    error: string;
    onClose: () => void;
    children: Snippet;
  } = $props();
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open && !busy) onClose();
  }}
>
  <Dialog.Content
    class="gap-3 p-5 [overflow-wrap:anywhere] max-md:top-auto max-md:bottom-0 max-md:max-h-[96dvh] max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
    showCloseButton={!busy}
    escapeKeydownBehavior={busy ? 'ignore' : 'close'}
    interactOutsideBehavior={busy ? 'ignore' : 'close'}
  >
    <Dialog.Title class="pr-8">{title}</Dialog.Title>
    <fieldset class="min-w-0" disabled={busy || connection.status !== 'connected'} aria-busy={busy}>
      {@render children()}
    </fieldset>
    {#if connection.status !== 'connected'}<p class="text-muted-foreground" role="status">Waiting for connection…</p>{/if}
    {#if busy}<p class="text-muted-foreground" role="status">Working…</p>{/if}
    {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
  </Dialog.Content>
</Dialog.Root>
