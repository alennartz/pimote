<script lang="ts">
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import { createDelayedIndicator } from '#lib/navigation-indicator.svelte.js';

  interface StatusChip {
    label: string;
    className: string;
  }

  const navigationIndicator = createDelayedIndicator(() => conversationRegistry.viewedConversation?.isNavigatingTree ?? false);

  $effect(() => {
    navigationIndicator.update();
    return () => navigationIndicator.stop();
  });

  let chips = $derived.by(() => {
    const next: StatusChip[] = [];
    const conversation = conversationRegistry.viewedConversation;

    if (conversation?.isCompacting) {
      next.push({
        label: 'Compacting…',
        className: 'border-warning/20 bg-warning/10 text-foreground',
      });
    }

    if (navigationIndicator.visible) {
      next.push({
        label: conversation?.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…',
        className: 'border-status-active/20 bg-status-active/10 text-foreground',
      });
    }

    if (connection.phase === 'syncing' && conversation?.isRestoring) {
      const restoreLabel = getRestoreModeLabel(conversation.restoreMode);
      if (restoreLabel) {
        next.push({
          label: restoreLabel,
          className: 'border-status-active/20 bg-status-active/10 text-foreground',
        });
      }
    } else if (connection.phase === 'connecting' || connection.phase === 'backoff') {
      next.push({
        label: connection.phaseLabel,
        className: 'border-warning/20 bg-warning/10 text-foreground',
      });
    } else if (connection.phase === 'idle') {
      next.push({
        label: 'Disconnected',
        className: 'border-status-error/20 bg-status-error/10 text-foreground',
      });
    }

    return next;
  });
</script>

{#if chips.length > 0}
  <div class="border-border bg-background/95 pan-x flex shrink-0 gap-2 border-b px-4 py-1.5 md:hidden">
    {#each chips as chip (chip.label)}
      <span class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium {chip.className}">
        {chip.label}
      </span>
    {/each}
  </div>
{/if}
