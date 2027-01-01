import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../config.js';
import { parseLocalAgentConfig } from './config.js';
import { AgentResources, openProviderHost } from './models.js';

let root: string;
let runtime: ModelRuntime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agent-models-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'));
  vi.stubEnv('TYPESAFE_API_KEY', '');
  await mkdir(join(root, 'pi', 'extensions'), { recursive: true });
  await mkdir(join(root, '.pimote', 'agent'), { recursive: true });
  runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  await runtime.setRuntimeApiKey('openai', 'offline');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await runtime.dispose();
  await rm(root, { recursive: true, force: true });
});

function fixture(model = 'local') {
  const embedding = { model, dimensions: 384 };
  const config = parseConfig(JSON.stringify({ roots: [root], agents: { embedding } }));
  const embedder = { embed: async () => [], embedBatch: async () => [], close: vi.fn(async () => {}) };
  return { config: () => config, models: runtime, embedder };
}

it('starts the shared Pi provider hooks once, then resolves folder chat and independent background models', async () => {
  await writeFile(
    join(root, 'pi', 'extensions', 'provider.ts'),
    `
    export default function(pi) {
      pi.on('session_start', () => {
        pi.registerProvider('private', {
          api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'offline',
          models: [{id: 'org/custom', name: 'Custom', reasoning: false, input: ['text'], contextWindow: 65536, maxTokens: 1024, cost: {input: 1, output: 1, cacheRead: 1, cacheWrite: 1}}],
        });
      });
      pi.on('session_shutdown', () => pi.unregisterProvider('private'));
    }
  `,
  );
  await runtime.setRuntimeApiKey('typesafe', 'offline');
  const second = join(root, 'second');
  await mkdir(join(second, '.pimote', 'agent'), { recursive: true });
  await writeFile(join(root, '.pimote', 'agent.json'), JSON.stringify({ model: 'private/org/custom', dreamModel: 'openai/gpt-6-luna:low' }));
  const options = fixture();
  const openProviders = vi.fn(() => openProviderHost(runtime));
  const resources = new AgentResources({ ...options, openProviders });
  try {
    const [first, other] = await Promise.all([resources.prepare(root), resources.prepare(second)]);
    expect(openProviders).toHaveBeenCalledOnce();
    expect(first.models).toBe(runtime);
    expect(first.settings).toMatchObject({
      model: { provider: 'private', modelId: 'org/custom' },
      thinkingLevel: 'off',
      brain: {
        model: { provider: 'openai', model: 'gpt-6-luna', thinkingLevel: 'high' },
        dreamModel: { provider: 'openai', model: 'gpt-6-luna', thinkingLevel: 'low' },
        embedder: options.embedder,
        embedderOwnership: 'host',
      },
    });
    expect(other.settings).toMatchObject({ model: { provider: 'openai', modelId: 'gpt-6-luna' }, brain: { embedder: options.embedder } });
  } finally {
    await resources.close();
  }
  expect(options.embedder.close).toHaveBeenCalledOnce();
  expect(runtime.getProvider('private')).toBeUndefined();
});

it('inherits each working context, capture and recall option independently, including automatic overrides', async () => {
  await runtime.setRuntimeApiKey('typesafe', 'offline');
  const options = fixture();
  const config = options.config();
  config.agents = {
    ...config.agents,
    context: { limit: 32_000, strict: true, verbatimExchanges: 4 },
    memory: { enabled: true, idleFlushMs: 120_000, dreamIdleMinutes: 15 },
    recall: { timeoutMs: 1200, maxDepth: 3, maxHints: 1 },
    memoryModel: 'openai/gpt-6-luna:low',
    dreamModel: 'unavailable/override',
  };
  const resources = new AgentResources(options);
  try {
    await writeFile(
      join(root, '.pimote', 'agent.json'),
      JSON.stringify({
        context: { limit: 'firstTier', strict: false, compactedExchanges: 0 },
        memory: { idleFlushMs: 0 },
        recall: { maxDepth: 0, maxHints: 'auto' },
        dreamModel: 'memoryModel',
      }),
    );
    const { settings } = await resources.prepare(root);
    expect(settings.context).toEqual({ limit: 'firstTier', strict: false, verbatimExchanges: 4, compactedExchanges: 0 });
    expect(settings.recall).toEqual({ timeoutMs: 1200, maxDepth: 0 });
    expect(settings.capture).toMatchObject({ idleFlushMs: 0 });
    expect(settings.brain).toMatchObject({ dream: { enabled: true, idleTimeoutMinutes: 15 }, dreamModel: { thinkingLevel: 'low' } });
    await writeFile(join(root, '.pimote', 'agent.json'), JSON.stringify({ memory: { dreamEnabled: false } }));
    expect((await resources.prepare(root)).settings).toMatchObject({ brain: { dream: { enabled: false } }, recall: { maxHints: 1 } });
  } finally {
    await resources.close();
  }
});

