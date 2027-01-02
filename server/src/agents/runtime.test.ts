import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText, createModels, fauxAssistantMessage as reply, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { openAgent } from 'p-agents';
import { defineExtension, defineTool, ROOT_CONVERSATION_ID, section } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationDirectoryStore } from '../conversations/directory.js';
import { guestLeave } from '../conversations/inspect.js';
import { runWorkspaceGit } from '../git-process.js';
import { VoiceOrchestrator } from '../voice-orchestrator.js';
import { guestConversationId } from './guest.js';
import { AgentResources } from './models.js';
import { AgentObserver } from './observer.js';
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
    settings: { model: { provider, modelId }, thinkingLevel: 'high', brain: false },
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

it('lets a guest wake the idle direct chat through inner dialogue', async () => {
  const chat = await service.open(folder);
  const respond = (context: TranscriptContext) => reply(offered(context).includes('pimote_request_done') ? 'Updated the plan.' : 'Sent the update.');
  fake.setResponses([reply(fauxToolCall('inner_dialogue_post', { to: [ROOT_CONVERSATION_ID], message: 'The deadline moved.' }), { stopReason: 'toolUse' }), respond, respond]);
  expect(await chat.participate('host-a', 'Notify the direct chat', 'one')).toBe('Sent the update.');
  await vi.waitFor(() => expect(chat.latestReply()).toBe('Updated the plan.'));
});

it('keeps a Team guest present from roster entry until removal and restores its context on rejoin', async () => {
  await service.close();
  const directory = new ConversationDirectoryStore({
    stateDir: root,
    managerRoot: folder,
    users: () => ['Sam'],
    workspaces: async () => [],
    primary: (path) => path,
    agents: () => ({
      resolveAgentFolder: async () => folder,
      openAgent: (path) => service.open(path),
      archiveGuest: (host, agentId) => service.archiveGuest(host, agentId),
    }),
  });
  service = new AgentService({
    config: () => ({}),
    directory,
    guestExtensions: () => [
      guestLeave(folder, () => {
        throw new Error('Not a coding guest');
      }),
    ],
  });
  const active = async () => {
    const chat = await service.open(folder);
    let prompt = '';
    fake.setResponses([
      ({ messages }) => {
        prompt = messages.flatMap((m) => (m.role === 'system' ? Object.values(m.sections ?? {}) : [])).findLast((s) => s?.includes('<active-conversations>')) ?? '';
        return reply('Ready');
      },
    ]);
    const done = settled(chat);
    await chat.submit('Who is present?');
    await done;
    return prompt;
  };
  try {
    const chat = await service.open(folder);
    const { agents } = await directory.list('Sam');
    const team = await directory.saveTeam('Sam', { name: 'Design', members: agents, workspaces: [] });
    expect(fake.state.callCount).toBe(0);
    expect(await active()).toContain('Team: Design');
    const presence = { name: 'Team: Design' };
    fake.setResponses([reply('Keep the violet cover.')]);
    await chat.participate(team.id, 'Choose a color', 'one', presence);
    const removed = await directory.saveTeam('Sam', { ...team, teamId: team.id, members: [] });
    expect(await chat.participate(team.id, 'Late mention', 'stale', presence)).toBe('');
    expect(await active()).not.toContain('Team: Design');
    await service.unload(folder);
    expect(await active()).not.toContain('Team: Design');
    await directory.saveTeam('Sam', { ...removed, teamId: team.id, members: agents });
    expect(await active()).toContain('Team: Design');
    let previous = '';
    let tools: Array<string> = [];
    fake.setResponses([
      (context) => {
        previous = JSON.stringify(context.messages);
        tools = offered(context);
        return reply('Violet.');
      },
    ]);
    await (await service.open(folder)).participate(team.id, 'Which color?', 'two', presence);
    expect(previous).toContain('Keep the violet cover.');
    expect(tools).not.toContain('leave_conversation');
  } finally {
    directory.close();
  }
});

