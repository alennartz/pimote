import { describe, expect, it } from 'vitest';
import { isPimoteCommandEnvelope, isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import type { AbortCommand, MessageStartEvent, PromptCommand } from '../../../shared/dist/index.js';

describe('manager protocol cutover', () => {
  it('rejects the retired manager prompt while accepting a conversation prompt', () => {
    const prompt = { type: 'prompt', id: 'request-1', conversationId: 'conversation-1', message: 'Hello' } satisfies PromptCommand;
    expect(isPimoteCommandEnvelope({ type: 'manager_prompt', id: 'request-1', text: 'Hello' })).toBe(false);
    expect(isPimoteCommandEnvelope(prompt)).toBe(true);
  });

  it('rejects the retired manager abort while accepting a conversation abort', () => {
    const abort = { type: 'abort', id: 'request-1', conversationId: 'conversation-1' } satisfies AbortCommand;
    expect(isPimoteCommandEnvelope({ type: 'manager_abort', id: 'request-1' })).toBe(false);
    expect(isPimoteCommandEnvelope(abort)).toBe(true);
  });

  it('rejects the retired manager event while accepting a conversation event', () => {
    const event = { type: 'message_start', conversationId: 'conversation-1', cursor: 1, role: 'assistant' } satisfies MessageStartEvent;
    expect(isPimoteServerMessageEnvelope({ type: 'manager_event', event })).toBe(false);
    expect(isPimoteServerMessageEnvelope(event)).toBe(true);
  });
});
