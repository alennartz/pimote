import type { BorrowedAgentSession, SubagentLease } from '@pimote/sdk/subagents';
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

/** A passive tile follows only the current runtime. No child view, transcript replay or queue ownership. */
export function followStep(lease: SubagentLease, signal: AbortSignal, publish: (step: Step) => void): void {
  const session = lease.session;
  let output: { id: string; text: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  function refresh() {
    timer = undefined;
    try {
      const step = snapshot(session, output);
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
