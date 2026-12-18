<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getContextTone } from '#lib/session-summary.js';
  import { usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  const session = $derived(sessionRegistry.viewedConversation);
  const child = $derived(sessionRegistry.viewedSubagentNode);
  const childUsage = $derived(session?.lifetimeCostUsd == null ? child?.usage : undefined);
  const context = $derived(session?.contextUsage);
  const percent = $derived(context?.percent ?? child?.contextFill);
  const totalCostUsd = $derived(session?.lifetimeCostUsd ?? childUsage?.cost);
  const summary = $derived([percent == null ? null : `${Math.round(percent)}%`, totalCostUsd == null ? null : formatCostUsd(totalCostUsd)].filter(Boolean).join(' · '));
  const fill = $derived(`${Math.min(100, Math.max(0, percent ?? 0))}%`);
  const tone = $derived(getContextTone(percent));
  const label = $derived(percent == null ? 'Context and token usage' : `${Math.round(percent)}% of context used`);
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
      class="hover:bg-accent flex size-8 items-center justify-center rounded-md {tone === 'critical' ? 'text-destructive' : tone === 'warning' ? 'text-warning' : 'text-primary'}"
      title={label}
      aria-label={label}
    >
      <span class="meter size-5 rounded-full" style:--fill={fill}></span>
    </Popover.Trigger>
  {/if}
  <Popover.Content
    side="top"
    align="end"
    class="max-h-[calc(100dvh-2rem)] w-80 max-w-[calc(100vw-1rem)] space-y-3 overflow-y-auto text-xs tabular-nums"
    aria-label="Context and token usage"
  >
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
    <strong class="block text-sm font-medium">Session usage</strong>
    <CostBreakdownDetails
      {totalCostUsd}
      breakdown={session?.usageBreakdown ?? (childUsage && usageBreakdownForNode(childUsage))}
      tokenBreakdown={childUsage && usageTokensForNode(childUsage)}
    />
  </Popover.Content>
</Popover.Root>

<style>
  .meter {
    background: conic-gradient(currentColor var(--fill), color-mix(in srgb, var(--muted-foreground) 45%, transparent) 0);
    mask: radial-gradient(circle closest-side, transparent 62%, black 68%);
  }
</style>
