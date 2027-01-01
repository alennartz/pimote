import type { ExternalHarnessSession } from '@pimote/sdk/pimote';
import { raceSignal } from './concurrency.js';
import type { ExternalConversationPreferences } from './external-conversation-storage.js';

async function restoreChoice(setting: ExternalHarnessSession['models'], id: string | undefined, label: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const selection = setting?.snapshot();
  if (!id || !setting || !selection || selection.current.id === id || !selection.available.some((choice) => choice.id === id)) {
    return;
  }
  try {
    await raceSignal(setting.select(id), signal);
  } catch (error) {
    signal.throwIfAborted();
    console.warn(`[ExternalConversations] Could not restore the saved ${label}:`, error);
  }
}

export async function applyInitialPreferences(runtime: ExternalHarnessSession, preferences: ExternalConversationPreferences, signal: AbortSignal): Promise<void> {
  async function apply(setting: ExternalHarnessSession['models'], id: string | undefined, label: string) {
    signal.throwIfAborted();
    const selection = setting?.snapshot();
    if (!setting || !selection || !id || selection.current.id === id) {
      return;
    }
    if (selection.available.some((choice) => choice.id === id)) {
      await raceSignal(setting.select(id), signal);
      if (setting.snapshot()?.current.id === id) {
        return;
      }
    }
    throw new Error(`The harness could not select ${label} "${id}". Choose a default model in Pimote settings.`);
  }
  await apply(runtime.models, preferences.modelId, 'model');
  await apply(runtime.thinking, preferences.thinkingLevel, 'thinking level');
}

export async function restoreExternalPreferences(runtime: ExternalHarnessSession, preferences: ExternalConversationPreferences, signal: AbortSignal): Promise<void> {
  await restoreChoice(runtime.models, preferences.modelId, 'model', signal);
  await restoreChoice(runtime.thinking, preferences.thinkingLevel, 'thinking level', signal);
}
