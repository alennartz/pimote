import type { ExternalSessions, ExternalSlot } from './external-sessions.js';
import type { DiskSessionRecord, ManagedSessionSummary, SessionArchiveOutcome, SessionResumeOutcome } from './manager/types.js';

interface ManagerSessionEvents {
  prepare(folderPath: string): Promise<void>;
  opened(slot: ExternalSlot): Promise<void>;
  archived(sessionId: string, folderPath: string, archived: boolean): Promise<void>;
}

export function createExternalSessionManagement(sessions: ExternalSessions, events: ManagerSessionEvents) {
  return {
    has: (sessionId: string) => sessions.has(sessionId),

    getAllSessions: (): Array<ManagedSessionSummary> => sessions.liveManagementSummaries(),

    listDiskSessions(folderPath: string): Array<DiskSessionRecord> {
      return sessions.list(folderPath, true).map(({ id, name, firstMessage, created, modified, messageCount, archived, harnessId, harnessLabel }) => ({
        id,
        name,
        firstMessage: firstMessage ?? '',
        created,
        modified,
        messageCount,
        archived: archived === true,
        harnessId,
        harnessLabel,
      }));
    },

    async openSession(folderPath: string, firstMessage: string | undefined, harnessId: string): Promise<string> {
      await events.prepare(folderPath);
      const slot = await sessions.create(folderPath, harnessId);
      await events.opened(slot);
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
      await events.archived(sessionId, result.folderPath, true);
      return { sessionId, outcome: result.closedRuntime ? 'open_slot_evicted' : 'archived' };
    },

    async resumeSession(sessionId: string): Promise<SessionResumeOutcome> {
      const result = await sessions.resume(sessionId, (folderPath) => events.prepare(folderPath));
      if (!result) {
        return { sessionId, outcome: 'not_found' };
      }
      const { slot, wasArchived, alreadyOpen } = result;
      if (wasArchived) {
        await events.archived(sessionId, slot.folderPath, false);
      }
      await events.opened(slot);
      return { sessionId, folderPath: slot.folderPath, outcome: alreadyOpen ? 'already_open' : 'resumed' };
    },
  };
}
