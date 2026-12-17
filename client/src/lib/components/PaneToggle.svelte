<script lang="ts">
  import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from '@lucide/svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  let { side, count, unread = 0 }: { side: 'left' | 'right'; count?: number; unread?: number } = $props();
  const left = $derived(side === 'left');
  const expanded = $derived(left ? (isMobileViewport() ? homeNavigation.mobileOpen : desktopPanes.leftOpen) : desktopPanes.rightOpen);
  const Icon = $derived(left ? (expanded ? PanelLeftClose : PanelLeftOpen) : expanded ? PanelRightClose : PanelRightOpen);
  const label = $derived((expanded ? 'Hide ' : 'Show ') + (left ? 'navigation' : 'panels'));
  const unreadId = $props.id();

  function toggle() {
    if (!left) desktopPanes.toggleRight();
    else if (isMobileViewport()) homeNavigation.mobileOpen = !homeNavigation.mobileOpen;
    else if (expanded) desktopPanes.leftCollapsed = true;
    else desktopPanes.showLeft();
  }
</script>

<button
  type="button"
  class="text-muted-foreground hover:bg-accent hover:text-foreground relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-md transition-colors max-md:size-11"
  title={label}
  aria-label={label}
  aria-expanded={expanded}
  aria-describedby={unread ? unreadId : undefined}
  onclick={toggle}
>
  <Icon class="size-[18px] max-md:size-5" aria-hidden="true" />
  {#if unread}
    <span id={unreadId} class="sr-only">{unread} unread team posts</span>
    <span class="bg-primary text-primary-foreground absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-semibold tabular-nums">
      {unread > 99 ? '99+' : unread}
    </span>
  {:else if count}
    <span class="text-muted-foreground bg-muted absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium">{count}</span>
  {/if}
</button>
