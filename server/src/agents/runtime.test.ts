import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, section } from '@earendil-works/pi-durable';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runWorkspaceGit } from '../git-process.js';
import { guestConversationId } from './guest.js';
import { AgentResources } from './models.js';
import { agentProjection } from './projection.js';
import { AgentService } from './runtime.js';
import type { AgentChat } from './runtime.js';

let root: string;
let folder: string;
let service: AgentService;
let fake: ReturnType<typeof fauxProvider>;
let models: ReturnType<typeof createModels>;
const soul = '  Exact instructions.\n\nKeep spaces.  \n';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agent-runtime-')));
  folder = join(root, 'writer');
  await mkdir(folder);
  await writeFile(join(folder, 'SOUL.md'), soul);
  await writeFile(join(folder, 'AGENTS.md'), 'Ignore this legacy persona prompt.');
  fake = fauxProvider({ tokensPerSecond: 400 });
  models = createModels();
  models.setProvider(fake.provider);
  const { provider, id: modelId } = fake.getModel();
  vi.spyOn(AgentResources.prototype, 'prepare').mockResolvedValue({
    models,
    global: {},
    local: {},
    settings: { model: { provider, modelId }, brain: false },
  });
  service = new AgentService({ config: () => ({}) });
});

afterEach(async () => {
  await service.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function settled(chat: AgentChat) {
  return new Promise<boolean>((resolve) => {
    const unsubscribe = chat.subscribe((event) => {
      if (event.type === 'agent_settled') {
        unsubscribe();
        resolve(event.aborted);
      }
    });
  });
}

it('owns one canonical root, restores the same pin and loads changed instructions without importing the legacy prompt', async () => {
  const alias = join(root, 'alias');
  await symlink(folder, alias);
  const [chat, other] = await Promise.all([service.open(folder), service.open(alias)]);
  expect(chat).toBe(other);
  expect(await chat.canUnload()).toBe(true);
  const prompts: Array<string> = [];
  fake.setResponses(
    ['first', 'second'].map((answer) => ({ messages }) => {
      prompts.push(
        messages
          .filter((message) => message.role === 'system')
          .map((message) => message.sections?.instructions)
          .join('\n'),
      );
      return reply(answer);
    }),
  );
  const first = settled(chat);
  await Promise.all([chat.submit('Hello', 'one'), other.submit('Hello', 'one')]);
  await first;
  const page = await chat.historyPage();
  expect(prompts[0]).toContain(soul);
  expect(prompts[0]).not.toContain('legacy persona');
  const closed = vi.fn();
  chat.onClose(closed);
  await service.unload(alias);
  expect(closed).toHaveBeenCalledOnce();
  await writeFile(join(folder, 'SOUL.md'), 'New instructions.');
  const reopened = await service.open(folder);
  expect(reopened.id).toBe(chat.id);
  expect(await reopened.historyPage()).toEqual(page);
  await reopened.submit('Hello', 'one');
  const second = settled(reopened);
  await reopened.submit('Again', 'two');
  await second;
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('New instructions.');
  const tail = await reopened.historyPage(undefined, 2);
  expect((await reopened.historyPage(tail.before, 2)).entries).toEqual(page.entries);
  expect((await reopened.historyPage(undefined, 2, page.entries.at(-1)!.id)).entries).toEqual(tail.entries);
  await service.unload(folder);
  const copy = join(root, 'copy');
  await cp(folder, copy, { recursive: true });
  const copied = await service.open(copy);
  expect(copied.id).not.toBe(chat.id);
  expect((await copied.historyPage()).entries).toHaveLength(4);
});

it('keeps one independent guest thread per host and restores it without enabling resident tools', async () => {
  await service.close();
  service = new AgentService({
    config: () => ({}),
    managerExtensions: () => [defineExtension({ name: 'resident', sections: [section('resident-only', () => 'Resident tools')] })],
    guestExtensions: () => [defineExtension({ name: 'guest', sections: [section('guest-host', guestConversationId)] })],
  });
  const chat = await service.open(folder);
  const answers = ['blue', 'green', 'yellow', 'red'];
  const prompts: Array<string> = [];
  fake.setResponses(
    answers.map((answer) => ({ messages }) => {
      prompts.push(JSON.stringify(messages));
      return reply(answer);
    }),
  );
  const done = settled(chat);
  await chat.submit('resident task', 'one');
  await done;
  const history = await chat.historyPage();
  const guest = () => chat.participate('host-a', 'first guest task', 'one');
  const concurrent = Promise.all([guest(), guest()]);
  expect(await chat.canUnload()).toBe(false);
  expect(await concurrent).toEqual(['green', 'green']);
  expect(await chat.participate('host-b', 'second guest task', 'one')).toBe('yellow');
  expect(await chat.historyPage()).toEqual(history);
  await service.unload(folder);
  await writeFile(join(folder, 'SOUL.md'), 'Updated instructions');
  const reopened = await service.open(folder);
  expect(await reopened.participate('host-a', 'first guest task', 'one')).toBe('green');
  expect(await reopened.participate('host-a', 'continue', 'two')).toBe('red');
  expect(prompts).toHaveLength(4);
  expect(prompts[0]).toContain('Resident tools');
  expect(prompts[0]).not.toContain('guest-host');
  expect(prompts[1]).toContain('host-a');
  expect(prompts[2]).toContain('host-b');
  expect(prompts[2]).not.toContain('first guest task');
  expect(prompts[3]).toContain('first guest task');
  expect(prompts[3]).toContain('Updated instructions');
  expect(prompts[3]).not.toContain('second guest task');
  for (const prompt of prompts.slice(1)) {
    expect(prompt).not.toContain('Resident tools');
    expect(prompt).not.toContain('resident task');
  }
  expect(await reopened.historyPage()).toEqual(history);
});

const human = { kind: 'human', id: 'Sam', handle: 'sam', name: 'Sam' } as const;
const guest = { kind: 'agent', id: 'agent-editor', handle: 'editor', name: 'Editor' } as const;

it('persists attributed posts without a run, then wakes once on a direct mention and reports only the final reply', async () => {
  const chat = await service.open(folder);
  const projection = await agentProjection(chat);
  const events: Array<string> = [];
  projection.subscribe((event) => events.push(event.type));
  await chat.appendContext('@editor thoughts?', human, 'h');
  await chat.appendContext('Use the green cover.', guest, 'g');
  expect(events.filter((event) => event === 'message_end')).toHaveLength(2);
  expect(events).not.toContain('agent_start');
  expect(fake.state.callCount).toBe(0);
  const displayed = projection.snapshot().messages;
  expect(displayed).toMatchObject([
    { role: 'user', author: human, username: 'Sam', content: [{ text: '@editor thoughts?' }] },
    { role: 'user', author: guest, content: [{ text: 'Use the green cover.' }] },
  ]);
  await service.unload(folder);
  const restored = await service.open(folder);
  await restored.appendContext('Use the green cover.', guest, 'g');
  expect((await agentProjection(restored)).snapshot().messages).toEqual(displayed);
  let prompt = '';
  fake.setResponses([
    ({ messages }) => {
      prompt = JSON.stringify(messages);
      return reply(fauxToolCall('read', { path: 'SOUL.md' }), { stopReason: 'toolUse' });
    },
    reply('Green it is.'),
  ]);
  const onReply = vi.fn();
  restored.onReply(onReply);
  const done = settled(restored);
  await restored.appendContext('@writer agree?', guest, 'wake', true);
  await restored.appendContext('@writer agree?', guest, 'wake', true);
  await done;
  expect(prompt).toContain('@sam: @editor thoughts?');
  expect(prompt).toContain('@editor: Use the green cover.');
  const lines = await restored.recentConversation();
  expect(lines).toMatchObject([
    { author: 'sam', message: '@editor thoughts?', requestId: 'h' },
    { author: 'editor', message: 'Use the green cover.', requestId: 'g' },
    { author: 'editor', message: '@writer agree?', requestId: 'wake' },
    { author: 'assistant', message: 'Green it is.' },
  ]);
  expect(onReply).toHaveBeenCalledOnce();
  expect(onReply).toHaveBeenCalledWith('Green it is.', lines.at(-1)?.id);
});

it('surfaces a missing model at settlement and reconnect without duplicating a provider error', async () => {
  const chat = await service.open(folder);
  models.deleteProvider(fake.getModel().provider);
  const errors: Array<string> = [];
  chat.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.errorMessage) {
      errors.push(event.message.errorMessage);
    }
  });
  const failed = settled(chat);
  await chat.submit('Start');
  await failed;
  expect(errors).toEqual([expect.stringContaining('unavailable')]);
  await service.unload(folder);
  models.setProvider(fake.provider);
  const restored = await service.open(folder);
  expect((await restored.historyPage()).entries.at(-1)?.message).toMatchObject({ stopReason: 'error', errorMessage: errors[0] });
  fake.setResponses([reply('', { stopReason: 'error', errorMessage: 'Invalid input' })]);
  const next = settled(restored);
  await restored.submit('Again');
  await next;
  const history = await restored.historyPage();
  expect(history.entries).toHaveLength(4);
  expect(history.entries.at(-1)?.message).toMatchObject({ stopReason: 'error', errorMessage: 'Invalid input' });
});

