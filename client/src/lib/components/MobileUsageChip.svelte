<script lang="ts">
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { getContextDisplay, getContextTone } from '#lib/session-summary.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { hasSessionFeature } from '#lib/session-harness.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';

  let session = $derived(sessionRegistry.viewedConversation);
  let child = $derived(sessionRegistry.viewedSubagentAttachment);
  let childNode = $derived(sessionRegistry.viewedSubagentNode);

  let contextPercent = $derived(session?.contextUsage?.percent ?? childNode?.contextFill);
  let contextDisplay = $derived(
    !hasSessionFeature(session, 'contextUsage')
      ? null
      : contextPercent === null || contextPercent === undefined
        ? getContextDisplay(session, { compact: true })
        : `${Math.round(contextPercent)}%`,
  );
  let contextTone = $derived(getContextTone(contextPercent));
  let chipClass = $derived(
    contextTone === 'critical'
      ? 'border-status-error/20 bg-status-error/10 text-foreground'
      : contextTone === 'warning'
        ? 'border-warning/20 bg-warning/10 text-foreground'
        : 'border-border bg-muted text-muted-foreground',
  );

  let fallbackUsage = $derived(session?.lifetimeCostUsd === null ? childNode?.usage : undefined);
  let totalCostUsd = $derived(session?.lifetimeCostUsd ?? fallbackUsage?.cost);
  let costDisplay = $derived(hasSessionFeature(session, 'usage') && totalCostUsd !== undefined ? formatCostUsd(totalCostUsd) : null);
  let tokenBreakdown = $derived.by(() => {
    const usage = fallbackUsage;
    if (!usage) return undefined;
    return {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    };
  });
  let breakdown = $derived.by(() => {
    const cost = fallbackUsage?.costBreakdown;
    return cost && tokenBreakdown ? { tokens: tokenBreakdown, cost } : session?.usageBreakdown;
  });
  let contextLabel = $derived(child ? 'Child' : 'Session');
  let triggerLabel = $derived(
    `${contextLabel} usage: ${[contextDisplay ? `context ${contextDisplay}` : null, costDisplay ? `cost ${costDisplay}` : null].filter(Boolean).join(', ')}. Show usage breakdown`,
  );
  const chipStyle = 'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap tabular-nums';
</script>

{#if costDisplay}
  {#key session?.sessionId}
    <CostBreakdownPopover
      {totalCostUsd}
      {breakdown}
      {tokenBreakdown}
      {contextLabel}
      {triggerLabel}
      align="end"
      triggerClass="{chipClass} {chipStyle} focus-visible:ring-ring/50 relative cursor-pointer outline-none after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 focus-visible:ring-2"
    >
      {#snippet trigger()}
        {#if contextDisplay}<span>{contextDisplay}</span>{/if}
        <span>{costDisplay}</span>
      {/snippet}
    </CostBreakdownPopover>
  {/key}
{:else if contextDisplay}
  <span class="{chipClass} {chipStyle}" title="Context window usage"><span class="sr-only">Context window usage: </span>{contextDisplay}</span>
{/if}
