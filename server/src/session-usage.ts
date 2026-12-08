import type { AgentSession, SessionStats, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import type { GitScope, PimoteUsageBreakdown, SessionMeta } from '../../shared/dist/index.js';

interface CostTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

type UsageCost = NonNullable<Usage['cost']>;
type CostKey = keyof CostTotals & keyof UsageCost;

const COST_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const satisfies ReadonlyArray<CostKey>;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function usageForEntry(entry: SessionEntry): Usage | undefined {
  switch (entry.type) {
    case 'message':
      return entry.message.role === 'assistant' || entry.message.role === 'toolResult' ? entry.message.usage : undefined;
    case 'compaction':
    case 'branch_summary':
    case 'usage':
      return entry.usage;
    default:
      return undefined;
  }
}

function addUsageCost(totals: CostTotals, usage: Usage | undefined): void {
  if (!usage || typeof usage !== 'object' || !('cost' in usage)) {
    return;
  }
  const cost = usage.cost;
  if (!cost || typeof cost !== 'object') {
    return;
  }

  for (const key of COST_KEYS) {
    const value = cost[key];
    if (isFiniteNonNegative(value)) {
      totals[key] += value;
    }
  }
}

/**
 * Project persisted usage into the category breakdown shown by Pimote.
 *
 * Pi's SessionStats.tokens remain authoritative for token totals. This seam
 * only folds category dollars from every usage-bearing persisted entry.
 */
export function projectSessionUsage(entries: ReadonlyArray<SessionEntry>, stats: Pick<SessionStats, 'tokens'>): PimoteUsageBreakdown {
  const cost: CostTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const entry of entries) {
    addUsageCost(cost, usageForEntry(entry));
  }

  return {
    tokens: { ...stats.tokens },
    cost,
  };
}

/** Build the compact metadata snapshot piggybacked on lifecycle and open
 *  responses, using Pi's authoritative session totals. */
export function makeSessionMeta(
  session: Pick<AgentSession, 'getContextUsage' | 'getSessionStats'> & { sessionManager: Pick<AgentSession['sessionManager'], 'getEntries'> },
  gitBranch: string | null,
  gitScope?: GitScope,
): SessionMeta {
  const contextUsage = session.getContextUsage?.() ?? null;
  const stats = session.getSessionStats?.() ?? ({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } as const);
  const usageBreakdown = projectSessionUsage(session.sessionManager.getEntries?.() ?? [], stats);
  const meta: SessionMeta = {
    gitBranch,
    contextUsage: contextUsage ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow } : null,
    lifetimeCostUsd: stats.cost,
    usageBreakdown,
  };
  if (gitScope !== undefined) {
    meta.gitScope = gitScope;
  }
  return meta;
}
