<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus';
  import { connection } from '#lib/stores/connection.svelte.js';

  import MessageSquare from '@lucide/svelte/icons/message-square';

  let { name, onclick, durable = false }: { name: string; onclick: () => void; durable?: boolean } = $props();
  const label = $derived(durable ? `Open conversation with ${name}` : `New session in ${name}`);
</script>

<button
  type="button"
  class="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex h-11 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md disabled:opacity-50 md:size-8 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100 md:focus-visible:opacity-100"
  title={label}
  aria-label={label}
  disabled={connection.status !== 'connected'}
  {onclick}
>
  {#if durable}<MessageSquare class="size-4" />{:else}<Plus class="size-4" />{/if}
</button>
