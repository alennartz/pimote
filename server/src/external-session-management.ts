import type { QuestionVote, RotationFact, SessionMessageDetails } from '../../shared/dist/index.js';
import { externalSettledReply } from './conversation-history.js';
import type { ExternalCreateOptions, ExternalSessions, ExternalSlot } from './external-sessions.js';
import type { ManagedSessionSummary, SessionArchiveOutcome, SessionResumeOutcome } from './manager/types.js';

interface ManagerSessionEvents {
  beginOpen?(workspacePath: string): (() => void) | undefined;
  prepare(this: void, workspacePath: string): Promise<void>;
  opened(slot: ExternalSlot, username?: string): Promise<void>;
  archived(sessionId: string, workspacePath: string, archived: boolean): Promise<void>;
}

export function createExternalSessionManagement(sessions: ExternalSessions, events: ManagerSessionEvents) {
  async function withWorkspaceAccess<T>(id: string, run: () => Promise<T>): Promise<T> {
    const path = sessions.getSummary(id)?.cwd;
    const release = path ? events.beginOpen?.(path) : undefined;
    try {
      return await run();
    } finally {
      release?.();
    }
  }

  return {
    has: (sessionId: string) => sessions.has(sessionId),
    getSummary: (id: string) => sessions.getSummary(id),
    requiresAbort: (id: string) => sessions.requiresAbort(id),
    receiveSessionMessage: (id: string, sender: SessionMessageDetails, message: string, allowed?: () => boolean) =>
      withWorkspaceAccess(id, () =>
        sessions.withOpenSession(id, events.prepare, (slot) => {
          if (allowed && !allowed()) {
            throw new Error('Session unavailable.');
          }
          return slot.receiveSessionMessage(sender, message);
        }),
      ),

    rotationFact(id: string): RotationFact | undefined {
      const summary = sessions.getSummary(id);
      if (!summary) {
        return undefined;
      }
      const [dialog] = sessions.getLive(id)?.pendingDialogs() ?? [];
      const phase = dialog ? 'waiting' : summary.liveStatus === 'working' ? 'working' : summary.messageCount ? 'waiting' : 'draft';
      return {
        phase,
        since: Date.parse(summary.modified) || 0,
        revision: JSON.stringify([summary.modified, summary.messageCount, phase, dialog?.requestId]),
      };
    },

    async createFollowUp(workspacePath: string, harnessId: string, options: ExternalCreateOptions) {
      await events.prepare(workspacePath);
      const slot = await sessions.create(workspacePath, harnessId, options);
      return { sessionId: slot.id, close: () => sessions.close(slot.id) };
    },

    promptFollowUp: (id: string, text: string) => withWorkspaceAccess(id, () => sessions.withOpenSession(id, events.prepare, (slot) => slot.prompt({ text }))),

    archiveForRotation: (id: string, workspacePath: string, abort: true | undefined, admit: () => void) => sessions.archiveForRotation(id, workspacePath, abort, admit),
    rollbackArchiveForRotation: (id: string, workspacePath: string) => sessions.archive(id, workspacePath, false),
    notifyArchived: (id: string, workspacePath: string) => events.archived(id, workspacePath, true),

    async unarchiveSession(sessionId: string) {
      const { workspacePath, changed } = await withWorkspaceAccess(sessionId, () => sessions.unarchiveForManager(sessionId));
      if (changed) {
        await events.archived(sessionId, workspacePath, false);
      }
      return { sessionId, workspacePath, changed };
    },

    getAllSessions: (): Array<ManagedSessionSummary> => sessions.liveManagementSummaries(),

    listDiskSessions: (path: string) => sessions.list(path, true),
    summaries: () => sessions.summaries(),
    savedTranscript: (id: string) => sessions.savedTranscript(id),
    settledReply(id: string) {
      const live = sessions.getLive(id);
      if (live) {
        return live.settledReply();
      }
      const summary = sessions.getSummary(id);
      return summary && !summary.archived ? externalSettledReply(sessions.savedTranscript(id)) : undefined;
    },
    pendingQuestions(id: string) {
      const live = sessions.getLive(id);
      if (!live) {
        return [];
      }
      return [...live.pendingDialogs()].flatMap((event) => {
        if (event.method !== 'select' || typeof event.title !== 'string' || !Array.isArray(event.options)) {
          return [];
        }
        return [{ requestId: event.requestId, title: event.title, options: event.options, voteCount: 0, ownVote: undefined }];
      });
    },
    answerQuestion(id: string, requestId: string, vote: QuestionVote): boolean {
      return sessions.getLive(id)?.answerVote(requestId, vote) ?? false;
    },
    workspaceActivity: (path: string) => sessions.workspaceActivity(path),
    closeIdleSessionsAt: (paths: ReadonlyArray<string>, except?: ReadonlySet<string>) => sessions.closeIdleSessionsAt(paths, except),

    async openSession(workspacePath: string, firstMessage: string | undefined, harnessId: string, username?: string, options?: ExternalCreateOptions): Promise<string> {
      await events.prepare(workspacePath);
      const slot = await sessions.create(workspacePath, harnessId, options);
      await events.opened(slot, username);
      const text = firstMessage?.trim();
      if (text) {
        void slot.prompt({ text }).catch((error: unknown) => console.warn('[ExternalSessions] Manager first prompt failed:', error));
      }
      return slot.id;
    },

    async archiveSession(sessionId: string): Promise<SessionArchiveOutcome> {
      const result = await sessions.archiveForManager(sessionId);
      if (!result) {
        return { sessionId, outcome: 'not_found' };
      }
      await events.archived(sessionId, result.workspacePath, true);
      return { sessionId, outcome: result.closedRuntime ? 'open_slot_evicted' : 'archived' };
    },

    async resumeSession(sessionId: string, username?: string): Promise<SessionResumeOutcome> {
      const result = await withWorkspaceAccess(sessionId, () => sessions.resume(sessionId, events.prepare));
      if (!result) {
        return { sessionId, outcome: 'not_found' };
      }
      const { slot, wasArchived, alreadyOpen } = result;
      if (wasArchived) {
        await events.archived(sessionId, slot.workspacePath, false);
      }
      await events.opened(slot, username);
      return { sessionId, workspacePath: slot.workspacePath, outcome: alreadyOpen ? 'already_open' : 'resumed' };
    },
  };
}
