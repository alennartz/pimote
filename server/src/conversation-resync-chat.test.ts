import { describe, expect, it } from 'vitest';
import type { FullResyncEvent, PimoteSurfaceEvent, ConversationChatEvent } from '../../shared/dist/index.js';
import { sendFullResync, ConversationEventGate } from './conversation-resync.js';

describe('chat state on full resync', () => {
  it('transfers a large queue losslessly without putting it in an oversized frame', () => {
    const conversationId = 'shared-chat';
    const chat = {
      participants: ['alice', 'bob'],
      pending: [{ submissionId: 'first', username: 'alice', message: 'A quote ", a line break\n, and an emoji 👋'.repeat(8000), delivery: 'steer' as const }],
    };
    const snapshot: FullResyncEvent = {
      type: 'full_resync',
      conversationId,
      chat,
      messages: [],
      state: {
        conversationId,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: true,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
    };
    const sent: Array<PimoteSurfaceEvent> = [];
    expect(sendFullResync(snapshot, (frame) => sent.push(frame) > 0)).toBe(true);
    expect(sent.find((frame) => frame.type === 'full_resync_start')).toMatchObject({ hasChat: true, conversationId });
    expect(sent.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024)).toBe(true);
    const fragments = sent.flatMap((frame) => (frame.type === 'full_resync_data_chunk' && frame.field === 'chat' ? [frame.data] : []));
    expect(JSON.parse(fragments.join(''))).toEqual(chat);
  });

  it('does not send an older pending chat snapshot after a reconnect replay', () => {
    const conversationId = 'shared-chat';
    const timestamp = '2026-12-03T12:00:00.000Z';
    const state: FullResyncEvent['state'] = {
      conversationId,
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 0,
    };
    const frame = (cursor: number, participants: Array<string>): ConversationChatEvent => ({
      type: 'conversation_chat',
      conversationId,
      timestamp,
      cursor,
      chat: { participants, pending: [] },
    });
    const sent: Array<PimoteSurfaceEvent> = [];
    const gate = new ConversationEventGate((event) => sent.push(event) > 0);
    gate.send(frame(1, ['alice']));
    gate.synchronize(
      {
        conversationId,
        sync: () => ({ events: [frame(2, ['alice', 'bob'])], cursor: 2, replayId: 'replay', state }),
        restoreQueuedDrafts: () => {},
      },
      'joined-client',
      0,
    );
    const participants = sent
      .flatMap((event) => (event.type === 'buffered_events' ? event.events : [event]))
      .flatMap((event) => (event.type === 'conversation_chat' ? [event.chat.participants] : []));
    expect(participants).toEqual([['alice', 'bob']]);
  });

  it('uses native full_resync_chunk frames when all individual messages fit within MAX_FRAME_BYTES', () => {
    const conversationId = 'chunked-messages';
    const messages = Array.from({ length: 12 }, (_, index) => ({
      role: 'user' as const,
      content: [{ type: 'text' as const, text: `msg-${index}-` + 'a'.repeat(30_000) }],
    }));
    const snapshot: FullResyncEvent = {
      type: 'full_resync',
      conversationId,
      messages,
      state: {
        conversationId,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: messages.length,
      },
    };
    const sent: Array<PimoteSurfaceEvent> = [];
    expect(sendFullResync(snapshot, (frame) => sent.push(frame) > 0)).toBe(true);
    expect(sent.find((frame) => frame.type === 'full_resync_start')).toMatchObject({ conversationId, totalMessages: messages.length });
    const chunks = sent.filter((frame) => frame.type === 'full_resync_chunk');
    expect(chunks.length).toBeGreaterThan(1);
    expect(sent.filter((frame) => frame.type === 'full_resync_json_chunk')).toHaveLength(0);
    expect(sent.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024)).toBe(true);
    expect(chunks.flatMap((chunk) => chunk.messages)).toEqual(messages);
  });
});
