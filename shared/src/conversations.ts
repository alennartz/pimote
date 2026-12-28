import { splitAttachments } from './file-attachments.js';
import { decodeReply } from './replies.js';

export interface ConversationMember {
  kind: 'human' | 'agent' | 'coding';
  id: string;
  handle: string;
  name: string;
  description?: string;
  workspacePath?: string;
  workspaces?: Array<string>;
}

export interface SaveTeamInput {
  teamId?: string;
  name: string;
  members: Array<ConversationMember>;
  workspaces: Array<string>;
}

export interface TeamInfo extends Omit<SaveTeamInput, 'teamId'> {
  id: string;
  workspacePath: string;
}

export interface TeamPost {
  id: string;
  sequence: number;
  timestamp: number;
  author: ConversationMember;
  message: string;
  mentions: Array<ConversationMember>;
}

export interface ConversationDirectory {
  agents: Array<ConversationMember>;
  humans: Array<ConversationMember>;
  teams: Array<TeamInfo>;
  members: Array<ConversationMember>;
  affinity: Array<string>;
}

export function isTeamSessionId(id: string): boolean {
  return /^(?:[^~]+~)?team-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

export interface ConversationMention {
  start: number;
  end: number;
  member: ConversationMember;
}

/** Use the same token boundaries for dispatch and highlighting. Offsets are in the original message. */
export function conversationMentionSpans(message: string, members: ReadonlyArray<ConversationMember>): Array<ConversationMention> {
  if (!members.length || !message.includes('@')) {
    return [];
  }
  const handles = new Map(members.map((member) => [member.handle.toLowerCase(), member]));
  const mentions: Array<ConversationMention> = [];
  const { text } = decodeReply(message);
  const offset = message.length - text.length;
  const prose = splitAttachments(text).text.replaceAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^[ \t]*>.*$|@"[^"\n]*"|\[#(?:[^[\]\\\r\n]|\\.)+\]\(session:[\w~-]+\)/gm, (fragment) =>
    ' '.repeat(fragment.length),
  );
  for (const match of prose.matchAll(/(?:^|\s)@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)(?=$|\s|[,:;!?)\]}]|\.(?:\s|$))/gu)) {
    const member = handles.get(match[1].toLowerCase());
    if (!member) {
      continue;
    }
    const end = offset + match.index + match[0].length;
    mentions.push({ start: end - match[1].length - 1, end, member });
  }
  return mentions;
}

export function conversationMentions(text: string, members: ReadonlyArray<ConversationMember>): Array<ConversationMember> {
  return [...new Set(conversationMentionSpans(text, members).map(({ member }) => member))];
}