it('does not replay a suspended guest tool after removal and reinvitation while offline', async () => {
  await service.close();
  const directory = new ConversationDirectoryStore({ stateDir: root, managerRoot: folder, users: () => ['Sam'], workspaces: async () => [], primary: (path) => path });
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const lookup = defineTool({
    name: 'lookup',
    description: 'Check the project.',
    parameters: obj({}),
    replay: 'safe',
    async execute(_args, _api, context) {
      if (++calls === 1) {
        started.resolve();
        await new Promise<void>((resolve) => {
          context.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        context.abortSignal?.throwIfAborted();
      }
      return { output: [] };
    },
  });
  service = new AgentService({ config: () => ({}), directory, guestExtensions: () => [defineExtension({ name: 'checks', tools: [lookup] })] });
  try {
    const chat = await service.open(folder);
    await directory.invite('project', [chat.id]);
    fake.setResponses([reply(fauxToolCall('lookup', {}), { stopReason: 'toolUse' })]);
    const pending = chat.participate('project', 'Old request', 'old').catch(() => undefined);
    await started.promise;
    await service.unload(folder);
    await pending;
    directory.removeGuest('project', chat.id);
    await directory.invite('project', [chat.id]);
    fake.setResponses([reply('Fresh answer')]);
    const reopened = await service.open(folder);
    expect(await reopened.participate('project', 'New request', 'new')).toBe('Fresh answer');
    expect(calls).toBe(1);
  } finally {
    directory.close();
  }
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
  expect(prompts[0]).toContain('Direct chat');
  expect(prompts[0]).not.toContain('guest-host');
  expect(prompts[1]).toContain('host-a');
  expect(prompts[2]).toContain('host-b');
  expect(prompts[2]).not.toContain('first guest task');
  expect(prompts[3]).toContain('first guest task');
  expect(prompts[3]).toContain('Updated instructions');
  expect(prompts[3]).not.toContain('second guest task');
  for (const prompt of prompts.slice(1)) {
    expect(prompt).not.toContain('Resident tools');
    expect(prompt).not.toContain('pimote_request_done');
    expect(prompt).not.toContain('resident task');
  }
  expect(await reopened.historyPage()).toEqual(history);
});

const human = { kind: 'human', id: 'Sam', handle: 'sam', name: 'Sam' } as const;
const guest = { kind: 'agent', id: 'agent-editor', handle: 'editor', name: 'Editor' } as const;

function offered({ messages }: TranscriptContext) {
  return getCurrentTools(messages).map((tool) => tool.name);
}

it('offers web fetch without credentials and adds search when the server has a Brave key', async () => {
  const tools = async () => {
    const chat = await service.open(folder);
    let names: Array<string> = [];
    fake.setResponses([
      (context) => {
        names = offered(context);
        return reply('Ready.');
      },
    ]);
    const done = settled(chat);
    await chat.submit('Start');
    await done;
    await service.unload(folder);
    return names;
  };
  try {
    vi.stubEnv('BRAVE_API_KEY', undefined);
    const withoutKey = await tools();
    expect(withoutKey).toContain('web_fetch');
    expect(withoutKey).not.toContain('web_search');
    vi.stubEnv('BRAVE_API_KEY', 'test-key');
    expect(await tools()).toContain('web_search');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('enables native delegation on existing direct chats, retains child results and isolates direct-only instructions', async () => {
  const { provider, id: modelId } = fake.getModel();
  const legacy = await openAgent({ directory: join(folder, '.pimote', 'agent'), models, settings: { model: { provider, modelId }, thinkingLevel: 'high', brain: false } });
  const prior = await legacy.root(ctx);
  expect((await prior.agent(ctx)).tools.map(({ name }) => name)).not.toContain('subagent');
  await legacy.close();
  await service.close();
  service = new AgentService({
    config: () => ({}),
    directExtensions: () => [defineExtension({ name: 'queue', sections: [section('queue', () => 'Only the caller can switch focus.')] })],
    managerExtensions: () => [defineExtension({ name: 'projects', sections: [section('projects', () => 'Manage projects.')] })],
  });
  const chat = await service.open(folder);
  let rootTools: Array<string> = [];
  fake.setResponses([
    (context) => {
      rootTools = offered(context);
      return reply('Ready.');
    },
  ]);
  const ready = settled(chat);
  await chat.submit('Start');
  await ready;
  expect(rootTools).toContain('subagent');
  expect(rootTools).toContain('pimote_request_done');
  const phone = fauxProvider({ provider: 'phone', models: [{ id: 'fast' }] });
  models.setProvider(phone.provider);
  const call = new AbortController();
  await chat.voice.prepare(call.signal, 'phone/fast');
  chat.voice.setVoicePrompt('Speak to the caller.');
  const child = Promise.withResolvers<TranscriptContext>();
  const finish = Promise.withResolvers<void>();
  const route = async (context: TranscriptContext) => {
    if (offered(context).includes('message_parent')) {
      child.resolve(context);
      await finish.promise;
      return reply('Child-only findings');
    }
    return reply(JSON.stringify(context).includes('Child-only findings') ? 'Shared result' : 'Working');
  };
  fake.setResponses([route]);
  phone.setResponses([
    reply(fauxToolCall('subagent', { action: 'spawn', name: 'editor', description: 'Editorial review', message: 'Check spelling' }), { stopReason: 'toolUse' }),
    route,
    route,
  ]);
  const heard: Array<string> = [];
  let streamed = '';
  chat.voice.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      streamed += event.assistantMessageEvent.delta;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const text = contentText(event.message.content);
      if (text) {
        heard.push(text);
      }
    }
  });
  const dispatched = settled(chat);
  await chat.submit('Delegate');
  try {
    await dispatched;
    const childRequest = await child.promise;
    expect(offered(childRequest)).toContain('subagent');
    const request = JSON.stringify(childRequest);
    expect(request).toContain('Manage projects.');
    expect(request).not.toContain('Only the caller');
    expect(request).not.toContain('pimote_request_done');
    expect(request).not.toContain('Speak to the caller.');
    expect(heard).toEqual(['Working']);
    expect(fake.getPendingResponseCount()).toBe(0);
  } finally {
    finish.resolve();
  }
  await vi.waitFor(() => expect(heard).toEqual(['Working', 'Shared result']));
  expect(streamed).toBe('WorkingShared result');
  call.abort();
  await service.unload(folder);
  const reopened = await service.open(folder);
  let listing = '';
  fake.setResponses([
    reply(fauxToolCall('subagent', { action: 'list' }), { stopReason: 'toolUse' }),
    ({ messages }) => {
      listing = contentText(messages.filter((message) => message.role === 'toolResult').at(-1)!.content);
      return reply('Listed');
    },
  ]);
  const listed = settled(reopened);
  await reopened.submit('List');
  await listed;
  expect(JSON.parse(listing)).toMatchObject([{ name: 'editor', status: 'idle' }]);
});

it('applies depth and shared capacity to delegation, then removes it from an existing chat', async () => {
  const { provider, id: modelId } = fake.getModel();
  const local = { subagents: { enabled: true, maxConcurrent: 1 } };
  vi.mocked(AgentResources.prototype.prepare).mockResolvedValue({
    models,
    global: { subagents: { enabled: false, maxDepth: 1 } },
    local,
    settings: { model: { provider, modelId }, thinkingLevel: 'high', brain: false },
  });
  const chat = await service.open(folder);
  const release = Promise.withResolvers<void>();
  const child = Promise.withResolvers<Array<string>>();
  const run = async (request: TranscriptContext) => {
    if (offered(request).includes('message_parent')) {
      child.resolve(offered(request));
      await release.promise;
      return reply('Child result');
    }
    return reply('Done');
  };
  const spawn = (name: string) => fauxToolCall('subagent', { action: 'spawn', name, description: 'Check', message: 'Review.' });
  fake.setResponses([reply([spawn('one'), spawn('two')], { stopReason: 'toolUse' }), run, run, run]);
  try {
    const done = settled(chat);
    await chat.submit('Delegate twice');
    await done;
    expect(await child.promise).not.toContain('subagent');
    const results = (await chat.historyPage()).entries.filter(({ message }) => message.role === 'toolResult');
    expect(results).toMatchObject([{ message: { isError: false } }, { message: { isError: true } }]);
  } finally {
    release.resolve();
  }
  await settled(chat);
  await service.unload(folder);
  local.subagents.enabled = false;
  const reopened = await service.open(folder);
  let tools: Array<string> = [];
  fake.setResponses([
    (request) => {
      tools = offered(request);
      return reply('Done');
    },
  ]);
  const done = settled(reopened);
  await reopened.submit('Continue');
  await done;
  expect(tools).toContain('codemode');
  expect(tools).not.toContain('subagent');
});

it('switches the direct chat model and effort for all observers and restores them independently of guests and calls', async () => {
  const alternate = fauxProvider({ provider: 'alternate', models: [{ id: 'smart', reasoning: true }] });
  models.setProvider(alternate.provider);
  const chat = await service.open(folder);
  const conversationId = chat.id;
  const projection = await agentProjection(chat);
  const observer = new AgentObserver(
    chat,
    projection,
    undefined,
    () => {},
    () => {},
  );
  const updates = vi.fn();
  const other = new AgentObserver(chat, projection, {}, updates, () => {});
  const model = { provider: 'alternate', id: 'smart' };
  const catalog = await observer.dispatch({ type: 'get_available_models', conversationId, catalog: 'refresh' });
  expect(catalog).toMatchObject({ models: expect.arrayContaining([expect.objectContaining(model)]) });
  await observer.dispatch({ type: 'set_model', conversationId, provider: 'alternate', modelId: 'smart' });
  const chosen = { model: expect.objectContaining(model), availableThinkingLevels: expect.arrayContaining(['low', 'high']) };
  expect(projection.state()).toMatchObject({ ...chosen, features: expect.arrayContaining(['modelSelection', 'thinkingLevel', 'voice']) });
  await observer.dispatch({ type: 'set_thinking_level', conversationId, level: 'low' });
  expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'conversation_settings_changed', conversationId, ...chosen, thinkingLevel: 'low' }));
  await expect(observer.dispatch({ type: 'set_thinking_level', conversationId, level: 'invalid' })).rejects.toThrow(/thinking level/);
  await expect(observer.dispatch({ type: 'set_model', conversationId, provider: 'alternate', modelId: 'missing' })).rejects.toThrow(/unavailable/);
  observer.detach();
  other.detach();
  await service.unload(folder);
  const reopened = await service.open(folder);
  expect((await agentProjection(reopened)).state()).toMatchObject({ ...chosen, thinkingLevel: 'low' });

  fake.setResponses([reply('Guest reply'), reply('Voice reply')]);
  expect(await reopened.participate('other-chat', 'Check', 'guest')).toBe('Guest reply');
  const call = new AbortController();
  const original = fake.getModel();
  await reopened.voice.prepare(call.signal, `${original.provider}/${original.id}`);
  await reopened.runSettings.setThinkingLevel('medium');
  const spoken = settled(reopened);
  await reopened.submit('During call');
  await spoken;
  expect(reopened.latestReply()).toBe('Voice reply');
  call.abort();
  const efforts: Array<string | undefined> = [];
  alternate.setResponses([
    (_context, options) => {
      efforts.push(options?.reasoning);
      return reply('Direct reply');
    },
  ]);
  const done = settled(reopened);
  await reopened.submit('After call');
  await done;
  expect(reopened.latestReply()).toBe('Direct reply');
  expect(efforts).toEqual(['medium']);
});

