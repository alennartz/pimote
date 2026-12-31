import type { DefaultModelConfig, ConversationHarnessDescriptor } from './protocol.js';

export const HARNESS_DEFAULT_MODEL_ID = '@pimote/harness-default';

export function modelEfforts(selection: DefaultModelConfig, harnesses: ReadonlyArray<ConversationHarnessDescriptor>): ReadonlyArray<string> {
  const model = harnesses
    .find(({ id }) => id === selection.harnessId)
    ?.models?.find(({ id, provider }) => id === selection.modelId && (!selection.provider || selection.provider === provider));
  return model?.availableThinkingLevels ?? (selection.harnessId === 'pi' ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : []);
}

export function resolvePimoteDefault(configured: DefaultModelConfig | undefined, harnesses: ReadonlyArray<ConversationHarnessDescriptor>): DefaultModelConfig | undefined {
  let selection = configured;
  if (!selection) {
    const harness =
      harnesses.find(({ id, models }) => id === 'pi' && models?.length) ??
      harnesses.find(({ models }) => models?.length && models[0].id !== HARNESS_DEFAULT_MODEL_ID) ??
      harnesses.find(({ models }) => models?.length);
    const model = harness?.models?.[0];
    if (!harness || !model) {
      return undefined;
    }
    selection = { harnessId: harness.id, modelId: model.id, ...(model.provider && { provider: model.provider }) };
  }
  if (selection.thinkingLevel) {
    return selection;
  }
  const levels = modelEfforts(selection, harnesses);
  if (!levels.length) {
    return selection;
  }
  return { ...selection, thinkingLevel: levels.includes('medium') ? 'medium' : levels[0] };
}
