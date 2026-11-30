<script lang="ts">
  import { onDestroy } from 'svelte';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { downloadUi } from '$lib/stores/download-ui.svelte.js';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
  import { updateStore } from '$lib/stores/update.svelte.js';
  import Panel from './Panel.svelte';

  const rootId = $derived(sessionRegistry.viewedSessionId);
  const hasDownloads = $derived(Boolean(sessionRegistry.viewed?.downloads.length));

  $effect(() => {
    if (rootId && hasDownloads && downloadUi.takeDownloadInboxOpenRequest(rootId)) {
      changeOpen(true);
    }
  });

  onDestroy(() => {
    if (panelStore.isDrawer) panelStore.closePanel();
  });

  function changeOpen(open: boolean): void {
    if (open) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.matches('input, textarea, [contenteditable="true"]')) focused.blur();
      panelStore.openPanel();
    } else {
      panelStore.closePanel();
    }
  }
</script>

<Dialog.Root open={panelStore.open} onOpenChange={changeOpen}>
  <Dialog.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        class="bg-primary/10 text-foreground hover:bg-primary/15 focus-visible:ring-ring relative flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium outline-none focus-visible:ring-2"
      >
        <PanelRight class="text-primary size-4" aria-hidden="true" />
        Session
        {#if hasDownloads || updateStore.showMarker}
          <span class="bg-primary pointer-events-none absolute top-1 right-1 size-1.5 rounded-full" aria-hidden="true"></span>
        {/if}
      </button>
    {/snippet}
  </Dialog.Trigger>
  <Dialog.Content
    overlay={false}
    showCloseButton={false}
    class="inset-0 z-40 flex h-dvh max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 ring-0 sm:max-w-none"
  >
    <Dialog.Title class="sr-only">Session</Dialog.Title>
    <Dialog.Description class="sr-only">Conversations, files, panels and settings for this session.</Dialog.Description>
    {#key rootId}
      <Panel mobileSession onClose={() => changeOpen(false)} />
    {/key}
  </Dialog.Content>
</Dialog.Root>
