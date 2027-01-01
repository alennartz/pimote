import { isTeamConversationId, workState } from '../../../shared/dist/index.js';
import type { ConversationId, ConversationRef, RotationFact, RotationRow, WorkItem } from '../../../shared/dist/index.js';
import { isAgentConversationId } from '../agents/id.js';
import type { UserProfiles } from '../user-profiles.js';
import type { QueuePreferences, WorkSource } from '../work-queue/index.js';

export function canArchiveConversation(id: ConversationId) {
  return !isAgentConversationId(id) && !isTeamConversationId(id);
}

export function assertArchivable(id: ConversationId) {
  if (!canArchiveConversation(id)) {
    throw new Error('A durable conversation cannot be archived independently.');
  }
}

export type ConversationWork = Pick<RotationRow, 'conversationId' | 'workspacePath' | 'teamName' | 'mentioned' | 'durable'>;

/** A Team board only supplies work while that user has an outstanding mention. */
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
      if (!ref.archived && (!isTeamConversationId(ref.conversationId) || this.users.attention(user, ref.conversationId)?.mentioned)) {
        yield this.item(user, ref);
      }
    }
  }

  *navigationOnly(user: string): Iterable<RotationRow> {
    for (const ref of this.users.get(user)) {
      if (ref.archived) {
        yield { ...ref, phase: 'active', since: 0, revision: '' };
        continue;
      }
      if (!isTeamConversationId(ref.conversationId)) {
        continue;
      }
      const attention = this.users.attention(user, ref.conversationId);
      if (!attention?.mentioned) {
        yield { ...ref, phase: 'active', since: attention?.since ?? 0, revision: '', durable: true, teamName: this.teamName?.(ref.conversationId) };
      }
    }
  }

  private item(user: string, ref: ConversationRef): WorkItem<ConversationWork> {
    const { conversationId: id } = ref;
    const fact = this.facts.get(id);
    const attention = this.users.attention(user, id);
    const team = isTeamConversationId(id);
    const phase = fact && this.finishing.get(id) === fact.revision ? 'working' : (fact?.phase ?? 'draft');
    const mentioned = attention?.mentioned;
    return {
      id,
      state: mentioned ? 'waiting' : workState(phase),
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

export function conversationRow({ state, since, revision, data }: WorkItem<ConversationWork>): RotationRow {
  return { ...data, phase: state === 'review' ? 'done' : state, since, revision };
}

export function conversationPreferences(users: UserProfiles, changed: QueuePreferences['changed']): QueuePreferences {
  return {
    schedule(user) {
      return new Map(
        users.schedule(user).map(({ conversationId, park, locked, dispatched }) => [
          conversationId,
          {
            parkedUntil: park?.kind === 'until' ? park.at : park ? Infinity : undefined,
            locked,
            dispatched,
          },
        ]),
      );
    },
    lock(user, _source, conversationId, locked, dispatched) {
      const pref = users.schedule(user).find((row) => row.conversationId === conversationId);
      return users.scheduleConversation(user, { ...pref, conversationId, locked, dispatched });
    },
    changed,
  };
}
