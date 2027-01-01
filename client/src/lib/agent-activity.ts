import type { AssistantRowUsage, PimoteAgentMessage, PimoteCodemodeCall, PimoteMessageContent, StreamingMessage, SubagentNodeSnapshot, SubagentStepEvent } from '@pimote/shared';
import { indexToolResultUsage, summarizeAssistantRowUsage } from '@pimote/shared';
import type { PerConversationState } from './stores/conversation-registry.svelte.js';
import { subagentCardDetail, subagentCardReferences, subagentCardTitle } from './subagent-card.js';
import { createToolArgumentStream } from './tool-argument-stream.js';

export const roamingDemo = import.meta.env.DEV && import.meta.env.VITE_LIVE_ROAMING === '1';

function guest(message: PimoteAgentMessage) {
  return roamingDemo && message.author?.kind === 'agent';
}

type Execution = PerConversationState['toolExecutions'][string];

export interface AgentStep {
  key: string;
  block: PimoteMessageContent;
  execution?: Execution;
}

export function lastRequest(conversation: PerConversationState): PimoteAgentMessage | undefined {
  return conversation.messages.findLast((item) => item.role === 'user' && item.display !== false && !guest(item));
}

export function textMessage(text: string): PimoteAgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

function nestedStep(call: PimoteCodemodeCall): AgentStep {
  const args = call.details?.args;
  const running = call.status === 'running';
  const result = call.details?.result;
  return {
    key: call.id,
    block: { type: 'tool_call', toolName: call.name, toolCallId: call.id, args, text: args === undefined ? call.argsPreview : undefined, presentation: call.details?.presentation },
    execution: {
      name: call.name,
      args,
      result,
      status: running ? 'running' : 'completed',
      partialResult: running && typeof result === 'string' ? result : '',
      images: call.details?.images,
      data: call.details?.data,
      durationMs: call.durationMs,
      isError: call.status === 'error',
    },
  };
}

function assistantStep(conversation: PerConversationState, message: StreamingMessage, key: string): AgentStep | undefined {
  let latest: AgentStep | undefined;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (!block || block.type === 'tool_result') {
      continue;
    }
    if (block.type === 'thinking') {
      if (block.streaming && !latest) {
        return { key, block: { type: 'thinking' } };
      }
      continue;
    }
    if (block.type === 'text' && !block.text) {
      continue;
    }
    const id = block.toolCallId;
    const execution = id && Object.hasOwn(conversation.toolExecutions, id) ? conversation.toolExecutions[id] : undefined;
    const calls = execution?.codemodeCallsByMessageKey?.[key] ?? execution?.codemodeCalls;
    const call = calls?.findLast((item) => item.status === 'running') ?? calls?.at(-1);
    const step = call ? nestedStep(call) : { key: `${key}:${i}`, block, execution };
    // With parallel calls, prefer one still executing over a later, settled sibling.
    if (block.streaming || step.execution?.status === 'running') {
      return step;
    }
    latest ??= step;
  }
  return latest;
}

export function currentStep(conversation: PerConversationState): AgentStep | undefined {
  if (conversation.isCompacting) {
    return { key: 'compaction', block: { type: 'text', text: 'Compacting context…' } };
  }
  const live = conversation.streamingMessage;
  if (live?.role === 'assistant' && live.display !== false) {
    const step = assistantStep(conversation, live, conversation.streamingKey ?? 'stream');
    if (step) {
      return step;
    }
  }
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    const message = conversation.messages[i];
    if (message.display === false || guest(message)) {
      continue;
    }
    if (message.role === 'user') {
      break;
    }
    if (message.role === 'assistant') {
      return assistantStep(conversation, message, conversation.messageKeys[i] ?? String(i));
    }
  }
  return undefined;
}

export interface FeedRow {
  key: string;
  message: StreamingMessage;
  streaming?: boolean;
  usage?: AssistantRowUsage | null;
}

