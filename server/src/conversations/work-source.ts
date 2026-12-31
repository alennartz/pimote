import { isTeamSessionId, workState } from '../../../shared/dist/index.js';
import type { ConversationId, ConversationRef, RotationFact, RotationRow, WorkItem } from '../../../shared/dist/index.js';
import { isAgentSessionId } from '../agents/id.js';
import type { UserProfiles } from '../user-profiles.js';
import type { QueuePreferences, WorkSource } from '../work-queue/index.js';

export function canArchiveConversation(id: ConversationId) {
  return !isAgentSessionId(id) && !isTeamSessionId(id);
}

export function assertArchivable(id: ConversationId) {
  if (!canArchiveConversation(id)) {
    throw new Error('A durable conversation cannot be archived independently.');
  }
}

export type ConversationWork = Pick<RotationRow, 'sessionId' | 'workspacePath' | 'teamName' | 'mentioned' | 'durable'>;

/** An archive removes coding work for every holder. Answering a mention completes only that user's request, not the conversation. */
export class ConversationWorkSource implements WorkSource<ConversationWork> {
  readonly key = 'conversation';

  constructor(
    private readonly users: UserProfiles,
    private readonly facts: { get(id: ConversationId): RotationFact | undefined },
    private readonly finishing: ReadonlyMap<ConversationId, string>,
    private readonly teamName?: (id: ConversationId) => string | undefined,
  ) {}

  *items(user: string) {
    for (const ref of this.users.get(user)) {
      yield this.item(user, ref);
    }
  }

  private item(user: string, ref: ConversationRef): WorkItem<ConversationWork> {
    const { sessionId: id } = ref;
    const fact = this.facts.get(id);
    const attention = this.users.attention(user, id);
    const team = isTeamSessionId(id);
    const phase = fact && this.finishing.get(id) === fact.revision ? 'working' : (fact?.phase ?? 'draft');
    const mentioned = attention?.mentioned;
    return {
      id,
      state: mentioned ? 'waiting' : team ? 'completed' : workState(phase),
      since: attention?.since ?? fact?.since ?? 0,
      revision: fact?.revision ?? '',
      data: {
        ...ref,
        durable: !canArchiveConversation(id) || undefined,
        teamName: team ? this.teamName?.(id) : undefined,
        mentioned: mentioned || undefined,
      },
    };
  }
}

/** The wire also carries open boards for navigation, including those without a pending mention. */
export function conversationRow({ state, since, revision, data }: WorkItem<ConversationWork>): RotationRow {
  return { ...data, phase: state === 'review' ? 'done' : state === 'completed' ? 'active' : state, since, revision };
}

export function conversationPreferences(users: UserProfiles, changed: QueuePreferences['changed']): QueuePreferences {
  return {
    schedule(user) {
      return new Map(
        users.schedule(user).map(({ sessionId, park, locked, dispatched }) => [
          sessionId,
          {
            parkedUntil: park?.kind === 'until' ? park.at : park ? Infinity : undefined,
            locked,
            dispatched,
          },
        ]),
      );
    },
    lock(user, _source, sessionId, locked, dispatched) {
      const pref = users.schedule(user).find((row) => row.sessionId === sessionId);
      return users.scheduleSession(user, { ...pref, sessionId, locked, dispatched });
    },
    changed,
  };
}
