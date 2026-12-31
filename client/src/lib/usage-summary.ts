import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';
import { hasConversationFeature } from './conversation-harness.js';
import type { PerConversationState } from './stores/conversation-registry.svelte.js';

export function conversationUsage(conversation: PerConversationState | null, child: SubagentNodeSnapshot | null) {
  const showUsage = hasConversationFeature(conversation, 'usage');
  const showContext = hasConversationFeature(conversation, 'contextUsage');
  const context = showContext ? conversation?.contextUsage : null;
  const percent = showContext ? (context?.percent ?? child?.contextFill) : undefined;
  const fallback = conversation?.lifetimeCostUsd === null && !conversation.tokenUsage && !conversation.usageBreakdown ? child?.usage : undefined;
  const totalCostUsd = showUsage ? (conversation?.lifetimeCostUsd ?? fallback?.cost) : undefined;
  const breakdown = showUsage ? (conversation?.usageBreakdown ?? (fallback && usageBreakdownForNode(fallback))) : undefined;
  const tokenBreakdown = showUsage ? (conversation?.tokenUsage ?? breakdown?.tokens ?? (fallback && usageTokensForNode(fallback))) : undefined;
  const tokenTotal = totalCostUsd === undefined && !breakdown ? tokenBreakdown?.total : undefined;
  return { showUsage, showContext, context, percent, totalCostUsd, breakdown, tokenBreakdown, tokenTotal };
}

export function usageTokensForNode(usage: SubagentNodeSnapshot['usage']): PimoteUsageBreakdown['tokens'] {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
  };
}

export function usageBreakdownForNode(usage: SubagentNodeSnapshot['usage']): PimoteUsageBreakdown | undefined {
  return usage.costBreakdown ? { tokens: usageTokensForNode(usage), cost: usage.costBreakdown } : undefined;
}

export type CacheTokenUsage = Readonly<{
  input: number;
  cacheRead?: number;
  cacheWrite?: number;
}>;

/** Return cached reads as a share of all prompt tokens. */
export function formatCacheHitRate({ input, cacheRead, cacheWrite }: CacheTokenUsage): string | null {
  if (cacheRead === undefined || cacheWrite === undefined || [input, cacheRead, cacheWrite].some((value) => !Number.isFinite(value) || value < 0)) {
    return null;
  }

  const cacheTokens = cacheRead + cacheWrite;
  const promptTokens = input + cacheTokens;
  if (cacheTokens === 0 || promptTokens === 0 || !Number.isFinite(promptTokens)) {
    return null;
  }

  const rate = ((cacheRead / promptTokens) * 100).toFixed(1);
  return `${rate.endsWith('.0') ? rate.slice(0, -2) : rate}%`;
}
