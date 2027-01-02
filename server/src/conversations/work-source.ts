import { isTeamConversationId } from '../../../shared/dist/index.js';
import type { ConversationId, RotationFact, RotationRow, WorkItem } from '../../../shared/dist/index.js';
import { isAgentConversationId } from '../agents/id.js';
import type { UserProfiles } from '../user-profiles.js';
import type { WorkSource } from '../work-queue/index.js';

export function canArchiveConversation(id: ConversationId) {
  return !isAgentConversationId(id) && !isTeamConversationId(id);
}

export function assertArchivable(id: ConversationId) {
  if (!canArchiveConversation(id)) {
    throw new Error('A durable conversation cannot be archived independently.');
  }
}

export type ConversationWork = Pick<RotationRow, 'conversationId' | 'workspacePath' | 'archived' | 'teamName' | 'durable' | 'followUp'>;

export class ConversationWorkSource implements WorkSource<ConversationWork> {
  readonly key = 'conversation';

  constructor(
    private readonly users: UserProfiles,
    private readonly facts: { get(id: ConversationId): RotationFact | undefined },
    private readonly finishing: ReadonlyMap<ConversationId, string>,
    private readonly teamName?: (id: ConversationId) => string | undefined,
  ) {}

  *items(user: string): Iterable<WorkItem<ConversationWork>> {
    const schedule = new Map(this.users.schedule(user).map((pref) => [pref.conversationId, pref]));
    for (const ref of this.users.get(user)) {
      const id = ref.conversationId;
      const fact = this.facts.get(id);
      const team = isTeamConversationId(id);
      const pref = schedule.get(id);
      yield {
        id,
        state: fact && this.finishing.get(id) === fact.revision ? 'active' : (fact?.phase ?? (team ? 'blocked' : 'new')),
        since: fact?.since ?? 0,
        revision: fact?.revision ?? '',
        park: pref?.park,
        data: {
          ...ref,
          durable: !canArchiveConversation(id) || undefined,
          teamName: team ? this.teamName?.(id) : undefined,
          followUp: pref?.followUp,
        },
      };
    }
  }
}

export function conversationRow({ state, since, revision, data, park }: WorkItem<ConversationWork>): RotationRow {
  return { ...data, phase: state, since, revision, park };
}
