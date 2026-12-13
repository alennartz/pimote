<script lang="ts">
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import { openUsersLabel } from './open-users.js';
  let { count, users }: { count: number; users?: string[] } = $props();
  const names = $derived(openUsersLabel(users));
  const label = $derived(`${count} open session${count === 1 ? '' : 's'}${names ? ': ' + names : ''}`);
</script>

{#if count > 0}
  <span class="flex shrink-0 flex-col items-end gap-0.5 text-xs font-normal" title={label}>
    <span class="flex items-center gap-1 whitespace-nowrap tabular-nums">
      <MessageSquare class="text-muted-foreground size-3.5 max-md:hidden" />{count} open<span class="sr-only"> session{count === 1 ? '' : 's'}</span>
    </span>
    {#if names}<span class="text-muted-foreground max-w-[18ch] truncate max-md:sr-only">{names}</span>{/if}
  </span>
{/if}
