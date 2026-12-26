import type { DefaultModelConfig, SessionHarnessDescriptor } from './protocol.js';

export function modelEfforts(selection: DefaultModelConfig, harnesses: ReadonlyArray<SessionHarnessDescriptor>): ReadonlyArray<string> {
  const model = harnesses
    .find(({ id }) => id === selection.harnessId)
    ?.models?.find(({ id, provider }) => id === selection.modelId && (!selection.provider || selection.provider === provider));
  return model?.availableThinkingLevels ?? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
}

export function resolvePimoteDefault(configured: DefaultModelConfig | undefined, harnesses: ReadonlyArray<SessionHarnessDescriptor>): DefaultModelConfig | undefined {
  let selection = configured;
  if (!selection) {
    const harness = harnesses.find(({ id, models }) => id === 'pi' && models?.length) ?? harnesses.find(({ models }) => models?.length);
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
  return { ...selection, thinkingLevel: levels.includes('medium') ? 'medium' : (levels[0] ?? 'off') };
}
