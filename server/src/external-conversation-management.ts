import type { QuestionVote, RotationFact, ConversationMessageDetails } from '../../shared/dist/index.js';
import { externalSettledReply } from './conversation-history.js';
import type { ExternalCreateOptions, ExternalConversations, ExternalSlot } from './external-conversations.js';
import type { ManagedConversationSummary, ConversationArchiveOutcome, ConversationResumeOutcome } from './manager/types.js';

interface ManagerConversationEvents {
  beginOpen?(workspacePath: string): (() => void) | undefined;
  prepare(this: void, workspacePath: string): Promise<void>;
  opened(slot: ExternalSlot, username?: string, reason?: 'start'): Promise<void>;
  archived(conversationId: string, workspacePath: string, archived: boolean): Promise<void>;
}

export function createExternalConversationManagement(conversations: ExternalConversations, events: ManagerConversationEvents) {
  async function withWorkspaceAccess<T>(id: string, run: () => Promise<T>): Promise<T> {
    const path = conversations.getSummary(id)?.cwd;
    const release = path ? events.beginOpen?.(path) : undefined;
    try {
      return await run();
    } finally {
      release?.();
    }
  }

  return {
    has: (conversationId: string) => conversations.has(conversationId),
    getSummary: (id: string) => conversations.getSummary(id),
    requiresAbort: (id: string) => conversations.requiresAbort(id),
    receiveConversationMessage: (id: string, sender: ConversationMessageDetails, message: string, allowed?: () => boolean) =>
      withWorkspaceAccess(id, () =>
        conversations.withOpenConversation(id, events.prepare, (slot) => {
          if (allowed && !allowed()) {
            throw new Error('Conversation unavailable.');
          }
          return slot.receiveConversationMessage(sender, message);
        }),
      ),

    rotationFact(id: string): RotationFact | undefined {
      const summary = conversations.getSummary(id);
      if (!summary) {
        return undefined;
      }
      const [dialog] = conversations.getLive(id)?.pendingDialogs() ?? [];
      const phase = dialog ? 'waiting' : summary.liveStatus === 'working' ? 'working' : summary.messageCount ? 'waiting' : 'draft';
      return {
        phase,
        since: Date.parse(summary.modified) || 0,
        revision: JSON.stringify([summary.modified, summary.messageCount, phase, dialog?.requestId]),
      };
    },

    async createFollowUp(workspacePath: string, harnessId: string, options: ExternalCreateOptions) {
      await events.prepare(workspacePath);
      const slot = await conversations.create(workspacePath, harnessId, options);
      return { conversationId: slot.id, close: () => conversations.close(slot.id) };
    },

    promptFollowUp: (id: string, text: string) => withWorkspaceAccess(id, () => conversations.withOpenConversation(id, events.prepare, (slot) => slot.prompt({ text }))),

    archiveForRotation: (id: string, workspacePath: string, abort: true | undefined, admit: () => void, actor?: string) =>
      conversations.archiveForRotation(id, workspacePath, abort, admit, actor),
    rollbackArchiveForRotation: (id: string, workspacePath: string) => conversations.archive(id, workspacePath, false),
    notifyArchived: (id: string, workspacePath: string) => events.archived(id, workspacePath, true),

    async unarchiveConversation(conversationId: string) {
      const { workspacePath, changed } = await withWorkspaceAccess(conversationId, () => conversations.unarchiveForManager(conversationId));
      if (changed) {
        await events.archived(conversationId, workspacePath, false);
      }
      return { conversationId, workspacePath, changed };
    },

    getAllConversations: (): Array<ManagedConversationSummary> => conversations.liveManagementSummaries(),

    listDiskConversations: (path: string) => conversations.list(path, true),
    summaries: () => conversations.summaries(),
    savedTranscript: (id: string) => conversations.savedTranscript(id),
    settledReply(id: string) {
      const live = conversations.getLive(id);
      if (live) {
        return live.settledReply();
      }
      const summary = conversations.getSummary(id);
      return summary && !summary.archived ? externalSettledReply(conversations.savedTranscript(id)) : undefined;
    },
    pendingQuestions(id: string) {
      const live = conversations.getLive(id);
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
      return conversations.getLive(id)?.answerVote(requestId, vote) ?? false;
    },
    workspaceActivity: (path: string) => conversations.workspaceActivity(path),
    closeIdleConversationsAt: (paths: ReadonlyArray<string>, except?: ReadonlySet<string>) => conversations.closeIdleConversationsAt(paths, except),

    async openConversation(workspacePath: string, firstMessage: string | undefined, harnessId: string, username?: string, options?: ExternalCreateOptions): Promise<string> {
      await events.prepare(workspacePath);
      const slot = await conversations.create(workspacePath, harnessId, options);
      await events.opened(slot, username, 'start');
      const text = firstMessage?.trim();
      if (text) {
        void slot.prompt({ text }).catch((error: unknown) => console.warn('[ExternalConversations] Manager first prompt failed:', error));
      }
      return slot.id;
    },

    async archiveConversation(conversationId: string): Promise<ConversationArchiveOutcome> {
      const result = await conversations.archiveForManager(conversationId);
      if (!result) {
        return { conversationId, outcome: 'not_found' };
      }
      await events.archived(conversationId, result.workspacePath, true);
      return { conversationId, outcome: result.closedRuntime ? 'open_slot_evicted' : 'archived' };
    },

    async resumeConversation(conversationId: string, username?: string): Promise<ConversationResumeOutcome> {
      const result = await withWorkspaceAccess(conversationId, () => conversations.resume(conversationId, events.prepare));
      if (!result) {
        return { conversationId, outcome: 'not_found' };
      }
      const { slot, wasArchived, alreadyOpen } = result;
      if (wasArchived) {
        await events.archived(conversationId, slot.workspacePath, false);
      }
      await events.opened(slot, username);
      return { conversationId, workspacePath: slot.workspacePath, outcome: alreadyOpen ? 'already_open' : 'resumed' };
    },
  };
}
