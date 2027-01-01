import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import type { ToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { expect, it, onTestFinished } from 'vitest';
import { configureThreads, guestThread } from '../agents/guest.js';
import { agentConversationId } from '../agents/id.js';
import { CHAT_POST } from '../conversation-chat-posts.js';
import type { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationDirectoryStore } from './directory.js';
import { guestInspection } from './inspect.js';

interface Hosts {
  getConversation?(id: string): { session: { sessionManager: SessionManager } } | undefined;
}

async function setup(live: Hosts = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'guest-inspection-'));
  const directory = new ConversationDirectoryStore({ stateDir: folder, managerRoot: folder, workspaces: async () => [], users: () => ['alice'], primary: (path) => path });
  const extension = guestInspection(
    folder,
    () => live as PimoteConversationManager,
    () => directory,
  );
  const registry = createRegistry();
  registry.install(extension);
  const fake = fauxProvider();
  const models = createModels();
  models.setProvider(fake.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  onTestFinished(async () => {
    await harness.close(ctx);
    directory.close();
    await rm(folder, { recursive: true });
  });
  const { provider, id: modelId } = fake.getModel();
  const config = { model: { provider, modelId }, cwd: folder, extensions: [extension] };
  await configureThreads(harness, config, [], [extension]);
  async function ask(host: string, ...calls: Array<ToolCall>) {
    const guest = await guestThread(harness, config, [], host);
    fake.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('Done')]);
    const submission = await guest.submit({ type: 'input', content: 'Catch up' }, ctx);
    expect((await submission.wait(ctx)).status).toBe('done');
    return (await guest.context(ctx)).contributions
      .flat()
      .filter((message) => message.role === 'toolResult')
      .slice(-calls.length)
      .map((message) => ({ error: message.isError, text: contentText(message.content) }));
  }
  return { directory, ask, guestId: agentConversationId(folder) };
}

it('separates attributed Pi messages, tool activity, and explicitly requested details without exposing private blocks', async () => {
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendCustomEntry(CHAT_POST, { submission: { id: 'one', username: 'alice' }, message: 'Check the build', delivery: 'nextTurn', timestamp: 1 });
  sessionManager.appendMessage(
    fauxAssistantMessage([fauxThinking('private reasoning'), fauxText('Checking now'), fauxToolCall('bash', { command: 'make build' }, { id: 'build' })]),
  );
  sessionManager.appendMessage({
    role: 'toolResult',
    toolName: 'bash',
    toolCallId: 'build',
    content: [fauxText('Missing packages')],
    details: { private: 'metadata' },
    timestamp: 2,
    isError: true,
  });
  const { ask, directory, guestId } = await setup({ getConversation: (id: string) => (id === 'pi' ? { session: { sessionManager } } : undefined) });
  await directory.invite('pi', [guestId]);
  const [messages, activity, details] = await ask(
    'pi',
    fauxToolCall('pimote_conversation_read', {}),
    fauxToolCall('pimote_conversation_activity', {}),
    fauxToolCall('pimote_conversation_inspect', { callId: 'build' }),
  );
  expect(messages.text).toMatch(/coding.*Checking now/);
  expect(messages.text).toMatch(/alice.*Check the build/);
  expect(messages.text).not.toContain('bash');
  expect(activity.text).toContain('bash');
  expect(activity.text).toContain('build');
  expect(activity.text).toContain('error');
  expect(messages.text + activity.text).not.toMatch(/make build|Missing packages/);
  expect(details.text).toContain('make build');
  expect(details.text).toContain('Missing packages');
  expect(messages.text + activity.text + details.text).not.toContain('private');
});

it('uses the bound Team, limits the history and checks membership again after removal', async () => {
  const { directory, ask } = await setup();
  const {
    agents: [guest],
    humans: [alice],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Planning', members: [guest], workspaces: [] });
  await directory.post(team.id, guest, 'Older post', []);
  await directory.post(team.id, alice, 'Ship today', []);
  const [result] = await ask(team.id, fauxToolCall('pimote_conversation_read', { limit: 1 }));
  expect(result.text).toContain('alice');
  expect(result.text).toContain('Ship today');
  expect(result.text).not.toContain('Older post');
  await directory.saveTeam('alice', { teamId: team.id, revision: team.revision, name: team.name, members: [], workspaces: [] });
  const [removed] = await ask(team.id, fauxToolCall('pimote_conversation_read', {}));
  expect(removed.error).toBe(true);
  expect(removed.text).not.toContain('Ship today');
});

it('bounds large Team reads and refuses to inspect calls from another conversation', async () => {
  const { directory, ask } = await setup();
  const {
    agents: [guest],
    humans: [alice],
  } = await directory.list('alice');
  const team = await directory.saveTeam('alice', { name: 'Review', members: [guest], workspaces: [] });
  await directory.post(team.id, alice, '🙂'.repeat(20_000), []);
  const [read, missing] = await ask(team.id, fauxToolCall('pimote_conversation_read', {}), fauxToolCall('pimote_conversation_inspect', { callId: 'elsewhere' }));
  expect(read.text).toContain('alice');
  expect(read.text).not.toContain('�');
  expect(Buffer.byteLength(read.text)).toBeLessThan(13 * 1024);
  expect(missing.error).toBe(true);
});

it('does not honor a stale guest invitation to a direct chat', async () => {
  const id = agentConversationId('/agent');
  const { directory, ask, guestId } = await setup();
  await directory.invite(id, [guestId]);
  const [read, activity] = await ask(id, fauxToolCall('pimote_conversation_read', {}), fauxToolCall('pimote_conversation_activity', {}));
  for (const result of [read, activity]) {
    expect(result.error).toBe(true);
    expect(result.text).toContain('Not a participant');
  }
});
