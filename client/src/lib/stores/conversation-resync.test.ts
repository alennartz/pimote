import { afterEach, expect, it, vi } from 'vitest';
import type { FullResyncEvent, PimoteCodemodeCall, PimoteEvent, PimoteSurfaceEvent } from '@pimote/shared';
import { sendFullResync } from '../../../../server/src/conversation-resync.js';
import { ConnectionStore } from './connection.svelte.js';
import { ConversationRegistry } from './conversation-registry.svelte.js';

const sockets: Array<FakeSocket> = [];
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    sockets.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}

let connection: ConnectionStore | undefined;
afterEach(() => {
  connection?.disconnect();
  connection = undefined;
  vi.unstubAllGlobals();
  sockets.length = 0;
});

it.each(['root', 'child'] as const)('%s reconnects preserve large saved and live content across the wire', async (kind) => {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
  vi.stubGlobal('navigator', {});
  const rootId = 'root';
  const childConversationId = 'child';
  const path = ['worker'];
  const conversationId = kind === 'root' ? rootId : childConversationId;
  const parentToolCallId = 'script-call';
  const registry = new ConversationRegistry();
  registry.addConversation(rootId, '/workspace', 'workspace');
  const received: Array<PimoteEvent> = [];
  const store = new ConnectionStore();
  connection = store;
  store.onEvent((event) => {
    received.push(event);
    registry.handleEvent(event);
  });
  store.onDisconnect(() => registry.prepareSubagentViewsForReconnect());

  function openSocket() {
    store.connect();
    const socket = sockets.at(-1)!;
    socket.onopen!();
    const receive = (event: PimoteEvent) => socket.onmessage!({ data: JSON.stringify(event) });
    receive({ type: 'user_conversations_changed', conversations: [], views: [], order: [], selectedConversationId: null, orderVersion: 0, fresh: true });
    return { socket, receive };
  }
  const first = openSocket();
  await Promise.resolve();
  first.receive({ type: 'agent_start', conversationId: rootId, cursor: 11 });
  first.socket.readyState = FakeSocket.CLOSED;
  first.socket.onclose!();
  store.reconnectNow();
  const { receive } = openSocket();
  await Promise.resolve();

  const prose = 'Keep the complete text 😀\n'.repeat(20_000);
  const nestedCall: PimoteCodemodeCall = { id: 'script-call/bash-1', name: 'bash', argsPreview: 'ls', status: 'running', details: { args: { command: 'ls' }, result: prose } };
  const snapshot: FullResyncEvent = {
    type: 'full_resync',
    conversationId,
    cursor: 100,
    state: {
      conversationId,
      sessionFile: undefined,
      model: { provider: 'test', id: 'model', name: 'Model' },
      thinkingLevel: 'high',
      availableThinkingLevels: ['off', 'high'],
      isStreaming: true,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 1,
    },
    messages: [
      {
        role: 'assistant',
        entryId: 'saved',
        content: [
          { type: 'thinking', text: prose },
          { type: 'tool_call', toolName: 'codemode', toolCallId: parentToolCallId },
        ],
      },
    ],
    streamingMessage: {
      role: 'assistant',
      content: [
        { type: 'text', text: prose },
        {
          type: 'tool_call',
          toolCallId: 'send-call',
          toolName: 'send',
          presentation: {
            kind: 'send',
            state: 'active',
            path: [],
            data: { operation: 'send', parameters: { to: 'worker', message: prose, expectResponse: true }, result: { phase: 'waiting' } },
          },
        },
      ],
    },
    branchEntryIds: ['saved', 'hidden'],
    pendingSteeringMessages: ['queued question'],
    runningToolCallIds: ['bash-call', parentToolCallId],
    codemodeExecutions: [{ toolCallId: parentToolCallId, calls: [nestedCall] }],
  };
  const frames: Array<PimoteSurfaceEvent> = [];
  sendFullResync(snapshot, (frame) => {
    frames.push(frame);
    return true;
  });
  const deliver = (frame: PimoteSurfaceEvent, viewCursor = 100) =>
    receive(kind === 'root' ? frame : { type: 'subagent_view_event', conversationId: rootId, childConversationId, path, incarnation: 'inc', viewCursor, event: frame });
  const snapshotType = kind === 'root' ? 'full_resync' : 'subagent_view_snapshot';
  for (const frame of frames.slice(0, -1)) {
    deliver(frame);
  }
  expect(received.some((event) => event.type === snapshotType)).toBe(false);
  deliver(frames.at(-1)!);
  const snapshots = received.filter((event) => event.type === snapshotType) as Array<FullResyncEvent>;
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].messages[0].content[0].text).toBe(prose);
  expect(snapshots[0].streamingMessage?.content[0].text).toBe(prose);
  expect(snapshots[0].streamingMessage?.content[1]).toEqual(snapshot.streamingMessage?.content[1]);
  expect(snapshots[0].branchEntryIds).toEqual(['saved', 'hidden']);
  expect(snapshots[0].pendingSteeringMessages).toEqual(['queued question']);
  expect(snapshots[0].runningToolCallIds).toEqual(['bash-call', parentToolCallId]);
  expect(snapshots[0].state.thinkingLevel).toBe('high');
  expect(store.getRootCursor(rootId)).toBe(kind === 'root' ? 100 : 11);

  const surface = kind === 'root' ? registry.conversations[rootId] : registry.getSubagentAttachment(rootId, path);
  const execution = surface?.toolExecutions[parentToolCallId];
  expect(execution?.status).toBe('running');
  expect(execution?.codemodeCalls?.[0].details?.result).toBe(prose);

  deliver(
    {
      type: 'buffered_events',
      conversationId,
      events: [
        {
          type: 'codemode_call_update',
          conversationId,
          cursor: 101,
          parentToolCallId,
          call: { ...nestedCall, details: { args: { command: 'ls' }, result: 'Final output' }, status: 'ok' },
        },
      ],
    },
    101,
  );
  expect(surface?.toolExecutions[parentToolCallId].codemodeCalls).toHaveLength(1);
  expect(surface?.toolExecutions[parentToolCallId].codemodeCalls?.[0]).toMatchObject({ id: nestedCall.id, status: 'ok', details: { result: 'Final output' } });
  expect(store.getRootCursor(rootId)).toBe(kind === 'root' ? 101 : 11);
});
