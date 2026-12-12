<script lang="ts">
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import type { MobileSessionNavigation } from '#lib/mobile-session-navigation.js';
  import { downloadUi } from '#lib/stores/download-ui.svelte.js';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import Panel from './Panel.svelte';

  let { navigation, viewportHeight = '100dvh' }: { navigation: MobileSessionNavigation; viewportHeight?: string } = $props();

  const rootId = $derived(sessionRegistry.viewedSessionId);
  const hasDownloads = $derived(Boolean(sessionRegistry.viewed?.downloads.length));
  const hierarchy = $derived(rootId ? sessionRegistry.subagentRoots[rootId] : null);
  const unread = $derived(hierarchy?.boards.unread ?? 0);
  const unreadId = $props.id();

  $effect(() => {
    if (navigation.ready && rootId && hasDownloads && downloadUi.takeDownloadInboxOpenRequest(rootId)) {
      changeOpen(true);
    }
  });

  function changeOpen(open: boolean): void {
    if (open) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.matches('input, textarea, [contenteditable="true"]')) focused.blur();
      navigation.open();
    } else {
      navigation.back();
    }
  }
</script>

<Dialog.Root bind:open={() => navigation.screen !== null, changeOpen}>
  <Dialog.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        aria-label="Session"
        aria-describedby={unread ? unreadId : undefined}
        title="Session"
        class="text-muted-foreground hover:text-foreground focus-visible:ring-ring relative flex size-11 shrink-0 items-center justify-center rounded-lg outline-none focus-visible:ring-2"
      >
        <PanelRight class="size-5" aria-hidden="true" />
        {#if unread}
          <span id={unreadId} class="sr-only">{unread} unread team posts</span>
          <span
            class="bg-primary text-primary-foreground pointer-events-none absolute top-0 right-0 min-w-4 rounded-full px-1 text-[10px] leading-4 font-semibold tabular-nums"
            aria-hidden="true"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        {:else if hasDownloads || hierarchy?.nodes.length || hierarchy?.boards.teams.length || panelStore.hasCards || updateStore.showMarker}
          <span class="bg-primary pointer-events-none absolute top-1 right-1 size-1.5 rounded-full" aria-hidden="true"></span>
        {/if}
      </button>
    {/snippet}
  </Dialog.Trigger>
  <Dialog.Content
    overlay={false}
    showCloseButton={false}
    style={`height: ${viewportHeight}`}
    class="inset-0 z-40 flex max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden overscroll-x-auto overscroll-y-contain rounded-none p-0 ring-0 sm:max-w-none"
  >
    <Dialog.Title class="sr-only">Session</Dialog.Title>
    <Dialog.Description class="sr-only">Conversations, team boards, files, panels and settings for this session.</Dialog.Description>
    {#key rootId}
      <Panel mobileSession={navigation} onClose={() => navigation.close()} />
    {/key}
  </Dialog.Content>
</Dialog.Root>
