<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { shouldNavigateStaticReportInCurrentTab } from '#lib/static-report-navigation.js';

  let { title, href, expanded = $bindable() }: { title: string; href: string; expanded: boolean } = $props();
  const newTab = $derived(!shouldNavigateStaticReportInCurrentTab(href, isMobileViewport(), window.location.origin));
</script>

<div class="border-border bg-card text-card-foreground my-2 flex max-w-[385px] rounded-xl border">
  <!-- eslint-disable svelte/no-navigation-without-resolve -->
  <a
    {href}
    target={newTab ? '_blank' : undefined}
    rel={newTab ? 'noopener noreferrer' : undefined}
    data-sveltekit-reload
    aria-label="Open report: {title}{newTab ? ' (opens in a new tab)' : ''}"
    class="hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-3 rounded-l-xl px-3.5 py-3 text-sm no-underline outline-none focus-visible:ring-2"
  >
    <span class="bg-primary/15 text-primary grid size-8.5 shrink-0 place-items-center rounded-lg">
      <PanelsTopLeft size={19} aria-hidden="true" />
    </span>
    <span class="min-w-0 flex-1">
      <span class="block font-semibold [overflow-wrap:anywhere]">{title}</span>
      <span class="text-muted-foreground block text-xs">Interactive report</span>
    </span>
    <ArrowUpRight class="text-muted-foreground shrink-0" size={18} aria-hidden="true" />
  </a>
  <!-- eslint-enable svelte/no-navigation-without-resolve -->
  <button
    type="button"
    class="border-border text-muted-foreground hover:bg-surface-hover focus-visible:ring-ring grid w-11 shrink-0 place-items-center rounded-r-xl border-l outline-none focus-visible:ring-2"
    title="Tool details"
    aria-label="Tool details: pimote_static_host"
    aria-expanded={expanded}
    onclick={() => (expanded = !expanded)}
  >
    <ChevronRight size={16} class={expanded ? 'rotate-90' : ''} aria-hidden="true" />
  </button>
</div>
