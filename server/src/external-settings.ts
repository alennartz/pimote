import type { ExternalHarnessSession } from '@pimote/sdk/pimote';
import { raceSignal } from './concurrency.js';
import type { ExternalSessionPreferences } from './external-session-storage.js';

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
    console.warn(`[ExternalSessions] Could not restore the saved ${label}:`, error);
  }
}

export async function restoreExternalPreferences(runtime: ExternalHarnessSession, preferences: ExternalSessionPreferences, signal: AbortSignal): Promise<void> {
  await restoreChoice(runtime.models, preferences.modelId, 'model', signal);
  await restoreChoice(runtime.thinking, preferences.thinkingLevel, 'thinking level', signal);
}