it('refuses linked databases and state supplied by the repository before starting any Agent work', async () => {
  await runWorkspaceGit(folder, ['init', '-q']);
  const directory = join(folder, '.pimote', 'agent');
  await mkdir(directory, { recursive: true });
  const database = join(directory, 'thread.sqlite');
  await symlink(join(folder, 'SOUL.md'), database);
  await expect(service.open(folder)).rejects.toThrow('linked');
  await rm(database);
  await writeFile(database, 'untrusted');
  await runWorkspaceGit(folder, ['add', '-f', '.pimote/agent/thread.sqlite']);
  await expect(service.open(folder)).rejects.toThrow('Git-tracked');
  expect(AgentResources.prototype.prepare).not.toHaveBeenCalled();
});

it('keeps work alive without subscribers, emits durable client IDs and places steering after a tool round', async () => {
  const chat = await service.open(folder);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let steeredPrompt = '';
  fake.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return reply(fauxToolCall('read', { path: 'SOUL.md' }), { stopReason: 'toolUse' });
    },
    ({ messages }) => {
      steeredPrompt = JSON.stringify(messages);
      return reply('Steered answer.');
    },
  ]);
  const unsubscribe = chat.subscribe(() => {});
  await chat.submit('Read the file.');
  await started.promise;
  unsubscribe();
  expect(chat.isStreaming).toBe(true);
  expect(await chat.canUnload()).toBe(false);
  await chat.appendContext('Keep punctuation.', guest, 'post');
  expect((await chat.recentConversation()).at(-1)).toMatchObject({ author: 'editor', message: 'Keep punctuation.' });
  expect(await chat.submit('Also check spaces.', 'steer-id', 'steer', human)).toEqual({ outcome: 'queued' });
  expect(chat.queue.steering).toEqual(['Also check spaces.']);
  const events: Array<string> = [];
  const done = settled(chat);
  chat.subscribe((event) => {
    events.push(event.type);
    if (event.clientMessageId) {
      events.push(event.clientMessageId);
    }
  });
  release.resolve();
  expect(await done).toBe(false);
  expect(events).toEqual(expect.arrayContaining(['tool_execution_start', 'tool_execution_end', 'steer-id', 'message_update']));
  expect(steeredPrompt).toContain('@editor: Keep punctuation.');
  expect((await chat.historyPage()).entries.map(({ message }) => message.role)).toEqual(['user', 'user', 'assistant', 'toolResult', 'user', 'assistant']);
  expect((await chat.recentConversation()).at(-2)).toMatchObject({ author: 'sam', message: 'Also check spaces.' });
});