it('uses the bound voice model for a queue call, isolates guests and restores the resident after transport loss', async () => {
  const phone = fauxProvider({ provider: 'phone', models: [{ id: 'fast', reasoning: true }] });
  models.setProvider(phone.provider);
  const chat = await service.open(folder);
  const efforts: Array<string | undefined> = [];
  phone.setResponses([
    (_context, options) => {
      efforts.push(options?.reasoning);
      return reply('Welcome');
    },
  ]);
  fake.setResponses([reply('Guest reply'), reply('Typed reply')]);
  let disconnect = () => {};
  const config = {
    roots: [folder],
    managerRoot: folder,
    idleTimeout: 1000,
    bufferSize: 10,
    port: 0,
    voice: { speechmuxSignalUrl: 'wss://test', speechmuxLlmWsUrl: 'ws://test' },
    defaultVoiceModel: 'phone/fast:low',
  };
  const calls = new VoiceOrchestrator({
    config,
    busResolver: { getEventBus: () => chat.voiceBus },
    monitorQueue: async () => ({ snapshot: 'Blocked', release() {} }),
    preconnect: async () => ({
      onFrame: () => () => {},
      onDisconnect(listener) {
        disconnect = listener;
        return () => {};
      },
      send() {},
      close() {},
    }),
  });
  const binding = { conversationId: chat.id, clientId: 'client', bindId: 'bind', username: 'Sam' };
  try {
    await calls.bindCall({ ...binding, queue: true, force: false });
    config.defaultVoiceModel = 'phone/fast:high';
    const greeting = settled(chat);
    expect(calls.connected(binding)).toBe(true);
    await greeting;
    expect(efforts).toEqual(['low']);
    expect(await chat.participate('other-chat', 'Check', 'guest')).toBe('Guest reply');
    disconnect();
    expect(calls.isCallActive(chat.id)).toBe(false);
    const done = settled(chat);
    await chat.submit('Continue');
    await done;
    expect(JSON.stringify(await chat.historyPage())).toContain('Typed reply');
  } finally {
    await calls.stop();
  }
});

