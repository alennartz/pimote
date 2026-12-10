import type { SessionUpdate, Usage } from '@agentclientprotocol/sdk/unstable';
import type { ExternalHarnessEvent, ExternalTurnUsage } from '@pimote/sdk/pimote';

function isTokenCount(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function turnUsageEvent(usage: Usage | null | undefined): ExternalHarnessEvent | undefined {
  if (!usage) {
    return undefined;
  }
  const { inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens } = usage;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens) || !isTokenCount(totalTokens)) {
    return undefined;
  }
  const tokens: ExternalTurnUsage = {
    input: inputTokens,
    output: outputTokens,
    total: totalTokens,
  };
  if (isTokenCount(cachedReadTokens)) {
    tokens.cacheRead = cachedReadTokens;
  }
  if (isTokenCount(cachedWriteTokens)) {
    tokens.cacheWrite = cachedWriteTokens;
  }
  if (isTokenCount(thoughtTokens)) {
    tokens.reasoning = thoughtTokens;
  }
  return { type: 'turn_usage', tokens };
}

export function liveEvent(update: SessionUpdate): ExternalHarnessEvent | undefined {
  if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content.type === 'text') {
    return { type: update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text', text: update.content.text };
  }
  if (update.sessionUpdate === 'usage_update') {
    const { used, size } = update;
    return Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0 ? { type: 'context_usage', used, size } : undefined;
  }
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    return undefined;
  }
  const diff = update.content?.flatMap((item) => (item.type === 'diff' ? [{ path: item.path, oldText: item.oldText ?? null, newText: item.newText }] : []));
  const text = update.content?.flatMap((item) => (item.type === 'content' && item.content.type === 'text' ? [item.content.text] : []));
  return {
    type: 'tool',
    id: update.toolCallId,
    title: update.title ?? undefined,
    status: update.status ?? undefined,
    output: text?.length ? text.join('\n') : undefined,
    diff: diff?.length ? diff : undefined,
  };
}