it('needs no embeddings or memory providers when disabled but still resolves the commitment classifier', async () => {
  const config = parseConfig(JSON.stringify({ roots: [root], agents: { memoryModel: 'unavailable/model', memory: { enabled: false } } }));
  const resources = new AgentResources({ config: () => config, models: runtime });
  try {
    await expect(resources.prepare(root)).rejects.toThrow(/Sign in to typesafe/);
    await runtime.setRuntimeApiKey('typesafe', 'offline');
    expect((await resources.prepare(root)).settings.brain).toBe(false);
    await writeFile(join(root, '.pimote', 'agent.json'), JSON.stringify({ memory: { enabled: true } }));
    await expect(resources.prepare(root)).rejects.toThrow(/embedding/);
  } finally {
    await resources.close();
  }
});

it('rejects unsupported or out-of-range policies in server and folder settings', () => {
  for (const agents of [
    { subagents: { maxDepth: 0 } },
    { subagents: { maxConcurrent: 1.5 } },
    { context: { limit: 0 } },
    { context: { compactedExchanges: -1 } },
    { context: { verbatimExchanges: 0 } },
    { memory: { idleFlushMs: -1 } },
    { memory: { dreamIdleMinutes: 0 } },
    { memory: { embedding: {} } },
    { recall: { maxHints: 0 } },
    { recall: { timeoutMs: 2_147_483_648 } },
    { recall: { maxDepth: -1 } },
    { web: 'on' },
    { codemode: false },
  ]) {
    expect(() => parseConfig(JSON.stringify({ roots: [root], agents }))).toThrow(/Invalid config agents/);
    expect(() => parseLocalAgentConfig(agents)).toThrow(/Invalid Agent settings/);
  }
});

it('fails closed on missing classifier auth, allows retry, and refuses mismatched vector spaces on reopen', async () => {
  const resources = new AgentResources(fixture());
  await expect(resources.prepare(root)).rejects.toThrow(/Sign in to typesafe/);
  await runtime.setRuntimeApiKey('typesafe', 'offline');
  await resources.prepare(root);
  await resources.close();
  const compatible = new AgentResources(fixture('llama'));
  await compatible.prepare(root);
  await compatible.close();
  const incompatible = new AgentResources(fixture('different-384'));
  await expect(incompatible.prepare(root)).rejects.toThrow(/different or unknown embedding model/);
  await incompatible.close();
});

it('checks the external embedder once, retries after setup and keeps credentials out of errors', async () => {
  await runtime.setRuntimeApiKey('typesafe', 'offline');
  let requests = 0;
  await using server = createServer((request, response) => {
    requests++;
    response.setHeader('content-type', 'application/json');
    if (request.headers.authorization !== 'Bearer correct') {
      response.writeHead(401).end(JSON.stringify({ error: { message: `Invalid key: ${request.headers.authorization}` } }));
      return;
    }
    response.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test server address');
  }
  const apiKeyFile = join(root, 'key');
  const embedding = { model: 'test', dimensions: 2, baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyFile };
  const config = parseConfig(JSON.stringify({ roots: [root], agents: { embedding } }));
  const resources = new AgentResources({ models: runtime, config: () => config });
  await writeFile(apiKeyFile, 'incorrect-secret');
  await expect(resources.prepare(root)).rejects.toThrow(/^(?!.*incorrect-secret).*agents.embedding/);
  await writeFile(apiKeyFile, 'correct');
  await resources.prepare(root);
  await resources.prepare(root);
  expect(requests).toBe(2);
  await resources.close();
});

it('never accepts embedding endpoints or executable approval from a cloned Agent', async () => {
  const resources = new AgentResources(fixture());
  for (const setting of [{ embedding: { model: 'other', dimensions: 384 } }, { trustedExtras: { [root]: 'fake' } }]) {
    await writeFile(join(root, '.pimote', 'agent.json'), JSON.stringify(setting));
    await expect(resources.prepare(root)).rejects.toThrow(/Invalid Agent settings/);
  }
  await resources.close();
});