it('admits attributed speech on the same direct chat and reconciles heard blocks only in model context', async () => {
  await service.close();
  service = new AgentService({ config: () => ({}), voiceAuthor: async () => human });
  const chat = await service.open(folder);
  const voice = chat.voice;
  const signal = new AbortController().signal;
  await voice.prepare(signal);
  const delivered: Array<string> = [];
  const assistant: Array<{ entryId: string; timestamp: number }> = [];
  voice.subscribe((event) => {
    if (event.type === 'message_start' && event.clientMessageId) {
      delivered.push(event.clientMessageId);
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      assistant.push({ entryId: event.entryId!, timestamp: event.message.timestamp });
    }
  });
  voice.setVoicePrompt('Speak to the caller.');
  const requests: Array<TranscriptContext> = [];
  fake.setResponses([
    (context) => {
      requests.push(context);
      return reply('Welcome.');
    },
    reply([fauxText('Welcome.'), fauxText('Checking now'), fauxToolCall('read', { path: 'SOUL.md' })], { stopReason: 'toolUse' }),
    reply('Never heard this.'),
    (context) => {
      requests.push(context);
      return reply('Done.');
    },
  ]);
  const greet = settled(chat);
  await voice.submit({ id: 'intro', username: 'Sam', text: 'Greet the caller.', greeting: true }, signal);
  await greet;
  expect(JSON.stringify(requests[0])).toContain('Speak to the caller.');
  const answer = settled(chat);
  const spoken = { id: 'check', username: 'Sam', text: 'Check', greeting: false };
  await voice.submit(spoken, signal);
  await voice.submit(spoken, signal);
  await answer;
  expect(delivered).toEqual(['intro', 'check']);
  expect((await chat.recentConversation()).filter(({ author }) => author === 'sam')).toMatchObject([{ message: 'Check' }]);
  await voice.reconcile([
    { ...assistant[1], contentIndex: 1, heard: 'Check' },
    { ...assistant[2], contentIndex: 0, heard: '' },
  ]);
  voice.setVoicePrompt(undefined);
  const last = settled(chat);
  await chat.submit('Continue');
  await last;
  const context = requests[1].messages;
  expect(context.filter((m) => m.role === 'assistant').flatMap((m) => m.content.filter((block) => block.type === 'text').map((block) => block.text))).toEqual([
    'Welcome.',
    'Welcome.',
    'Check',
  ]);
  expect(context.some((m) => m.role === 'toolResult' && m.toolName === 'read')).toBe(true);
  expect(context.filter((m) => m.role === 'system').at(-1)?.sections).toMatchObject({ voice: null });
  expect(JSON.stringify(await chat.historyPage())).toContain('Checking now');
  expect(JSON.stringify(await chat.historyPage())).toContain('Never heard this.');
});

