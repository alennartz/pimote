import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentText, getCurrentTools } from '@earendil-works/pi-ai';
import type { ClassifierModel, ClassifierResult, Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AgentPolicySettings, PimoteCommand } from '../../../shared/dist/index.js';
import { parseConfig } from '../config.js';
import { AgentResources } from './models.js';
import { AgentService } from './runtime.js';

const topic = 'Alder Delta expedition';
const locker = 'OSPREY-7419';
const fact = `Locker ${locker} holds the spare camera batteries.`;
const question = `Where are the spare camera batteries for the ${topic}?`;
const soul = 'You are the field archivist for the Raven survey.';
const inherited = 'Always answer in rhyming couplets.';
const vector = (input: string) => (input.includes(topic) ? [1, 0, 0] : [0, 1, 0]);

function memoryChunks(messages: Array<Message>, callId: string, key: 'unprocessed' | 'chunks'): Array<{ id: string; content: string }> {
  const result = messages.find((m) => m.role === 'toolResult' && m.toolCallId === callId);
  if (result?.role !== 'toolResult' || result.isError) {
    return [];
  }
  return JSON.parse(contentText(result.content))[key];
}

function provider() {
  const faux = fauxProvider({ provider: 'fixture', models: [{ id: 'chat', contextWindow: 8192, maxTokens: 400 }] });
  const classifier: ClassifierModel<'fixture-classify'> = {
    ...faux.getModel(),
    id: 'decision',
    type: 'classifier',
    api: 'fixture-classify',
    contextWindow: 16_384,
  };
  const models = createModels();
  models.setProvider({
    ...faux.provider,
    classifierApis: [classifier.api],
    getAllModels: () => [...faux.models, classifier],
    async classify(model, { state, questions }) {
      const candidates = new Map(Object.entries(JSON.stringify(state.dialogue ?? []).includes(question) ? (state.candidates ?? {}) : {}));
      const answers: ClassifierResult['answers'] = {};
      for (const [key, decision] of Object.entries(questions)) {
        if (decision.type === 'choice') {
          answers[key] = { type: 'choice', choice: 'newTopic', confidence: 1, probabilities: { newTopic: 1 } };
        } else if (decision.type === 'bool') {
          answers[key] = { type: 'bool', probability: JSON.stringify(candidates.get(key) ?? '').includes(topic) ? 1 : 0 };
        }
      }
      return { api: model.api, provider: model.provider, model: model.id, answers, stopReason: 'stop', timestamp: Date.now() };
    },
  });
  return { models, faux };
}

it('reopens the same guest thread with memory and web access disabled, then restores them', async ({ onTestFinished }) => {
  const folder = await mkdtemp(join(tmpdir(), 'pimote-policy-'));
  const { models, faux } = provider();
  const config = parseConfig(
    JSON.stringify({
      roots: [folder],
      agents: {
        model: 'fixture/chat',
        memoryModel: 'fixture/chat',
        decision: 'fixture/decision',
        embedding: { model: 'fixture', dimensions: 3 },
        web: 'fetch',
        memory: { dreamEnabled: false },
      },
    }),
  );
  const service = new AgentService({ config: () => config, models, embedder: { embed: async (input) => vector(input), embedBatch: async (inputs) => inputs.map(vector) } });
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await service.close();
    await rm(folder, { recursive: true, force: true });
  });
  vi.stubEnv('BRAVE_API_KEY', 'fixture');
  await writeFile(join(folder, 'SOUL.md'), soul);
  await mkdir(join(folder, '.pimote'));
  const ask = async (text: string, settings: AgentPolicySettings) => {
    await writeFile(join(folder, '.pimote', 'agent.json'), JSON.stringify(settings));
    const chat = await service.open(folder);
    if (settings.memory?.enabled === false) {
      await vi.waitFor(async () => expect(await chat.canUnload()).toBe(true));
    }
    let tools: Array<string> = [];
    faux.setResponses([
      ({ messages }) => {
        tools = getCurrentTools(messages).map(({ name }) => name);
        return reply(messages.some((m) => m.role === 'user' && contentText(m.content).includes('first exchange')) ? 'Known' : 'New');
      },
    ]);
    expect(await chat.participate('host', text, randomUUID())).toBe('Known');
    await service.unload(folder);
    expect(tools).not.toContain('subagent');
    expect(tools).toEqual(expect.arrayContaining(['codemode', 'create_commitment']));
    return tools;
  };
  const initial = await ask('first exchange', {});
  expect(initial).toEqual(expect.arrayContaining(['memory_search', 'web_fetch']));
  expect(initial).not.toContain('web_search');
  // Both the Capture deadline and the prompt-cache idle timer expire while the Agent is closed.
  vi.setSystemTime(Date.now() + 60 * 60_000);
  const restricted = await ask('second exchange', { memory: { enabled: false }, web: 'off' });
  expect(restricted).not.toContain('memory_search');
  expect(restricted).not.toContain('web_fetch');
  expect(restricted).not.toContain('web_search');
  const restored = await ask('third exchange', { web: 'search' });
  expect(restored).toEqual(expect.arrayContaining(['memory_search', 'web_fetch', 'web_search']));
}, 20_000);

