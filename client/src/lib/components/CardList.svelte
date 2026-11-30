<script lang="ts">
  import type { Card, CardColor } from '@pimote/shared';
  import { isMobileViewport } from '$lib/mobile-viewport.svelte.js';
  import { isStaticReportUrl, shouldNavigateStaticReportInCurrentTab } from '$lib/static-report-navigation.js';
  import { ExternalLink, FileText } from '@lucide/svelte';

  let { cards, openInNewTab = false, variant = 'card' }: { cards: Card[]; openInNewTab?: boolean; variant?: 'card' | 'pane' } = $props();
  const appOrigin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;

  const colorMap: Record<CardColor, string> = {
    accent: 'border-l-primary',
    active: 'border-l-status-active',
    success: 'border-l-green-500',
    warning: 'border-l-yellow-500',
    error: 'border-l-red-500',
    muted: 'border-l-muted-foreground',
  };
</script>

<div class="flex flex-col gap-2">
  {#each cards as card (card.id)}
    {@const opensInNewTab = openInNewTab && !shouldNavigateStaticReportInCurrentTab(card.href ?? '', isMobileViewport(), appOrigin)}
    {@const baseClass =
      variant === 'pane'
        ? 'flex min-h-12 min-w-0 items-center gap-3 rounded-md py-2 focus-visible:ring-2 focus-visible:ring-ring'
        : `block rounded border p-2 ${card.color ? colorMap[card.color] + ' border-l-2' : ''}`}
    {#snippet cardBody()}
      <div class="flex min-w-0 items-center gap-1.5">
        <span class={variant === 'pane' ? 'min-w-0 font-medium [overflow-wrap:anywhere]' : 'truncate text-sm font-medium'}>{card.header.title}</span>
        {#if card.header.tag}
          <span class="bg-muted text-muted-foreground ml-auto shrink-0 rounded px-1 text-xs">{card.header.tag}</span>
        {/if}
      </div>
      {#if card.body && card.body.length > 0}
        <div class="mt-1.5 flex flex-col gap-0.5">
          {#each card.body as section, i (i)}
            {#if section.style === 'code'}
              <span class="bg-muted rounded px-1 font-mono text-xs break-words whitespace-pre-wrap">{section.content}</span>
            {:else if section.style === 'secondary'}
              <span class="text-muted-foreground text-xs break-words whitespace-pre-wrap">{section.content}</span>
            {:else}
              <span class="text-foreground text-xs break-words whitespace-pre-wrap">{section.content}</span>
            {/if}
          {/each}
        </div>
      {/if}
      {#if card.footer && card.footer.length > 0}
        <div class="text-muted-foreground mt-1.5 text-xs">{card.footer.join(' · ')}</div>
      {/if}
    {/snippet}
    {#if card.href}
      <!-- Cards target server-hosted resources, not SPA routes. -->
      <!-- eslint-disable svelte/no-navigation-without-resolve -->
      <a
        href={card.href}
        target={opensInNewTab ? '_blank' : undefined}
        rel={opensInNewTab ? 'noopener noreferrer' : undefined}
        class="{baseClass} text-foreground hover:bg-accent/50 no-underline transition-colors"
      >
        {#if variant === 'pane'}
          <FileText class="text-primary size-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 flex-1">{@render cardBody()}</div>
          <span class="text-primary flex shrink-0 items-center gap-1 text-sm font-medium">
            {isStaticReportUrl(card.href, appOrigin) ? 'Open report' : 'Open'}
            <ExternalLink class="size-3.5" aria-hidden="true" />
          </span>
        {:else}
          {@render cardBody()}
        {/if}
        {#if opensInNewTab}<span class="sr-only"> (opens in a new tab)</span>{/if}
      </a>
      <!-- eslint-enable svelte/no-navigation-without-resolve -->
    {:else}
      <div class={baseClass}>
        {#if variant === 'pane'}
          <FileText class="text-primary size-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 flex-1">{@render cardBody()}</div>
        {:else}
          {@render cardBody()}
        {/if}
      </div>
    {/if}
  {/each}
</div>
