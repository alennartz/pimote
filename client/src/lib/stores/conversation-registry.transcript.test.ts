import { describe, expect, it } from 'vitest';
import type { PimoteAgentMessage, PimoteMessageContent, PimoteConversationEvent, PimoteSubagentPresentation, PresentationUpdateEvent } from '@pimote/shared';
import { ConversationRegistry } from './conversation-registry.svelte.js';

const conversationId = 'transcript';
const childConversationId = 'child-transcript';
const path = ['worker'];
const prompt = 'Ask the worker.';

function event(type: string, extra: Record<string, unknown> = {}): PimoteConversationEvent {
  return { type, conversationId, cursor: 0, ...extra } as PimoteConversationEvent;
}

function update(toolCallId: string, fields: Pick<PresentationUpdateEvent, 'presentation' | 'ops'>): PresentationUpdateEvent {
  return { type: 'presentation_update', conversationId, toolCallId, ...fields };
}

function sendCard(response?: string): PimoteSubagentPresentation {
  return {
    kind: 'send',
    state: 'active',
    path: [],
    data: {
      operation: 'send',
      parameters: { to: 'worker', message: 'Check the result.', expectResponse: true },
      result: response === undefined ? { phase: 'waiting' } : { phase: 'responding', response },
    },
  };
}

function transcript(kind: 'root' | 'child') {
  const registry = new ConversationRegistry();
  registry.addConversation(conversationId, '/workspace', 'workspace');
  let viewCursor = 0;
  if (kind === 'child') {
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      conversationId,
      childConversationId,
      path,
      incarnation: 'child-incarnation',
      viewCursor,
      state: {
        conversationId: childConversationId,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
    });
  }
  return {
    get surface() {
      return kind === 'root' ? registry.conversations[conversationId] : registry.getSubagentAttachment(conversationId, path)!;
    },
    dispatch(input: PimoteConversationEvent): void {
      if (kind === 'root') {
        registry.handleEvent(input);
        return;
      }
      const ephemeral = !('cursor' in input);
      registry.handleEvent({
        type: 'subagent_view_event',
        conversationId,
        childConversationId,
        path,
        incarnation: 'child-incarnation',
        viewCursor: ephemeral ? viewCursor : ++viewCursor,
        event: input,
      });
    },
    addPrompt(): void {
      registry.addOptimisticUserMessage(kind === 'root' ? conversationId : childConversationId, prompt, 'prompt-1');
    },
  };
}

type Transcript = ReturnType<typeof transcript>;

function commit(view: Transcript, message: PimoteAgentMessage, extra: Record<string, unknown> = {}): void {
  view.dispatch(event('message_start', { role: message.role, ...extra }));
  view.dispatch(event('message_end', { message, ...extra }));
}

function sendCall(presentation?: PimoteSubagentPresentation): PimoteMessageContent {
  return presentation ? { type: 'tool_call', toolCallId: 'send-call', toolName: 'send', presentation } : { type: 'tool_call', toolCallId: 'send-call', toolName: 'send' };
}

function cardOf(view: Transcript): PimoteSubagentPresentation | undefined {
  const blocks = [...view.surface.messages.flatMap((message) => message.content), ...(view.surface.streamingMessage?.content ?? [])];
  const block = blocks.find((candidate) => candidate.type === 'tool_call' && candidate.toolCallId === 'send-call');
  return block?.type === 'tool_call' ? block.presentation : undefined;
}

describe.each(['root', 'child'] as const)('%s presentation updates', (kind) => {
  it('builds the card of a streaming tool call from a full value and later patches', () => {
    const view = transcript(kind);
    view.dispatch(event('message_start', { role: 'assistant' }));
    view.dispatch(event('message_update', { subtype: 'start', contentIndex: 0, content: { type: 'tool_call', text: '' }, toolCallId: 'send-call', toolName: 'send' }));

    view.dispatch(update('send-call', { presentation: sendCard('') }));
    view.dispatch(update('send-call', { ops: [{ op: 'append', path: ['data', 'result', 'response'], text: 'Done' }] }));

    expect(cardOf(view)?.data).toMatchObject({ result: { response: 'Done' } });
  });

  it('patches the card of a committed row while its tool runs', () => {
    const view = transcript(kind);
    commit(view, { role: 'assistant', content: [{ type: 'text', text: 'Asking.' }, sendCall(sendCard(''))] });

    view.dispatch(update('send-call', { ops: [{ op: 'append', path: ['data', 'result', 'response'], text: 'Partial' }] }));
    view.dispatch(update('send-call', { ops: [{ op: 'append', path: ['data', 'result', 'response'], text: ' answer' }] }));

    expect(cardOf(view)?.data).toMatchObject({ result: { response: 'Partial answer' } });
    expect(view.surface.messages[0].content[0]).toMatchObject({ type: 'text', text: 'Asking.' });
  });

  it('drops an update for a tool call the transcript does not hold', () => {
    const view = transcript(kind);
    commit(view, { role: 'assistant', content: [sendCall(sendCard(''))] });
    const before = JSON.stringify(view.surface.messages);

    view.dispatch(update('other-call', { presentation: sendCard('ignored') }));

    expect(JSON.stringify(view.surface.messages)).toBe(before);
  });

  it('renders the call natively after an update that clears its card', () => {
    const view = transcript(kind);
    commit(view, { role: 'assistant', content: [sendCall(sendCard(''))] });

    view.dispatch(update('send-call', {}));

    expect(cardOf(view)).toBeUndefined();
    expect(view.surface.messages[0].content).toHaveLength(1);
  });

  it('keeps a pending user message after its place when a committed card changes', () => {
    const view = transcript(kind);
    commit(view, { role: 'assistant', content: [sendCall(sendCard(''))] });
    view.addPrompt();

    view.dispatch(update('send-call', { ops: [{ op: 'set', path: ['state'], value: 'complete' }] }));

    expect(view.surface.messages.map((message) => message.role)).toEqual(['assistant', 'user']);
    expect(view.surface.messageKeys).toHaveLength(2);
    expect(cardOf(view)?.state).toBe('complete');
  });

  it('assigns saved entry ids row by row after a live turn with a presented tool call', () => {
    const view = transcript(kind);
    view.addPrompt();
    commit(view, { role: 'user', content: [{ type: 'text', text: prompt }] }, { clientMessageId: 'prompt-1' });
    commit(view, { role: 'assistant', content: [{ type: 'text', text: 'Asking.' }, sendCall(sendCard())] });
    view.dispatch(event('tool_execution_start', { toolCallId: 'send-call', toolName: 'send', args: {} }));
    view.dispatch(update('send-call', { ops: [{ op: 'set', path: ['data', 'result', 'response'], value: 'Done' }] }));
    commit(view, { role: 'toolResult', content: [{ type: 'tool_result', toolCallId: 'send-call', toolName: 'send', text: 'Done' }] });
    commit(view, { role: 'assistant', content: [{ type: 'text', text: 'The worker is done.' }] });

    view.dispatch(event('agent_end', { messageEntryIds: ['user-entry', 'call-entry', 'result-entry', 'answer-entry'] }));

    expect(view.surface.messages.map((message) => [message.role, message.entryId])).toEqual([
      ['user', 'user-entry'],
      ['assistant', 'call-entry'],
      ['toolResult', 'result-entry'],
      ['assistant', 'answer-entry'],
    ]);
    expect(cardOf(view)?.data).toMatchObject({ result: { response: 'Done' } });
  });
});
