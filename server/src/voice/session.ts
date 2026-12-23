import { resolveCliModel } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from '../config.js';
import { createVoiceExtension } from './index.js';
import type { CreateVoiceExtensionOptions } from './index.js';

/** Build once per session runtime, using the current voice settings. */
export function createVoiceExtensionForSession(
  config: PimoteConfig,
  modelRuntime: ModelRuntime,
  getSession: () => AgentSession,
  interpreter?: CreateVoiceExtensionOptions['interpreter'],
): ExtensionFactory | undefined {
  if (!config.voice?.speechmuxSignalUrl || !config.voice?.speechmuxLlmWsUrl) {
    return undefined;
  }
  return createVoiceExtension({
    getSession,
    interpreter,
    defaultInterpreterModel: config.defaultInterpreterModel ?? '',
    resolveModelRef: async (ref) => {
      const result = resolveCliModel({ cliModel: ref, modelRuntime });
      if (!result.model) {
        if (result.error) {
          console.warn(`[voice] model ref '${ref}': ${result.error}`);
        }
        return undefined;
      }
      if (result.warning) {
        console.warn(`[voice] model ref '${ref}': ${result.warning}`);
      }
      return { model: result.model, thinkingLevel: result.thinkingLevel };
    },
  });
}