/** Only the tail of this reply, in transcript order. The pinned request is never part of the scrolling area. */
export function transcriptTail(conversation: PerConversationState, limit: number): Array<FeedRow> {
  const rows: Array<FeedRow> = [];
  const results: Array<PimoteAgentMessage> = [];
  function add(message: StreamingMessage, key: string, streaming: boolean) {
    const content = message.content.filter((block) => block && block.type !== 'thinking' && block.type !== 'tool_result');
    if (content.length) {
      rows.push({ key, message: { role: 'assistant', content, usage: message.usage }, streaming });
    }
  }
  const live = conversation.streamingMessage;
  if (live?.role === 'assistant' && live.display !== false) {
    add(live, conversation.streamingKey ?? 'stream', true);
  }
  for (let i = conversation.messages.length - 1; i >= 0 && rows.length < limit; i--) {
    const message = conversation.messages[i];
    if (message.display === false || guest(message)) {
      continue;
    }
    if (message.role === 'user') {
      break;
    }
    if (message.role === 'assistant') {
      add(message, conversation.messageKeys[i] ?? String(i), false);
    }
    if (message.role === 'toolResult' && message.usage) {
      results.push(message);
    }
  }
  const index = indexToolResultUsage(results);
  for (const row of rows) {
    row.usage = summarizeAssistantRowUsage(row.message, results, index);
  }
  return rows.reverse();
}

export function childStep(step: NonNullable<SubagentStepEvent['step']>): AgentStep {
  const { block, status, output, failed } = step;
  const execution =
    status && block.toolName
      ? {
          name: block.toolName,
          args: block.args,
          status,
          partialResult: output ?? '',
          result: status === 'completed' ? output : undefined,
          isError: failed,
        }
      : undefined;
  return { key: block.toolCallId ?? block.type, block, execution };
}

function preview(text: string): string {
  return text.slice(0, 480).replaceAll(/\s+/g, ' ').trim();
}

const detailKeys = ['command', 'path', 'query', 'url', 'title', 'message', 'pattern', 'code'];

function toolDetail(block: PimoteMessageContent): string {
  if (block.type === 'tool_call' && block.presentation) {
    const references = subagentCardReferences(block.presentation).map((ref) => ('path' in ref ? ref.path.join('/') : ref.label));
    return preview(references.join(', ') || subagentCardDetail(block.presentation));
  }
  if (typeof block.args === 'object' && block.args) {
    for (const [key, value] of Object.entries(block.args)) {
      if (detailKeys.includes(key) && typeof value === 'string') {
        return preview(value);
      }
    }
  }
  if (!block.text) {
    return '';
  }
  if (!block.streaming) {
    return preview(block.text);
  }
  let detail = '';
  const stream = createToolArgumentStream(
    detailKeys.map((key) => `$.${key}`),
    ({ value }) => {
      if (typeof value === 'string') {
        detail = value;
      }
    },
  );
  stream.write(block.text.slice(0, 512));
  stream.dispose();
  return preview(detail);
}

export function describeStep(step?: AgentStep, node?: SubagentNodeSnapshot): string {
  if (node?.state === 'errored') {
    return node.lastError || 'Run failed';
  }
  if (node?.state === 'idle') {
    return node.activity || 'Idle';
  }
  if (node?.state === 'waiting' && node.waitingFor.length) {
    return `Waiting for ${node.waitingFor.map((path) => path.join('/') || 'Root conversation').join(', ')}`;
  }
  if (!step) {
    return node?.activity || (node?.state === 'waiting' ? 'Waiting…' : 'Starting…');
  }
  const { block, execution } = step;
  if (block.type === 'thinking') {
    return 'Thinking…';
  }
  if (block.type === 'image') {
    return 'Image';
  }
  if (block.type !== 'tool_call') {
    return preview(block.text ?? '');
  }
  const name = block.presentation ? subagentCardTitle(block.presentation) : block.toolName;
  return `${execution?.isError ? 'Failed · ' : ''}${name} ${toolDetail(block)}`.trim();
}
