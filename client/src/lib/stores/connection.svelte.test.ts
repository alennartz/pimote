import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FullResyncDataChunkEvent, FullResyncEvent, FullResyncStartEvent, PimoteEvent, PimoteCodemodeExecution, SessionChatSnapshot } from '@pimote/shared';
import { ConnectionStore, connection, isSessionNotFoundError } from './connection.svelte.js';
import { SessionRegistry } from './session-registry.svelte.js';
import { pushSubscription } from './push-subscription.svelte.js';
import { createFakeWebSocket } from '../../test/fake-websocket.js';

// Fake WebSocket
// connect() does `new WebSocket(...)` against the global and reads the
// CONNECTING/OPEN/CLOSING statics, so we stub the global with a controllable
// fake the test drives by hand (fire onopen/onclose, flip readyState).

const FakeWebSocket = createFakeWebSocket();
const { instances } = FakeWebSocket;
type FakeWebSocket = InstanceType<typeof FakeWebSocket>;

/** Flush microtasks (and any setTimeout(0)) so promise chains settle. */
const flush = () =>
  new Promise((r) => {
    setTimeout(r, 0);
  });

/** Deliver the connect burst's user_sessions_changed so the restore dispatch
 *  runs. With `fresh: true` and no server sessions, the tab's local set is
 *  adopted — the pre-profile behavior the older tests rely on. */
const burst = (ws: FakeWebSocket, sessions: Array<{ sessionId: string; workspacePath: string }> = [], fresh = true) => {
  ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions, fresh }) });
};

