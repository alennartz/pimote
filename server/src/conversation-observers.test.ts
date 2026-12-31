import { describe, expect, it, vi } from 'vitest';
import { PimoteConversationManager, sendBatchedEvent, sendSlotEvent } from './conversation-manager.js';
import type { EventSocket, ManagedSlot, ConversationObserver } from './conversation-manager.js';
import type { PimoteEvent } from '../../shared/dist/index.js';

const runtimeDispose = vi.hoisted(() => vi.fn(async () => {}));

function observer(clientId: string, cursor = 0): ConversationObserver & { sent: Array<string> } {
  const sent: Array<string> = [];
  const ws: EventSocket = {
    readyState: 1,
    send: vi.fn((data: string) => sent.push(data)),
  };
  return { clientId, ws, cursor, sent, onConversationReset: null };
}

function slotWith(...observers: Array<ConversationObserver>): ManagedSlot {
  return { observers: new Map(observers.map((entry) => [entry.clientId, entry])) } as unknown as ManagedSlot;
}

vi.mock('./git-branch.js', () => ({ getGitBranch: async () => null }));
vi.mock('@earendil-works/pi-coding-agent', () => {
  const session = {
    sessionId: 'session-1',
    messages: [],
    isStreaming: false,
    subscribe: () => () => {},
    bindExtensions: vi.fn(async () => {}),
    setSteeringMode: vi.fn(),
    setFollowUpMode: vi.fn(),
    getQueuedUserMessageIds: () => [],
    clearQueuedUserMessages: () => ({ steering: [], followUp: [] }),
    recallUserMessage: () => false,
    sessionManager: { getCwd: () => '/project', getBranch: () => [], appendCustomEntry: () => 'entry-id' },
  };
  const eventBus = { on: () => () => {}, emit: vi.fn(), clear: vi.fn() };
  return {
    ModelRuntime: { create: async () => ({ getAvailable: async () => [] }) },
    getAgentDir: () => '/agent',
    SessionManager: { create: () => ({ getCwd: () => '/project' }) },
    createEventBus: () => eventBus,
    createCodemodeExtension: () => () => {},
    createToolSearchExtension: () => () => {},
    createMcpExtension: () => () => {},
    createAgentSessionServices: async () => ({ eventBus }),
    createAgentSessionFromServices: async () => ({ session }),
    createAgentSessionRuntime: async (factory: any, options: any) => {
      await factory({ cwd: options.cwd, agentDir: '/agent', sessionManager: options.sessionManager, sessionStartEvent: undefined });
      return { session, dispose: runtimeDispose, setRebindSession: vi.fn() };
    },
  };
});

async function managedConversation() {
  runtimeDispose.mockClear();
  const manager = await PimoteConversationManager.create({ bufferSize: 100 } as any, { notify: async () => {} } as any);
  const id = await manager.openConversation('/project');
  return { manager, slot: manager.getSlot(id)! };
}

const event: PimoteEvent = {
  type: 'agent_start',
  conversationId: 'session-1',
  cursor: 4,
  timestamp: '2026-04-01T00:00:00.000Z',
};

