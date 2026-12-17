<script lang="ts">
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getContextTone } from '#lib/session-summary.js';
  import { usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';

  const session = $derived(sessionRegistry.viewedConversation);
  const childUsage = $derived(sessionRegistry.viewedSubagentAttachment ? sessionRegistry.viewedSubagentNode?.usage : undefined);
  const context = $derived(session?.contextUsage);
  const percent = $derived(context?.percent);
  const fill = $derived(`${Math.min(100, Math.max(0, percent ?? 0))}%`);
  const tone = $derived(getContextTone(percent));
  const label = $derived(percent == null ? 'Context and token usage' : `${Math.round(percent)}% of context used`);
</script>

<Popover.Root>
  <Popover.Trigger
    class="hover:bg-accent flex size-8 items-center justify-center rounded-md {tone === 'critical' ? 'text-destructive' : tone === 'warning' ? 'text-warning' : 'text-primary'}"
    title={label}
    aria-label={label}
  >
    <span class="meter size-5 rounded-full" style:--fill={fill}></span>
  </Popover.Trigger>
  <Popover.Content side="top" align="end" class="w-80 space-y-3 text-xs tabular-nums" aria-label="Context and token usage">
    <div>
      <div class="flex items-center justify-between">
        <strong class="text-sm font-medium">Context window</strong>
        <span class="text-primary">{percent == null ? 'Unknown' : `${percent.toFixed(1)}%`}</span>
      </div>
      <div class="bg-muted-foreground/25 mt-2 mb-1 h-1.5 overflow-hidden rounded-full">
        <div class="bg-primary h-full" style:width={fill}></div>
      </div>
      {#if context && context.contextWindow > 0}
        <span class="text-muted-foreground">
          {percent == null ? '' : `≈${Math.round((context.contextWindow * percent) / 100).toLocaleString('en-US')} of `}{context.contextWindow.toLocaleString('en-US')} tokens
        </span>
      {/if}
    </div>
    <strong class="block text-sm font-medium">Session usage</strong>
    <CostBreakdownDetails
      totalCostUsd={session?.lifetimeCostUsd ?? childUsage?.cost}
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