it('corrects an interrupted partial before the model answers speech already steering that run', async () => {
  const chat = await service.open(folder);
  const signal = new AbortController().signal;
  const partial = Promise.withResolvers<void>();
  const corrected = Promise.withResolvers<void>();
  let context: TranscriptContext | undefined;
  const long = 'Hello ' + 'inaudible '.repeat(50);
  fake.setResponses([
    reply(long),
    (request) => {
      context = request;
      return reply('Go ahead.');
    },
  ]);
  chat.voice.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      partial.resolve();
    }
    if (event.type === 'message_end' && event.message.role === 'assistant' && contentText(event.message.content) === long) {
      corrected.resolve(chat.voice.reconcile([{ entryId: event.entryId, timestamp: event.message.timestamp, contentIndex: 0, heard: 'Hello' }]));
    }
  });
  const done = settled(chat);
  await chat.voice.submit({ id: 'intro', username: 'Sam', text: 'Start talking', greeting: true }, signal);
  await partial.promise;
  await chat.voice.submit({ id: 'interruption', username: 'Sam', text: 'Hold on', greeting: false }, signal);
  expect(chat.queue.steering).toEqual(['Hold on']);
  await corrected.promise;
  await done;
  expect(JSON.stringify(context)).toContain('Hold on');
  expect(context?.messages.filter((message) => message.role === 'assistant').map((message) => contentText(message.content))).toEqual(['Hello']);
});

