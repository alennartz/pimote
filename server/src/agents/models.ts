import { mkdir } from 'node:fs/promises';
import { clampThinkingLevel } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai/models';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AgentSettings } from '@pimote/p-agents';
import type { Embedder } from '@pimote/p-agents/embedded';
import type { PimoteConfig } from '../config.js';
import { readAgentConfig } from './config.js';
import { SharedEmbeddings } from './embeddings.js';

// Pi extensions can attach providers and quota enforcement in session_start. Keep their
// owner alive without loading resources from an Agent's repository or writing Pi history.
export async function openProviderHost(modelRuntime: ModelRuntime) {
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, getAgentDir, SessionManager } = await import('@earendil-works/pi-coding-agent');
  const agentDir = getAgentDir();
  await mkdir(agentDir, { recursive: true });
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, sessionManager }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        resourceLoaderOptions: { noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true },
      });
      const result = await createAgentSessionFromServices({ services, sessionManager, noTools: 'all' });
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { cwd: agentDir, agentDir, sessionManager: SessionManager.inMemory(agentDir) },
  );
  try {
    const failures = runtime.services.resourceLoader.getExtensions().errors.map(({ path }) => path);
    await runtime.session.bindExtensions({
      onError: ({ extensionPath }) => {
        failures.push(extensionPath);
      },
    });
    if (failures.length || runtime.diagnostics.some((diagnostic) => diagnostic.type === 'error')) {
      const source = failures.length ? ` (${failures.join(', ')})` : '';
      throw new Error(`Could not initialize Pi extensions${source}. Check the global Pi extension configuration and restart Pimote.`);
    }
    return () => runtime.dispose();
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

const defaultModel = 'openai/gpt-6-luna:high';
const defaultDecision = 'typesafe/jev-latest';

function reference(value: string) {
  const slash = value.indexOf('/');
  if (slash < 1 || slash === value.length - 1) {
    throw new Error('Agent models require provider/model[:thinkingLevel].');
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

function thinkingLevel(level: string): level is ModelThinkingLevel {
  return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level);
}

async function resolveModels(models: Models, config: NonNullable<PimoteConfig['agents']>) {
  const catalogs = new Map<string, ReturnType<Models['getAllAvailable']>>();
  async function requireModel(provider: string, modelId: string, kind: 'chat' | 'classifier', field: string) {
    const name = `${provider}/${modelId}`;
    const model = models.getModelOfType(kind, provider, modelId);
    if (!model) {
      throw new Error(`Unknown Agent ${kind} model ${name}. Configure agents.${field} or enable its provider in Pi.`);
    }
    let catalog = catalogs.get(provider);
    if (!catalog) {
      catalog = models.getAllAvailable(provider).then(async (available) => {
        // Catalog eligibility alone does not resolve expiring OAuth credentials.
        if (!available.length || !(await models.getAuth(provider))) {
          return [];
        }
        return available;
      });
      catalogs.set(provider, catalog);
    }
    const available = await catalog.catch(() => []);
    if (!available.some((entry) => entry.id === modelId && (entry.type ?? 'chat') === kind)) {
      throw new Error(`Agent model ${name} is unavailable. Sign in to ${provider} in Pi, check provider access or change agents.${field}.`);
    }
  }
  async function chat(value: string, field: string) {
    const { provider, modelId } = reference(value);
    const colon = modelId.lastIndexOf(':');
    const effort = modelId.slice(colon + 1);
    const explicit = colon > 0 && thinkingLevel(effort) && !models.getModel(provider, modelId);
    const id = explicit ? modelId.slice(0, colon) : modelId;
    await requireModel(provider, id, 'chat', field);
    const model = models.getModel(provider, id);
    if (!model) {
      throw new Error(`Agent model ${value} is no longer registered.`);
    }
    return { provider, model: id, thinkingLevel: clampThinkingLevel(model, explicit ? effort : 'high') };
  }
  const selected = await chat(config.model ?? defaultModel, 'model');
  const memory = await chat(config.memoryModel ?? defaultModel, 'memoryModel');
  const dream = config.dreamModel ? await chat(config.dreamModel, 'dreamModel') : memory;
  const decision = reference(config.decision ?? defaultDecision);
  await requireModel(decision.provider, decision.modelId, 'classifier', 'decision');
  return { selected, memory, dream, decision };
}

interface AgentResourceOptions {
  config: () => PimoteConfig;
  models?: Models | (() => Models);
  openProviders?: () => Promise<() => Promise<void>>;
  embedder?: Embedder;
}

export class AgentResources {
  private readonly embeddings: SharedEmbeddings;
  private providers?: Promise<() => Promise<void>>;

  constructor(private readonly options: AgentResourceOptions) {
    this.embeddings = new SharedEmbeddings(options.embedder);
  }

  async prepare(folder: string) {
    const global = this.options.config().agents ?? {};
    const local = await readAgentConfig(folder);
    if (!global.embedding) {
      throw new Error(
        'Agents require embeddings. Configure agents.embedding in Pimote config.json, e.g. {"model":"local","dimensions":384} for on-demand Granite, or set up an external service.',
      );
    }
    if (this.options.openProviders) {
      this.providers ??= this.options.openProviders().catch((error: unknown) => {
        this.providers = undefined;
        throw error;
      });
      await this.providers;
    }
    const models = typeof this.options.models === 'function' ? this.options.models() : this.options.models;
    if (!models) {
      throw new Error('Agents require the authenticated Pi model runtime.');
    }
    const { selected, memory, dream, decision } = await resolveModels(models, { ...global, ...local });
    const embedder = await this.embeddings.get(folder, global.embedding);
    const settings: AgentSettings = {
      model: { provider: selected.provider, modelId: selected.model },
      thinkingLevel: selected.thinkingLevel,
      decision,
      brain: { model: memory, dreamModel: dream, embedder, embedderOwnership: 'host', embeddingDimensions: global.embedding.dimensions },
    };
    return { models, settings, global, local };
  }

  async close() {
    try {
      await this.embeddings.close();
    } finally {
      const closeProviders = await this.providers;
      await closeProviders?.();
    }
  }
}
