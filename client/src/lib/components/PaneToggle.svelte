<script lang="ts">
  import { PanelLeftClose, PanelLeftOpen } from '@lucide/svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';

  const expanded = $derived(desktopPanes.leftOpen);
  const Icon = $derived(expanded ? PanelLeftClose : PanelLeftOpen);
  const label = $derived(expanded ? 'Hide navigation' : 'Show navigation');

  function toggle() {
    if (expanded) desktopPanes.leftCollapsed = true;
    else desktopPanes.showLeft();
  }
</script>

<button
  type="button"
  class="text-muted-foreground hover:bg-accent hover:text-foreground relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-md transition-colors max-md:size-11"
  title={label}
  aria-label={label}
  aria-expanded={expanded}
  onclick={toggle}
>
  <Icon class="size-[18px] max-md:size-5" aria-hidden="true" />
</button>
