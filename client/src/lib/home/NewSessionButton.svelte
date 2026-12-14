<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus';
  import { connection } from '#lib/stores/connection.svelte.js';

  let { name, onclick }: { name: string; onclick: () => void } = $props();
</script>

<button
  type="button"
  class="text-primary hover:bg-accent md:bg-primary/5 inline-flex h-11 w-[10%] max-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-[13px] font-medium disabled:opacity-50 md:mx-2 md:h-7 md:w-auto md:max-w-none md:gap-1 md:px-2 md:text-xs"
  title="New session in {name}"
  aria-label="New session in {name}"
  disabled={connection.status !== 'connected'}
  {onclick}
>
  <Plus class="size-4 md:size-3.5" /><span class="max-md:sr-only">New session</span>
</button>
