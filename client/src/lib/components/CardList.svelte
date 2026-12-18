<script lang="ts">
  import { ArrowUpRight, FileText, PanelsTopLeft } from '@lucide/svelte';
  import type { Card, CardColor } from '@pimote/shared';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { isStaticReportUrl, shouldNavigateStaticReportInCurrentTab } from '#lib/static-report-navigation.js';

  let { cards }: { cards: Card[] } = $props();
  const appOrigin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const colorMap: Record<CardColor, string> = {
    accent: 'text-primary',
    active: 'text-status-active',
    success: 'text-status-connected',
    warning: 'text-warning',
    error: 'text-status-error',
    muted: 'text-muted-foreground',
  };
  const row = 'flex min-h-11 items-center gap-2.5 py-1.5 md:min-h-9';
</script>

{#each cards as card (card.id)}
  {@const report = card.href && isStaticReportUrl(card.href, appOrigin)}
  {@const Icon = report ? PanelsTopLeft : FileText}
  {#snippet cardBody()}
    <Icon class="size-[17px] shrink-0 {colorMap[card.color ?? 'muted']}" aria-hidden="true" />
    <div class="min-w-0 flex-1 wrap-anywhere">
      <div class="flex flex-wrap items-center gap-1.5">
        <span>{card.header.title}</span>
        {#if card.header.tag}
          <span class="bg-muted text-muted-foreground rounded px-1 text-xs">{card.header.tag}</span>
        {/if}
      </div>
      {#if card.body?.length}
        <div class="mt-1 flex flex-col gap-0.5 text-xs whitespace-pre-wrap">
          {#each card.body as section, i (i)}
            {#if section.style === 'code'}
              <code class="bg-muted rounded px-1">{section.content}</code>
            {:else}
              <span class:text-muted-foreground={section.style === 'secondary'}>{section.content}</span>
            {/if}
          {/each}
        </div>
      {/if}
      {#if card.footer?.length}
        <div class="text-muted-foreground mt-1 text-xs">{card.footer.join(' · ')}</div>
      {/if}
    </div>
  {/snippet}
  {#if card.href}
    {@const newTab = !shouldNavigateStaticReportInCurrentTab(card.href, isMobileViewport(), appOrigin)}
    <!-- eslint-disable svelte/no-navigation-without-resolve -->
    <a
      href={card.href}
      target={newTab ? '_blank' : undefined}
      rel={newTab ? 'noopener noreferrer' : undefined}
      class="{row} hover:bg-accent focus-visible:ring-ring rounded-md outline-none focus-visible:ring-2"
    >
      {#if report}<span class="sr-only">Open report: </span>{/if}
      {@render cardBody()}
      <ArrowUpRight class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      {#if newTab}<span class="sr-only"> (opens in a new tab)</span>{/if}
    </a>
    <!-- eslint-enable svelte/no-navigation-without-resolve -->
  {:else}
    <div class={row}>{@render cardBody()}</div>
  {/if}
{/each}