beforeEach(() => {
  instances.length = 0;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
  vi.stubGlobal('navigator', {});
  // window/document intentionally left unstubbed → installLifecycleListeners() bails.
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ConnectionStore — chunked event handling', () => {
  it('assembles full-resync chunks before exposing one snapshot event', async () => {
    const c = new ConnectionStore();
    const received: Array<PimoteEvent> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const codemodeExecutions: Array<PimoteCodemodeExecution> = [
      { toolCallId: 'script', calls: [{ id: 'script/read-1', name: 'read', argsPreview: 'notes', status: 'ok', details: { args: { path: 'notes' }, result: 'read result' } }] },
    ];
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_start',
        sessionId: 's1',
        snapshotId: 'snapshot-1',
        totalMessages: 2,
        totalBranchEntryIds: 2,
        reason: 'compaction',
        state: {},
        codemodeExecutions,
      }),
    });
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_chunk',
        sessionId: 's1',
        snapshotId: 'snapshot-1',
        offset: 0,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }),
    });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);

    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_chunk',
        sessionId: 's1',
        snapshotId: 'snapshot-1',
        offset: 1,
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'second' }] }],
      }),
    });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    ws.onmessage!({ data: JSON.stringify({ type: 'full_resync_branch_chunk', sessionId: 's1', snapshotId: 'snapshot-1', offset: 0, ids: ['entry-1', 'entry-2'] }) });
    const snapshots = received.filter((event) => event.type === 'full_resync');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.messages).toHaveLength(2);
    expect(snapshots[0]?.reason).toBe('compaction');
    expect(snapshots[0]?.codemodeExecutions).toEqual(codemodeExecutions);
    expect(received.some((event) => event.type.startsWith('full_resync_'))).toBe(false);
    c.disconnect();
  });

  it.each(['inline', 'fragmented'] as const)('restores chat state from a %s full resync', async (format) => {
    const c = new ConnectionStore();
    const snapshots: Array<FullResyncEvent> = [];
    c.onEvent((event) => {
      if (event.type === 'full_resync') {
        snapshots.push(event);
      }
    });
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const chat: SessionChatSnapshot = {
      participants: ['Ada', 'Sam'],
      pending: [{ submissionId: 'pending', username: 'Ada', message: 'next question', delivery: 'followUp' }],
      kickoff: { startedAtMs: 1000, deadlineMs: 3000, held: true },
    };
    const deliver = (event: FullResyncStartEvent | FullResyncDataChunkEvent) => ws.onmessage!({ data: JSON.stringify(event) });
    const context = { sessionId: 's1', snapshotId: 'chat' };
    const start: FullResyncStartEvent = {
      ...context,
      type: 'full_resync_start',
      totalMessages: 0,
      hasChat: true,
      state: {
        sessionId: 's1',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
    };
    if (format === 'inline') {
      start.chat = chat;
    }
    deliver(start);
    if (format === 'fragmented') {
      const data = JSON.stringify(chat);
      const middle = Math.floor(data.length / 2);
      deliver({ ...context, type: 'full_resync_data_chunk', field: 'chat', offset: 0, data: data.slice(0, middle), final: false });
      expect(snapshots).toHaveLength(0);
      deliver({ ...context, type: 'full_resync_data_chunk', field: 'chat', offset: middle, data: data.slice(middle), final: true });
    }
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.chat).toEqual(chat);
    c.disconnect();
  });

  it('preserves child view generations when reconstructing chunked snapshots', async () => {
    const c = new ConnectionStore();
    const registry = new SessionRegistry();
    registry.addSession('root', '/grouping', 'grouping');
    registry.switchTo('root');
    c.onEvent((event) => registry.handleEvent(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const deliver = (event: unknown) => ws.onmessage!({ data: JSON.stringify(event) });
    const state = (cwd: string) => ({
      sessionId: 'child',
      cwd,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 1,
    });
    const view = { sessionId: 'root', childSessionId: 'child', path: ['worker'], incarnation: 'inc' };
    deliver({ type: 'subagent_view_snapshot', ...view, viewGeneration: 'old-generation', viewCursor: 1, state: state('/actual/old'), messages: [] });
    registry.selectSubagentView('root', ['worker']);
    deliver({
      type: 'subagent_view_event',
      ...view,
      viewGeneration: 'old-generation',
      viewCursor: 3,
      event: { type: 'full_resync_start', sessionId: 'child', snapshotId: 'old-snapshot', totalMessages: 1, state: state('/actual/stale') },
    });
    deliver({ type: 'subagent_view_generation', ...view, viewGeneration: 'new-generation' });
    deliver({
      type: 'subagent_view_event',
      ...view,
      viewGeneration: 'old-generation',
      viewCursor: 3,
      event: { type: 'full_resync_chunk', sessionId: 'child', snapshotId: 'old-snapshot', offset: 0, messages: [{ role: 'user', content: [{ type: 'text', text: 'old' }] }] },
    });
    expect(registry.viewedConversation?.cwd).toBeNull();

    deliver({
      type: 'subagent_view_event',
      ...view,
      viewGeneration: 'new-generation',
      viewCursor: 4,
      event: { type: 'full_resync_start', sessionId: 'child', snapshotId: 'new-snapshot', totalMessages: 1, state: state('/actual/new') },
    });
    deliver({
      type: 'subagent_view_event',
      ...view,
      viewGeneration: 'old-generation',
      viewCursor: 10,
      event: { type: 'full_resync_start', sessionId: 'child', snapshotId: 'late-old-snapshot', totalMessages: 1, state: state('/actual/stale') },
    });
    deliver({
      type: 'subagent_view_event',
      ...view,
      viewGeneration: 'new-generation',
      viewCursor: 4,
      event: { type: 'full_resync_chunk', sessionId: 'child', snapshotId: 'new-snapshot', offset: 0, messages: [{ role: 'user', content: [{ type: 'text', text: 'new' }] }] },
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/new');
    c.disconnect();
  });

  it('parses serialized transcript fragments incrementally across frames', async () => {
    const c = new ConnectionStore();
    const received: Array<{ type: string; messages?: Array<unknown> }> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'first 😀' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
    ];
    const serialized = JSON.stringify(messages);
    const boundary = serialized.indexOf('second');
    ws.onmessage!({ data: JSON.stringify({ type: 'full_resync_start', sessionId: 's1', snapshotId: 'snapshot-json', totalMessages: 2, state: {} }) });
    ws.onmessage!({
      data: JSON.stringify({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'snapshot-json', offset: 0, data: serialized.slice(0, boundary), final: false }),
    });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    ws.onmessage!({
      data: JSON.stringify({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'snapshot-json', offset: boundary, data: serialized.slice(boundary), final: true }),
    });

    const snapshot = received.find((event) => event.type === 'full_resync');
    expect(snapshot?.messages).toEqual(messages);
    c.disconnect();
  });

  it('rejects an incomplete serialized transcript and accepts a later resync', () => {
    const c = new ConnectionStore();
    const received: Array<PimoteEvent> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    const message = { role: 'user', content: [{ type: 'text', text: 'complete message' }] };
    const serialized = JSON.stringify([message]);
    const deliver = (event: unknown) => ws.onmessage!({ data: JSON.stringify(event) });
    deliver({ type: 'full_resync_start', sessionId: 's1', snapshotId: 'incomplete', totalMessages: 1, cursor: 10, state: {} });
    deliver({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'incomplete', offset: 0, data: serialized.slice(0, -1), final: true });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    expect(c.getRootCursor('s1')).toBeUndefined();

    deliver({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'incomplete', offset: serialized.length - 1, data: ']', final: true });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    deliver({ type: 'full_resync_start', sessionId: 's1', snapshotId: 'complete', totalMessages: 1, cursor: 11, state: {} });
    deliver({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'complete', offset: 0, data: serialized, final: true });
    const snapshots = received.filter((event) => event.type === 'full_resync');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].messages).toEqual([message]);
    expect(c.getRootCursor('s1')).toBe(11);
    c.disconnect();
  });

  it('reconstructs empty transcripts in both wire formats', () => {
    const c = new ConnectionStore();
    const received: Array<PimoteEvent> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    const deliver = (event: unknown) => ws.onmessage!({ data: JSON.stringify(event) });
    deliver({ type: 'full_resync_start', sessionId: 's1', snapshotId: 'empty', totalMessages: 0, totalBranchEntryIds: 1, cursor: 10, state: {} });
    deliver({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'empty', offset: 0, data: '[', final: false });
    deliver({ type: 'full_resync_branch_chunk', sessionId: 's1', snapshotId: 'empty', offset: 0, ids: ['entry'] });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    expect(c.getRootCursor('s1')).toBeUndefined();

    deliver({ type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'empty', offset: 1, data: ']', final: true });
    const snapshots = received.filter((event) => event.type === 'full_resync');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].messages).toEqual([]);
    expect(snapshots[0].branchEntryIds).toEqual(['entry']);
    expect(c.getRootCursor('s1')).toBe(10);

    deliver({ type: 'full_resync_start', sessionId: 's1', snapshotId: 'empty-array', totalMessages: 0, totalBranchEntryIds: 1, cursor: 11, state: {} });
    deliver({ type: 'full_resync_branch_chunk', sessionId: 's1', snapshotId: 'empty-array', offset: 0, ids: ['legacy-entry'] });
    const legacySnapshot = received.filter((event) => event.type === 'full_resync').at(-1);
    expect(legacySnapshot?.messages).toEqual([]);
    expect(legacySnapshot?.branchEntryIds).toEqual(['legacy-entry']);
    expect(c.getRootCursor('s1')).toBe(11);
    c.disconnect();
  });

  it.each([
    ['array', 'offset'],
    ['json', 'offset'],
    ['data', 'offset'],
    ['json', 'syntax'],
    ['data', 'syntax'],
    ['json', 'message'],
  ] as const)('discards a resync after a %s chunk with invalid %s', (format, failure) => {
    const c = new ConnectionStore();
    const received: Array<PimoteEvent> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    const message = { role: 'assistant', content: [{ type: 'text', text: 'message' }] };
    const deliver = (event: unknown) => ws.onmessage!({ data: JSON.stringify(event) });
    deliver({
      type: 'full_resync_start',
      sessionId: 's1',
      snapshotId: 'invalid',
      totalMessages: format === 'data' ? 0 : 1,
      hasStreamingMessage: format === 'data',
      cursor: 10,
      state: {},
    });
    const chunk =
      format === 'array'
        ? { type: 'full_resync_chunk', messages: [message] }
        : format === 'json'
          ? { type: 'full_resync_json_chunk', data: JSON.stringify([message]), final: true }
          : { type: 'full_resync_data_chunk', field: 'streamingMessage', data: JSON.stringify(message), final: true };
    const invalid =
      failure === 'offset' ? { ...chunk, offset: 1 } : { ...chunk, offset: 0, data: failure === 'syntax' ? '!' : JSON.stringify([{ role: 'user', content: 'invalid' }]) };
    deliver({ ...invalid, sessionId: 's1', snapshotId: 'invalid' });
    deliver({ ...chunk, sessionId: 's1', snapshotId: 'invalid', offset: 0 });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    expect(c.getRootCursor('s1')).toBeUndefined();
    c.disconnect();
  });

  it('assembles a large in-flight message before exposing the resync', async () => {
    const c = new ConnectionStore();
    const received: Array<{ type: string; streamingMessage?: unknown; runningToolCallIds?: Array<string> }> = [];
    c.onEvent((event) => received.push(event));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'partial answer 😀' }] };
    const serialized = JSON.stringify(streamingMessage);
    const split = serialized.indexOf('answer');
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_start',
        sessionId: 's1',
        snapshotId: 'snapshot-stream',
        totalMessages: 0,
        hasStreamingMessage: true,
        hasRunningToolCallIds: true,
        state: {},
      }),
    });
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_data_chunk',
        sessionId: 's1',
        snapshotId: 'snapshot-stream',
        field: 'streamingMessage',
        offset: 0,
        data: serialized.slice(0, split),
        final: false,
      }),
    });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_data_chunk',
        sessionId: 's1',
        snapshotId: 'snapshot-stream',
        field: 'streamingMessage',
        offset: split,
        data: serialized.slice(split),
        final: true,
      }),
    });
    expect(received.filter((event) => event.type === 'full_resync')).toHaveLength(0);
    const runningJson = JSON.stringify(['tool-1']);
    ws.onmessage!({
      data: JSON.stringify({
        type: 'full_resync_data_chunk',
        sessionId: 's1',
        snapshotId: 'snapshot-stream',
        field: 'runningToolCallIds',
        offset: 0,
        data: runningJson,
        final: true,
      }),
    });

    const completed = received.find((event) => event.type === 'full_resync');
    expect(completed?.streamingMessage).toEqual(streamingMessage);
    expect(completed?.runningToolCallIds).toEqual(['tool-1']);
    c.disconnect();
  });

  it('dispatches event batches in order and advances each root cursor', async () => {
    const c = new ConnectionStore();
    const received: Array<string> = [];
    c.onEvent((event) => received.push(event.type));
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    ws.onmessage!({
      data: JSON.stringify({
        type: 'event_batch',
        events: [
          { type: 'message_update', sessionId: 's1', cursor: 4, subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'a' } },
          { type: 'message_update', sessionId: 's1', cursor: 5, subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'b' } },
        ],
      }),
    });
    expect(received).toEqual(['message_update', 'message_update']);
    expect(c.getRootCursor('s1')).toBe(5);
    c.disconnect();
  });
});

