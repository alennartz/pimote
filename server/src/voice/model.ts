import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import { clampThinkingLevel } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai/models';
import { chatReference } from '../model-reference.js';

export async function resolveVoiceModel(models: Models, value: string, current: ModelThinkingLevel, lifetime: AbortSignal) {
  try {
    const { provider, modelId, effort } = chatReference(models, value);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
    const catalog = await models.getAllAvailable(provider, { signal });
    const model = models.getModel(provider, modelId);
    if (!model || !catalog.some((entry) => entry.id === modelId && (entry.type ?? 'chat') === 'chat') || !(await models.getAuth(model, { signal }))) {
      throw new Error('Unavailable voice model');
    }
    signal.throwIfAborted();
    return { model, thinkingLevel: clampThinkingLevel(model, effort ?? current) };
  } catch {
    if (!lifetime.aborted) {
      console.warn(`[voice] Cannot use defaultVoiceModel ${value}; keeping the resident model`);
    }
    return undefined;
  }
}
