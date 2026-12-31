import type { AssistantRowUsage, PimoteAgentMessage, PimoteMessageContent } from '@pimote/shared';
import { summarizeAssistantRowUsage } from '@pimote/shared';
import { projectToolExecutions } from '#lib/stores/conversation-registry.svelte.js';
import type { PerConversationState } from '#lib/stores/conversation-registry.svelte.js';

type Turn = { message: PimoteAgentMessage; results: Array<PimoteAgentMessage> };
type DetachedTurnProjection = {
  toolExecutionsByMessageKey: Readonly<Record<string, PerConversationState['toolExecutions']>>;
  assistantRowUsageByMessageKey: Readonly<Record<string, AssistantRowUsage | null>>;
};

export function projectDetachedTurns(messages: ReadonlyArray<PimoteAgentMessage>, messageKeys: ReadonlyArray<string>): DetachedTurnProjection {
  const turns = new Map<string, Turn>();
  const owners = new Map<string, string | null>();
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      owners.clear();
      const key = messageKeys[index];
      if (key === undefined) {
        continue;
      }
      turns.set(key, { message, results: [] });
      for (const block of message.content) {
        if (block.type !== 'tool_call' || !block.toolCallId) {
          continue;
        }
        owners.set(block.toolCallId, owners.has(block.toolCallId) ? null : key);
      }
    } else if (message.role === 'toolResult') {
      const results = new Map<string, Array<PimoteMessageContent>>();
      for (const block of message.content) {
        if (block.type !== 'tool_result' || !block.toolCallId) {
          continue;
        }
        const key = owners.get(block.toolCallId);
        if (!key) {
          continue;
        }
        const blocks = results.get(key) ?? [];
        blocks.push(block);
        results.set(key, blocks);
      }
      for (const [key, content] of results) {
        turns.get(key)?.results.push({ ...message, content });
      }
    }
  }
  const toolExecutionsByMessageKey: Record<string, PerConversationState['toolExecutions']> = {};
  const assistantRowUsageByMessageKey: Record<string, AssistantRowUsage | null> = {};
  for (const [key, turn] of turns) {
    const turnMessages = [turn.message, ...turn.results];
    toolExecutionsByMessageKey[key] = projectToolExecutions(turnMessages, [key]);
    assistantRowUsageByMessageKey[key] = summarizeAssistantRowUsage(turn.message, turnMessages);
  }
  return { toolExecutionsByMessageKey, assistantRowUsageByMessageKey };
}
