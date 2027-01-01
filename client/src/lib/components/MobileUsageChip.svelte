<script lang="ts">
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { formatTokenCount, getContextDisplay, getContextTone } from '#lib/conversation-summary.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { conversationUsage } from '#lib/usage-summary.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';

  let conversation = $derived(conversationRegistry.viewedConversation);
  let child = $derived(conversationRegistry.viewedSubagentAttachment);
  const {
    showContext,
    percent: contextPercent,
    totalCostUsd,
    breakdown,
    tokenBreakdown,
    tokenTotal,
  } = $derived(conversationUsage(conversation, conversationRegistry.viewedSubagentNode));
  let contextDisplay = $derived(!showContext ? null : contextPercent == null ? getContextDisplay(conversation, { compact: true }) : `${Math.round(contextPercent)}%`);
  let contextTone = $derived(getContextTone(contextPercent));
  let chipClass = $derived(
    contextTone === 'critical'
      ? 'border-status-error/20 bg-status-error/10 text-foreground'
      : contextTone === 'warning'
        ? 'border-warning/20 bg-warning/10 text-foreground'
        : 'border-border bg-muted text-muted-foreground',
  );

  let costDisplay = $derived(totalCostUsd === undefined ? null : formatCostUsd(totalCostUsd));
  let tokenDisplay = $derived(tokenTotal === undefined ? null : `${formatTokenCount(tokenTotal)} tok`);
  let usageLabel = $derived(costDisplay ? `cost ${costDisplay}` : tokenTotal === undefined ? null : `${tokenTotal.toLocaleString('en-US')} tokens`);
  let contextLabel = $derived(child ? 'Child' : 'Conversation');
  let triggerLabel = $derived(`${contextLabel} usage: ${[contextDisplay ? `context ${contextDisplay}` : null, usageLabel].filter(Boolean).join(', ')}. Show usage breakdown`);
  const chipStyle = 'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap tabular-nums';
</script>

{#if costDisplay || tokenDisplay}
  {#key conversation?.conversationId}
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
        <span>{costDisplay ?? tokenDisplay}</span>
      {/snippet}
    </CostBreakdownPopover>
  {/key}
{:else if contextDisplay}
  <span class="{chipClass} {chipStyle}" title="Context window usage"><span class="sr-only">Context window usage: </span>{contextDisplay}</span>
{/if}
