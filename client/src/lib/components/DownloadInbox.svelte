<script lang="ts">
  import { onMount } from 'svelte';
  import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '#lib/components/ui/dropdown-menu/index.js';
  import { buttonVariants } from '#lib/components/ui/button/index.js';
  import Download from '@lucide/svelte/icons/download';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { downloadUi } from '#lib/stores/download-ui.svelte.js';

  let viewportActive = $state(false);
  let openForSessionId = $state<string | null>(null);

  let viewedSession = $derived(sessionRegistry.viewed);
  let viewedSessionId = $derived(viewedSession?.sessionId ?? null);
  let downloads = $derived(viewedSession?.downloads ?? []);

  onMount(() => {
    const query = window.matchMedia('(min-width: 768px)');
    const updateViewport = () => {
      viewportActive = query.matches;
    };

    updateViewport();
    query.addEventListener('change', updateViewport);
    return () => query.removeEventListener('change', updateViewport);
  });

  // Only the active viewport claims a request for the viewed session.
  $effect(() => {
    const owner = viewportActive && downloads.length > 0 ? viewedSessionId : null;
    if (owner && downloadUi.takeDownloadInboxOpenRequest(owner)) {
      openForSessionId = owner;
    } else if (openForSessionId !== owner) {
      openForSessionId = null;
    }
  });
</script>

{#if downloads.length > 0}
  <DropdownMenu open={openForSessionId === viewedSessionId} onOpenChange={(open) => (openForSessionId = open ? viewedSessionId : null)}>
    <DropdownMenuTrigger
      class={buttonVariants({ variant: 'ghost', size: 'xs', class: 'text-muted-foreground hover:text-foreground gap-1' })}
      title={`Open ${downloads.length} pending download${downloads.length === 1 ? '' : 's'}`}
    >
      <Download class="size-3" />
      <span>Downloads</span>
      <span class="bg-primary text-primary-foreground min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium">{downloads.length}</span>
    </DropdownMenuTrigger>

    <DropdownMenuContent align="end" class="w-72 max-w-[calc(100vw-1rem)]">
      <DropdownMenuLabel>Downloads ({downloads.length})</DropdownMenuLabel>
      <DropdownMenuSeparator />
      <div class="max-h-64 overflow-y-auto">
        {#each downloads as item (item.id)}
          <DropdownMenuItem class="hover:bg-accent block px-2 py-2 transition-colors">
            {#snippet child({ props })}
              <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
              <a {...props} download href={item.href}>
                <span class="text-foreground block truncate text-sm font-medium">{item.filename}</span>
                <span class="text-muted-foreground block text-xs">{formatDownloadSize(item.sizeBytes)}</span>
              </a>
            {/snippet}
          </DropdownMenuItem>
        {/each}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>
{/if}
