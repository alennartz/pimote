import type { BorrowedAgentSession, SubagentLease } from '@pimote/sdk/subagents';
import { recentTurnCost } from '../../shared/dist/index.js';
import type { PimoteMessageContent, SubagentStepEvent } from '../../shared/dist/index.js';
import { mapAgentMessage, toolOutputText } from './message-mapper.js';

type Step = SubagentStepEvent['step'];
const maxText = 16_384;

function latestBlock(session: BorrowedAgentSession): PimoteMessageContent | undefined {
  const live = session.state.streamingMessage;
  if (live?.role === 'assistant') {
    const block = mapAgentMessage(live).content.at(-1);
    if (block) {
      return { ...block, streaming: true };
    }
  }
  const messages = session.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') {
      break;
    }
    if (message.role === 'assistant') {
      const blocks = mapAgentMessage(message).content;
      for (let j = blocks.length - 1; j >= 0; j--) {
        const id = blocks[j].toolCallId;
        if (id && session.state.pendingToolCalls.has(id)) {
          return blocks[j];
        }
      }
      return blocks.at(-1);
    }
  }
  return undefined;
}

function snapshot(session: BorrowedAgentSession, output?: { id: string; text: string }): Step {
  if (session.isCompacting) {
    return { block: { type: 'text', text: 'Compacting context…' } };
  }
  const block = latestBlock(session);
  if (!block) {
    return null;
  }
  if (block.type === 'thinking') {
    return { block: { type: 'thinking' } };
  }
  if (block.type === 'text') {
    return { block: { ...block, text: block.text?.slice(-maxText) } };
  }
  if (block.type !== 'tool_call' || !block.toolCallId) {
    return null;
  }
  if ((JSON.stringify(block.args) ?? '').length > maxText) {
    return null;
  }
  const id = block.toolCallId;
  if (block.streaming) {
    return { block };
  }
  if (session.state.pendingToolCalls.has(id)) {
    return { block, status: 'running', output: output?.id === id ? output.text : undefined };
  }
  const messages = session.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant' || message.role === 'user') {
      break;
    }
    if (message.role === 'toolResult' && message.toolCallId === id) {
      return { block, status: 'completed', output: toolOutputText(message).slice(-maxText), failed: message.isError };
    }
  }
  return { block };
}

/** Include compact earlier blocks from this reply, never a previous prompt or prior tool output. */
function precedingBlocks(session: BorrowedAgentSession, current: PimoteMessageContent): Array<PimoteMessageContent> {
  const prior: Array<PimoteMessageContent> = [];
  const messages = session.messages;
  let skipCurrent = !current.streaming;
  for (let i = messages.length - 1; i >= 0 && prior.length < 8; i--) {
    const message = messages[i];
    if (message.role === 'user') {
      break;
    }
    if (message.role !== 'assistant') {
      continue;
    }
    const blocks = mapAgentMessage(message).content;
    for (let j = blocks.length - 1; j >= 0 && prior.length < 8; j--) {
      const block = blocks[j];
      if (skipCurrent) {
        skipCurrent = !!current.toolCallId && block.toolCallId !== current.toolCallId;
        continue;
      }
      if (block.type === 'text' && block.text) {
        prior.unshift({ type: 'text', text: block.text.length > 600 ? `${block.text.slice(0, 600)}…` : block.text });
      } else if (block.type === 'tool_call') {
        const args = block.args;
        const preview =
          args && typeof args === 'object' && 'path' in args && typeof args.path === 'string'
            ? { path: args.path.slice(0, 300) }
            : args && typeof args === 'object' && 'command' in args && typeof args.command === 'string'
              ? { command: args.command.slice(0, 300) }
              : undefined;
        prior.unshift({ type: 'tool_call', toolName: block.toolName, toolCallId: block.toolCallId, args: preview });
      }
    }
  }
  return prior;
}

/** A passive tile follows only the current runtime. No child view, transcript replay or queue ownership. */
export function followStep(lease: SubagentLease, signal: AbortSignal, publish: (step: Step) => void): void {
  const session = lease.session;
  let output: { id: string; text: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  let lastMessage: BorrowedAgentSession['messages'][number] | undefined;
  let costs: ReturnType<typeof recentTurnCost>;
  function refresh() {
    timer = undefined;
    try {
      const step = snapshot(session, output);
      if (step) {
        const messages = session.messages;
        if (messages.at(-1) !== lastMessage) {
          lastMessage = messages.at(-1);
          costs = recentTurnCost(messages, mapAgentMessage);
        }
        if (costs) {
          step.recentCost = costs;
        }
        const preceding = precedingBlocks(session, step.block);
        if (preceding.length) {
          step.preceding = preceding;
        }
      }
      const next = JSON.stringify(step);
      if (next !== previous) {
        previous = next;
        publish(step);
      }
    } catch (error) {
      stop();
      console.error('[SubagentStep] Failed to deliver the current step:', error);
    }
  }
  let release: (() => void) | undefined;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'tool_execution_update') {
      const prefix = typeof event.partialResult === 'string' && output?.id === event.toolCallId ? output.text : '';
      output = { id: event.toolCallId, text: (prefix + toolOutputText(event.partialResult)).slice(-maxText) };
    } else if (event.type === 'tool_execution_start' || event.type === 'agent_start') {
      output = undefined;
    }
    timer ??= setTimeout(refresh, 150);
  });
  function stop() {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
    unsubscribe();
    release?.();
    lease.release();
  }
  try {
    release = lease.subscribe(() => {
      stop();
      publish(null);
    });
    signal.addEventListener('abort', stop, { once: true });
  } catch (error) {
    stop();
    throw error;
  }
  refresh();
}
