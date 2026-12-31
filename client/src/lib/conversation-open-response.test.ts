import { describe, expect, it } from 'vitest';
import { isConversationOpenCancelledResponse } from './conversation-open-response.js';

describe('isConversationOpenCancelledResponse', () => {
  it('matches only the failed client cancellation response', () => {
    expect(isConversationOpenCancelledResponse({ success: false, error: 'conversation_open_cancelled' })).toBe(true);
    expect(isConversationOpenCancelledResponse({ success: false, error: 'conversation_open_failed' })).toBe(false);
    expect(isConversationOpenCancelledResponse({ success: false })).toBe(false);
    expect(isConversationOpenCancelledResponse({ success: true, error: 'conversation_open_cancelled' })).toBe(false);
  });
});