describe('conversation observer fan-out', () => {
  it('delivers a buffered event to every open observer and advances each cursor', () => {
    const first = observer('client-a', 3);
    const second = observer('client-b', 1);
    const slot = slotWith(first, second);

    sendSlotEvent(slot, event);

    expect(first.sent).toEqual([JSON.stringify(event)]);
    expect(second.sent).toEqual([JSON.stringify(event)]);
    expect(first.cursor).toBe(4);
    expect(second.cursor).toBe(4);
  });

  it('coalesces adjacent streaming deltas into one ordered batch and advances the cursor', async () => {
    vi.useFakeTimers();
    try {
      const first = observer('client-a', 3);
      const slot = slotWith(first);
      const delta = (cursor: number, text: string): PimoteEvent => ({
        type: 'message_update',
        conversationId: 'session-1',
        cursor,
        contentIndex: 0,
        subtype: 'delta',
        content: { type: 'text', text },
      });
      const firstDelta = delta(4, 'a');
      const secondDelta = delta(5, 'b');

      sendSlotEvent(slot, firstDelta);
      sendSlotEvent(slot, secondDelta);
      expect(first.sent).toEqual([]);
      expect(first.cursor).toBe(3);

      await vi.advanceTimersByTimeAsync(16);
      expect(first.sent).toHaveLength(1);
      expect(JSON.parse(first.sent[0])).toEqual({
        type: 'event_batch',
        events: [{ ...secondDelta, content: { type: 'text', text: 'ab' } }],
      });
      expect(first.cursor).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not coalesce streaming deltas across different content indices or changed usage', async () => {
    vi.useFakeTimers();
    try {
      const first = observer('client-a', 3);
      const slot = slotWith(first);
      const usage1 = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } };
      const usage2 = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };

      sendSlotEvent(slot, { type: 'message_update', conversationId: 'session-1', cursor: 4, contentIndex: 0, subtype: 'delta', content: { type: 'thinking', text: 't1' } });
      sendSlotEvent(slot, {
        type: 'message_update',
        conversationId: 'session-1',
        cursor: 5,
        contentIndex: 1,
        subtype: 'delta',
        content: { type: 'text', text: 'a' },
        usage: usage1,
      });
      sendSlotEvent(slot, { type: 'message_update', conversationId: 'session-1', cursor: 6, contentIndex: 1, subtype: 'delta', content: { type: 'text', text: 'b' } });
      sendSlotEvent(slot, {
        type: 'message_update',
        conversationId: 'session-1',
        cursor: 7,
        contentIndex: 1,
        subtype: 'delta',
        content: { type: 'text', text: 'c' },
        usage: usage2,
      });

      await vi.advanceTimersByTimeAsync(16);
      expect(first.sent).toHaveLength(1);
      expect(JSON.parse(first.sent[0])).toMatchObject({
        type: 'event_batch',
        events: [
          { contentIndex: 0, content: { type: 'thinking', text: 't1' }, cursor: 4 },
          { contentIndex: 1, content: { type: 'text', text: 'ab' }, cursor: 6, usage: usage1 },
          { contentIndex: 1, content: { type: 'text', text: 'c' }, cursor: 7, usage: usage2 },
        ],
      });
      expect(first.cursor).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes pending deltas before an immediate lifecycle event', () => {
    vi.useFakeTimers();
    try {
      const first = observer('client-a', 3);
      const slot = slotWith(first);
      const delta: PimoteEvent = {
        type: 'message_update',
        conversationId: 'session-1',
        cursor: 4,
        contentIndex: 0,
        subtype: 'delta',
        content: { type: 'text', text: 'partial' },
      };
      sendSlotEvent(slot, delta);
      sendSlotEvent(slot, { ...event, cursor: 5 });

      expect(first.sent.map((raw) => (JSON.parse(raw) as { type: string }).type)).toEqual(['event_batch', 'agent_start']);
      expect(first.cursor).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('batches an owned child-view delta and flushes it before a view close', () => {
    vi.useFakeTimers();
    try {
      const first = observer('client-a');
      const event: PimoteEvent = {
        type: 'subagent_view_event',
        conversationId: 'session-1',
        childConversationId: 'child-1',
        path: ['worker'],
        incarnation: 'inc-1',
        attachmentGeneration: 'gen-1',
        viewCursor: 7,
        event: {
          type: 'message_update',
          conversationId: 'child-1',
          cursor: 7,
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'text', text: 'delta' },
        },
      };
      sendBatchedEvent(first.ws, event);
      expect(first.sent).toEqual([]);
      sendBatchedEvent(first.ws, {
        type: 'subagent_view_closed',
        conversationId: 'session-1',
        path: ['worker'],
        incarnation: 'inc-1',
        attachmentGeneration: 'gen-1',
        reason: 'released',
      });
      expect(first.sent.map((raw) => (JSON.parse(raw) as { type: string }).type)).toEqual(['event_batch', 'subagent_view_closed']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves observer cursors unchanged for an ephemeral event without a cursor', () => {
    const first = observer('client-a', 3);
    const second = observer('client-b', 1);
    const slot = slotWith(first, second);
    const ephemeral: PimoteEvent = {
      type: 'call_status',
      conversationId: 'session-1',
      status: 'connected',
    };

    sendSlotEvent(slot, ephemeral);

    expect(first.sent).toEqual([JSON.stringify(ephemeral)]);
    expect(second.sent).toEqual([JSON.stringify(ephemeral)]);
    expect(first.cursor).toBe(3);
    expect(second.cursor).toBe(1);
  });

  it('skips observers whose socket is not open while retaining other observers', () => {
    const open = observer('client-open');
    const closed = observer('client-closed');
    closed.ws = { ...closed.ws, readyState: 3 };
    const slot = slotWith(open, closed);

    sendSlotEvent(slot, event);

    expect(open.sent).toHaveLength(1);
    expect(closed.sent).toHaveLength(0);
    expect(slot.observers.size).toBe(2);
  });
});

describe('conversation observer lifecycle', () => {
  it('protects a stale conversation while any observer remains, then reaps after final detach', async () => {
    vi.useFakeTimers();
    const { manager, slot } = await managedConversation();
    try {
      slot.conversationState.idleSince = Date.now() - 400_000;
      await manager.attachObserver('session-1', observer('a'));
      await manager.attachObserver('session-1', observer('b'));
      manager.startIdleCheck(300_000);
      manager.detachObserver('session-1', 'a');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.getSlot('session-1')).toBe(slot);
      manager.detachObserver('session-1', 'b');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.getSlot('session-1')).toBeNull();
      expect(runtimeDispose).toHaveBeenCalledOnce();
    } finally {
      manager.stopIdleCheck();
      vi.useRealTimers();
    }
  });

  it('reports distinct named observers and keeps replacements through stale detaches', async () => {
    const { manager, slot } = await managedConversation();
    const first = { ...observer('one'), username: 'alice' };
    const second = { ...observer('two'), username: 'alice' };
    const closed = { ...observer('closed'), username: 'closed', ws: { readyState: 3, send: () => {} } };
    await manager.attachObserver('session-1', first);
    await manager.attachObserver('session-1', second);
    await manager.attachObserver('session-1', closed);
    expect(slot.conversationSurface?.snapshot().chat?.participants).toEqual(['alice']);

    const replacement = { ...observer('two'), username: 'bob' };
    await manager.attachObserver('session-1', replacement);
    manager.detachObserver('session-1', 'two', second.ws);
    expect(slot.conversationSurface?.snapshot().chat?.participants).toEqual(['alice', 'bob']);
    expect(first.sent.map((data) => JSON.parse(data))).toContainEqual(
      expect.objectContaining({ type: 'conversation_chat', chat: { participants: ['alice', 'bob'], pending: [] } }),
    );

    manager.detachObserver('session-1', 'one', first.ws);
    expect(slot.conversationSurface?.snapshot().chat?.participants).toEqual(['bob']);
    expect(replacement.sent.map((data) => JSON.parse(data))).toContainEqual(expect.objectContaining({ type: 'conversation_chat', chat: { participants: ['bob'], pending: [] } }));
  });

  it('replaces an observer when a second socket presents the same client id', async () => {
    const existing = observer('client-a', 7);
    const { manager, slot } = await managedConversation();
    await manager.attachObserver('session-1', existing);
    const replacement = observer('client-a');

    await manager.attachObserver('session-1', replacement);

    expect(slot.observers.get('client-a')).toBe(replacement);
    expect(slot.observers.size).toBe(1);
  });

  it('detaches only the requested client and leaves other observers attached', async () => {
    const first = observer('client-a');
    const second = observer('client-b');
    const { manager, slot } = await managedConversation();
    await manager.attachObserver('session-1', first);
    await manager.attachObserver('session-1', second);

    manager.detachObserver('session-1', 'client-a');

    expect(slot.observers.has('client-a')).toBe(false);
    expect(slot.observers.get('client-b')).toBe(second);
  });

  it('does not detach a replacement observer when an old socket asks to detach', async () => {
    const first = observer('client-a');
    const replacement = observer('client-a');
    const { manager, slot } = await managedConversation();
    await manager.attachObserver('session-1', first);
    await manager.attachObserver('session-1', replacement);

    manager.detachObserver('session-1', 'client-a', first.ws);

    expect(slot.observers.get('client-a')).toBe(replacement);
  });
});
