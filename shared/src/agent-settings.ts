import type { PimoteJsonObject } from './protocol.js';

export interface AgentPolicySettings {
  model?: string;
  memoryModel?: string;
  dreamModel?: string;
  decision?: string;
  subagents?: { enabled?: boolean; maxDepth?: number; maxConcurrent?: number };
  context?: { limit?: 'firstTier' | number; strict?: boolean; verbatimExchanges?: number; compactedExchanges?: number };
  memory?: { enabled?: boolean; idleFlushMs?: number; dreamEnabled?: boolean; dreamIdleMinutes?: number };
  recall?: { timeoutMs?: number; maxDepth?: number; maxHints?: number | 'auto' };
  web?: 'off' | 'fetch' | 'search';
}

export const agentPolicyDefaults = {
  model: 'openai/gpt-6-luna:high',
  memoryModel: 'openai/gpt-6-luna:high',
  dreamModel: 'memoryModel',
  decision: 'typesafe/jev-latest',
  subagents: { enabled: true, maxDepth: 2, maxConcurrent: 12 },
  context: { limit: 'firstTier', strict: false, verbatimExchanges: 1, compactedExchanges: 8 },
  memory: { enabled: true, idleFlushMs: 600_000, dreamEnabled: true, dreamIdleMinutes: 10 },
  recall: { timeoutMs: 4000, maxDepth: 2, maxHints: 'auto' },
  web: 'search',
} as const satisfies AgentPolicySettings;

export function countAgentOverrides(settings: AgentPolicySettings): number {
  let count = 0;
  for (const [key, value] of Object.entries<unknown>({ ...settings })) {
    if (Object.hasOwn(agentPolicyDefaults, key) && value !== undefined && value !== null) {
      count += typeof value === 'object' ? Object.keys(value).length : 1;
    }
  }
  return count;
}

export interface AgentSettingsValues extends AgentPolicySettings {
  name?: string;
  description?: string;
  workspaces?: Array<string>;
  skills?: Array<string>;
  extensions?: Array<string>;
  mcpServers?: PimoteJsonObject;
}

interface AgentModelRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AgentSettingsModel {
  provider: string;
  id: string;
  name: string;
  kind: 'chat' | 'classifier';
  thinkingLevels: Array<string>;
  contextWindow: number;
  cost: AgentModelRates & { tiers?: Array<AgentModelRates & { inputTokensAbove: number }> };
}

export interface AgentSettingsSnapshot {
  agentId?: string;
  revision: string;
  settings: AgentSettingsValues;
  defaults: AgentSettingsValues;
  models: Array<AgentSettingsModel>;
  soul?: string;
  manager?: boolean;
  requiresApproval?: boolean;
  embedding?: { model: string; dimensions: number };
  braveAvailable: boolean;
}

export interface SaveAgentSettings {
  agentId?: string;
  revision: string;
  settings: AgentSettingsValues;
  soul?: string;
  approveExtras?: boolean;
}