it('answers speech received while a stopped tool is still cleaning up', async () => {
  const started = Promise.withResolvers<void>();
  const cancelling = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const tool = defineTool({
    name: 'wait_for_stop',
    description: 'Wait until stopped.',
    parameters: obj({}),
    async execute(_args, _api, context) {
      context.abortSignal?.addEventListener('abort', () => cancelling.resolve(), { once: true });
      started.resolve();
      await finish.promise;
      return { output: [] };
    },
  });
  await service.close();
  service = new AgentService({ config: () => ({}), managerExtensions: () => [defineExtension({ name: 'wait', tools: [tool] })] });
  const chat = await service.open(folder);
  fake.setResponses([reply(fauxToolCall(tool.name, {}), { stopReason: 'toolUse' }), reply('New answer')]);
  await chat.submit('Begin');
  await started.promise;
  const stopped = chat.cancel();
  await cancelling.promise;
  const spoken = chat.voice.submit({ id: 'during-stop', username: 'Sam', text: 'Fresh question', greeting: false }, new AbortController().signal);
  finish.resolve();
  await Promise.all([stopped, spoken]);
  await vi.waitFor(async () => expect((await chat.recentConversation()).at(-1)?.message).toBe('New answer'));
  expect(chat.queue.steering).toEqual([]);
  expect((await chat.recentConversation()).filter((line) => line.requestId === 'during-stop')).toHaveLength(1);
});

