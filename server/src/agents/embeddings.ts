import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Embedder } from '@pimote/p-agents/embedded';
import type { AgentEmbedding } from './config.js';

async function identity(config: AgentEmbedding) {
  const { resolveEmbeddingSelection, LOCAL_DEFAULT_EMBEDDING_MODEL, LLAMA_GRANITE_MODEL } = await import('@pimote/p-agents/embedded');
  const { model, dimensions } = resolveEmbeddingSelection({ ...config, hasExternalConfig: true });
  // Both approved Granite deployments use the same CLS-normalized vector space.
  return { model: model === LLAMA_GRANITE_MODEL ? LOCAL_DEFAULT_EMBEDDING_MODEL : model, dimensions };
}

async function checkIdentity(directory: string, config: AgentEmbedding) {
  const file = join(directory, 'embedding.json');
  const expected = await identity(config);
  const mismatch = new Error(
    'This Agent uses a different or unknown embedding model. Restore its original agents.embedding settings or re-embed its memory before changing vector spaces.',
  );
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
    if ((await readdir(directory)).includes('brain')) {
      throw mismatch;
    }
    return async () => writeFile(file, JSON.stringify(expected), { mode: 0o600, flag: 'wx' });
  }
  let prior: unknown;
  try {
    prior = JSON.parse(content);
  } catch {
    throw mismatch;
  }
  if (!isDeepStrictEqual(prior, expected)) {
    throw mismatch;
  }
  return undefined;
}

async function external(config: AgentEmbedding): Promise<Embedder> {
  if (!config.apiKeyFile || Boolean(config.baseUrl) === Boolean(config.endpointFile)) {
    throw new Error('Set agents.embedding.apiKeyFile and either baseUrl or endpointFile for the external embedding service.');
  }
  const { createConfiguredEmbedder, isLlamaEmbeddingModel } = await import('@pimote/p-agents/embedded');
  if (isLlamaEmbeddingModel(config.model)) {
    return createConfiguredEmbedder(config);
  }
  const apiKey = (await readFile(config.apiKeyFile, 'utf8')).trim();
  const baseUrl = config.endpointFile ? (await readFile(config.endpointFile, 'utf8')).trim() : config.baseUrl;
  if (!apiKey || !baseUrl) {
    throw new Error('Empty embedding key or endpoint');
  }
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid embedding endpoint');
  }
  return createConfiguredEmbedder({ ...config, apiKey, baseUrl });
}

async function openEmbedding(config: AgentEmbedding): Promise<Embedder> {
  const { isLocalEmbeddingModel, createConfiguredEmbedder } = await import('@pimote/p-agents/embedded');
  const local = isLocalEmbeddingModel(config.model);
  let embedder: Embedder | undefined;
  try {
    if (local) {
      const { ensureGranite } = await import('@pimote/p-agents/granite');
      await ensureGranite();
      embedder = createConfiguredEmbedder(config);
    } else {
      embedder = await external(config);
    }
    await embedder.embed('Pimote embedding readiness', AbortSignal.timeout(local ? 300_000 : 20_000));
    return embedder;
  } catch {
    await embedder?.close?.();
    throw new Error(
      local
        ? 'Agent embeddings unavailable. Check the Granite add-on download, model cache and agents.embedding settings.'
        : 'Agent embeddings unavailable. Check agents.embedding model, dimensions, apiKeyFile and baseUrl or endpointFile, and verify the service is running.',
    );
  }
}

export class SharedEmbeddings {
  private instance?: { config: AgentEmbedding; ready: Promise<Embedder> };

  constructor(private readonly injected?: Embedder) {}

  async get(folder: string, config: AgentEmbedding) {
    const saveIdentity = await checkIdentity(join(folder, '.pimote', 'agent'), config);
    if (this.instance && !isDeepStrictEqual(this.instance.config, config)) {
      throw new Error('Restart Pimote to apply changed agents.embedding settings.');
    }
    this.instance ??= {
      config,
      ready: this.injected
        ? Promise.resolve(this.injected)
        : openEmbedding(config).catch((error: unknown) => {
            this.instance = undefined;
            throw error;
          }),
    };
    const embedder = await this.instance.ready;
    await saveIdentity?.();
    return embedder;
  }

  async close() {
    await (await this.instance?.ready)?.close?.();
  }
}
