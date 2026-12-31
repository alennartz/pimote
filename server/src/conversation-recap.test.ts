import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { contentText, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { encodeReply } from '../../shared/dist/index.js';
import { CHAT_POST, CHAT_SHARED } from './conversation-chat-posts.js';
import { createExternalRecapAccess, createRecapAccess, generateConversationRecap, isConversationRecapEligible } from './conversation-recap.js';
import { recapTranscript as formatRecap, selectRecapConversation } from './recap-transcript.js';
import { UserProfiles } from './user-profiles.js';

function recapTranscript(branch: ReturnType<SessionManager['getBranch']>, anchor: number, budget: number) {
  return formatRecap(selectRecapConversation(branch, anchor), budget);
}

function user(manager: SessionManager, content: string) {
  return manager.appendMessage({ role: 'user', content, timestamp: 1 });
}

function result(manager: SessionManager, toolName: string, details: unknown, text = 'irrelevant tool output') {
  return manager.appendMessage({ role: 'toolResult', toolName, toolCallId: toolName, content: [fauxText(text)], timestamp: 2, details, isError: false });
}

describe('recap transcript', () => {
  it('includes conversation, delegation, replies, and final reports without routine tools or child history', () => {
    const manager = SessionManager.inMemory();
    const report = { path: ['reviewer'], state: 'idle', output: 'Change the retry limit.' };
    user(manager, 'Review the design.');
    manager.appendMessage(
      fauxAssistantMessage([
        fauxThinking('private reasoning'),
        fauxText('I will ask the reviewer.'),
        fauxToolCall('subagent', { agents: [{ id: 'reviewer', task: 'Check the retry policy.' }] }),
        fauxToolCall('send', { to: 'reviewer', message: 'What about timeouts?' }, { id: 'send' }),
        fauxToolCall('respond', { correlationId: 'c1', message: 'Use the new policy.' }),
        fauxToolCall('board_post', { board: 'downstream', message: '@reviewer Can this ship?' }),
        fauxToolCall('read', { path: 'secret path' }),
        fauxToolCall('test_input', { title: 'Enter credential' }),
      ]),
    );
    result(manager, 'send', { subagent: { data: { result: { response: 'Timeouts are separate.' } } } });
    result(manager, 'test_input', { value: 'secret form value' });
    result(manager, 'read', { secret: 'secret result' });
    result(manager, 'board_read', { posts: [{ message: 'private board history' }] });
    result(manager, 'await_agents', { subagent: { data: { result: { statuses: [report] } } } });
    manager.appendCustomMessageEntry('subagents', 'raw notification', true, {
      subagent: [{ data: { operation: 'message_received', parameters: { from: ['audit'], message: 'Tests passed.' } } }, { data: { operation: 'completion', result: report } }],
      boardPosts: [{ board: 'downstream', author: 'reviewer', message: '@parent Ready to ship.' }],
      childTranscript: 'private child transcript',
    });
    const { update } = recapTranscript(manager.getBranch(), -1, 10_000);
    for (const expected of [
      'Review the design.',
      'I will ask the reviewer.',
      'Check the retry policy.',
      'What about timeouts?',
      'Timeouts are separate.',
      'Use the new policy.',
      '@reviewer Can this ship?',
      '@parent Ready to ship.',
      'Tests passed.',
    ]) {
      expect(update).toContain(expected);
    }
    expect(update.match(/Change the retry limit\./g)).toHaveLength(1);
    expect(update).not.toMatch(/private|secret|irrelevant|credential|raw notification/i);
  });

  it.each(['wait', 'await_agents'])('includes child results collected through %s without a separate notice', (name) => {
    const manager = SessionManager.inMemory();
    const report = { path: ['api'], state: 'idle', output: 'The schema is ready.' };
    result(manager, name, { subagent: { data: { result: { statuses: [report] } } } });
    expect(recapTranscript(manager.getBranch(), -1, 10_000).update).toContain(report.output);
  });

  it('includes question answers and participant notes once, but not arbitrary result fields', () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage(fauxAssistantMessage(fauxToolCall('ask_user', { title: 'Which release?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }, { id: 'ask_user' })));
    result(manager, 'ask_user', {
      question: { title: 'Which release?', outcome: { kind: 'shared', choices: [{ answer: 'Beta', votes: [{ username: 'alice', note: 'After QA' }, { username: 'bob' }] }] } },
      value: 'undisclosed',
    });
    const { update } = recapTranscript(manager.getBranch(), -1, 200);
    expect(update.match(/Which release\?/g)).toHaveLength(1);
    expect(update).toContain('Beta');
    expect(update).toContain('After QA');
    expect(update).toContain('Alpha');
    expect(update).toContain('2 votes');
    expect(update).toContain('bob');
    expect(update).not.toMatch(/irrelevant|undisclosed/);
  });

  it('keeps a chat post on the original side of the boundary even after delivery', () => {
    const manager = SessionManager.inMemory();
    const submission = { id: 'client1', username: 'Alice' };
    manager.appendCustomEntry(CHAT_POST, { submission, message: 'Original request', delivery: 'steer', timestamp: 1 });
    user(manager, 'New request');
    manager.appendMessage({ role: 'user', content: 'Original request', timestamp: 1 }, submission);
    const { background, update } = recapTranscript(manager.getBranch(), 0, 500);
    expect(background).toContain('Alice');
    expect(background).toContain('Original request');
    expect(update).toContain('New request');
    expect(update).not.toContain('Original request');
  });

  it('walks backward within each budget, keeps chronological order, and reserves space for the update first', () => {
    const manager = SessionManager.inMemory();
    user(manager, 'oldest note');
    user(manager, 'background '.repeat(10_000));
    user(manager, 'first update');
    user(manager, 'last update');
    const branch = manager.getBranch();
    const large = recapTranscript(branch, 1, 50_000);
    expect(large.background.length).toBeLessThanOrEqual(40_000);
    expect(large.background).not.toContain('oldest note');
    const small = recapTranscript(branch, 1, 25);
    expect(small.update).toMatch(/first update[\s\S]+last update/);
    expect(small.background.length + small.update.length).toBeLessThanOrEqual(100);
    expect(small.partial).toBe(false);
    user(manager, 'large update '.repeat(100));
    expect(recapTranscript(manager.getBranch(), 1, 25).partial).toBe(true);
  });
});

it('requires durable evidence of another human and a conversation update on the active branch', () => {
  const manager = SessionManager.inMemory();
  const eligible = (anchor: string | null) => isConversationRecapEligible(manager, anchor, 'alice');
  const notice = manager.appendCustomMessageEntry('subagents', 'another agent', true, {
    subagent: [{ data: { operation: 'message_received', parameters: { from: ['audit'], message: 'Tests passed.' } } }],
  });
  manager.appendCustomEntry(CHAT_POST, { submission: { id: 'other-tab', username: 'alice' }, message: 'Same author', delivery: 'steer', timestamp: 1 });
  expect(eligible(null)).toBe(false);
  manager.appendCustomEntry(CHAT_SHARED, { participants: ['alice', 'bob'], changes: [] });
  const left = manager.appendCustomEntry(CHAT_SHARED, { participants: ['alice'], changes: ['bob left'] });
  expect(eligible(notice)).toBe(true);
  expect(eligible(left)).toBe(false);
  const oldBranch = user(manager, 'Abandoned update');
  manager.branch(left);
  result(manager, 'read', { text: 'Not conversation' });
  expect(eligible(oldBranch)).toBe(false);
  user(manager, 'Current update');
  expect(eligible(oldBranch)).toBe(true);
});

it('recognizes an undelivered post by another named human', () => {
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry(CHAT_POST, { submission: { id: 'peer-post', username: 'bob' }, message: 'New decision', delivery: 'nextTurn', timestamp: 1 });
  expect(isConversationRecapEligible(manager, null, 'alice')).toBe(true);
});

it('keeps newer participation when marking an old recap and rejects an abandoned end entry', async () => {
  const sessionManager = SessionManager.inMemory();
  const session = { sessionId: 'shared', sessionManager, model: undefined };
  const progress = new Map<string, string>();
  const access = createRecapAccess(
    'alice',
    {
      participationAnchor: (_, id) => progress.get(id) ?? null,
      recordParticipation: async (_, id, entryId) => {
        progress.set(id, entryId);
      },
    },
    () => {
      throw new Error('No recap model configured');
    },
  );
  const earlier = user(sessionManager, 'Recap ends here');
  const later = user(sessionManager, 'New contribution');
  await access.participate(session, later);
  await access.dispatch(session, { type: 'mark_caught_up', throughId: earlier });
  expect(await access.dispatch(session, { type: 'get_recap_anchor' })).toMatchObject({ anchorId: later });

  const abandoned = user(sessionManager, 'Another update');
  sessionManager.branch(later);
  user(sessionManager, 'Alternate continuation');
  await expect(access.dispatch(session, { type: 'mark_caught_up', throughId: abandoned })).rejects.toThrow(/branch/);
  expect(await access.dispatch(session, { type: 'get_recap_anchor' })).toMatchObject({ anchorId: later });
});

it('uses the configured model, active branch, and only valid cited sources', async () => {
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendCustomEntry(CHAT_SHARED, {});
  const quoted = (text: string) =>
    encodeReply(
      [{ ref: 'p', source: 'p', title: 'Private title', body: '', passage: { conversationId: 's', message: 'row:1', block: 'b', start: 0, end: 7, excerpt: 'Excerpt' } }],
      text,
    );
  const common = user(sessionManager, quoted('Common request'));
  const abandoned = user(sessionManager, 'Abandoned work');
  sessionManager.branch(common);
  const active = sessionManager.appendCustomEntry(CHAT_POST, { submission: { id: 'm', username: 'Bob' }, message: quoted('Current work'), delivery: 'nextTurn', timestamp: 1 });
  const faux = fauxProvider({ provider: 'models', models: [{ id: 'session' }, { id: 'custom/recap', reasoning: true }] });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  let request = '';
  let modelId = '';
  let effort: string | undefined;
  faux.setResponses([
    (context, options, _state, model) => {
      effort = options?.reasoning;
      modelId = model.id;
      request = context.messages.map((msg) => contentText(msg.content)).join('\n');
      expect(context.tools).toBeUndefined();
      user(sessionManager, 'Work during generation');
      return fauxAssistantMessage('Current report [S1] [S1] [S99]');
    },
  ]);
  const recap = await generateConversationRecap({ model: faux.getModel(), sessionManager, modelRuntime }, abandoned, 'alice', 'models/custom/recap:high');
  expect(modelId).toBe('custom/recap');
  expect(effort).toBe('high');
  expect(request).toContain('<quote>\n  <excerpt>Excerpt</excerpt>\n</quote>\n\nCommon request');
  expect(request).toContain('User Bob: <quote>\n  <excerpt>Excerpt</excerpt>\n</quote>\n\nCurrent work');
  expect(request).not.toMatch(/<passage|Private title|Abandoned work|Work during generation/);
  expect(recap.text).toBe('Current report');
  expect(recap.sources.map(({ entryId }) => entryId)).toEqual([active]);
  expect(recap.throughId).toBe(active);
});

it('recaps shared external conversations and advances participation anchors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pimote-ext-recap-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const profiles = new UserProfiles(join(dir, 'profiles.json'));
  const faux = fauxProvider({ provider: 'models', models: [{ id: 'recap-model' }] });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage('Bob deployed the fix [S2]')]);
  const access = createExternalRecapAccess('alice', profiles, () => ({ modelRuntime, recapModel: 'models/recap-model' }));
  const messages = [
    { role: 'user' as const, entryId: 'e1', username: 'alice', content: [{ type: 'text' as const, text: 'Can you deploy?' }] },
    { role: 'user' as const, entryId: 'e2', username: 'bob', content: [{ type: 'text' as const, text: 'Deploying now' }] },
    { role: 'assistant' as const, entryId: 'e3', content: [{ type: 'text' as const, text: 'Deployment succeeded' }] },
  ];
  await profiles.recordParticipation('alice', 'external-1', 'e1');
  expect(await access.dispatch('external-1', messages, { type: 'get_recap_anchor' })).toEqual({ anchorId: 'e1', eligible: true });
  const recap = await access.dispatch('external-1', messages, { type: 'request_recap', anchorId: 'e1' });
  expect(recap).toMatchObject({ text: 'Bob deployed the fix', throughId: 'e3', sources: [expect.objectContaining({ entryId: 'e3' })] });
  await access.dispatch('external-1', messages, { type: 'mark_caught_up', throughId: 'e3' });
  expect(await access.dispatch('external-1', messages, { type: 'get_recap_anchor' })).toEqual({ anchorId: 'e3', eligible: false });
});
