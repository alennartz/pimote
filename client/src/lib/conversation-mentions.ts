import { conversationMentions } from '@pimote/shared';
import type { ConversationMember, MentionChoice } from '@pimote/shared';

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
