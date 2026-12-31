import type { ExtensionFactory, LoadExtensionsResult, SessionManager } from '@earendil-works/pi-coding-agent';
import type { SubagentPresentationProvider, SubagentTurnSource, SubagentTurnStartSource } from '@pimote/sdk/subagents';
import type { ConversationChangeRecorder } from './recorder.js';

const EXTENSION_PATH = '<inline:conversation-change-history>';

type Recorder = Pick<ConversationChangeRecorder, 'ensureBaseline' | 'ensureChildBaseline' | 'capture'>;
type RuntimeConversation = Pick<SessionManager, 'getSessionId' | 'getCwd' | 'getSessionFile' | 'getLeafId'>;

type ProviderBinding = {
  readonly provider: SubagentPresentationProvider;
  readonly active: { value: boolean };
  readonly unsubscribe: Array<() => void>;
};

type RuntimeState = { draining: boolean; closed: boolean; binding?: ProviderBinding };

export interface ChangeHistoryRuntime {
  readonly extension: ExtensionFactory;
  activate(): void;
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
    console.warn('[conversation-change-history] Boundary failed:', error);
  }
}

export function createChangeHistoryRuntime(recorder: Recorder, session: RuntimeConversation): ChangeHistoryRuntime {
  const state: RuntimeState = { draining: false, closed: false };
  let identity: { rootId: string; root: { cwd: string; sessionFilePath?: string } } | undefined;

  function getIdentity() {
    if (!identity) {
      const rootId = session.getSessionId();
      const sessionFilePath = session.getSessionFile();
      const cwd = session.getCwd();
      identity = { rootId, root: sessionFilePath ? { cwd, sessionFilePath } : { cwd } };
    }
    return identity;
  }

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
        console.warn('[conversation-change-history] Child subscription cleanup failed:', error);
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
              const { rootId, root } = getIdentity();
              await record(() => recorder.capture(rootId, source, root));
            }
          }),
        );
      }
    } catch (error) {
      console.warn('[conversation-change-history] Child end subscription failed:', error);
    }
    try {
      if (provider.subscribeTurnStart) {
        binding.unsubscribe.push(
          provider.subscribeTurnStart(async (source: SubagentTurnStartSource) => {
            if (binding.active.value) {
              const { rootId, root } = getIdentity();
              await record(() => recorder.ensureChildBaseline(rootId, source, root));
            }
          }),
        );
      }
    } catch (error) {
      console.warn('[conversation-change-history] Child start subscription failed:', error);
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
    pi.on('turn_start', async (_event, ctx) => {
      if (ctx.signal?.aborted) {
        return;
      }
      const { rootId, root } = getIdentity();
      await record(() => recorder.ensureBaseline(rootId, root.cwd, root.sessionFilePath));
    });
    pi.on('turn_end', async (event, ctx) => {
      // Pi can end both the cancelled wait and a final tool-free turn on the same abort.
      if (ctx.signal?.aborted && event.toolResults.every((result) => result.toolName === 'wait')) {
        return;
      }
      const { rootId, root } = getIdentity();
      const source = { conversationId: rootId, messageEntryId: event.messageEntryId, turnEndEntryId: session.getLeafId() ?? undefined };
      const persistedSource = root.sessionFilePath ? { ...source, sessionFile: root.sessionFilePath } : source;
      await record(() => recorder.capture(rootId, persistedSource, root));
    });
  };

  return {
    extension,
    activate() {
      getIdentity();
    },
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
