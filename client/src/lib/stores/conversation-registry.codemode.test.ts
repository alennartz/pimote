import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import type { FullResyncEvent, PimoteAgentMessage, PimoteCodemodeCall, PimoteConversationEvent } from '@pimote/shared';
import { mapContextEntries } from '../../../../server/src/message-mapper.js';
import { ConversationRegistry } from './conversation-registry.svelte.js';

type ConversationInput<Event = PimoteConversationEvent> = Event extends { cursor: number } ? Omit<Event, 'conversationId' | 'cursor'> : never;

const parentToolCallId = 'script';
const nativeParent = { type: 'toolCall' as const, id: parentToolCallId, name: 'codemode', arguments: { code: 'await tools.read({ path: "notes" })' } };
const parent: PimoteAgentMessage = {
  role: 'assistant',
  content: [{ type: 'tool_call', toolCallId: parentToolCallId, toolName: nativeParent.name, args: nativeParent.arguments }],
};

function savedResult(details: unknown): PimoteAgentMessage {
  return { role: 'toolResult', content: [{ type: 'tool_result', toolCallId: parentToolCallId, toolName: 'codemode', result: 'Script finished', data: details }] };
}

function transcript(kind: 'root' | 'child') {
  const rootId = 'root';
  const childConversationId = 'child';
  const conversationId = kind === 'root' ? rootId : childConversationId;
  const path = ['worker'];
  const address = { conversationId: rootId, childConversationId, path, incarnation: 'incarnation', viewGeneration: 'generation' };
  const registry = new ConversationRegistry();
  registry.addConversation(rootId, '/workspace', 'workspace');
  let cursor = 0;

  function snapshot(messages: Array<PimoteAgentMessage>, live: Pick<FullResyncEvent, 'codemodeExecutions' | 'runningToolCallIds' | 'streamingMessage'> = {}): void {
    const state = {
      conversationId,
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: live.runningToolCallIds !== undefined || live.streamingMessage !== undefined,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: messages.length,
    };
    const data = { state, messages, ...live };
    registry.handleEvent(
      kind === 'root' ? { ...data, type: 'full_resync', conversationId, cursor: ++cursor } : { ...data, ...address, type: 'subagent_view_snapshot', viewCursor: ++cursor },
    );
  }

  if (kind === 'child') {
    snapshot([]);
  }

  function dispatch(input: ConversationInput): void {
    const event = { ...input, conversationId, cursor: ++cursor };
    registry.handleEvent(kind === 'root' ? event : { ...address, type: 'subagent_view_event', event, viewCursor: cursor });
  }

  function commit(message: PimoteAgentMessage): void {
    dispatch({ type: 'message_start', role: message.role });
    dispatch({ type: 'message_end', message });
  }

  function beginScript(): void {
    commit(parent);
    dispatch({ type: 'tool_execution_start', toolCallId: parentToolCallId, toolName: 'codemode', args: nativeParent.arguments });
  }

  return {
    registry,
    rootId,
    get surface() {
      return kind === 'root' ? registry.conversations[rootId] : registry.getSubagentAttachment(rootId, path)!;
    },
    commit,
    dispatch,
    beginScript,
    snapshot,
    update(call: PimoteCodemodeCall): void {
      dispatch({ type: 'codemode_call_update', parentToolCallId, call });
    },
  };
}

const completed: PimoteCodemodeCall = {
  id: 'script/read-1',
  name: 'read',
  argsPreview: 'notes',
  status: 'ok',
  durationMs: 25,
  details: { args: { path: 'notes' }, result: 'Contents only in the live runtime', images: [{ url: '/i/notes', mimeType: 'image/png' }] },
};
const pending: PimoteCodemodeCall = { ...completed, status: 'running', details: { args: { path: 'notes' } } };
const savedRead = { id: completed.id, name: 'read', args: '{"path":"notes"}', status: 'ok', durationMs: 25 };
const model: PimoteCodemodeCall = { id: 'script/models.classify/1', name: 'models.classify', argsPreview: 'classify the note', status: 'ok' };

