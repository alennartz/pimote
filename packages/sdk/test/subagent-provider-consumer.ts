import type { SubagentBoards, SubagentTurnSource as RootSubagentTurnSource, SubagentTurnStartSource as RootSubagentTurnStartSource } from '../src/index.js';
import type {
  AgentPath,
  SubagentBoard,
  SubagentBoardEvent,
  SubagentBoardPost,
  SubagentPresentationProvider,
  SubagentTurnSource,
  SubagentTurnStartSource,
} from '../src/subagents/index.js';

export function acceptsLegacyProvider(provider: Omit<SubagentPresentationProvider, 'boards' | 'subscribeTurnStart' | 'subscribeTurnEnd'>): SubagentPresentationProvider {
  return provider;
}

export function withBoards(provider: SubagentPresentationProvider, boards: SubagentBoards): SubagentPresentationProvider {
  return { ...provider, boards };
}

export function followBoards(provider: SubagentPresentationProvider, update: (boards: ReadonlyArray<SubagentBoard>) => void, append: (post: SubagentBoardPost) => void) {
  const boards = provider.boards;
  if (!boards) {
    return;
  }
  const stop = boards.subscribe((event: SubagentBoardEvent) => {
    if (event.kind === 'post') {
      append(event.post);
    } else {
      update(boards.list());
    }
  });
  update(boards.list());
  return stop;
}

export function acceptsEndOnlyProvider(
  provider: Omit<SubagentPresentationProvider, 'subscribeTurnStart' | 'subscribeTurnEnd'>,
  subscribeTurnEnd: NonNullable<SubagentPresentationProvider['subscribeTurnEnd']>,
): SubagentPresentationProvider {
  return { ...provider, subscribeTurnEnd };
}

export function acceptsRootExport(source: RootSubagentTurnSource): SubagentTurnSource {
  return source;
}

export function acceptsRootStartExport(source: RootSubagentTurnStartSource): SubagentTurnStartSource {
  return source;
}

export const minimalStart: SubagentTurnStartSource = { sessionId: 'child-session', cwd: '/projects/child' };
export const locatedStart: SubagentTurnStartSource = {
  sessionId: 'child-session',
  cwd: '/projects/child',
  sessionFile: '/sessions/child.jsonl',
  childPath: ['worker', 'nested'],
};

// @ts-expect-error A turn start requires a session ID.
export const missingStartSessionId: SubagentTurnStartSource = { cwd: '/projects/child' };
// @ts-expect-error A turn start requires the runtime working directory.
export const missingStartCwd: SubagentTurnStartSource = { sessionId: 'child-session' };
// @ts-expect-error A child path is an AgentPath, not a string.
export const invalidStartPath: SubagentTurnStartSource = { sessionId: 'child-session', cwd: '/projects/child', childPath: 'worker' };

export const minimalSource: SubagentTurnSource = { sessionId: 'child-session', messageEntryId: 'message-entry' };
export const locatedSource: SubagentTurnSource = {
  sessionId: 'child-session',
  messageEntryId: 'message-entry',
  turnEndEntryId: 'last-tool-result-entry',
  cwd: '/projects/child',
  sessionFile: '/sessions/child.jsonl',
  childPath: ['worker', 'nested'],
};

// @ts-expect-error A turn source requires a session ID.
export const missingSessionId: SubagentTurnSource = { messageEntryId: 'message-entry' };
// @ts-expect-error A turn source requires a message entry ID.
export const missingMessageEntryId: SubagentTurnSource = { sessionId: 'child-session' };
// @ts-expect-error A child path is an AgentPath, not a string.
export const invalidChildPath: SubagentTurnSource = { sessionId: 'child-session', messageEntryId: 'message-entry', childPath: 'worker' };
// @ts-expect-error The turn end entry ID, when present, is a string.
export const invalidTurnEndEntryId: SubagentTurnSource = { sessionId: 'child-session', messageEntryId: 'message-entry', turnEndEntryId: 1 };

export function subscribeToStarts(provider: SubagentPresentationProvider): (() => void) | undefined {
  const unsubscribe = provider.subscribeTurnStart?.(async (source) => {
    const sessionId: string = source.sessionId;
    const cwd: string = source.cwd;
    const sessionFile: string | undefined = source.sessionFile;
    const childPath: AgentPath | undefined = source.childPath;
    void [sessionId, cwd, sessionFile, childPath];
  });
  // @ts-expect-error A turn listener must return a promise.
  provider.subscribeTurnStart?.(() => undefined);
  return unsubscribe;
}

export function subscribeToTurns(provider: SubagentPresentationProvider): (() => void) | undefined {
  const unsubscribe = provider.subscribeTurnEnd?.(async (source) => {
    const sessionId: string = source.sessionId;
    const messageEntryId: string = source.messageEntryId;
    const turnEndEntryId: string | undefined = source.turnEndEntryId;
    const cwd: string | undefined = source.cwd;
    const sessionFile: string | undefined = source.sessionFile;
    const childPath: AgentPath | undefined = source.childPath;
    void [sessionId, messageEntryId, turnEndEntryId, cwd, sessionFile, childPath];
  });
  // @ts-expect-error A turn listener must return a promise.
  provider.subscribeTurnEnd?.(() => undefined);
  return unsubscribe;
}
