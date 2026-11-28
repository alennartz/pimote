<script lang="ts">
  import { formatCostUsd } from '$lib/cost-disclosure.js';
  import { getContextDisplay, getContextTone } from '$lib/session-summary.js';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';

  let session = $derived(sessionRegistry.viewedConversation);
  let child = $derived(sessionRegistry.viewedSubagentAttachment);
  let childNode = $derived.by(() => {
    const rootId = sessionRegistry.viewedSessionId;
    const path = rootId ? sessionRegistry.getSelectedSubagentPath(rootId) : null;
    const node = rootId && path ? sessionRegistry.getSubagentNode(rootId, path) : null;
    return child && node?.sessionId === child.sessionId && node.incarnation === child.incarnation ? node : null;
  });

  let contextPercent = $derived(session?.contextUsage?.percent ?? childNode?.contextFill);
  let contextDisplay = $derived(contextPercent === null || contextPercent === undefined ? getContextDisplay(session, { compact: true }) : `${Math.round(contextPercent)}%`);
  let contextTone = $derived(getContextTone(contextPercent));
  let chipClass = $derived(
    contextTone === 'critical'
      ? 'border-status-error/20 bg-status-error/10 text-foreground'
      : contextTone === 'warning'
        ? 'border-warning/20 bg-warning/10 text-foreground'
        : 'border-border bg-muted text-muted-foreground',
  );

  let totalCostUsd = $derived(childNode?.usage.cost ?? session?.lifetimeCostUsd);
  let costDisplay = $derived(totalCostUsd === undefined ? null : formatCostUsd(totalCostUsd));
  let tokenBreakdown = $derived.by(() => {
    const usage = childNode?.usage;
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
    if (!childNode) return session?.usageBreakdown;
    const cost = childNode.usage.costBreakdown;
    return cost && tokenBreakdown ? { tokens: tokenBreakdown, cost } : undefined;
  });
  let contextLabel = $derived(child ? 'Child' : 'Session');
  let triggerLabel = $derived(
    `${contextLabel} usage: ${[contextDisplay ? `context ${contextDisplay}` : null, costDisplay ? `cost ${costDisplay}` : null].filter(Boolean).join(', ')}. Show usage breakdown`,
  );
</script>

{#if contextDisplay || costDisplay}
  {#key session?.sessionId}
    <CostBreakdownPopover
      {totalCostUsd}
      {breakdown}
      {tokenBreakdown}
      {contextLabel}
      {triggerLabel}
      align="end"
      triggerClass="{chipClass} focus-visible:ring-ring/50 relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap tabular-nums outline-none after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 focus-visible:ring-2"
    >
      {#snippet trigger()}
        {#if contextDisplay}<span>{contextDisplay}</span>{/if}
        {#if costDisplay}<span>{costDisplay}</span>{/if}
      {/snippet}
    </CostBreakdownPopover>
  {/key}
{/if}
