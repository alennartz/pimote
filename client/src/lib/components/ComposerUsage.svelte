<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { formatTokenCount, getContextTone } from '#lib/conversation-summary.js';
  import { conversationUsage } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  const { showContext, showUsage, context, percent, totalCostUsd, breakdown, tokenBreakdown, tokenTotal } = $derived(
    conversationUsage(conversationRegistry.viewedConversation, conversationRegistry.viewedSubagentNode),
  );
  const usageLabel = $derived(totalCostUsd !== undefined ? formatCostUsd(totalCostUsd) : tokenTotal !== undefined ? `${formatTokenCount(tokenTotal)} tok` : null);
  const summary = $derived([percent == null ? null : `${Math.round(percent)}%`, usageLabel].filter(Boolean).join(' · '));
  const fill = $derived(`${Math.min(100, Math.max(0, percent ?? 0))}%`);
  const tone = $derived(getContextTone(percent));
  const title = $derived(showContext ? (showUsage ? 'Context and token usage' : 'Context usage') : 'Conversation usage');
  const label = $derived(percent == null ? title : `${Math.round(percent)}% of context used`);
</script>

<Popover.Root>
  {#if variant === 'pane'}
    <Popover.Trigger class="text-muted-foreground hover:bg-accent hover:text-foreground flex min-h-11 w-full items-center gap-2.5 rounded-md tabular-nums md:min-h-9">
      Usage
      <span class="ml-auto">{summary || 'Unknown'}</span>
      <ChevronRight class="size-4" aria-hidden="true" />
    </Popover.Trigger>
  {:else}
    <Popover.Trigger
      class="hover:bg-accent flex h-8 min-w-8 items-center justify-center rounded-md {tone === 'critical'
        ? 'text-destructive'
        : tone === 'warning'
          ? 'text-warning'
          : 'text-primary'}"
      title={label}
      aria-label={label}
    >
      {#if showContext}
        <span class="meter size-5 rounded-full" style:--fill={fill}></span>
      {:else}
        <span class="text-xs">{usageLabel ?? 'Usage'}</span>
      {/if}
    </Popover.Trigger>
  {/if}
  <Popover.Content side="top" align="end" class="max-h-[calc(100dvh-2rem)] w-80 max-w-[calc(100vw-1rem)] space-y-3 overflow-y-auto text-xs tabular-nums" aria-label={title}>
    {#if showContext}
      <div>
        <div class="flex items-center justify-between">
          <strong class="text-sm font-medium">Context window</strong>
          <span class="text-primary">{percent == null ? 'Unknown' : `${percent.toFixed(1)}%`}</span>
        </div>
        {#if percent != null}
          <div
            role="progressbar"
            aria-label="Context window usage"
            aria-valuenow={Math.min(100, Math.max(0, percent))}
            class="bg-muted-foreground/25 mt-2 mb-1 h-1.5 overflow-hidden rounded-full"
          >
            <div class="bg-primary h-full" style:width={fill}></div>
          </div>
        {/if}
        {#if context && context.contextWindow > 0}
          <span class="text-muted-foreground">
            {percent == null ? '' : `≈${Math.round((context.contextWindow * percent) / 100).toLocaleString('en-US')} of `}{context.contextWindow.toLocaleString('en-US')} tokens
          </span>
        {/if}
      </div>
    {/if}
    {#if showUsage}
      <strong class="block text-sm font-medium">Conversation usage</strong>
      <CostBreakdownDetails {totalCostUsd} {breakdown} {tokenBreakdown} />
    {/if}
  </Popover.Content>
</Popover.Root>

<style>
  .meter {
    background: conic-gradient(currentColor var(--fill), color-mix(in srgb, var(--muted-foreground) 45%, transparent) 0);
    mask: radial-gradient(circle closest-side, transparent 62%, black 68%);
  }
</style>
