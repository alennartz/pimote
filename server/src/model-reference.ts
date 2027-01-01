import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';

export function reference(value: string) {
  const slash = value.indexOf('/');
  if (slash < 1 || slash === value.length - 1) {
    throw new Error('Expected provider/model[:thinkingLevel].');
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

function thinkingLevel(level: string): level is ModelThinkingLevel {
  return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level);
}

export function chatReference(models: Models, value: string) {
  const { provider, modelId } = reference(value);
  const colon = modelId.lastIndexOf(':');
  const effort = modelId.slice(colon + 1);
  // A registered model ID can itself contain a colon.
  if (colon > 0 && thinkingLevel(effort) && !models.getModel(provider, modelId)) {
    return { provider, modelId: modelId.slice(0, colon), effort };
  }
  return { provider, modelId };
}
