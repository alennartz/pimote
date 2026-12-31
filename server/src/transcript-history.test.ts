import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import type { PimoteAgentMessage, TranscriptWindow } from '../../shared/dist/index.js';
import { CHAT_POST, CHAT_POST_REWOUND } from './conversation-chat-posts.js';
import { createTranscriptHistory, externalTranscriptHistory, externalTranscriptSync } from './transcript-history.js';

function setup() {
  const manager = SessionManager.inMemory();
  const history = createTranscriptHistory(manager, (type) => type === 'notice');
  const user = (content: string) => manager.appendMessage({ role: 'user', content, timestamp: 1 });
  const call = () => manager.appendMessage(fauxAssistantMessage(fauxToolCall('read', {}, { id: 'repeat' })));
  const result = (text: string) => manager.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'repeat', content: [fauxText(text)], timestamp: 2, isError: false });
  return { manager, history, user, call, result };
}

function rows(page: TranscriptWindow) {
  return page.entries.filter((entry) => entry.visible).map((entry) => entry.id);
}

const tail = { kind: 'tail' } as const;

describe('transcript history', () => {
  it('pages the raw path across compaction, preserving links but never returning hidden bodies', () => {
    const { manager, history, user } = setup();
    const base = manager.appendMessage({ role: 'system', content: 'private prompt', timestamp: 0 });
    const first = user('before');
    const state = manager.appendCustomEntry('state', 'private state');
    const silent = manager.appendCustomMessageEntry('hidden', 'private instructions', false);
    const kept = user('kept');
    const summary = manager.appendCompaction('summary', kept, 100);
    const notice = manager.appendCustomEntry('notice', 'status');
    const last = user('after');
    const page = history.window({ anchor: tail, count: 3 });
    expect(rows(page)).toEqual([summary, notice, last]);
    expect(page).toMatchObject({ hasOlder: true, hasNewer: false });
    const older = history.window({ anchor: { kind: 'before', entryId: summary }, count: 2 });
    expect(rows(older)).toEqual([first, kept]);
    expect(older).toMatchObject({ hasOlder: false, hasNewer: true });
    const hidden = [
      { id: base, parentId: null, type: 'message', visible: false },
      { id: state, parentId: first, type: 'custom', visible: false },
      { id: silent, parentId: state, type: 'custom_message', visible: false },
    ];
    expect(older.entries.filter((entry) => !entry.visible)).toEqual(hidden);
    expect(history.content([silent, base, state]).entries).toEqual(hidden);
    expect(JSON.stringify(history.content([summary]))).not.toContain('private');
    expect(rows(history.window({ anchor: { kind: 'after', entryId: first }, count: 2 }))).toEqual([kept, summary]);
    const middle = history.window({ anchor: { kind: 'around', entryId: summary }, count: 3 });
    expect(rows(middle)).toEqual([kept, summary, notice]);
    expect(middle).toMatchObject({ hasOlder: true, hasNewer: true, anchorId: summary });
  });

  it('keeps each result with its own assistant across page and byte boundaries, even for reused call ids', () => {
    const { history, user, call, result } = setup();
    user('go');
    const first = call();
    const one = result('first');
    const second = call();
    const output = 'large'.repeat(10_000);
    const two = result(output);
    expect(history.reference(two)).toEqual({ id: two, parentId: second, type: 'message', visible: false, ownerEntryId: second });
    const page = history.window({ anchor: tail, count: 8, maxBytes: 1 });
    expect(page.entries).toMatchObject([
      { id: second, visible: true, message: { entryId: second } },
      { id: two, visible: false, ownerEntryId: second, message: { entryId: two } },
    ]);
    expect(JSON.stringify(page)).not.toContain(output);
    const previous = history.window({ anchor: { kind: 'before', entryId: second }, count: 1, knownEntryIds: [first] });
    expect(previous.entries).toMatchObject([
      { id: first, visible: true },
      { id: one, ownerEntryId: first, message: { entryId: one } },
    ]);
    expect(previous.entries[0].message).toBeUndefined();
    const full = history.content([two, first, two]);
    expect(full).toMatchObject({ hasOlder: false, hasNewer: false, entries: [{ id: first }, { id: two, ownerEntryId: second, message: { content: [{ result: output }] } }] });
    expect(history.window({ anchor: { kind: 'around', entryId: one }, count: 1 }).anchorId).toBe(first);
  });

  it('keeps links intact through a visible notice between a call and its result', () => {
    const { manager, history, call, result } = setup();
    const assistant = call();
    const notice = manager.appendCustomEntry('notice', 'progress');
    const output = result('done');
    const page = history.window({ anchor: { kind: 'around', entryId: assistant }, count: 1 });
    expect(page.entries.map((entry) => entry.id)).toEqual([assistant, notice, output]);
    expect(page.entries[1].message).toBeUndefined();
    expect(page.entries[2]).toMatchObject({ parentId: notice, ownerEntryId: assistant, message: { role: 'toolResult' } });
    expect(page.hasNewer).toBe(true);
    expect(page.lastId).toBe(assistant);
    expect(history.window({ anchor: { kind: 'after', entryId: assistant }, count: 1 }).entries[0].message?.entryId).toBe(notice);
  });

  it('does not attach live tool progress to an earlier or abandoned call with the same ID', () => {
    const { manager, call } = setup();
    const first = call();
    const second = call();
    manager.branch(first);
    const third = call();
    const history = createTranscriptHistory(
      manager,
      () => false,
      (messages, live) => messages.map((message) => ({ ...message, display: live })),
    );
    expect(history.content([first, third]).entries.map((e) => e.message?.display)).toEqual([false, true]);
    expect(history.content([second], second).entries[0].message?.display).toBe(false);
  });

  it('can scroll past an old assistant entry with no content', () => {
    const { manager, call, history, user } = setup();
    const old = manager.getEntry(call());
    if (old?.type === 'message') {
      Reflect.deleteProperty(old.message, 'content');
    }
    const current = user('still readable');
    expect(rows(history.window({ anchor: tail, count: 1 }))).toEqual([current]);
  });

  it('resolves older role jumps and maps only requested bodies, excluding known messages', () => {
    const { manager, history, user, call } = setup();
    const first = user('hello');
    call();
    const last = user('latest');
    const latest = history.window({ anchor: { kind: 'previous', role: 'user' }, count: 1 });
    expect(latest.anchorId).toBe(last);
    const prior = history.window({ anchor: { kind: 'previous', role: 'user', entryId: last }, count: 1 });
    expect(prior.anchorId).toBe(first);
    const unmappable = manager.appendCustomEntry('notice', {
      toJSON: () => {
        throw new Error('unrequested body');
      },
    });
    expect(history.content([last]).entries).toMatchObject([{ id: last, message: { role: 'user' } }]);
    expect(history.window({ anchor: tail, count: 1, knownEntryIds: [unmappable] }).entries).toMatchObject([{ id: unmappable, visible: true }]);
  });

  it('follows the requested leaf, including a partial tool turn, without leaking sibling rows', () => {
    const { manager, history, user, call, result } = setup();
    const first = user('go');
    const assistant = call();
    const old = result('original branch');
    manager.branch(assistant);
    const fork = result('fork');
    expect(history.window({ anchor: tail, count: 1 }).entries.map((entry) => entry.id)).toEqual([assistant, fork]);
    expect(history.window({ anchor: tail, count: 1, leafId: assistant }).entries.map((entry) => entry.id)).toEqual([assistant]);
    expect(history.window({ anchor: tail, count: 2, leafId: old }).entries.map((entry) => entry.id)).toEqual([first, assistant, old]);
    expect(history.content([old], old).entries.map((entry) => entry.id)).toEqual([old]);
    expect(history.content([old]).entries).toMatchObject([{ id: old, ownerEntryId: assistant, message: { content: [{ result: 'original branch' }] } }]);
    expect(() => history.content([old, fork], old)).toThrow();
    expect(() => history.content(['missing'])).toThrow();
    expect(() => history.window({ anchor: { kind: 'after', entryId: old }, count: 1 })).toThrow();
    expect(() => history.window({ anchor: tail, count: 1, leafId: 'missing' })).toThrow();
  });

  it('finds previous users by visible post order and resolves their native action targets only after delivery', () => {
    const { manager, history, user } = setup();
    const first = user('start');
    const submission = { id: 'posted', username: 'Lee' };
    const post = manager.appendCustomEntry(CHAT_POST, { submission, message: 'original', delivery: 'nextTurn', timestamp: 1 });
    expect(history.actionTarget(post)).toBe(post);
    const next = user('next');
    const received = manager.appendMessage({ role: 'user', content: 'native duplicate', timestamp: 2 }, submission);
    expect(history.reference(received)).toEqual({ id: received, parentId: next, type: 'message', visible: false, ownerEntryId: post });
    expect(history.actionTarget(post)).toBe(received);
    expect(history.actionTarget(next)).toBe(next);
    const around = history.window({ anchor: { kind: 'around', entryId: received }, count: 1 });
    expect(around.anchorId).toBe(post);
    expect(rows(around)).toEqual([post]);
    const page = history.window({ anchor: { kind: 'previous', role: 'user', entryId: next }, count: 2 });
    expect(rows(page)).toEqual([first, post]);
    expect(page.anchorId).toBe(post);
    expect(history.content([received, post]).entries).toMatchObject([
      { id: post, actionEntryId: received, message: { entryId: post, role: 'user', username: 'Lee', submissionId: 'posted', content: [{ text: 'original' }] } },
      { id: received, visible: false, ownerEntryId: post },
    ]);
    expect(JSON.stringify(history.window({ anchor: tail, count: 10 }))).not.toContain('native duplicate');
    manager.branch(next);
    manager.appendCustomEntry(CHAT_POST_REWOUND, submission.id);
    expect(rows(history.window({ anchor: tail, count: 10 }))).toEqual([first, next]);
    expect(history.content([post]).entries[0].message).toBeUndefined();
  });
});

