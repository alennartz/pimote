import { describe, expect, it } from 'vitest';
import { contentText, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { CHAT_POST } from './session-chat-posts.js';
import { generateSessionRecap } from './session-recap.js';
import { recapTranscript } from './recap-transcript.js';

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
        fauxToolCall('read', { path: 'secret path' }),
        fauxToolCall('test_input', { title: 'Enter credential' }),
      ]),
    );
    result(manager, 'send', { subagent: { data: { result: { response: 'Timeouts are separate.' } } } });
    result(manager, 'test_input', { value: 'secret form value' });
    result(manager, 'read', { secret: 'secret result' });
    result(manager, 'await_agents', { subagent: { data: { result: { statuses: [report] } } } });
    manager.appendCustomMessageEntry('subagents', 'raw notification', true, {
      subagent: [{ data: { operation: 'message_received', parameters: { from: ['audit'], message: 'Tests passed.' } } }, { data: { operation: 'completion', result: report } }],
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
      'Tests passed.',
    ]) {
      expect(update).toContain(expected);
    }
    expect(update.match(/Change the retry limit\./g)).toHaveLength(1);
    expect(update).not.toMatch(/private|secret|irrelevant|credential|raw notification/i);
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

it('uses the configured model, active branch, and only valid cited sources', async () => {
  const sessionManager = SessionManager.inMemory();
  const common = user(sessionManager, 'Common request');
  const abandoned = user(sessionManager, 'Abandoned work');
  sessionManager.branch(common);
  const active = user(sessionManager, 'Current work');
  const faux = fauxProvider({ provider: 'models', models: [{ id: 'session' }, { id: 'custom/recap' }] });
  let request = '';
  let modelId = '';
  const modelRuntime: Pick<ModelRuntime, 'getModel' | 'completeSimple'> = {
    getModel: (provider, id) => (provider === 'models' ? faux.getModel(id) : undefined),
    async completeSimple(model, context) {
      modelId = model.id;
      request = context.messages.map((msg) => contentText(msg.content)).join('\n');
      expect(context.tools).toBeUndefined();
      user(sessionManager, 'Work during generation');
      return fauxAssistantMessage('Current report [S1] [S1] [S99]');
    },
  };
  const recap = await generateSessionRecap({ model: faux.getModel(), sessionManager, modelRuntime }, abandoned, 'models/custom/recap');
  expect(modelId).toBe('custom/recap');
  expect(request).toContain('Common request');
  expect(request).toContain('Current work');
  expect(request).not.toMatch(/Abandoned work|Work during generation/);
  expect(recap.text).toBe('Current report');
  expect(recap.sources.map(({ entryId }) => entryId)).toEqual([active]);
  expect(recap.throughId).toBe(active);
});