describe.each(['root', 'child'] as const)('%s codemode call rows', (kind) => {
  it('keeps a streaming script incomplete through resync until its execution ends', () => {
    const view = transcript(kind);
    view.dispatch({ type: 'message_start', role: 'assistant' });
    view.dispatch({ type: 'message_update', subtype: 'start', contentIndex: 0, content: { type: 'tool_call', text: '' }, toolCallId: parentToolCallId, toolName: 'codemode' });
    view.dispatch({ type: 'message_update', subtype: 'delta', contentIndex: 0, content: { type: 'tool_call', text: '{"code":' } });
    expect(view.surface.streamingMessage?.content[0]).toMatchObject({ toolCallId: parentToolCallId, streaming: true });
    expect(view.surface.toolExecutions[parentToolCallId]?.status).not.toBe('completed');

    view.snapshot([], { streamingMessage: view.surface.streamingMessage! });
    expect(view.surface.streamingMessage?.content[0]).toMatchObject({ toolCallId: parentToolCallId, streaming: true });
    expect(view.surface.toolExecutions[parentToolCallId]?.status).not.toBe('completed');

    view.dispatch({ type: 'message_end', message: parent });
    view.dispatch({ type: 'tool_execution_start', toolCallId: parentToolCallId, toolName: 'codemode', args: nativeParent.arguments });
    expect(view.surface.toolExecutions[parentToolCallId]?.status).toBe('running');
    view.dispatch({ type: 'tool_execution_end', toolCallId: parentToolCallId, result: { content: [{ type: 'text', text: 'Script finished' }] } });
    expect(view.surface.toolExecutions[parentToolCallId]?.status).toBe('completed');
  });

  it('replaces live rows in place by ID and retains expandable details on parent completion', () => {
    const view = transcript(kind);
    view.beginScript();
    view.update(pending);
    view.update(model);
    view.update({ ...pending, details: { args: { path: 'notes' }, result: 'First', data: { transient: true } } });
    view.update({ ...pending, details: { args: { path: 'notes' }, result: 'First and second' } });

    const live = view.surface.toolExecutions[parentToolCallId].codemodeCalls;
    expect(live?.map((call) => call.id)).toEqual([pending.id, model.id]);
    expect(live?.[0].details?.result).toBe('First and second');
    expect(live?.[0].details?.data).toBeUndefined();
    expect(live?.[1].details).toBeUndefined();
    if (kind === 'child') {
      expect(view.registry.conversations[view.rootId].toolExecutions[parentToolCallId]).toBeUndefined();
    }

    view.update(completed);
    const details = { calls: [savedRead, { id: model.id, name: model.name, args: model.argsPreview, status: 'ok' }] };
    view.dispatch({ type: 'tool_execution_end', toolCallId: parentToolCallId, result: { content: [{ type: 'text', text: 'Script finished' }], details } });
    view.commit(savedResult(details));

    const record = view.surface.toolExecutions[parentToolCallId];
    expect(record.status).toBe('completed');
    expect(record.codemodeCalls?.map((call) => call.id)).toEqual([pending.id, model.id]);
    expect(record.codemodeCalls?.[0].details).toEqual(completed.details);
    expect(record.codemodeCalls?.[1].details).toBeUndefined();
  });

  it('reconciles provisional cancellations and adds calls missing from live updates', () => {
    const view = transcript(kind);
    view.beginScript();
    const secondId = 'script/read-2';
    view.update(pending);
    view.update({ ...pending, id: secondId, status: 'error' });
    const provisional = { id: `${parentToolCallId}/?`, name: savedRead.name, args: savedRead.args, status: 'cancelled' };
    const missed = { id: 'script/read-3', name: 'read', args: '{"path":"missing"}', status: 'ok' };
    view.commit(savedResult({ calls: [provisional, provisional, missed] }));

    const calls = view.surface.toolExecutions[parentToolCallId].codemodeCalls;
    expect(calls?.map(({ id, status }) => [id, status])).toEqual([
      [pending.id, 'cancelled'],
      [secondId, 'cancelled'],
      [missed.id, 'ok'],
    ]);
    expect(calls?.slice(0, 2).map((call) => call.details?.args)).toEqual([{ path: 'notes' }, { path: 'notes' }]);
    expect(calls?.[2].details).toBeUndefined();
  });

  it('cancels a pending row when an interrupted run has no parent result', () => {
    const view = transcript(kind);
    view.beginScript();
    view.update(pending);
    view.dispatch({ type: 'agent_end', error: 'Interrupted' });

    const record = view.surface.toolExecutions[parentToolCallId];
    expect(record.status).toBe('completed');
    expect(record.codemodeCalls?.[0]).toMatchObject({ id: pending.id, status: 'cancelled', details: pending.details });
  });
});

