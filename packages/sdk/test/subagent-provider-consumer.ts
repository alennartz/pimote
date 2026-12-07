import type { SubagentTurnSource as RootSubagentTurnSource } from '../src/index.js';
import type { AgentPath, SubagentPresentationProvider, SubagentTurnSource } from '../src/subagents/index.js';

export function acceptsLegacyProvider(provider: Omit<SubagentPresentationProvider, 'subscribeTurnEnd'>): SubagentPresentationProvider {
  return provider;
}

export function acceptsRootExport(source: RootSubagentTurnSource): SubagentTurnSource {
  return source;
}

export const minimalSource: SubagentTurnSource = { sessionId: 'child-session', messageEntryId: 'message-entry' };
export const locatedSource: SubagentTurnSource = {
  sessionId: 'child-session',
  messageEntryId: 'message-entry',
  sessionFile: '/sessions/child.jsonl',
  childPath: ['worker', 'nested'],
};

// @ts-expect-error A turn source requires a session ID.
export const missingSessionId: SubagentTurnSource = { messageEntryId: 'message-entry' };
// @ts-expect-error A turn source requires a message entry ID.
export const missingMessageEntryId: SubagentTurnSource = { sessionId: 'child-session' };
// @ts-expect-error A child path is an AgentPath, not a string.
export const invalidChildPath: SubagentTurnSource = { sessionId: 'child-session', messageEntryId: 'message-entry', childPath: 'worker' };

export function subscribeToTurns(provider: SubagentPresentationProvider): (() => void) | undefined {
  const unsubscribe = provider.subscribeTurnEnd?.(async (source) => {
    const sessionId: string = source.sessionId;
    const messageEntryId: string = source.messageEntryId;
    const sessionFile: string | undefined = source.sessionFile;
    const childPath: AgentPath | undefined = source.childPath;
    void [sessionId, messageEntryId, sessionFile, childPath];
  });
  // @ts-expect-error A turn listener must return a promise.
  provider.subscribeTurnEnd?.(() => undefined);
  return unsubscribe;
}
