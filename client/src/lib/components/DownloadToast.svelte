<script lang="ts">
  import Download from '@lucide/svelte/icons/download';
  import X from '@lucide/svelte/icons/x';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { downloadUi } from '#lib/stores/download-ui.svelte.js';
  import { mobileConversationNavigation } from '#lib/mobile-conversation-router.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  // An offer banner belongs to its conversation: show it only while that conversation is viewed.
  let viewedConversationId = $derived(conversationRegistry.viewed?.conversationId ?? null);
  let toast = $derived(isMobileViewport() && mobileConversationNavigation.screen ? null : downloadUi.currentToastFor(viewedConversationId));

  function dismissToast(): void {
    if (toast) {
      downloadUi.dismissDownloadToast(toast.item.id);
    }
  }
</script>

{#if toast}
  <div class="pointer-events-none fixed top-4 left-1/2 z-50 flex w-[min(calc(100vw-2rem),28rem)] -translate-x-1/2" aria-live="polite">
    <div class="border-border bg-background text-foreground pointer-events-auto flex w-full items-center gap-3 rounded-lg border px-3 py-3 shadow-lg">
      <Download class="text-primary size-5 shrink-0" />
      <div class="min-w-0 flex-1">
        <p class="text-sm font-medium">File ready to download</p>
        <p class="text-muted-foreground truncate text-xs">{toast.filename} · {toast.sizeLabel}</p>
      </div>
      <a
        rel="external"
        download={toast.filename}
        href={toast.href}
        class="bg-primary text-primary-foreground hover:bg-primary/85 rounded-md px-2.5 py-1.5 text-xs font-medium"
        onclick={dismissToast}
      >
        Download
      </a>
      <button class="text-muted-foreground hover:text-foreground rounded-md p-1" type="button" title="Dismiss download notification" onclick={dismissToast}>
        <X class="size-4" />
        <span class="sr-only">Dismiss download notification</span>
      </button>
    </div>
  </div>
{/if}
