import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import { HARNESS_DEFAULT_MODEL_ID, resolvePimoteDefault } from '../../shared/dist/index.js';
import type { DefaultModelConfig, HarnessModelInfo, ConversationHarnessDescriptor } from '../../shared/dist/index.js';
import { describeHarnesses as describeHarnessDescriptors, NATIVE_HARNESS_ID } from './conversation-features.js';

export interface HarnessModelCatalogOptions {
  stateDirectory: string;
  modelRuntime?: Pick<ModelRuntime, 'getAvailableSnapshot'>;
}

export interface HarnessModelRecordInput {
  id: string;
  name: string;
  provider?: string;
  availableThinkingLevels?: ReadonlyArray<string>;
}

interface PersistedHarnessModels {
  version: 1;
  harnesses: Record<string, Array<HarnessModelInfo>>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeModels(harnessId: string, models: ReadonlyArray<HarnessModelRecordInput>): Array<HarnessModelInfo> {
  const seen = new Set<string>();
  const normalized: Array<HarnessModelInfo> = [];
  for (const model of models) {
    if (!model || typeof model.id !== 'string') {
      continue;
    }
    const id = model.id.trim();
    if (!id) {
      continue;
    }
    const provider = typeof model.provider === 'string' && model.provider.trim() ? model.provider.trim() : harnessId;
    const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : id;
    const key = `${provider}\0${id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const levels = model.availableThinkingLevels;
    normalized.push({ provider, id, name, ...(Array.isArray(levels) && { availableThinkingLevels: levels.filter((level) => typeof level === 'string' && level.trim()) }) });
  }
  return normalized;
}

function modelsEqual(a: ReadonlyArray<HarnessModelInfo> | undefined, b: ReadonlyArray<HarnessModelInfo>): boolean {
  if (!a) {
    return b.length === 0;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (
      a[index].provider !== b[index].provider ||
      a[index].id !== b[index].id ||
      a[index].name !== b[index].name ||
      JSON.stringify(a[index].availableThinkingLevels) !== JSON.stringify(b[index].availableThinkingLevels)
    ) {
      return false;
    }
  }
  return true;
}

function parsePersistedHarnessMap(raw: unknown): Map<string, Array<HarnessModelInfo>> {
  const map = new Map<string, Array<HarnessModelInfo>>();
  if (!isObject(raw)) {
    return map;
  }
  const source = 'harnesses' in raw && isObject(raw.harnesses) ? raw.harnesses : raw;
  for (const [harnessId, entries] of Object.entries(source)) {
    if (harnessId === 'version' || harnessId === NATIVE_HARNESS_ID || !Array.isArray(entries)) {
      continue;
    }
    const inputs: Array<HarnessModelRecordInput> = [];
    for (const entry of entries) {
      if (!isObject(entry) || !('id' in entry) || typeof entry.id !== 'string') {
        continue;
      }
      inputs.push({
        id: entry.id,
        availableThinkingLevels: 'availableThinkingLevels' in entry && Array.isArray(entry.availableThinkingLevels) ? entry.availableThinkingLevels : undefined,
        name: 'name' in entry && typeof entry.name === 'string' ? entry.name : entry.id,
        provider: 'provider' in entry && typeof entry.provider === 'string' ? entry.provider : undefined,
      });
    }
    const normalized = normalizeModels(harnessId, inputs);
    if (normalized.length > 0) {
      map.set(harnessId, normalized);
    }
  }
  return map;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Harness model probe timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class HarnessModelCatalog {
  private readonly filePath: string;
  private readonly modelRuntime?: Pick<ModelRuntime, 'getAvailableSnapshot'>;
  private readonly cached = new Map<string, Array<HarnessModelInfo>>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: HarnessModelCatalogOptions) {
    this.filePath = join(options.stateDirectory, 'harness-models.json');
    this.modelRuntime = options.modelRuntime;
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      const loaded = parsePersistedHarnessMap(parsed);
      this.cached.clear();
      for (const [harnessId, models] of loaded) {
        this.cached.set(harnessId, models);
      }
    } catch {
      // Ignore corrupt cache files and start with an empty cache.
    }
  }

  async record(harnessId: string, models: ReadonlyArray<HarnessModelRecordInput>): Promise<boolean> {
    if (!harnessId || harnessId === NATIVE_HARNESS_ID) {
      return false;
    }
    const normalized = normalizeModels(harnessId, models);
    const existing = this.cached.get(harnessId);
    for (const model of normalized) {
      if (!model.availableThinkingLevels && existing) {
        const cached = existing.find(({ id, provider }) => id === model.id && provider === model.provider);
        if (cached?.availableThinkingLevels) {
          model.availableThinkingLevels = cached.availableThinkingLevels;
        }
      }
    }
    if (modelsEqual(existing, normalized)) {
      return false;
    }

    if (normalized.length === 0) {
      this.cached.delete(harnessId);
    } else {
      this.cached.set(harnessId, normalized);
    }

    await this.save();
    return true;
  }

  modelsFor(harnessId: string): Array<HarnessModelInfo> {
    if (harnessId === NATIVE_HARNESS_ID) {
      if (!this.modelRuntime) {
        return [];
      }
      try {
        return this.modelRuntime.getAvailableSnapshot().map((model) => ({
          provider: model.provider,
          id: model.id,
          name: model.name,
          availableThinkingLevels: getSupportedThinkingLevels(model),
        }));
      } catch {
        return [];
      }
    }
    return (this.cached.get(harnessId) ?? []).map((model) => ({ ...model }));
  }

  private externalChoices(harness: ExternalHarness): Array<HarnessModelInfo> {
    const models = this.modelsFor(harness.id);
    if (harness.supportsDefaultModel) {
      models.push({ provider: harness.id, id: HARNESS_DEFAULT_MODEL_ID, name: 'Harness default', availableThinkingLevels: [] });
    }
    return models;
  }

  allModels(harnesses: ReadonlyArray<ExternalHarness>): Array<HarnessModelInfo & { harnessId: string; harnessLabel: string }> {
    const result: Array<HarnessModelInfo & { harnessId: string; harnessLabel: string }> = [];
    for (const model of this.modelsFor(NATIVE_HARNESS_ID)) {
      result.push({ ...model, harnessId: NATIVE_HARNESS_ID, harnessLabel: 'Pi' });
    }
    for (const harness of harnesses) {
      for (const model of this.externalChoices(harness)) {
        result.push({ ...model, harnessId: harness.id, harnessLabel: harness.label });
      }
    }
    return result;
  }

  describeHarnesses(harnesses: ReadonlyArray<ExternalHarness>, defaultHarnessId?: string): Array<ConversationHarnessDescriptor> {
    const modelsByHarness = new Map<string, ReadonlyArray<HarnessModelInfo>>();
    modelsByHarness.set(NATIVE_HARNESS_ID, this.modelsFor(NATIVE_HARNESS_ID));
    for (const harness of harnesses) {
      modelsByHarness.set(harness.id, this.externalChoices(harness));
    }
    const descriptors = describeHarnessDescriptors(harnesses, modelsByHarness, defaultHarnessId);
    if (!defaultHarnessId || !descriptors.some(({ id }) => id === defaultHarnessId)) {
      const fallback = resolvePimoteDefault(undefined, descriptors);
      if (fallback && fallback.harnessId !== NATIVE_HARNESS_ID) {
        return describeHarnessDescriptors(harnesses, modelsByHarness, fallback.harnessId);
      }
    }
    return descriptors;
  }

  defaultModel(harnesses: ReadonlyArray<ExternalHarness>, configured?: DefaultModelConfig, harnessId?: string): DefaultModelConfig {
    const descriptors = this.describeHarnesses(harnesses).filter(({ id }) => !harnessId || harnessId === id);
    if (harnessId && harnessId !== configured?.harnessId) {
      configured = undefined;
    }
    if (configured && !descriptors.some(({ id }) => id === configured.harnessId)) {
      throw new Error(`Default harness "${configured.harnessId}" is unavailable. Choose a default model in Pimote settings.`);
    }
    const selection = resolvePimoteDefault(configured, descriptors);
    if (!selection) {
      throw new Error('No models available. Configure a default model in Pimote settings.');
    }
    return selection;
  }

  async probeHarnesses(harnesses: ReadonlyArray<ExternalHarness>, onChanged?: () => void): Promise<void> {
    const tasks = harnesses.map(async (harness) => {
      if (typeof harness.listModels !== 'function') {
        return;
      }
      try {
        const discovered = await withTimeout(harness.listModels(), DEFAULT_PROBE_TIMEOUT_MS);
        if (!Array.isArray(discovered) || discovered.length === 0) {
          return;
        }
        const changed = await this.record(harness.id, discovered);
        if (changed) {
          onChanged?.();
        }
      } catch {
        // One slow or failing harness probe must not block startup or other harnesses.
      }
    });
    await Promise.allSettled(tasks);
  }

  private save(): Promise<void> {
    const payload: PersistedHarnessModels = {
      version: 1,
      harnesses: Object.fromEntries([...this.cached.entries()].map(([id, models]) => [id, models.map((model) => ({ ...model }))])),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;

    const nextWrite = this.writeQueue.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, serialized, 'utf8');
        await rename(tmpPath, this.filePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    });

    this.writeQueue = nextWrite.catch(() => undefined);
    return nextWrite;
  }
}