describe('external transcript history', () => {
  const messages: Array<PimoteAgentMessage> = [
    { entryId: 'first', role: 'user', content: [{ type: 'text', text: 'Start' }] },
    { entryId: 'reply', role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    { entryId: 'last', role: 'user', username: 'Lee', content: [{ type: 'text', text: 'Again' }] },
  ];

  it('syncs just the requested reply with live state, retaining the current leaf for previous-user jumps', () => {
    const state = {
      conversationId: 'external',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: true,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: messages.length,
    };
    const baseline = { cursor: 4, replayId: 'r', state };
    const chat = { participants: ['Lee'], pending: [] };
    const streamingMessage = { role: 'assistant', content: [{ type: 'text' as const, text: 'Running' }] };
    const snapshot = { ...baseline, chat, streamingMessage, runningToolCallIds: ['running'], messages };
    const sync = externalTranscriptSync({ ...baseline, snapshot }, { initial: { anchor: { kind: 'previous', role: 'assistant' }, count: 1 } });
    expect(sync.snapshot).toBeUndefined();
    expect(sync.transcript).toMatchObject({
      ...baseline,
      chat,
      streamingMessage,
      runningToolCallIds: ['running'],
      type: 'transcript_sync',
      conversationId: 'external',
      leafId: 'last',
      window: { anchorId: 'reply', hasNewer: true, hasOlder: true, entries: [{ id: 'reply', parentId: 'first', message: messages[1] }] },
    });
    expect(sync.transcript).not.toHaveProperty('messages');
    const history = externalTranscriptHistory(messages);
    const previous = { kind: 'previous', role: 'user' } as const;
    expect(history.window({ anchor: previous, leafId: 'last', count: 1 }).anchorId).toBe('last');
    expect(history.window({ anchor: { ...previous, entryId: 'reply' }, leafId: 'last', count: 1 }).anchorId).toBe('first');
    expect(externalTranscriptSync({ ...baseline, snapshot }, {}).transcript?.window).toBeUndefined();
    const replay = { ...baseline, events: [{ type: 'agent_start' as const, conversationId: state.conversationId, cursor: 4, timestamp: '2026-12-01T00:00:00Z' }] };
    expect(externalTranscriptSync(replay, {})).toEqual(replay);
  });

  it('pins reads to the prefix ending at the supplied leaf and rejects unknown entries', () => {
    const history = externalTranscriptHistory(messages);
    const page = history.window({ anchor: tail, leafId: 'reply', count: 10, knownEntryIds: ['first'] });
    expect(rows(page)).toEqual(['first', 'reply']);
    expect(page.entries[0].message).toBeUndefined();
    expect(page.hasNewer).toBe(false);
    expect(() => history.window({ anchor: tail, leafId: 'missing', count: 1 })).toThrow();
    expect(() => history.window({ anchor: { kind: 'around', entryId: 'last' }, leafId: 'reply', count: 1 })).toThrow();
    expect(() => history.content(['last'], 'reply')).toThrow();
    expect(() => history.content(['missing'])).toThrow();
  });

  it('keeps concurrent results with their own calls across byte boundaries and fetches full output by ID', () => {
    const output = 'data'.repeat(10_000);
    const history = externalTranscriptHistory([
      { entryId: 'one', role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'a' }] },
      { entryId: 'two', role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'b' }] },
      { entryId: 'outB', role: 'toolResult', content: [{ type: 'tool_result', toolCallId: 'b', result: 'second' }] },
      { entryId: 'outA', role: 'toolResult', content: [{ type: 'tool_result', toolCallId: 'a', result: output }] },
    ]);
    const page = history.window({ anchor: { kind: 'around', entryId: 'outA' }, count: 2, maxBytes: 1 });
    expect(page).toMatchObject({ anchorId: 'one', lastId: 'one', hasNewer: true });
    expect(page.entries).toMatchObject([
      { id: 'one', parentId: null, message: { entryId: 'one' } },
      { id: 'two', parentId: 'one' },
      { id: 'outB', parentId: 'two', ownerEntryId: 'two' },
      { id: 'outA', parentId: 'outB', ownerEntryId: 'one', visible: false, message: { deferred: true } },
    ]);
    expect(page.entries.filter((entry) => entry.message).map((entry) => entry.id)).toEqual(['one', 'outA']);
    expect(JSON.stringify(page)).not.toContain(output);
    expect(history.content(['outA'], 'outA').entries).toMatchObject([{ id: 'outA', message: { content: [{ result: output }] } }]);
  });
});
