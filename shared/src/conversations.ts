import { splitAttachments } from './file-attachments.js';
import { decodeReply } from './replies.js';

/** Pimote's stable transcript address, distinct from a backend session ID. */
export type ConversationId = string;

/** Directed post IDs reserved for guest departures in coding transcripts. */
export const GUEST_LEFT_PREFIX = 'guest-left:';

export interface ConversationRef {
  /** A saved transcript, never an attachment to a runtime. */
  archived?: true;
  conversationId: ConversationId;
  workspacePath: string;
}

export interface ConversationMember {
  kind: 'human' | 'agent' | 'coding';
  id: string;
  handle: string;
  name: string;
  description?: string;
  workspacePath?: string;
  workspaces?: Array<string>;
}

interface TeamSettings {
  name: string;
  members: Array<ConversationMember>;
  workspaces: Array<string>;
}

export type SaveTeamInput = TeamSettings & ({ teamId?: undefined } | { teamId: string; revision: number });

export interface TeamInfo extends TeamSettings {
  id: string;
  revision: number;
  workspacePath: string;
}

export interface TeamPost {
  id: string;
  sequence: number;
  timestamp: number;
  author: ConversationMember;
  message: string;
  mentions: Array<ConversationMember>;
  implicit?: true;
}

export const MAX_AGENT_ICON_BYTES = 64 * 1024;

export interface ConversationDirectory {
  /** The caller's identity on the origin, only for a federated participant list. */
  projectedUser?: string;
  /** The caller's visible icon comes from another server, not an editable local override. */
  inheritedUserIcon?: true;
  /** Current user's follow-up recipients on this Team board. */
  teamRecipients?: Array<ConversationMember>;
  /** Content revisions only; icons are fetched once, never copied into members or messages. */
  agentIcons?: Record<string, string>;
  userIcons?: Record<string, string>;
  agentOverrideCounts?: Record<string, number>;
  agents: Array<ConversationMember>;
  humans: Array<ConversationMember>;
  teams: Array<TeamInfo>;
  members: Array<ConversationMember>;
  affinity: Array<string>;
}

export function isTeamConversationId(id: string): boolean {
  return /^(?:[^~]+~)?team-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

export interface MentionChoice {
  member: ConversationMember;
  scope: 'member' | 'workspace' | 'invite' | 'explicit';
}

/** All valid addresses, including handles a human must type explicitly. */
export function mentionChoices(directory: ConversationDirectory, author: ConversationMember['kind'], team = false): Array<MentionChoice> {
  const choices: Array<MentionChoice> = [];
  const seen = new Set<string>();
  function add(member: ConversationMember, scope: MentionChoice['scope']) {
    const key = member.handle.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      choices.push({ member, scope });
    }
  }
  const codingChat = !team && directory.members.some((member) => member.kind === 'coding');
  for (const member of directory.members) {
    if (codingChat && author !== 'human' && member.kind === 'human') {
      continue;
    }
    add(member, 'member');
  }
  if (team) {
    return choices;
  }
  if (codingChat) {
    const affinity = new Set(directory.affinity);
    for (const agent of directory.agents) {
      if (affinity.has(agent.id)) {
        add(agent, 'workspace');
      } else if (author === 'human') {
        add(agent, 'explicit');
      }
    }
  }
  if (author === 'human') {
    for (const human of directory.humans) {
      add(human, 'invite');
    }
  }
  return choices;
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
  const prose = splitAttachments(text).text.replaceAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^[ \t]*>.*$|@"[^"\n]*"|\[#(?:[^[\]\\\r\n]|\\.)+\]\(conversation:[\w~-]+\)/gm, (fragment) =>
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
