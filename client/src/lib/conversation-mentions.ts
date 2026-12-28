import { conversationMentions } from '@pimote/shared';
import type { ConversationDirectory, ConversationMember } from '@pimote/shared';

export interface MentionChoice {
  member: ConversationMember;
  scope: 'member' | 'workspace' | 'invite';
}

export function mentionChoices(directory: Pick<ConversationDirectory, 'members' | 'agents' | 'humans' | 'affinity'>, team: boolean): Array<MentionChoice> {
  const choices: Array<MentionChoice> = [];
  const seen = new Set<string>();
  function add(member: ConversationMember, scope: MentionChoice['scope']) {
    const key = member.handle.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    choices.push({ member, scope });
  }
  for (const member of directory.members) {
    add(member, 'member');
  }
  if (!team) {
    const affinity = new Set(directory.affinity);
    for (const agent of directory.agents) {
      if (affinity.has(agent.id)) {
        add(agent, 'workspace');
      }
    }
    for (const member of [...directory.agents, ...directory.humans]) {
      add(member, 'invite');
    }
  }
  return choices;
}

export function matchingMentions(choices: Array<MentionChoice>, query: string) {
  const term = query.replace(/^@/, '').toLowerCase().trim();
  const matches = choices.filter(({ member }) => member.handle.toLowerCase().includes(term) || member.name.toLowerCase().includes(term));
  // Accepting a completely typed handle must never replace it with a partial match.
  const exact = matches.findIndex(({ member }) => member.handle.toLowerCase() === term);
  if (exact > 0) {
    matches.unshift(...matches.splice(exact, 1));
  }
  return matches;
}

/** A bare file name can also be someone's handle. The file picker must never invite them. */
export function fileReferenceToken(token: string, members: Array<ConversationMember>) {
  return conversationMentions(token, members).length ? `@"${token.slice(1)}"` : token;
}
