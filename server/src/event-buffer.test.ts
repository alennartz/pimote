import { describe, it, expect, vi } from 'vitest';
import { EventBuffer } from './event-buffer.js';
import type { IncomingSdkEvent } from './event-buffer.js';
import { IMAGE_TOO_LARGE_PLACEHOLDER, MAX_IMAGE_BASE64_LENGTH } from '../../shared/dist/index.js';
import type { PimoteConversationEvent } from '../../shared/dist/index.js';

interface SdkEventFixture {
  type: string;
  [key: string]: any;
}

describe('EventBuffer', () => {
  const CONVERSATION_ID = 'test-session-1';

  function makeSdkEvent(type: string, extra: Record<string, any> = {}): SdkEventFixture {
    return { type, ...extra };
  }

  describe('chat replay', () => {
    it('replays the latest chat snapshot in cursor order without replaying obsolete presence', () => {
      const buffer = new EventBuffer(4);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const send = (event: PimoteConversationEvent) => liveEvents.push(event);
      const first = { participants: ['alice'], pending: [] };
      const latest = { participants: ['alice', 'bob'], pending: [] };
      buffer.publishConversationChat(CONVERSATION_ID, first, send);
      buffer.publishChatMessage(CONVERSATION_ID, { role: 'user', content: [{ type: 'text', text: 'Hello.' }], submissionId: 'hello' }, undefined, send);
      buffer.publishConversationChat(CONVERSATION_ID, latest, send);
      buffer.onEvent({ type: 'agent_start' }, CONVERSATION_ID, send);

      expect(liveEvents.flatMap((event) => (event.type === 'conversation_chat' ? [event.chat] : []))).toEqual([first, latest]);
      expect(buffer.replayFor(0, buffer.replayId)).toEqual(liveEvents.slice(1));
      expect(buffer.replayFor(2, buffer.replayId)).toEqual(liveEvents.slice(2));
      expect(buffer.replayFor(3, buffer.replayId)).toEqual(liveEvents.slice(3));
      buffer.invalidateReplay();
      expect(buffer.replayFor(3, buffer.replayId)).toBeNull();
    });

    it('requires a snapshot when the authored replay exceeds the frame budget', () => {
      const buffer = new EventBuffer(100);
      const message = { role: 'user' as const, content: [{ type: 'text' as const, text: 'é'.repeat(15_000) }] };
      for (let index = 0; index < 10; index++) {
        buffer.publishChatMessage(CONVERSATION_ID, { ...message, submissionId: `post-${index}` }, undefined, () => {});
      }
      expect(buffer.replayFor(0, buffer.replayId)).toBeNull();
      expect(buffer.replayFor(9, buffer.replayId)).toHaveLength(1);
    });
  });

  describe('full event sequence', () => {
    it('forwards all events live and coalesces buffer correctly', () => {
      const buffer = new EventBuffer(100);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = vi.fn((event: PimoteConversationEvent) => {
        liveEvents.push(event);
      });

      // Feed a full sequence
      const events = [
        makeSdkEvent('agent_start'),
        makeSdkEvent('turn_start'),
        makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }),
        makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'Hello ', contentIndex: 0 } }),
        makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'world', contentIndex: 0 } }),
        makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: '!', contentIndex: 0 } }),
        makeSdkEvent('message_end', {
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hello world!' }] },
        }),
        makeSdkEvent('tool_execution_start', {
          toolName: 'read',
          toolCallId: 'tc-1',
          args: { path: '/foo' },
        }),
        makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'line 1\n' }),
        makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'line 2\n' }),
        makeSdkEvent('tool_execution_end', { toolCallId: 'tc-1', result: 'done' }),
        makeSdkEvent('turn_end'),
        makeSdkEvent('agent_end'),
      ];

      for (const evt of events) {
        buffer.onEvent(evt, CONVERSATION_ID, sendLive);
      }

      // All 13 events forwarded live
      expect(sendLive).toHaveBeenCalledTimes(13);
      expect(liveEvents).toHaveLength(13);

      // Verify live events have correct types and incrementing cursors
      expect(liveEvents[0].type).toBe('agent_start');
      expect(liveEvents[0].cursor).toBe(1);
      expect(liveEvents[12].type).toBe('agent_end');
      expect(liveEvents[12].cursor).toBe(13);

      // All events have the correct conversationId
      for (const evt of liveEvents) {
        expect(evt.conversationId).toBe(CONVERSATION_ID);
      }

      // Replay from 0 — get all buffered events
      const replayed = buffer.replay(0);
      expect(replayed).not.toBeNull();
      expect(replayed).toBeDefined();

      // Buffer should NOT contain message_update or tool_execution_update
      const bufferedTypes = replayed!.map((e) => e.type);
      expect(bufferedTypes).not.toContain('message_update');
      expect(bufferedTypes).not.toContain('tool_execution_update');

      // Should contain: agent_start, turn_start, message_start, message_end,
      //                 tool_execution_start, tool_execution_end, turn_end, agent_end
      expect(bufferedTypes).toEqual(['agent_start', 'turn_start', 'message_start', 'message_end', 'tool_execution_start', 'tool_execution_end', 'turn_end', 'agent_end']);
    });
  });

  describe('prompt echo stamp', () => {
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });

    it('stamps only the next user message, live and in replay', () => {
      const buffer = new EventBuffer(20);
      const live: Array<PimoteConversationEvent> = [];
      buffer.expectPromptEcho('c1');
      for (const event of [
        makeSdkEvent('message_start', { message: { role: 'system', content: '' } }),
        makeSdkEvent('message_end', { message: { role: 'system', content: '' } }),
        makeSdkEvent('message_start', { message: user('mine') }),
        makeSdkEvent('message_end', { message: user('mine') }),
        makeSdkEvent('message_start', { message: user('steered later') }),
        makeSdkEvent('message_end', { message: user('steered later') }),
      ]) {
        buffer.onEvent(event as IncomingSdkEvent, CONVERSATION_ID, (e) => live.push(e));
      }
      const stamps = live.map((e) => (e as { clientMessageId?: string }).clientMessageId);
      expect(stamps).toEqual([undefined, undefined, 'c1', 'c1', undefined, undefined]);
      expect(buffer.replay(0)!.map((e) => (e as { clientMessageId?: string }).clientMessageId)).toEqual(stamps);
    });

    it('agent_settled drops an unused stamp', () => {
      const buffer = new EventBuffer(20);
      const live: Array<PimoteConversationEvent> = [];
      buffer.expectPromptEcho('c1');
      buffer.onEvent(makeSdkEvent('agent_settled') as IncomingSdkEvent, CONVERSATION_ID, (e) => live.push(e));
      buffer.onEvent(makeSdkEvent('message_end', { message: user('later prompt') }) as IncomingSdkEvent, CONVERSATION_ID, (e) => live.push(e));
      expect((live[1] as { clientMessageId?: string }).clientMessageId).toBeUndefined();
    });
  });

  describe('agent_end entry ids', () => {
    it('attaches the context entry ids to a final agent_end, live and in replay', () => {
      const buffer = new EventBuffer(10, undefined, 0, () => ['e1', 'e2']);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('agent_end') as IncomingSdkEvent, CONVERSATION_ID, (e) => live.push(e));
      expect(live[0]).toMatchObject({ type: 'agent_end', messageEntryIds: ['e1', 'e2'] });
      expect(buffer.replay(0)).toEqual(live);
    });

    it('skips the ids on a retrying agent_end', () => {
      const getIds = vi.fn(() => ['e1']);
      const buffer = new EventBuffer(10, undefined, 0, getIds);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('agent_end', { willRetry: true }) as IncomingSdkEvent, CONVERSATION_ID, (e) => live.push(e));
      expect(live[0]).toEqual(expect.not.objectContaining({ messageEntryIds: expect.anything() }));
      expect(getIds).not.toHaveBeenCalled();
    });
  });

  describe('tree navigation events', () => {
    it('maps tree_navigation_start to the wire event (not agent_start)', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('tree_navigation_start', { targetId: 'entry-7', summarizing: true }), CONVERSATION_ID, (e) => live.push(e));
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        type: 'tree_navigation_start',
        conversationId: CONVERSATION_ID,
        targetId: 'entry-7',
        summarizing: true,
      });
    });

    it('maps tree_navigation_end to the wire event (not agent_start)', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('tree_navigation_end'), CONVERSATION_ID, (e) => live.push(e));
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ type: 'tree_navigation_end', conversationId: CONVERSATION_ID });
    });
  });

  describe('idle boundary events', () => {
    it('forwards and replays authoritative queue snapshots in order', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('queue_update', { steering: [], followUp: [] }), CONVERSATION_ID, (event) => live.push(event));
      buffer.onEvent(makeSdkEvent('queue_update', { steering: ['new'], followUp: ['later'] }), CONVERSATION_ID, (event) => live.push(event));
      expect(live).toMatchObject([
        { type: 'queue_update', steering: [], followUp: [], cursor: 1 },
        { type: 'queue_update', steering: ['new'], followUp: ['later'], cursor: 2 },
      ]);
      expect(buffer.replay(0)).toEqual(live);
    });

    it('maps agent_settled to the wire event (the authoritative idle boundary)', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('agent_settled'), CONVERSATION_ID, (e) => live.push(e));
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ type: 'agent_settled', conversationId: CONVERSATION_ID });
    });

    it('maps entry_appended for visible custom entries to a custom_entry wire event', () => {
      const buffer = new EventBuffer(10, (ct) => ct === 'print-prompt');
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('entry_appended', { entry: { id: 'ce-1', type: 'custom', customType: 'print-prompt', data: { text: 'the prompt' } } }), CONVERSATION_ID, (e) =>
        live.push(e),
      );
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        type: 'custom_entry',
        conversationId: CONVERSATION_ID,
        message: {
          role: 'custom',
          customType: 'print-prompt',
          fromEntry: true,
          entryId: 'ce-1',
          content: [{ type: 'text', text: 'the prompt' }],
        },
      });
    });

    it('drops entry_appended for custom entries failing the visibility predicate (TUI parity)', () => {
      const buffer = new EventBuffer(10, () => false);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(makeSdkEvent('entry_appended', { entry: { id: 'ce-1', type: 'custom', customType: 'idle-marker', data: {} } }), CONVERSATION_ID, (e) => live.push(e));
      expect(live).toHaveLength(0);
    });

    it('drops entry_appended for non-custom entries and when no predicate is configured', () => {
      const noPredicate = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      noPredicate.onEvent(makeSdkEvent('entry_appended', { entry: { id: 'ce-1', type: 'custom', customType: 'print-prompt', data: {} } }), CONVERSATION_ID, (e) => live.push(e));
      noPredicate.onEvent(makeSdkEvent('entry_appended', { entry: { id: 'e1', type: 'message' } }), CONVERSATION_ID, (e) => live.push(e));
      expect(live).toHaveLength(0);
    });

    it('replays buffered custom_entry events on reconnect', () => {
      const buffer = new EventBuffer(10, () => true);
      buffer.onEvent(makeSdkEvent('entry_appended', { entry: { id: 'ce-1', type: 'custom', customType: 'print-prompt', data: 'body' } }), CONVERSATION_ID, () => {});
      const replayed = buffer.replay(0);
      expect(replayed).not.toBeNull();
      expect(replayed!.map((e) => e.type)).toEqual(['custom_entry']);
    });

    it('maps native bash execution updates to a live wire event without buffering the delta', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent({ type: 'bash_execution_update', id: 'bash-1', delta: 'output\n' }, CONVERSATION_ID, (e) => live.push(e));

      expect(live).toEqual([
        expect.objectContaining({
          type: 'bash_execution_update',
          conversationId: CONVERSATION_ID,
          id: 'bash-1',
          delta: 'output\n',
        }),
      ]);
      expect(buffer.replay(0)).toEqual([]);
    });

    it('forwards an SDK bash update without an id for the client fallback', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent({ type: 'bash_execution_update', delta: 'unidentified\n' }, CONVERSATION_ID, (e) => live.push(e));

      expect(live[0]).toEqual(
        expect.objectContaining({
          type: 'bash_execution_update',
          conversationId: CONVERSATION_ID,
          delta: 'unidentified\n',
        }),
      );
      expect((live[0] as any).id).toBeUndefined();
      expect(buffer.replay(0)).toEqual([]);
    });

    it('drops every Pi 0.81 summarization retry variant', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      const retryEvents: Array<IncomingSdkEvent> = [
        { type: 'summarization_retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: 'temporary failure' },
        { type: 'summarization_retry_attempt_start', source: 'branchSummary' },
        { type: 'summarization_retry_attempt_start', source: 'compaction', reason: 'threshold' },
        { type: 'summarization_retry_finished' },
      ];

      for (const event of retryEvents) {
        buffer.onEvent(event, CONVERSATION_ID, (mapped) => live.push(mapped));
      }

      expect(live).toEqual([]);
    });
  });

  describe('currentCursor', () => {
    it('starts at 0', () => {
      const buffer = new EventBuffer(10);
      expect(buffer.currentCursor).toBe(0);
    });

    it('increments with each event', () => {
      const buffer = new EventBuffer(10);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive);
      expect(buffer.currentCursor).toBe(1);

      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive);
      expect(buffer.currentCursor).toBe(2);

      // message_update also increments cursor (it's forwarded live, just not buffered)
      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'hi', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      expect(buffer.currentCursor).toBe(4);
    });
  });

  describe('replay', () => {
    it('advances the replay floor for an older client and retains later events', () => {
      const buffer = new EventBuffer(10);
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, () => {});
      const previousCursor = buffer.currentCursor;

      expect(buffer.ensureReplayCursorAtLeast(5000)).toBe(true);
      const snapshotCursor = buffer.currentCursor;
      expect(snapshotCursor).toBeGreaterThanOrEqual(5000);
      expect(buffer.replayFor(previousCursor, buffer.replayId)).toBeNull();

      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, () => {});
      expect(buffer.replayFor(snapshotCursor, buffer.replayId)?.map((event) => event.type)).toEqual(['turn_start']);
    });

    it('preserves other observers when the cursor already meets the requested floor', () => {
      const buffer = new EventBuffer(10);
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, () => {});

      expect(buffer.ensureReplayCursorAtLeast(0)).toBe(true);
      expect(buffer.replayFor(0, buffer.replayId)?.map((event) => event.type)).toEqual(['agent_start']);
    });

    it('rejects invalid or exhausting cursor advances without changing replay', () => {
      const buffer = new EventBuffer(10);
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, () => {});
      const currentCursor = buffer.currentCursor;
      const events = buffer.replayFor(0, buffer.replayId);

      for (const cursor of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 50, Number.MAX_SAFE_INTEGER]) {
        expect(buffer.ensureReplayCursorAtLeast(cursor)).toBe(false);
      }
      expect(buffer.currentCursor).toBe(currentCursor);
      expect(buffer.replayFor(0, buffer.replayId)).toEqual(events);

      const nearLimit = new EventBuffer(10, undefined, Number.MAX_SAFE_INTEGER - 100);
      const nearLimitCursor = nearLimit.currentCursor;
      expect(nearLimit.ensureReplayCursorAtLeast(nearLimitCursor + 1)).toBe(false);
      expect(nearLimit.currentCursor).toBe(nearLimitCursor);
    });

    it('invalidates the previous end cursor at a replay barrier and replays later events incrementally', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];

      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, (event) => live.push(event));
      const previousEnd = buffer.currentCursor;

      buffer.invalidateReplay();
      const barrierCursor = buffer.currentCursor;

      expect(barrierCursor).toBe(previousEnd + 1);
      expect(live).toHaveLength(1);
      expect(buffer.replay(previousEnd)).toBeNull();
      expect(buffer.replay(barrierCursor)).toEqual([]);

      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, (event) => live.push(event));

      expect(buffer.currentCursor).toBe(barrierCursor + 1);
      expect(live.map((event) => event.cursor)).toEqual([previousEnd, barrierCursor + 1]);
      expect(buffer.replay(previousEnd)).toBeNull();
      expect(buffer.replay(barrierCursor)).toEqual([live[1]]);
    });

    it('keeps base cursor semantics when invalidating an empty buffer', () => {
      const baseCursor = 5000;
      const buffer = new EventBuffer(10, undefined, baseCursor);
      const sendLive = vi.fn();

      buffer.invalidateReplay();

      expect(buffer.currentCursor).toBe(baseCursor + 1);
      expect(sendLive).not.toHaveBeenCalled();
      expect(buffer.replay(baseCursor)).toBeNull();
      expect(buffer.replay(baseCursor + 1)).toEqual([]);

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive);
      expect(buffer.replay(baseCursor)).toBeNull();
      expect(buffer.replay(baseCursor + 1)).toHaveLength(1);
      expect(buffer.currentCursor).toBe(baseCursor + 2);
    });

    it('returns correct subset when replaying from a mid-point cursor', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      // Push 5 directly-buffered events
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive); // cursor 1
      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive); // cursor 2
      buffer.onEvent(makeSdkEvent('turn_end'), CONVERSATION_ID, sendLive); // cursor 3
      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive); // cursor 4
      buffer.onEvent(makeSdkEvent('turn_end'), CONVERSATION_ID, sendLive); // cursor 5

      // Replay from cursor 3 — should get events with cursor 4 and 5
      const replayed = buffer.replay(3);
      expect(replayed).toHaveLength(2);
      expect(replayed![0].cursor).toBe(4);
      expect(replayed![0].type).toBe('turn_start');
      expect(replayed![1].cursor).toBe(5);
      expect(replayed![1].type).toBe('turn_end');
    });

    it('returns empty array when client is caught up', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, sendLive);

      const replayed = buffer.replay(buffer.currentCursor);
      expect(replayed).toEqual([]);
    });

    it('returns null when fromCursor is ahead of currentCursor (a cursor this buffer never handed out)', () => {
      // A client that saw cursor 999 from an earlier buffer for the same
      // conversation id (idle reap, restart) must resync, not count as caught up.
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive);
      expect(buffer.replay(999)).toBeNull();
    });

    it('starts above baseCursor and treats a cursor below it as stale', () => {
      const buffer = new EventBuffer(100, undefined, 5000);
      const live: Array<PimoteConversationEvent> = [];

      // Empty buffer: only its own base counts as caught up.
      expect(buffer.replay(5000)).toEqual([]);
      expect(buffer.replay(120)).toBeNull();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, (e) => live.push(e));
      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, (e) => live.push(e));

      expect(live.map((e) => e.cursor)).toEqual([5001, 5002]);
      expect(buffer.replay(5000)).toEqual(live);
      expect(buffer.replay(5001)).toEqual([live[1]]);
      // A cursor from an earlier buffer's range is stale, never a partial replay.
      expect(buffer.replay(4999)).toBeNull();
      expect(buffer.replay(1)).toBeNull();
    });

    it('returns null when fromCursor is too old (before oldest buffered)', () => {
      const buffer = new EventBuffer(3); // Small capacity
      const sendLive = vi.fn();

      // Fill and overflow
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive); // cursor 1
      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive); // cursor 2
      buffer.onEvent(makeSdkEvent('turn_end'), CONVERSATION_ID, sendLive); // cursor 3
      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, sendLive); // cursor 4 — drops cursor 1

      // Replaying from cursor 0 — cursor 1 was dropped, can't guarantee completeness
      const replayed = buffer.replay(0);
      expect(replayed).toBeNull();
    });
  });

  describe('ring buffer overflow', () => {
    it('drops oldest events when capacity is exceeded', () => {
      const buffer = new EventBuffer(3);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive); // cursor 1
      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive); // cursor 2
      buffer.onEvent(makeSdkEvent('turn_end'), CONVERSATION_ID, sendLive); // cursor 3

      // Buffer is now full with cursors [1, 2, 3]
      let replayed = buffer.replay(0);
      expect(replayed).toHaveLength(3);

      // Add one more — cursor 1 drops
      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, sendLive); // cursor 4
      replayed = buffer.replay(1);
      expect(replayed).toHaveLength(3);
      expect(replayed![0].cursor).toBe(2);
      expect(replayed![1].cursor).toBe(3);
      expect(replayed![2].cursor).toBe(4);

      // Add two more — cursors 2 and 3 drop
      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive); // cursor 5
      buffer.onEvent(makeSdkEvent('turn_start'), CONVERSATION_ID, sendLive); // cursor 6

      replayed = buffer.replay(3);
      expect(replayed).toHaveLength(3);
      expect(replayed![0].cursor).toBe(4);
      expect(replayed![1].cursor).toBe(5);
      expect(replayed![2].cursor).toBe(6);
    });

    it('handles capacity of 1', () => {
      const buffer = new EventBuffer(1);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive); // cursor 1
      buffer.onEvent(makeSdkEvent('agent_end'), CONVERSATION_ID, sendLive); // cursor 2

      // Only cursor 2 should remain
      const replayed = buffer.replay(1);
      expect(replayed).toHaveLength(1);
      expect(replayed![0].cursor).toBe(2);

      // cursor 0 is too old
      expect(buffer.replay(0)).toBeNull();
    });
  });

  describe('coalescing with interleaved message and tool events', () => {
    it('handles thinking content accumulation', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'Let me think...', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'The answer is 42', contentIndex: 1 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(
        makeSdkEvent('message_end', {
          message: { role: 'assistant', content: [{ type: 'text', text: 'The answer is 42' }] },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      expect(sendLive).toHaveBeenCalledTimes(4);

      const replayed = buffer.replay(0);
      expect(replayed).toHaveLength(2); // message_start + message_end
      expect(replayed![0].type).toBe('message_start');
      expect(replayed![1].type).toBe('message_end');
    });

    it('coalesces multiple tool execution updates', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('tool_execution_start', { toolName: 'bash', toolCallId: 'tc-1', args: { cmd: 'ls' } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'file1\n' }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'file2\n' }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'file3\n' }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('tool_execution_end', { toolCallId: 'tc-1', result: 'file1\nfile2\nfile3\n' }), CONVERSATION_ID, sendLive);

      expect(sendLive).toHaveBeenCalledTimes(5);

      const replayed = buffer.replay(0);
      const types = replayed!.map((e) => e.type);
      expect(types).toEqual(['tool_execution_start', 'tool_execution_end']);
    });
  });

  describe('event mapping', () => {
    it('does not use a stale tail from another role for an empty message_end', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(
        makeSdkEvent('message_end', { message: { role: 'assistant', content: [] } }) as IncomingSdkEvent,
        CONVERSATION_ID,
        (event) => live.push(event),
        () => ({ role: 'toolResult', content: [{ type: 'text', text: 'hidden' }] }) as never,
      );

      expect(live[0]).toMatchObject({ type: 'message_end', message: { role: 'assistant', content: [] } });
      expect(JSON.stringify(live)).not.toContain('hidden');
    });

    it('carries the display flag of a custom message_start so clients can hide it', () => {
      const buffer = new EventBuffer(10);
      const live: Array<PimoteConversationEvent> = [];
      buffer.onEvent(
        makeSdkEvent('message_start', { message: { role: 'custom', customType: 'conversation-resumed', display: false, content: [] } }) as IncomingSdkEvent,
        CONVERSATION_ID,
        (event) => live.push(event),
      );

      expect(live[0]).toMatchObject({ type: 'message_start', role: 'custom', customType: 'conversation-resumed', display: false });
    });

    it('maps agent lifecycle events correctly', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('agent_start'), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('agent_end', { messages: [] }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0]).toEqual(
        expect.objectContaining({
          type: 'agent_start',
          conversationId: CONVERSATION_ID,
          cursor: 1,
        }),
      );
      expect(typeof (liveEvents[0] as any).timestamp).toBe('string');
      expect(liveEvents[1]).toEqual(
        expect.objectContaining({
          type: 'agent_end',
          conversationId: CONVERSATION_ID,
          cursor: 2,
        }),
      );
      // The real agent_end has no `error` field — it must not appear on the wire event.
      expect((liveEvents[1] as any).error).toBeUndefined();
      expect(typeof (liveEvents[1] as any).timestamp).toBe('string');
    });

    it('forwards willRetry on agent_end so the client can distinguish a retry from a real end', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('agent_end', { messages: [], willRetry: true }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('agent_end', { messages: [] }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0]).toEqual(expect.objectContaining({ type: 'agent_end', willRetry: true }));
      // A real end omits the flag (no spurious willRetry: false on the wire).
      expect((liveEvents[1] as any).willRetry).toBeUndefined();
    });

    it('forwards durationMs on tool_execution_end and omits it when the SDK did not record one', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('tool_execution_end', { toolCallId: 'tc-dur', result: 'done', durationMs: 250 }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('tool_execution_end', { toolCallId: 'tc-nodur', result: 'done' }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0]).toEqual(expect.objectContaining({ type: 'tool_execution_end', durationMs: 250 }));
      expect((liveEvents[1] as any).durationMs).toBeUndefined();
    });

    it('bounds oversized images in live and replayable tool results', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const data = 'A'.repeat(MAX_IMAGE_BASE64_LENGTH + 1);
      const result = {
        content: [
          { type: 'text', text: 'Read image file [image/png]' },
          { type: 'image', data, mimeType: 'image/png' },
        ],
        structuredContent: { type: 'image', data, mimeType: 'image/png', note: 'Read image file [image/png]' },
      };

      buffer.onEvent(makeSdkEvent('tool_execution_end', { toolCallId: 'read-image', result }), CONVERSATION_ID, (event) => liveEvents.push(event));

      expect(liveEvents[0]).toMatchObject({
        type: 'tool_execution_end',
        result: {
          content: [
            { type: 'text', text: 'Read image file [image/png]' },
            { type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER },
          ],
          structuredContent: undefined,
        },
      });
      expect(JSON.stringify(liveEvents[0])).not.toContain(data);
      expect(buffer.replay(0)).toEqual(liveEvents);
    });

    it('replaces inline tool-result image bytes with registered refs', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const result = {
        content: [{ type: 'image', data: 'AQIDBA==', mimeType: 'image/png' }],
        structuredContent: { type: 'image', data: 'AQIDBA==', mimeType: 'image/png' },
      };

      buffer.onEvent(makeSdkEvent('tool_execution_end', { toolCallId: 'read-image', result }), CONVERSATION_ID, (event) => liveEvents.push(event));

      expect(liveEvents[0]).toMatchObject({
        type: 'tool_execution_end',
        result: {
          content: [{ type: 'image', url: expect.stringMatching(/^\/i\/[a-f0-9]{64}$/), mimeType: 'image/png' }],
          structuredContent: { type: 'image', url: expect.stringMatching(/^\/i\/[a-f0-9]{64}$/), mimeType: 'image/png' },
        },
      });
      expect(JSON.stringify(liveEvents[0])).not.toContain('AQIDBA==');
      expect(buffer.replay(0)).toEqual(liveEvents);
    });

    it('piggybacks persisted metadata on turn_end and only sends a terminal fallback when needed', () => {
      const meta = { gitBranch: 'main', contextUsage: { percent: 12, contextWindow: 64_000 }, lifetimeCostUsd: 4.5 };
      const buffer = new EventBuffer(10, undefined, 0, undefined, () => meta);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (event: PimoteConversationEvent) => liveEvents.push(event);
      buffer.onEvent(makeSdkEvent('turn_end'), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('agent_settled', { aborted: false }), CONVERSATION_ID, sendLive);
      expect(liveEvents[0]).toMatchObject({ type: 'turn_end', meta });
      expect(liveEvents[1]?.type).toBe('agent_settled');
      expect(liveEvents[1]).not.toHaveProperty('meta');

      const aborted = new EventBuffer(10, undefined, 0, undefined, () => meta);
      const abortedEvents: Array<PimoteConversationEvent> = [];
      aborted.onEvent(makeSdkEvent('agent_settled', { aborted: true }), CONVERSATION_ID, (event) => abortedEvents.push(event));
      expect(abortedEvents[0]).toMatchObject({ type: 'agent_settled', aborted: true, meta });
    });

    it('forwards aborted on agent_settled and omits it for a finished run', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('agent_settled', { aborted: true }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('agent_settled', { aborted: false }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0]).toEqual(expect.objectContaining({ type: 'agent_settled', aborted: true }));
      // A finished run omits the flag (no spurious aborted: false on the wire).
      expect((liveEvents[1] as any).aborted).toBeUndefined();
    });

    it('maps SDK compaction_start/end onto the wire auto_compaction_* events', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      // The SDK emits `compaction_start` / `compaction_end`; pimote's wire
      // contract names these `auto_compaction_*`.
      buffer.onEvent(makeSdkEvent('compaction_start', { reason: 'overflow' }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('compaction_end', { reason: 'overflow', result: {}, aborted: false, willRetry: false }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0].type).toBe('auto_compaction_start');
      expect((liveEvents[0] as any).reason).toBe('overflow');
      expect(liveEvents[1].type).toBe('auto_compaction_end');
    });

    it('maps auto_retry events correctly', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: 'rate limit' }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('auto_retry_end', { success: true, attempt: 1 }), CONVERSATION_ID, sendLive);

      expect(liveEvents[0].type).toBe('auto_retry_start');
      expect((liveEvents[0] as any).attempt).toBe(1);
      expect(liveEvents[1].type).toBe('auto_retry_end');
      expect((liveEvents[1] as any).success).toBe(true);
    });

    it('maps text_delta with contentIndex and subtype', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      expect((liveEvents[0] as any).role).toBe('assistant');

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'hi', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      const update = liveEvents[1] as any;
      expect(update.content).toEqual({ type: 'text', text: 'hi' });
      expect(update.contentIndex).toBe(0);
      expect(update.subtype).toBe('delta');
    });

    it('maps thinking_delta with contentIndex and subtype', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'Let me reason...', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      const update = liveEvents[1] as any;
      expect(update.content).toEqual({ type: 'thinking', text: 'Let me reason...' });
      expect(update.contentIndex).toBe(0);
      expect(update.subtype).toBe('delta');
    });

    it('maps tool_execution_update with partialResult', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('tool_execution_update', { toolCallId: 'tc-1', partialResult: 'output line\n' }), CONVERSATION_ID, sendLive);
      expect(liveEvents[0]).toMatchObject({ content: 'output line\n' });
      buffer.onEvent(
        makeSdkEvent('tool_execution_update', {
          toolCallId: 'tc-1',
          toolName: 'bash',
          partialResult: {
            content: [
              { type: 'text', text: 'running tests' },
              { type: 'text', text: '3 passed' },
            ],
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );
      expect(liveEvents[1]).toMatchObject({ content: 'running tests\n3 passed', replace: true });
    });

    it('maps text_start with subtype start', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('start');
      expect(update.content).toEqual({ type: 'text', text: '' });
      expect(update.contentIndex).toBe(0);
    });

    it('maps text_end with subtype end', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_end', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('end');
      expect(update.content).toEqual({ type: 'text', text: '' });
    });

    it('maps thinking_start and thinking_end with correct subtypes', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      expect((liveEvents[0] as any).subtype).toBe('start');
      expect((liveEvents[0] as any).content).toEqual({ type: 'thinking', text: '' });

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      expect((liveEvents[1] as any).subtype).toBe('end');
      expect((liveEvents[1] as any).content).toEqual({ type: 'thinking', text: '' });
    });

    it('maps toolcall_start with tool metadata from partial message', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(
        makeSdkEvent('message_update', {
          assistantMessageEvent: {
            type: 'toolcall_start',
            contentIndex: 1,
            partial: {
              content: [{ type: 'text' }, { type: 'toolCall', id: 'tc-42', name: 'bash' }],
            },
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('start');
      expect(update.contentIndex).toBe(1);
      expect(update.content).toEqual({ type: 'tool_call', text: '' });
      expect(update.toolCallId).toBe('tc-42');
      expect(update.toolName).toBe('bash');
    });

    it('maps toolcall_start with initial arguments as text for incremental rendering', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(
        makeSdkEvent('message_update', {
          assistantMessageEvent: {
            type: 'toolcall_start',
            contentIndex: 0,
            partial: {
              content: [{ type: 'toolCall', id: 'tc-1', name: 'write', arguments: { path: '/tmp/test.js', content: '' } }],
            },
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('start');
      expect(update.contentIndex).toBe(0);
      expect(update.toolCallId).toBe('tc-1');
      expect(update.toolName).toBe('write');
      // Initial arguments should be serialized as text so the client can
      // extract the path / language / body incrementally.
      expect(update.content).toEqual({ type: 'tool_call', text: '{"path":"/tmp/test.js","content":""}' });
    });

    it('maps toolcall_delta with tool_call content type', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(
        makeSdkEvent('message_update', {
          assistantMessageEvent: { type: 'toolcall_delta', delta: '{"command":', contentIndex: 1 },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('delta');
      expect(update.contentIndex).toBe(1);
      expect(update.content).toEqual({ type: 'tool_call', text: '{"command":' });
      expect(update.toolCallId).toBeUndefined();
      expect(update.toolName).toBeUndefined();
    });

    it('maps toolcall_end with tool_call content type', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(
        makeSdkEvent('message_update', {
          assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1 },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      const update = liveEvents[0] as any;
      expect(update.subtype).toBe('end');
      expect(update.contentIndex).toBe(1);
      expect(update.content).toEqual({ type: 'tool_call', text: '' });
    });
  });

  describe('edge cases', () => {
    it('replay on empty buffer returns empty for fromCursor 0', () => {
      const buffer = new EventBuffer(10);
      // No events added, cursor is 0, fromCursor is 0 → caught up
      expect(buffer.replay(0)).toEqual([]);
    });

    it('handles multiple message sequences', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      // First message
      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'a', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } }), CONVERSATION_ID, sendLive);

      // Second message
      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'b', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] } }), CONVERSATION_ID, sendLive);

      const replayed = buffer.replay(0);
      const types = replayed!.map((e) => e.type);
      expect(types).toEqual(['message_start', 'message_end', 'message_start', 'message_end']);
    });
  });

  describe('interleaved content blocks', () => {
    it('forwards interleaved thinking, text, and tool_call blocks with correct contentIndex', () => {
      const buffer = new EventBuffer(100);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      // Simulate: thinking (index 0) → text (index 1) → tool_call (index 2)
      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'Hmm...', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } }), CONVERSATION_ID, sendLive);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_start', contentIndex: 1 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(
        makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'Let me read that file.', contentIndex: 1 } }),
        CONVERSATION_ID,
        sendLive,
      );
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_end', contentIndex: 1 } }), CONVERSATION_ID, sendLive);

      buffer.onEvent(
        makeSdkEvent('message_update', {
          assistantMessageEvent: {
            type: 'toolcall_start',
            contentIndex: 2,
            partial: { content: [{ type: 'thinking' }, { type: 'text' }, { type: 'toolCall', id: 'tc-1', name: 'read' }] },
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'toolcall_delta', delta: '{"path":"/foo"}', contentIndex: 2 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'toolcall_end', contentIndex: 2 } }), CONVERSATION_ID, sendLive);

      buffer.onEvent(
        makeSdkEvent('message_end', {
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', text: 'Hmm...' },
              { type: 'text', text: 'Let me read that file.' },
              { type: 'tool_call', toolCallId: 'tc-1', toolName: 'read', args: { path: '/foo' } },
            ],
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      // 1 message_start + 9 message_update + 1 message_end = 11
      expect(liveEvents).toHaveLength(11);

      // Verify contentIndex is correct on each update
      const updates = liveEvents.filter((e) => e.type === 'message_update') as Array<any>;
      expect(updates).toHaveLength(9);

      // Thinking block at index 0
      expect(updates[0].contentIndex).toBe(0);
      expect(updates[0].content.type).toBe('thinking');
      expect(updates[0].subtype).toBe('start');

      expect(updates[1].contentIndex).toBe(0);
      expect(updates[1].content.type).toBe('thinking');
      expect(updates[1].subtype).toBe('delta');
      expect(updates[1].content.text).toBe('Hmm...');

      expect(updates[2].contentIndex).toBe(0);
      expect(updates[2].subtype).toBe('end');

      // Text block at index 1
      expect(updates[3].contentIndex).toBe(1);
      expect(updates[3].content.type).toBe('text');
      expect(updates[3].subtype).toBe('start');

      expect(updates[4].contentIndex).toBe(1);
      expect(updates[4].content.type).toBe('text');
      expect(updates[4].content.text).toBe('Let me read that file.');

      // Tool call at index 2
      expect(updates[6].contentIndex).toBe(2);
      expect(updates[6].content.type).toBe('tool_call');
      expect(updates[6].subtype).toBe('start');
      expect(updates[6].toolCallId).toBe('tc-1');
      expect(updates[6].toolName).toBe('read');

      expect(updates[7].contentIndex).toBe(2);
      expect(updates[7].content.type).toBe('tool_call');
      expect(updates[7].content.text).toBe('{"path":"/foo"}');

      // Buffer should only contain message_start and message_end
      const replayed = buffer.replay(0);
      const types = replayed!.map((e) => e.type);
      expect(types).toEqual(['message_start', 'message_end']);
    });

    it('coalesces per contentIndex across interleaved blocks', () => {
      const buffer = new EventBuffer(100);
      const sendLive = vi.fn();

      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [] } }), CONVERSATION_ID, sendLive);

      // Thinking at index 0
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'part1 ', contentIndex: 0 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'part2', contentIndex: 0 } }), CONVERSATION_ID, sendLive);

      // Text at index 1
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'hello ', contentIndex: 1 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'world', contentIndex: 1 } }), CONVERSATION_ID, sendLive);

      buffer.onEvent(
        makeSdkEvent('message_end', {
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', text: 'part1 part2' },
              { type: 'text', text: 'hello world' },
            ],
          },
        }),
        CONVERSATION_ID,
        sendLive,
      );

      // All deltas sent live
      expect(sendLive).toHaveBeenCalledTimes(6);

      // Only message_start and message_end in replay buffer
      const replayed = buffer.replay(0);
      expect(replayed!.map((e) => e.type)).toEqual(['message_start', 'message_end']);
    });

    it('defaults contentIndex to 0 when assistantMessageEvent lacks it', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }), CONVERSATION_ID, sendLive);
      expect((liveEvents[0] as any).contentIndex).toBe(0);
    });

    it('defaults contentIndex/subtype when a delta event omits optional fields', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);

      buffer.onEvent(makeSdkEvent('message_update', { assistantMessageEvent: { type: 'text_delta' } }), CONVERSATION_ID, sendLive);
      const update = liveEvents[0] as any;
      expect(update.contentIndex).toBe(0);
      expect(update.subtype).toBe('delta');
      expect(update.content).toEqual({ type: 'text', text: '' });
    });

    it('omits unchanged usage on subsequent message_update events until usage changes', () => {
      const buffer = new EventBuffer(10);
      const liveEvents: Array<PimoteConversationEvent> = [];
      const sendLive = (e: PimoteConversationEvent) => liveEvents.push(e);
      const usage1 = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } };
      const usage2 = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.06 } };

      buffer.onEvent(makeSdkEvent('message_start', { message: { role: 'assistant', content: [], usage: usage1 } }), CONVERSATION_ID, sendLive);
      buffer.onEvent(
        makeSdkEvent('message_update', { message: { role: 'assistant', content: [], usage: usage1 }, assistantMessageEvent: { type: 'text_delta', delta: 'a', contentIndex: 0 } }),
        CONVERSATION_ID,
        sendLive,
      );
      buffer.onEvent(
        makeSdkEvent('message_update', { message: { role: 'assistant', content: [], usage: usage1 }, assistantMessageEvent: { type: 'text_delta', delta: 'b', contentIndex: 0 } }),
        CONVERSATION_ID,
        sendLive,
      );
      buffer.onEvent(
        makeSdkEvent('message_update', { message: { role: 'assistant', content: [], usage: usage2 }, assistantMessageEvent: { type: 'text_delta', delta: 'c', contentIndex: 0 } }),
        CONVERSATION_ID,
        sendLive,
      );

      expect((liveEvents[1] as any).usage).toEqual(usage1);
      expect((liveEvents[2] as any).usage).toBeUndefined();
      expect((liveEvents[3] as any).usage).toEqual(usage2);
    });
  });
});