async function start(directory: string, folder: string) {
  const { createServer } = await import('../server.js');
  const { PimoteConversationManager } = await import('../conversation-manager.js');
  const { FileConversationMetadataStore } = await import('../conversation-metadata.js');
  const { UserProfiles } = await import('../user-profiles.js');
  const { models, faux } = provider();
  const config = {
    roots: [directory],
    managerRoot: join(directory, 'manager'),
    idleTimeout: 60_000,
    bufferSize: 10,
    port: 0,
    agents: {
      model: 'fixture/chat',
      memoryModel: 'fixture/chat',
      decision: 'fixture/decision',
      embedding: { model: 'fixture', dimensions: 3 },
      memory: { idleFlushMs: 0, dreamEnabled: false },
      recall: { timeoutMs: 30_000, maxDepth: 0 },
    },
  };
  const agents = new AgentService({
    config: () => config,
    models,
    embedder: { embed: async (input) => vector(input), embedBatch: async (inputs) => inputs.map(vector) },
  });
  const push = {} as never;
  const manager = await PimoteConversationManager.create(config, push, { agents, agentFolders: async () => [folder] });
  const metadata = new FileConversationMetadataStore(join(directory, 'metadata.json'));
  await metadata.initialize();
  const server = await createServer(
    config,
    manager,
    {} as never,
    push,
    metadata,
    undefined,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new UserProfiles(join(directory, 'profiles.json')),
  );
  const port = await server.start(0, '127.0.0.1');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=continuity`);
  const frames: Array<{ id?: string; type: string; success?: boolean; data?: { conversationId: string } }> = [];
  socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await once(socket, 'open');

  async function request(command: PimoteCommand) {
    frames.length = 0;
    const id = randomUUID();
    socket.send(JSON.stringify({ id, ...command }));
    const response = await vi.waitUntil(() => frames.find((frame) => frame.id === id), { timeout: 10_000 });
    expect(response).toMatchObject({ success: true });
    return response.data;
  }
  return {
    async open(conversationId?: string) {
      const data = await request({ type: 'open_conversation', ...(conversationId ? { conversationId } : { workspacePath: folder }) });
      expect(data).toMatchObject({ conversationId: conversationId ?? expect.any(String), meta: { durable: true } });
      return data!.conversationId;
    },
    frames,
    async submit(conversationId: string, message: string, respond: FauxResponseFactory) {
      const step: FauxResponseFactory = async (...args) => {
        const response = await respond(...args);
        if (response.stopReason === 'toolUse') {
          faux.appendResponses([step]);
        }
        return response;
      };
      faux.setResponses([step]);
      await request({ type: 'submit_chat_message', conversationId, message, delivery: 'followUp', clientMessageId: randomUUID() });
      await vi.waitUntil(() => frames.some((frame) => frame.type === 'agent_end'), { timeout: 10_000 });
    },
    async close() {
      socket.terminate();
      await server.close();
      await manager.dispose();
    },
  };
}

it('recalls an evicted source through Second Brain after reconnecting to a restarted Agent server', async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), 'pimote-agent-'));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  vi.stubEnv('PI_CODING_AGENT_DIR', join(directory, 'pi'));
  vi.stubEnv('XDG_STATE_HOME', directory);
  vi.stubEnv('XDG_CONFIG_HOME', directory);
  const folder = join(directory, 'archivist');
  await mkdir(folder);
  await writeFile(join(folder, 'SOUL.md'), soul);
  await writeFile(join(directory, 'AGENTS.md'), inherited);
  await writeFile(join(folder, 'AGENTS.md'), inherited);
  const prepare = AgentResources.prototype.prepare;
  vi.spyOn(AgentResources.prototype, 'prepare').mockImplementation(async function (this: AgentResources, path) {
    const result = await prepare.call(this, path);
    result.settings = {
      ...result.settings,
      brain: { ...result.settings.brain, intake: { workerConcurrency: 0 } },
      recall: { ...result.settings.recall, dialogueTokens: 500 },
      context: { lowerTokens: 500, upperTokens: 3600, keepRecentTokens: 128 },
    };
    return result;
  });

  const padding = 'Leave room in the inventory sheet for last-minute replacements. Record weather and trail conditions separately. '.repeat(6);
  const note = `Field notes for the ${topic}.\n${padding}\n${fact}\n${padding}`;
  const pressure = 'Make a packing form for another trip.\n' + 'Include a line for each item, quantity, condition, and who packed it.\n'.repeat(210);
  const recent = 'Your new packing form is ready.';
  const first = await start(directory, folder);
  let id: string;
  let sourceId = '';
  try {
    id = await first.open();
    let working = '';
    await first.submit(id, note, ({ messages }) => {
      working = JSON.stringify(messages);
      return reply('Noted.');
    });
    expect(working).toContain(soul);
    expect(working).not.toContain(inherited);
    expect(working).toContain(fact);
    let searchId: string | undefined;
    let searches = 0;
    await first.submit(id, 'Check whether the field note is on file.', ({ messages }) => {
      if (searchId) {
        sourceId = memoryChunks(messages, searchId, 'unprocessed').find((chunk) => chunk.content.includes(topic))?.id ?? '';
      }
      if (sourceId || ++searches > 10) {
        return reply('Checked.');
      }
      const call = fauxToolCall('memory_search', { query: topic });
      searchId = call.id;
      return reply(call, { stopReason: 'toolUse' });
    });
    expect(sourceId, 'The original note should be searchable before shutdown').toBeTruthy();
    await first.submit(id, pressure, ({ messages }) => {
      working = messages.map((m) => contentText(m.content)).join('\n');
      return reply(recent);
    });
    expect(working).toContain(pressure.trim());
    expect(working).not.toContain(locker);
  } finally {
    await first.close();
  }

  const next = await start(directory, folder);
  try {
    await next.open(id);
    expect(JSON.stringify(next.frames.find((frame) => frame.type === 'full_resync'))).toContain(recent);
    let beforeRead = '';
    let evidence = '';
    let readId: string | undefined;
    let rounds = 0;
    await next.submit(id, question, ({ messages }) => {
      if (readId) {
        evidence = memoryChunks(messages, readId, 'chunks').find((chunk) => chunk.id === sourceId)?.content ?? '';
        return reply(evidence.includes(fact) ? locker : 'Not found.');
      }
      beforeRead += messages.map((m) => contentText(m.content)).join('\n');
      const pointer = messages.some((m) => m.role === 'user' && contentText(m.content).includes(sourceId));
      if (!pointer) {
        // Passive recall can arrive after the first model request; tool rounds provide another boundary.
        if (++rounds > 10) {
          return reply('No memory pointer arrived.');
        }
        return reply(fauxToolCall('memory_get_node', { id: 'article:unrelated' }), { stopReason: 'toolUse' });
      }
      const call = fauxToolCall('memory_get_evidence', { ids: [sourceId] });
      readId = call.id;
      return reply(call, { stopReason: 'toolUse' });
    });
    expect(beforeRead).toContain(question);
    expect(beforeRead).not.toContain(locker);
    expect(readId, 'Passive recall should surface a pointer to the original note').toBeDefined();
    expect(evidence).toContain(fact);
    expect(next.frames).toContainEqual(
      expect.objectContaining({
        type: 'message_end',
        message: expect.objectContaining({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ text: locker })]) }),
      }),
    );
  } finally {
    await next.close();
  }
}, 30_000);