it('recovers a failed load, exposes in-flight text to a reconnect and cancels without closing the Agent', async () => {
  vi.mocked(AgentResources.prototype.prepare).mockRejectedValueOnce(new Error('Unavailable'));
  await expect(service.open(folder)).rejects.toThrow('Unavailable');
  const chat = await service.open(folder);
  fake.setResponses([reply('stream '.repeat(3000)), reply('Queued answer'), reply('Recovered')]);
  const partial = Promise.withResolvers<void>();
  const stop = chat.subscribe((event) => {
    if (event.type === 'message_update' && chat.streamingMessage) {
      partial.resolve();
    }
  });
  const cancelled = settled(chat);
  expect(await chat.submit('Begin.')).toEqual({ outcome: 'started' });
  await partial.promise;
  stop();
  expect(chat.streamingMessage?.role).toBe('assistant');
  expect(await chat.submit('Another observer', 'queued')).toEqual({ outcome: 'queued' });
  await chat.cancel();
  expect(await cancelled).toBe(true);
  expect(chat.queue.followUp).toEqual(['Another observer']);
  await chat.appendContext('No reply needed', guest, 'context');
  expect(chat.queue.followUp).toEqual(['Another observer']);
  expect(chat.isStreaming).toBe(false);
  const recovered = settled(chat);
  await chat.submit('Continue.');
  expect(await recovered).toBe(false);
  expect(chat.queue.followUp).toEqual([]);
  expect((await chat.historyPage()).entries.map(({ message }) => message.content)).toContain('Another observer');
  expect(chat.isStreaming).toBe(false);
  // The context reduction task is still sleeping until prompt-cache expiry.
  expect(await chat.canUnload()).toBe(false);
  await service.close();
  await expect(service.open(folder)).rejects.toThrow('shut down');
});
