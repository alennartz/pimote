<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';

  let { title, minimize }: { title: string; minimize: () => void } = $props();
  const label = $derived(`Minimize ${title.toLowerCase()}`);
</script>

<div class="border-border flex shrink-0 items-center justify-between border-b py-1 pr-1.5 pl-4 text-sm font-medium">
  {title}
  <button
    type="button"
    title={label}
    aria-label={label}
    class="text-muted-foreground hover:bg-accent hover:text-foreground grid size-7 place-items-center rounded-lg"
    onclick={minimize}
  >
    <Minus class="size-4" />
  </button>
</div>
