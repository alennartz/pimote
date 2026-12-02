import { describe, expect, it } from 'vitest';
import type { PimoteAgentMessage } from '@pimote/shared';
import { findInConversation } from './conversation-find.js';

function message(role: string, content: PimoteAgentMessage['content'], entryId?: string): PimoteAgentMessage {
  const result: PimoteAgentMessage = { role, content };
  if (entryId) {
    result.entryId = entryId;
  }
  return result;
}

describe('conversation search', () => {
  it('finds case-insensitive matches in user and assistant text blocks in transcript order', () => {
    const messages: Array<PimoteAgentMessage> = [
      message('user', [{ type: 'text', text: 'Fix the retry test.' }], 'u1'),
      message(
        'assistant',
        [
          { type: 'thinking', text: 'The retry path is not the root cause.' },
          { type: 'text', text: 'I will inspect the retry path.' },
          { type: 'tool_call', text: 'retry' },
          { type: 'text', text: 'The RETRY fixture needs an injected clock.' },
        ],
        'a1',
      ),
    ];

    expect(findInConversation(messages, 'retry')).toEqual([
      { messageKey: 'u1', blockIndex: 0, offset: 8, length: 5 },
      { messageKey: 'a1', blockIndex: 1, offset: 19, length: 5 },
      { messageKey: 'a1', blockIndex: 3, offset: 4, length: 5 },
    ]);
  });

  it('does not search thinking, tool, system, custom, or non-text content', () => {
    const messages: Array<PimoteAgentMessage> = [
      message('assistant', [
        { type: 'thinking', text: 'retry' },
        { type: 'tool_result', text: 'retry' },
      ]),
      message('system', [{ type: 'text', text: 'retry' }]),
      message('custom', [{ type: 'text', text: 'retry' }]),
      message('user', [{ type: 'tool_call', text: 'retry' }]),
    ];

    expect(findInConversation(messages, 'retry')).toEqual([]);
  });

  it('reports ranges in the original text when lowercasing expands a character', () => {
    const messages = [message('user', [{ type: 'text', text: 'İ🙂i\u0307' }], 'u')];
    expect(findInConversation(messages, 'İ')).toEqual([
      { messageKey: 'u', blockIndex: 0, offset: 0, length: 1 },
      { messageKey: 'u', blockIndex: 0, offset: 3, length: 2 },
    ]);
  });

  it('skips hidden rows and missing content slots without renumbering matches', () => {
    const content: PimoteAgentMessage['content'] = [];
    content[2] = { type: 'text', text: 'hit' };
    const hidden = { ...message('user', [{ type: 'text', text: 'hit' }]), display: false };
    expect(findInConversation([hidden, message('assistant', content)], 'hit')).toEqual([{ messageKey: 'message-1', blockIndex: 2, offset: 0, length: 3 }]);
  });

  it('returns no matches for an empty query', () => {
    const messages: Array<PimoteAgentMessage> = [message('user', [{ type: 'text', text: 'Any message' }])];

    expect(findInConversation(messages, '')).toEqual([]);
  });
});