it('restores a completed request but does not carry a declaration through a new steer', async () => {
  const chat = await service.open(folder);
  const declare = () => reply(fauxToolCall('pimote_request_done', {}), { stopReason: 'toolUse' });
  fake.setResponses([declare(), reply('Ready.')]);
  const first = settled(chat);
  await chat.submit('Review the notes.');
  await first;
  expect(chat.requestDone).toBe(true);
  await chat.appendContext('@sam Please review.', human, 'passive');
  await service.unload(folder);
  const reopened = await service.open(folder);
  expect(reopened.requestDone).toBe(true);

  const writing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  fake.setResponses([
    declare(),
    async () => {
      writing.resolve();
      await finish.promise;
      return reply('Updated.');
    },
    reply('Which change?'),
  ]);
  const steered = settled(reopened);
  await reopened.submit('Update the notes.');
  await writing.promise;
  try {
    expect(reopened.requestDone).toBe(false);
    await reopened.submit('One more change.', 'change', 'steer');
  } finally {
    finish.resolve();
  }
  await steered;
  expect(reopened.latestReply()).toBe('Which change?');
  expect(reopened.requestDone).toBe(false);
});

it('exposes only the latest settled answer on the live chat and after reopen', async () => {
  const chat = await service.open(folder);
  expect(chat.latestReply()).toBeUndefined();
  fake.setResponses([reply('Ready.'), reply([fauxText('Checked.'), fauxToolCall('pimote_request_done', {})], { stopReason: 'toolUse' }), reply('long '.repeat(2000))]);
  const first = settled(chat);
  await chat.submit('Start');
  await first;
  expect(chat.latestReply()).toBe('Ready.');
  await service.unload(folder);
  const reopened = await service.open(folder);
  expect(reopened.latestReply()).toBe('Ready.');
  const stopped = settled(reopened);
  await reopened.submit('Check');
  await vi.waitFor(() => expect(contentText(reopened.streamingMessage?.content ?? [])).toContain('long'));
  expect(reopened.latestReply()).toBeUndefined();
  await reopened.cancel();
  await stopped;
  expect(reopened.latestReply()).toBeUndefined();
  expect(reopened.requestDone).toBe(false);
  await service.unload(folder);
  const restored = await service.open(folder);
  expect(restored.latestReply()).toBeUndefined();
  expect(restored.requestDone).toBe(false);
});

it('prepares by settling the foreground only, then withdraws pending speech and notices without losing observer input', async () => {
  const chat = await service.open(folder);
  const cancelled = vi.fn();
  chat.voiceBus.on('pimote:voice:cancel-pending', cancelled);
  const signal = new AbortController().signal;
  const notice = new AbortController();
  fake.setResponses([reply('old '.repeat(2000)), reply('new '.repeat(2000))]);
  const first = settled(chat);
  await chat.submit('Current task');
  await vi.waitFor(() => expect(chat.streamingMessage).toBeDefined());
  await chat.voice.prepare(signal);
  expect(await first).toBe(true);
  expect(cancelled).not.toHaveBeenCalled();
  const second = settled(chat);
  await chat.submit('Other task');
  await vi.waitFor(() => expect(chat.streamingMessage).toBeDefined());
  await chat.submit('Observer', 'keep');
  await chat.voice.submit({ id: 'speech', username: 'Sam', text: 'Withdraw me', greeting: false }, signal);
  expect(await chat.submitNotice('Focused item completed', notice.signal)).toBe('queued');
  expect(chat.queue.steering).toContain('Withdraw me');
  chat.voice.withdraw('speech');
  notice.abort();
  await vi.waitFor(() => expect(chat.queue).toEqual({ steering: [], followUp: ['Observer'] }));
  expect(chat.isStreaming).toBe(true);
  await chat.cancel();
  expect(await second).toBe(true);
  expect(cancelled).toHaveBeenCalledOnce();
  expect(chat.queue.followUp).toEqual(['Observer']);
  const next = settled(chat);
  let resumed = '';
  fake.setResponses([
    ({ messages }) => {
      resumed = JSON.stringify(messages);
      return reply('Resumed');
    },
  ]);
  await chat.submit('Resume');
  await next;
  expect(resumed).toContain('Observer');
  expect(resumed).not.toContain('Withdraw me');
  expect(resumed).not.toContain('Focused item completed');
});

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
