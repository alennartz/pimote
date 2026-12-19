<script lang="ts">
  import { PanelLeftClose, PanelLeftOpen } from '@lucide/svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';

  let { onpointerenter }: { onpointerenter?: (event: PointerEvent) => void } = $props();

  const expanded = $derived(desktopPanes.leftOpen);
  const Icon = $derived(expanded ? PanelLeftClose : PanelLeftOpen);
  const label = $derived(expanded ? 'Collapse navigation' : 'Expand navigation');
</script>

<button
  type="button"
  class="text-muted-foreground hover:bg-accent hover:text-foreground grid size-10 shrink-0 cursor-pointer place-items-center rounded-md transition-colors"
  title={label}
  aria-label={label}
  aria-expanded={expanded}
  {onpointerenter}
  onclick={() => desktopPanes.toggleLeft()}
>
  <Icon class="size-[18px]" aria-hidden="true" />
</button>
