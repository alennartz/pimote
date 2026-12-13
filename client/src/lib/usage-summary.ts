import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';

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
  cacheRead: number;
  cacheWrite: number;
}>;

/** Return cached reads as a share of all prompt tokens. */
export function formatCacheHitRate(usage: CacheTokenUsage): string | null {
  const values = [usage.input, usage.cacheRead, usage.cacheWrite];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    return null;
  }

  const cacheTokens = usage.cacheRead + usage.cacheWrite;
  const promptTokens = usage.input + cacheTokens;
  if (cacheTokens === 0 || promptTokens === 0 || !Number.isFinite(promptTokens)) {
    return null;
  }

  const rate = ((usage.cacheRead / promptTokens) * 100).toFixed(1);
  return `${rate.endsWith('.0') ? rate.slice(0, -2) : rate}%`;
}
