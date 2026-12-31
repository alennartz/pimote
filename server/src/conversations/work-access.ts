import type { ConversationId, PimoteAgentMessage, QuestionVote, RotationRow, ConversationInfo } from '../../../shared/dist/index.js';
import { externalSettledReply, readRecentConversation } from '../conversation-history.js';
import type { SettledReply } from '../conversation-history.js';
import type { Rotation } from '../rotation.js';
import type { RotationFacts } from '../rotation-facts.js';
import type { ManagedSlot, PimoteSessionManager } from '../session-manager.js';
import { createRecapAccess } from '../session-recap.js';
import type { SessionRecords } from '../session-records.js';
import type { UserProfiles } from '../user-profiles.js';

export interface PendingQuestion {
  requestId: string;
  title: string;
  options: Array<string>;
  voteCount: number;
  ownVote?: QuestionVote;
}

export interface ExternalConversations {
  getSummary(id: string): Pick<ConversationInfo, 'cwd' | 'name' | 'archived'> | undefined;
  savedTranscript(id: string): ReadonlyArray<PimoteAgentMessage> | undefined;
  settledReply?(id: string): SettledReply | undefined;
  pendingQuestions?(id: string): Array<PendingQuestion>;
  answerQuestion?(id: string, requestId: string, vote: QuestionVote): boolean;
}

function questions(slot: ManagedSlot, username: string) {
  return [...slot.sessionState.pendingUiResponses].flatMap(([requestId, { event, question }]) => {
    if (!question || event.type !== 'extension_ui_request' || event.method !== 'select' || typeof event.title !== 'string' || !Array.isArray(event.options)) {
      return [];
    }
    const { voteCount, ownVote } = question.snapshot(username);
    return [{ requestId, title: event.title, options: event.options, voteCount, ownVote }];
  });
}

export class ConversationWorkAccess {
  constructor(
    private readonly profiles: UserProfiles,
    private readonly rotation: Rotation,
    private readonly facts: RotationFacts,
    private readonly sessions: PimoteSessionManager,
    private readonly records: Pick<SessionRecords, 'resolveSessionPath'>,
    private readonly external?: () => ExternalConversations | undefined,
  ) {}

  preview(username: string, { sessionId: id, workspacePath, phase, teamName }: RotationRow) {
    const slot = this.sessions.getSession(id);
    const external = slot ? undefined : this.external?.();
    const summary = external?.getSummary(id);
    if ((slot && slot.workspacePath !== workspacePath) || (summary && (summary.archived || summary.cwd !== workspacePath))) {
      return;
    }
    const reply =
      !slot?.sessionState.archiveAfterReplyBy && (phase === 'done' || phase === 'waiting')
        ? summary
          ? external?.settledReply
            ? external.settledReply(id)
            : externalSettledReply(external?.savedTranscript(id))
          : this.facts.settlement(id)
        : undefined;
    return {
      name: teamName ?? slot?.session.sessionName ?? summary?.name,
      message: reply?.message,
      questions: slot ? questions(slot, username) : (external?.pendingQuestions?.(id) ?? []),
    };
  }

  read(id: ConversationId, workspacePath: string, limit: number, signal: AbortSignal | undefined, recheck: () => void) {
    return readRecentConversation(
      {
        livePiSlot: (sessionId) => this.sessions.getSession(sessionId),
        isLivePiAvailable: (sessionId) => !!this.sessions.messageRecipient(sessionId),
        external: this.external?.(),
        records: this.records,
      },
      id,
      workspacePath,
      limit,
      signal,
      recheck,
    );
  }

  async answer(username: string, id: ConversationId, workspacePath: string, requestId: string, vote: QuestionVote) {
    const slot = this.sessions.getSession(id);
    if (!slot) {
      const external = this.external?.();
      const summary = external?.getSummary(id);
      if (!summary || summary.archived || summary.cwd !== workspacePath || !external?.answerQuestion?.(id, requestId, vote)) {
        throw new Error('This question is no longer pending.');
      }
      await this.rotation.messageSent(username, id);
      const anchor = external.savedTranscript(id)?.at(-1)?.entryId;
      if (anchor) {
        await this.profiles.recordParticipation(username, id, anchor).catch((error: unknown) => console.warn('[recap] Failed to persist participation:', error));
      }
      return { outcome: 'answered' };
    }
    const pending = slot.sessionState.pendingUiResponses.get(requestId);
    if (
      slot.workspacePath !== workspacePath ||
      !this.sessions.messageRecipient(id) ||
      !pending?.question ||
      pending.event.type !== 'extension_ui_request' ||
      pending.event.method !== 'select'
    ) {
      throw new Error('This question is no longer pending.');
    }
    const anchor = slot.session.sessionManager.getLeafId();
    const accepted = pending.question.respond({ type: 'extension_ui_response', sessionId: id, requestId, vote }, username);
    const voting = slot.sessionState.pendingUiResponses.has(requestId);
    if (!accepted && !voting) {
      throw new Error('This question is no longer pending.');
    }
    if (accepted) {
      await this.rotation.messageSent(username, id);
      if (anchor) {
        await createRecapAccess(username, this.profiles, () => ({ modelRuntime: slot.session.modelRuntime })).participate(slot.session, anchor);
      }
    }
    return { outcome: voting ? 'voted' : 'answered' };
  }
}
