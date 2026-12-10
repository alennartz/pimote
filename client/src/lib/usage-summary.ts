import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';
import { hasSessionFeature } from './session-harness.js';
import type { PerSessionState } from './stores/session-registry.svelte.js';

export function conversationUsage(session: PerSessionState | null, child: SubagentNodeSnapshot | null) {
  const showUsage = hasSessionFeature(session, 'usage');
  const showContext = hasSessionFeature(session, 'contextUsage');
  const context = showContext ? session?.contextUsage : null;
  const percent = showContext ? (context?.percent ?? child?.contextFill) : undefined;
  const fallback = session?.lifetimeCostUsd === null && !session.tokenUsage && !session.usageBreakdown ? child?.usage : undefined;
  const totalCostUsd = showUsage ? (session?.lifetimeCostUsd ?? fallback?.cost) : undefined;
  const breakdown = showUsage ? (session?.usageBreakdown ?? (fallback && usageBreakdownForNode(fallback))) : undefined;
  const tokenBreakdown = showUsage ? (session?.tokenUsage ?? breakdown?.tokens ?? (fallback && usageTokensForNode(fallback))) : undefined;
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