describe('ConnectionStore — replay identities', () => {
  function setup() {
    const store = new ConnectionStore();
    const received: Array<PimoteEvent> = [];
    store.onEvent((event) => received.push(event));
    store.connect();
    const socket = instances.at(-1)!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen!();
    store.addSubscribedSession('s1', '/proj');
    return { store, socket, received };
  }

  function deliver(socket: FakeWebSocket, event: unknown) {
    socket.onmessage!({ data: JSON.stringify(event) });
  }

  function reconnect(store: ConnectionStore, socket: FakeWebSocket) {
    socket.readyState = FakeWebSocket.CLOSED;
    socket.onclose!();
    store.reconnectNow();
    const next = instances.at(-1)!;
    next.readyState = FakeWebSocket.OPEN;
    next.onopen!();
    burst(next);
    const command = next.sent.map((raw) => JSON.parse(raw) as { type: string; lastCursor?: number; lastReplayId?: string }).find((item) => item.type === 'open_session')!;
    return { socket: next, command };
  }

  it('sends only new background alerts to the desktop host without Web Push', () => {
    connection.connect();
    const socket = instances.at(-1)!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen!();
    const send = vi.fn();
    const hasFocus = vi.fn().mockReturnValue(false);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { __electrobunSendToHost: send }));
    vi.stubGlobal('document', { documentElement: { dataset: { pimoteDesktop: 'linux' } }, visibilityState: 'visible', hasFocus });
    const stop = pushSubscription.start();
    const snapshot = (notificationId: number) =>
      deliver(socket, {
        type: 'notification_state',
        user: 'alice',
        version: notificationId + 1,
        pending: [{ sessionId: 's1', reason: 'interaction', notificationId }],
      });
    try {
      snapshot(10);
      snapshot(12);
      snapshot(12);
      hasFocus.mockReturnValue(true);
      snapshot(14);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'session-alert', reason: 'interaction', notificationId: 12 }));
    } finally {
      stop();
      connection.disconnect();
    }
  });

  it('acknowledges only the completion that preceded a successful reply', async () => {
    const { store, socket } = setup();
    const snapshot = (notificationId: number) =>
      deliver(socket, {
        type: 'notification_state',
        user: 'alice',
        version: notificationId,
        pending: [{ sessionId: 's1', reason: 'idle', notificationId }],
      });
    const reply = { type: 'submit_chat_message', sessionId: 's1', delivery: 'steer', message: 'continue' } as const;
    snapshot(11);
    const failed = store.send({ ...reply, id: 'failed' });
    deliver(socket, { id: 'failed', success: false });
    await failed;
    const accepted = store.send({ ...reply, id: 'accepted' });
    snapshot(12);
    deliver(socket, { id: 'accepted', success: true });
    await accepted;
    expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual([
      { ...reply, id: 'failed' },
      { ...reply, id: 'accepted' },
      expect.objectContaining({ type: 'acknowledge_notification', sessionId: 's1', notificationId: 11 }),
    ]);
    store.disconnect();
  });

  it('reports outgoing work and answers, never chat controls or question dismissal', () => {
    const { store } = setup();
    const submission = vi.fn();
    store.onSubmission = submission;
    const sessionId = 's1';
    const question = { type: 'extension_ui_response' as const, sessionId, requestId: 'ask' };
    void store.send({ ...question, questionControl: 'hold' });
    void store.send({ ...question, cancelled: true });
    void store.send({ type: 'set_chat_hold', sessionId, held: true });
    expect(submission).not.toHaveBeenCalled();

    const prompt = store.send({ type: 'submit_chat_message', sessionId, delivery: 'nextTurn', message: 'continue' });
    const compact = store.send({ type: 'compact', sessionId });
    const vote = store.send({ ...question, vote: { optionIndex: 2 } });
    const confirm = store.send({ ...question, confirmed: false });
    expect(submission.mock.calls).toEqual([
      [sessionId, prompt],
      [sessionId, compact],
      [sessionId, vote],
      [sessionId, confirm],
    ]);
    store.disconnect();
  });

  it('reuses the applied snapshot identity through a confirmed incremental replay', () => {
    const { store, socket } = setup();
    const cursorsDuringSnapshot: Array<number | undefined> = [];
    store.onEvent((event) => {
      if (event.type === 'full_resync') {
        cursorsDuringSnapshot.push(store.getRootCursor('s1'));
      }
    });
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
    expect(cursorsDuringSnapshot).toEqual([undefined]);
    deliver(socket, { type: 'agent_start', sessionId: 's1', cursor: 11 });
    const first = reconnect(store, socket);
    expect(first.command).toMatchObject({ lastCursor: 11, lastReplayId: 'buffer-a' });

    deliver(first.socket, { type: 'session_restore', sessionId: 's1', mode: 'incremental_replay', status: 'started' });
    deliver(first.socket, { type: 'buffered_events', sessionId: 's1', events: [{ type: 'agent_end', sessionId: 's1', cursor: 12 }] });
    deliver(first.socket, { type: 'connection_restored', sessionId: 's1', cursor: 12, replayId: 'buffer-a' });
    const second = reconnect(store, first.socket);
    expect(second.command).toMatchObject({ lastCursor: 12, lastReplayId: 'buffer-a' });
    store.disconnect();
  });

  it('preserves a child snapshot identity without changing the root replay position', () => {
    const { store, socket, received } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'root-buffer', state: {}, messages: [] });
    const view = { type: 'subagent_view_event', sessionId: 's1', childSessionId: 'child', path: ['worker'], incarnation: 'inc', viewCursor: 4 };
    deliver(socket, { ...view, event: { type: 'full_resync_start', sessionId: 'child', snapshotId: 'child', cursor: 3, replayId: 'child-buffer', totalMessages: 1, state: {} } });
    deliver(socket, { ...view, event: { type: 'full_resync_chunk', sessionId: 'child', snapshotId: 'child', offset: 0, messages: [{ role: 'user', content: [] }] } });
    expect(received.find((event) => event.type === 'subagent_view_snapshot')).toMatchObject({ replayId: 'child-buffer', viewCursor: 4 });
    const restored = reconnect(store, socket);
    expect(restored.command).toMatchObject({ lastCursor: 10, lastReplayId: 'root-buffer' });
    store.disconnect();
  });

  it('records an applied initial snapshot only for its subscribed session', () => {
    const { store, socket } = setup();
    const snapshot: FullResyncEvent = {
      type: 'full_resync',
      sessionId: 's1',
      cursor: 10,
      replayId: 'buffer-a',
      state: {
        sessionId: 's1',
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
    };
    store.recordAppliedInitialSnapshot('s1', snapshot);
    store.recordAppliedInitialSnapshot('s1', { ...snapshot, sessionId: 'other', cursor: 20, replayId: 'buffer-b' });
    store.recordAppliedInitialSnapshot('other', { ...snapshot, sessionId: 'other', cursor: 20, replayId: 'buffer-b' });
    expect(store.getRootCursor('other')).toBeUndefined();
    const restored = reconnect(store, socket);
    expect(restored.command).toMatchObject({ lastCursor: 10, lastReplayId: 'buffer-a' });
    store.recordAppliedInitialSnapshot('s1', { ...snapshot, cursor: 11, replayId: undefined });
    const legacy = reconnect(store, restored.socket);
    expect(legacy.command.lastCursor).toBe(11);
    expect(legacy.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it('advances the replay cursor only after buffered events are delivered', () => {
    const { store, socket } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
    const first = reconnect(store, socket);
    const cursorsDuringReplay: Array<number | undefined> = [];
    store.onEvent((event) => {
      if (event.type === 'buffered_events') {
        cursorsDuringReplay.push(store.getRootCursor('s1'));
      }
    });
    deliver(first.socket, { type: 'buffered_events', sessionId: 's1', events: [{ type: 'agent_end', sessionId: 's1', cursor: 11 }] });
    expect(cursorsDuringReplay).toEqual([10]);
    expect(store.getRootCursor('s1')).toBe(11);
    store.disconnect();
  });

  it('requests a full snapshot if replay event delivery fails', () => {
    const { store, socket } = setup();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
      const first = reconnect(store, socket);
      store.onEvent((event) => {
        if (event.type === 'buffered_events') {
          throw new Error('replay could not be applied');
        }
      });
      deliver(first.socket, { type: 'buffered_events', sessionId: 's1', events: [{ type: 'agent_end', sessionId: 's1', cursor: 11 }] });
      deliver(first.socket, { type: 'connection_restored', sessionId: 's1', cursor: 11, replayId: 'buffer-a' });
      const second = reconnect(store, first.socket);
      expect(second.command).not.toHaveProperty('lastCursor');
      expect(second.command).not.toHaveProperty('lastReplayId');
      store.disconnect();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not pair interrupted replay events with an unconfirmed identity', () => {
    const { store, socket } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
    const first = reconnect(store, socket);
    deliver(first.socket, { type: 'buffered_events', sessionId: 's1', events: [{ type: 'agent_end', sessionId: 's1', cursor: 11 }] });
    const second = reconnect(store, first.socket);
    expect(second.command.lastCursor).toBe(11);
    expect(second.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it('adopts a chunked snapshot identity only after the snapshot completes', () => {
    const { store, socket, received } = setup();
    const cursorsDuringSnapshot: Array<number | undefined> = [];
    store.onEvent((event) => {
      if (event.type === 'full_resync') {
        cursorsDuringSnapshot.push(store.getRootCursor('s1'));
      }
    });
    deliver(socket, { type: 'full_resync_start', sessionId: 's1', snapshotId: 'new', cursor: 20, replayId: 'buffer-b', totalMessages: 1, state: {} });
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'kept' }] }];
    deliver(socket, { type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'new', offset: 0, data: JSON.stringify(messages), final: true });
    expect(received.find((event) => event.type === 'full_resync')).toMatchObject({ replayId: 'buffer-b', messages });
    expect(cursorsDuringSnapshot).toEqual([undefined]);
    deliver(socket, { type: 'agent_start', sessionId: 's1', cursor: 21 });
    const restored = reconnect(store, socket);
    expect(restored.command).toMatchObject({ lastCursor: 21, lastReplayId: 'buffer-b' });
    store.disconnect();
  });

  it.each([
    ['missing snapshot', 'buffer-a'],
    ['incomplete snapshot', 'buffer-b'],
    ['rejected snapshot', 'buffer-b'],
    ['rejected snapshot', 'buffer-a'],
    ['invalid start', 'buffer-a'],
  ] as const)('does not trust connection_restored after %s for %s', (failure, replayId) => {
    const { store, socket } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
    const first = reconnect(store, socket);
    if (failure === 'missing snapshot') {
      deliver(first.socket, { type: 'session_restore', sessionId: 's1', mode: 'full_resync_cursor_stale', status: 'started' });
    } else {
      deliver(first.socket, {
        type: 'full_resync_start',
        sessionId: 's1',
        snapshotId: 'new',
        cursor: 20,
        replayId,
        totalMessages: failure === 'invalid start' ? -1 : 1,
        state: {},
      });
    }
    if (failure === 'rejected snapshot') {
      deliver(first.socket, { type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'new', offset: 0, data: '[{"role":"user","content":[]}', final: true });
    }
    deliver(first.socket, { type: 'connection_restored', sessionId: 's1', cursor: 20, replayId });
    const second = reconnect(store, first.socket);
    expect(second.command).not.toHaveProperty('lastCursor');
    expect(second.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it.each(['full_resync', 'connection_restored'] as const)('clears an identity when a legacy %s omits it', (type) => {
    const { store, socket } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
    deliver(socket, type === 'full_resync' ? { type, sessionId: 's1', cursor: 20, state: {}, messages: [] } : { type, sessionId: 's1', cursor: 20 });
    const restored = reconnect(store, socket);
    expect(restored.command.lastCursor).toBe(20);
    expect(restored.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it('requires an observed empty transcript stream before trusting a chunked snapshot identity', () => {
    const { store, socket, received } = setup();
    deliver(socket, { type: 'full_resync_start', sessionId: 's1', snapshotId: 'early', cursor: 10, replayId: 'buffer-a', totalMessages: 0, state: {} });
    expect(received.some((event) => event.type === 'full_resync')).toBe(true);
    deliver(socket, { type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'early', offset: 0, data: '[', final: true });
    deliver(socket, { type: 'connection_restored', sessionId: 's1', cursor: 10, replayId: 'buffer-a' });
    const first = reconnect(store, socket);
    expect(first.command).not.toHaveProperty('lastReplayId');

    deliver(first.socket, {
      type: 'full_resync_start',
      sessionId: 's1',
      snapshotId: 'complete',
      cursor: 20,
      replayId: 'buffer-b',
      totalMessages: 0,
      totalBranchEntryIds: 1,
      state: {},
    });
    deliver(first.socket, { type: 'full_resync_json_chunk', sessionId: 's1', snapshotId: 'complete', offset: 0, data: '[]', final: true });
    deliver(first.socket, { type: 'full_resync_branch_chunk', sessionId: 's1', snapshotId: 'complete', offset: 0, ids: ['entry'] });
    const second = reconnect(store, first.socket);
    expect(second.command).toMatchObject({ lastCursor: 20, lastReplayId: 'buffer-b' });
    store.disconnect();
  });

  it('uses a legacy restored cursor after applying a snapshot without one', () => {
    const { store, socket } = setup();
    deliver(socket, { type: 'full_resync', sessionId: 's1', state: {}, messages: [] });
    deliver(socket, { type: 'connection_restored', sessionId: 's1', cursor: 10 });
    const restored = reconnect(store, socket);
    expect(restored.command.lastCursor).toBe(10);
    expect(restored.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it('does not learn a replay position from connection_restored alone', () => {
    const { store, socket } = setup();
    deliver(socket, { type: 'connection_restored', sessionId: 's1', cursor: 10, replayId: 'buffer-a' });
    const restored = reconnect(store, socket);
    expect(restored.command).not.toHaveProperty('lastCursor');
    expect(restored.command).not.toHaveProperty('lastReplayId');
    store.disconnect();
  });

  it('does not trust a snapshot position if an event listener fails', () => {
    const { store, socket } = setup();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      store.onEvent((event) => {
        if (event.type === 'full_resync') {
          throw new Error('snapshot could not be applied');
        }
      });
      deliver(socket, { type: 'full_resync', sessionId: 's1', cursor: 10, replayId: 'buffer-a', state: {}, messages: [] });
      const restored = reconnect(store, socket);
      expect(restored.command).not.toHaveProperty('lastCursor');
      expect(restored.command).not.toHaveProperty('lastReplayId');
      store.disconnect();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('ConnectionStore — definitive restore rejections', () => {
  /** Deliver the response to the first open_session the socket received. */
  const respondTo = (ws: FakeWebSocket, error: string) => {
    const openMsg = ws.sent.map((raw) => JSON.parse(raw) as { id: string; type: string }).find((m) => m.type === 'open_session')!;
    ws.onmessage!({ data: JSON.stringify({ id: openMsg.id, success: false, error }) });
  };

  it('session_not_found drops the subscription, notifies, and labels the sync', async () => {
    const c = new ConnectionStore();
    const onSessionNotFound = vi.fn(function captureDetail(this: void, _sid: string) {
      // Capture the label as the rejection lands, before the sync completes
      // and clears it.
      detailAtCallback = c.syncDetail;
    });
    let detailAtCallback: string | null | undefined;
    c.onSessionNotFound = onSessionNotFound;
    const onSessionRestoreFailed = vi.fn();
    c.onSessionRestoreFailed = onSessionRestoreFailed;
    c.addSubscribedSession('s-ghost', '/proj');

    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    respondTo(ws, 'session_not_found');
    await flush();

    expect(onSessionNotFound).toHaveBeenCalledWith('s-ghost');
    expect(onSessionRestoreFailed).not.toHaveBeenCalled();
    expect(detailAtCallback).toBe('Session not found');
    expect(c.subscribedSessions.has('s-ghost')).toBe(false);
    expect(ws.sent.map((raw) => JSON.parse(raw)).some((command) => command.type === 'detach_session')).toBe(false);
    // The dropped session must not block the connection from becoming ready.
    expect(c.phase).toBe('ready');
    expect(c.ready).toBe(true);

    c.disconnect();
  });

  it.each(['boot', 'reconnect'])('%s archived rejection removes only the archived restore entry', async (mode) => {
    const c = new ConnectionStore();
    const deleted = vi.fn();
    c.onSessionNotFound = deleted;
    if (mode === 'reconnect') {
      c.connect();
      const initial = instances.at(-1)!;
      initial.readyState = FakeWebSocket.OPEN;
      initial.onopen!();
      burst(initial);
      await flush();
      c.disconnect();
    }
    c.addSubscribedSession('archived', '/proj');
    c.addSubscribedSession('retained', '/proj');
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();
    const opens = ws.sent.map((raw) => JSON.parse(raw)).filter((cmd) => cmd.type === 'open_session');
    expect(opens.every((cmd) => !('force' in cmd))).toBe(true);
    for (const cmd of opens) {
      ws.onmessage!({
        data: JSON.stringify(cmd.sessionId === 'archived' ? { id: cmd.id, success: false, error: 'session_archived' } : { id: cmd.id, success: true }),
      });
    }
    await flush();
    expect(c.subscribedSessions.has('archived')).toBe(false);
    expect(c.subscribedSessions.has('retained')).toBe(true);
    expect(ws.sent.map((raw) => JSON.parse(raw)).some((cmd) => cmd.type === 'detach_session')).toBe(false);
    expect(deleted).not.toHaveBeenCalled();
    expect(c.ready).toBe(true);
    c.disconnect();
  });

  it('non-definitive restore failures remove locally and show a small failure notice without detaching', async () => {
    const c = new ConnectionStore();
    const onSessionNotFound = vi.fn();
    const onSessionRestoreFailed = vi.fn();
    const events: Array<any> = [];
    c.onSessionNotFound = onSessionNotFound;
    c.onSessionRestoreFailed = onSessionRestoreFailed;
    c.onEvent((event) => events.push(event));
    c.addSubscribedSession('s-flaky', '/proj');

    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    respondTo(ws, 'internal_error');
    await flush();

    expect(onSessionNotFound).not.toHaveBeenCalled();
    expect(onSessionRestoreFailed).toHaveBeenCalledWith('s-flaky');
    expect(c.subscribedSessions.has('s-flaky')).toBe(false);
    // No client-side detach: the command now unlinks the user everywhere, and
    // cleanup rests on the server's same-id takeover eviction (DR-067).
    expect(ws.sent.map((raw) => JSON.parse(raw)).some((command) => command.type === 'detach_session')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'extension_ui_request', sessionId: 's-flaky', method: 'notify', message: 'Session restore failed', notifyType: 'error' }),
    );

    c.disconnect();
  });

  it('isSessionNotFoundError accepts both the current and legacy error strings', () => {
    expect(isSessionNotFoundError('session_not_found')).toBe(true);
    expect(isSessionNotFoundError('session_expired')).toBe(true);
    expect(isSessionNotFoundError('session_archived')).toBe(false);
    expect(isSessionNotFoundError(undefined)).toBe(false);
  });
});

describe('ConnectionStore — archive notification', () => {
  it('drops an archived session from restores but ignores explicit unarchive', async () => {
    const c = new ConnectionStore();
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    await flush();
    c.addSubscribedSession('archived', '/proj');
    c.addSubscribedSession('retained', '/proj');
    ws.onmessage!({ data: JSON.stringify({ type: 'session_archived', sessionId: 'archived', workspacePath: '/proj', archived: true }) });
    expect(c.subscribedSessions.has('archived')).toBe(false);
    expect(c.subscribedSessions.has('retained')).toBe(true);
    ws.onmessage!({ data: JSON.stringify({ type: 'session_archived', sessionId: 'archived', workspacePath: '/proj', archived: false }) });
    expect(c.subscribedSessions.has('archived')).toBe(false);
    c.disconnect();
  });
});

describe('ConnectionStore — restore success', () => {
  /** Deliver a successful response to the first open_session the socket received. */
  const respondSuccessTo = (ws: FakeWebSocket, data: unknown) => {
    const openMsg = ws.sent.map((raw) => JSON.parse(raw) as { id: string; type: string }).find((m) => m.type === 'open_session')!;
    ws.onmessage!({ data: JSON.stringify({ id: openMsg.id, success: true, data }) });
  };

  it('passes the restore response to onSessionRestored so the registry can bind the workspace row', async () => {
    const c = new ConnectionStore();
    const onSessionRestored = vi.fn();
    c.onSessionRestored = onSessionRestored;
    c.addSubscribedSession('s-1', '/repos/agent');

    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    const payload = {
      sessionId: 's-1',
      workspacePath: '/repos/agent',
      restoreMode: 'disk_full_resync',
      workspace: {
        path: '/repos/agent',
        name: 'agent',
        nature: 'persona',
        shortcutCount: 2,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeSessionCount: 0,
        externalProcessCount: 0,
      },
    };
    respondSuccessTo(ws, payload);
    await flush();

    expect(onSessionRestored).toHaveBeenCalledWith('s-1', payload);
    expect(c.phase).toBe('ready');

    c.disconnect();
  });

  it('fires the restore barrier after replayed extension UI events', async () => {
    const c = new ConnectionStore();
    const order: Array<string> = [];
    c.onEvent((event) => {
      if (event.type === 'extension_ui_request') {
        order.push('request');
      }
    });
    c.onSessionRestoreComplete((sessionId) => {
      expect(sessionId).toBe('s-1');
      order.push('barrier');
    });
    c.addSubscribedSession('s-1', '/repos/agent');

    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    await flush();

    ws.onmessage!({
      data: JSON.stringify({ type: 'extension_ui_request', sessionId: 's-1', requestId: 'editor-1', method: 'editor', prefill: 'seed' }),
    });
    respondSuccessTo(ws, { sessionId: 's-1', workspacePath: '/repos/agent', restoreMode: 'incremental_replay' });
    await flush();

    expect(order).toEqual(['request', 'barrier']);
    c.disconnect();
  });
});

describe('ConnectionStore — socket identity guards', () => {
  it('symptom 1: a drop mid-restore does not mark the dead connection ready', async () => {
    const c = new ConnectionStore();
    const onReconnected = vi.fn();
    c.onReconnected = onReconnected;
    c.addSubscribedSession('s1', '/proj');

    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws); // fires restore (open_session) + schedules the Promise.all continuation

    // Socket drops while the restore is still in flight.
    ws.readyState = FakeWebSocket.CLOSED;
    ws.onclose!(); // rejects pending → restore promise settles → backoff

    await flush(); // let the (now-stale) Promise.all continuation run

    expect(c.ready).toBe(false);
    expect(c.phase).toBe('backoff');
    expect(onReconnected).not.toHaveBeenCalled();

    c.disconnect(); // clear backoff timer/interval
  });

  it('symptom 2: a stale socket close does not clobber its replacement', async () => {
    const c = new ConnectionStore();

    c.connect();
    const ws1 = instances.at(-1)!;
    ws1.readyState = FakeWebSocket.OPEN;
    ws1.onopen!();
    const staleOnClose = ws1.onclose!; // capture before it's detached

    // Socket goes into CLOSING, then a reconnect builds a replacement.
    ws1.readyState = FakeWebSocket.CLOSING;
    c.connect();
    const ws2 = instances.at(-1)!;
    expect(ws2).not.toBe(ws1);
    ws2.readyState = FakeWebSocket.OPEN;
    ws2.onopen!();

    // The old socket's queued close event finally fires. It must NOT null the
    // live socket or reject the new connection's requests.
    staleOnClose();

    // Proof the live socket wasn't clobbered: a send is accepted (would reject
    // synchronously with "WebSocket not connected" if this.ws had been nulled).
    let rejected = false;
    c.send({ type: 'list_workspaces' } as never).catch(() => {
      rejected = true;
    });
    await flush();
    expect(rejected).toBe(false);
    expect(ws2.sent.length).toBe(1);

    c.disconnect();
  });
});

describe('duplicate-tab client id guard', () => {
  // Duplicating a tab copies sessionStorage. The tab that already holds the id
  // answers a newcomer's hello; the newcomer takes a fresh id.
  function nextMessage(channel: BroadcastChannel): Promise<{ type: string; id: string }> {
    return new Promise((resolve) => {
      channel.onmessage = (event) => resolve(event.data);
    });
  }

  it('defends its id against a newcomer that announces the same id', async () => {
    const other = new BroadcastChannel('pimote-client-id');
    const reply = nextMessage(other);
    other.postMessage({ type: 'hello', id: connection.clientId });
    expect(await reply).toEqual({ type: 'taken', id: connection.clientId });
    other.close();
  });

  it('takes a fresh id when another tab already holds it', async () => {
    const other = new BroadcastChannel('pimote-client-id');
    const before = connection.clientId;
    other.postMessage({ type: 'taken', id: before });
    await vi.waitFor(() => expect(connection.clientId).not.toBe(before));
    other.close();
  });
});