it('assigns each reused parent ID only its own saved subrows', () => {
  const view = transcript('root');
  view.beginScript();
  view.update(completed);
  const first = savedResult({ calls: [savedRead] });
  view.commit(first);

  view.dispatch({ type: 'message_start', role: 'assistant' });
  view.dispatch({ type: 'message_update', subtype: 'start', contentIndex: 0, content: { type: 'tool_call', text: '' }, toolCallId: parentToolCallId, toolName: 'codemode' });
  const duringStream = view.surface.toolExecutions[parentToolCallId];
  expect(duringStream.codemodeCalls).toBeUndefined();
  expect(duringStream.codemodeCallsByMessageKey?.[view.surface.streamingKey!]).toBeUndefined();

  view.dispatch({ type: 'message_end', message: parent });
  view.dispatch({ type: 'tool_execution_start', toolCallId: parentToolCallId, toolName: 'codemode', args: {} });
  view.update({ ...completed, argsPreview: 'other', details: { args: { path: 'other' }, result: 'Other result' } });
  const second = savedResult({ calls: [{ ...savedRead, args: '{"path":"other"}' }] });
  view.commit(second);

  function expectSavedRows(): void {
    const record = view.surface.toolExecutions[parentToolCallId];
    expect(record.codemodeCalls).toBeUndefined();
    const firstRows = record.codemodeCallsByMessageKey?.[view.surface.messageKeys[0]];
    const secondRows = record.codemodeCallsByMessageKey?.[view.surface.messageKeys[2]];
    expect(firstRows?.[0].argsPreview).toBe('notes');
    expect(secondRows?.[0].argsPreview).toBe('other');
    expect(firstRows?.[0].details).toBeUndefined();
    expect(secondRows?.[0].details).toBeUndefined();
  }
  expectSavedRows();
  view.snapshot([parent, first, parent, second], { codemodeExecutions: [{ toolCallId: parentToolCallId, calls: [completed] }] });
  expectSavedRows();
});

it('rehydrates only static summaries when reopening the native session file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pimote-codemode-'));
  try {
    const session = SessionManager.create(dir, dir);
    session.appendMessage({
      role: 'assistant',
      content: [nativeParent],
      api: 'openai-completions',
      provider: 'openai',
      model: 'test',
      stopReason: 'toolUse',
      timestamp: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    const cancelled = { id: `${parentToolCallId}/?`, name: 'read', args: '{"path":"unused"}', status: 'cancelled' };
    session.appendMessage({
      role: 'toolResult',
      toolCallId: parentToolCallId,
      toolName: 'codemode',
      content: [{ type: 'text', text: 'Script finished' }],
      details: { calls: [savedRead, cancelled, cancelled] },
      isError: false,
      timestamp: 2,
    });
    const view = transcript('root');
    view.snapshot(mapContextEntries(session.getBranch()), { codemodeExecutions: [{ toolCallId: parentToolCallId, calls: [completed] }] });
    expect(view.surface.toolExecutions[parentToolCallId].codemodeCalls?.[0].details?.result).toBe(completed.details?.result);

    const loaded = SessionManager.open(session.getSessionFile()!, dir);
    view.snapshot(mapContextEntries(loaded.getBranch()));

    const rows = view.surface.toolExecutions[parentToolCallId].codemodeCalls ?? [];
    expect(rows.map(({ name, argsPreview, status }) => [name, argsPreview, status])).toEqual([
      ['read', 'notes', 'ok'],
      ['read', 'unused', 'cancelled'],
      ['read', 'unused', 'cancelled'],
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(rows.every((row) => row.details === undefined)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
