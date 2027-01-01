import type { AssistantRowUsage, PimoteAgentMessage, PimoteUsage, RecentTurnCost, StreamingMessage } from './protocol.js';

/** Use the same incremental costs as the transcript, without indexing a whole conversation on every turn. */
export function recentTurnCost<T extends { role: string }>(messages: ReadonlyArray<T>, project: (message: T) => PimoteAgentMessage): RecentTurnCost | undefined {
  const recent: Array<PimoteAgentMessage> = [];
  let rows = 0;
  for (let i = messages.length - 1; i >= 0 && rows < 10; i--) {
    const entry = messages[i];
    if (entry.role === 'assistant') {
      const row = project(entry);
      if (row.display !== false) {
        recent.push(row);
        rows++;
      }
    } else if (entry.role === 'toolResult' && 'usage' in entry && entry.usage) {
      recent.push(project(entry));
    }
  }
  const index = indexToolResultUsage(recent);
  let turns = 0;
  let total = 0;
  for (const row of recent) {
    const usage = summarizeAssistantRowUsage(row, recent, index);
    if (usage) {
      turns++;
      total += usage.totalCostUsd;
    }
  }
  return turns ? { turns, meanUsd: total / turns } : undefined;
}

/** One usage-bearing tool-result message in a transcript snapshot. */
export interface ToolResultUsageIndexEntry {
  messageIndex: number;
  usage: PimoteUsage;
}

/**
 * The tool-result usage index for one transcript snapshot. Each tool-call ID
 * points to every matching result message, including repeated results.
 */
export type ToolResultUsageIndex = ReadonlyMap<string, ReadonlyArray<ToolResultUsageIndexEntry>>;

/**
 * Index tool-result usage once for a transcript snapshot. A result message can
 * contain multiple tool-result blocks, but contributes once per message.
 */
export function indexToolResultUsage(messages: ReadonlyArray<PimoteAgentMessage>): ToolResultUsageIndex {
  const index = new Map<string, Array<ToolResultUsageIndexEntry>>();
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'toolResult' || !message.usage) {
      return;
    }
    const toolCallIds = new Set(message.content.flatMap((block) => (block.type === 'tool_result' && typeof block.toolCallId === 'string' ? [block.toolCallId] : [])));
    for (const toolCallId of toolCallIds) {
      const entries = index.get(toolCallId);
      const entry = { messageIndex, usage: message.usage };
      if (entries) {
        entries.push(entry);
      } else {
        index.set(toolCallId, [entry]);
      }
    }
  });
  return index;
}

/**
 * Summarize one assistant row from its current message snapshot and matching
 * nested tool-result usage in the transcript.
 */
export function summarizeAssistantRowUsage(
  assistant: PimoteAgentMessage | StreamingMessage,
  messages: ReadonlyArray<PimoteAgentMessage>,
  toolResultUsageIndex: ToolResultUsageIndex = indexToolResultUsage(messages),
): AssistantRowUsage | null {
  if (assistant.role !== 'assistant') {
    return null;
  }

  const toolCallIds = new Set(assistant.content.flatMap((block) => (block.type === 'tool_call' && typeof block.toolCallId === 'string' ? [block.toolCallId] : [])));
  const contributors = assistant.usage ? [assistant.usage] : [];

  // Usage belongs to the tool-result message, not to each content block. The
  // index keeps repeated results and avoids rescanning the transcript per row.
  const includedResults = new Set<number>();
  for (const toolCallId of toolCallIds) {
    for (const entry of toolResultUsageIndex.get(toolCallId) ?? []) {
      if (includedResults.has(entry.messageIndex)) {
        continue;
      }
      includedResults.add(entry.messageIndex);
      contributors.push(entry.usage);
    }
  }

  if (contributors.length === 0) {
    return null;
  }

  const tokens = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  };
  const cost = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  let totalCostUsd = 0;

  for (const usage of contributors) {
    tokens.input += usage.input;
    tokens.output += usage.output;
    tokens.cacheRead += usage.cacheRead;
    tokens.cacheWrite += usage.cacheWrite;
    tokens.total += usage.totalTokens;
    cost.input += usage.cost.input;
    cost.output += usage.cost.output;
    cost.cacheRead += usage.cost.cacheRead;
    cost.cacheWrite += usage.cost.cacheWrite;
    totalCostUsd += usage.cost.total;
  }

  return {
    totalCostUsd,
    breakdown: { tokens, cost },
  };
}
