import type { ExtensionFactory, LoadExtensionsResult, SessionManager } from '@earendil-works/pi-coding-agent';
import type { SubagentPresentationProvider, SubagentTurnSource, SubagentTurnStartSource } from '@pimote/sdk/subagents';
import type { SessionChangeRecorder } from './recorder.js';

const EXTENSION_PATH = '<inline:session-change-history>';

type Recorder = Pick<SessionChangeRecorder, 'ensureBaseline' | 'ensureChildBaseline' | 'capture'>;
type RuntimeSession = Pick<SessionManager, 'getSessionId' | 'getCwd' | 'getSessionFile'>;

type ProviderBinding = {
  readonly provider: SubagentPresentationProvider;
  readonly active: { value: boolean };
  readonly unsubscribe: Array<() => void>;
};

type RuntimeState = { draining: boolean; closed: boolean; binding?: ProviderBinding };

export interface ChangeHistoryRuntime {
  readonly extension: ExtensionFactory;
  replaceProvider(provider: SubagentPresentationProvider | undefined): void;
  close(): void;
}

export function prioritizeChangeHistoryExtension(result: LoadExtensionsResult): LoadExtensionsResult {
  const extension = result.extensions.find((item) => item.path === EXTENSION_PATH);
  return extension ? { ...result, extensions: [extension, ...result.extensions.filter((item) => item !== extension)] } : result;
}

async function record(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    console.warn('[session-change-history] Boundary failed:', error);
  }
}

export function createChangeHistoryRuntime(recorder: Recorder, session: RuntimeSession): ChangeHistoryRuntime {
  const rootId = session.getSessionId();
  const sessionFilePath = session.getSessionFile();
  const cwd = session.getCwd();
  const root = sessionFilePath ? { cwd, sessionFilePath } : { cwd };
  const state: RuntimeState = { draining: false, closed: false };

  function unbindProvider(): void {
    const binding = state.binding;
    state.binding = undefined;
    if (!binding) {
      return;
    }
    binding.active.value = false;
    for (const unsubscribe of binding.unsubscribe) {
      try {
        unsubscribe();
      } catch (error) {
        console.warn('[session-change-history] Child subscription cleanup failed:', error);
      }
    }
  }

  function subscribeProvider(provider: SubagentPresentationProvider): void {
    const binding: ProviderBinding = { provider, active: { value: true }, unsubscribe: [] };
    state.binding = binding;
    try {
      if (provider.subscribeTurnEnd) {
        binding.unsubscribe.push(
          provider.subscribeTurnEnd(async (source: SubagentTurnSource) => {
            if (binding.active.value) {
              await record(() => recorder.capture(rootId, source, root));
            }
          }),
        );
      }
    } catch (error) {
      console.warn('[session-change-history] Child end subscription failed:', error);
    }
    try {
      if (provider.subscribeTurnStart) {
        binding.unsubscribe.push(
          provider.subscribeTurnStart(async (source: SubagentTurnStartSource) => {
            if (binding.active.value) {
              await record(() => recorder.ensureChildBaseline(rootId, source, root));
            }
          }),
        );
      }
    } catch (error) {
      console.warn('[session-change-history] Child start subscription failed:', error);
    }
  }

  const extension: ExtensionFactory = (pi) => {
    pi.on('session_start', () => {
      if (state.draining) {
        unbindProvider();
        state.draining = false;
      }
    });
    pi.on('session_shutdown', () => {
      state.draining = true;
    });
    pi.on('turn_start', async () => {
      await record(() => recorder.ensureBaseline(rootId, root.cwd, root.sessionFilePath));
    });
    pi.on('turn_end', async (event) => {
      const source = { sessionId: rootId, messageEntryId: event.messageEntryId };
      const persistedSource = sessionFilePath ? { ...source, sessionFile: sessionFilePath } : source;
      await record(() => recorder.capture(rootId, persistedSource, root));
    });
  };

  return {
    extension,
    replaceProvider(provider) {
      if (state.closed || provider === state.binding?.provider || (!provider && state.draining)) {
        return;
      }
      unbindProvider();
      if (provider) {
        subscribeProvider(provider);
      }
    },
    close() {
      if (state.closed) {
        return;
      }
      state.closed = true;
      unbindProvider();
    },
  };
}
