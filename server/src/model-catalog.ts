import type { Models } from '@earendil-works/pi-ai/models';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { GetAvailableModelsCommand, ConversationState } from '../../shared/dist/index.js';

type Catalog = Models & Partial<Pick<ModelRuntime, 'getAvailableSnapshot'>>;

const catalogRefreshes = new WeakMap<Models, ReturnType<Models['refresh']>>();

function refreshModelCatalogs(runtime: Models) {
  const active = catalogRefreshes.get(runtime);
  if (active) {
    return active;
  }
  const refresh = runtime.refresh({ signal: AbortSignal.timeout(15_000) }).finally(() => catalogRefreshes.delete(runtime));
  catalogRefreshes.set(runtime, refresh);
  return refresh;
}

export function mapModel(model: unknown): ConversationState['model'] {
  if (typeof model !== 'object' || model === null || !('provider' in model) || typeof model.provider !== 'string' || !('id' in model) || typeof model.id !== 'string') {
    return null;
  }
  return {
    provider: model.provider,
    id: model.id,
    name: 'name' in model && typeof model.name === 'string' ? model.name : model.id,
  };
}

export async function availableModels(runtime: Catalog | undefined, catalog: GetAvailableModelsCommand['catalog']) {
  if (catalog === 'refresh' && runtime?.refresh) {
    await refreshModelCatalogs(runtime);
  }
  const models = catalog && runtime?.getAvailableSnapshot ? runtime.getAvailableSnapshot() : ((await runtime?.getAvailable?.()) ?? []);
  return models.map(mapModel).filter((model): model is NonNullable<typeof model> => model !== null);
}
