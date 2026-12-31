import type { ConversationMember, TeamInfo } from '@pimote/shared';
import { conversations } from '#lib/stores/conversations.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewSession, openTeam, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
import { homeNavigation } from '#lib/home/navigation.svelte.js';

export type DirectoryEntry = ConversationMember | TeamInfo;

export function conversationEntry(sessionId: string | null | undefined) {
  return [...conversations.agents, ...conversations.teams].find((entry) => connection.publicSessionId(entry.id) === sessionId);
}

export function subtitle(entry: DirectoryEntry) {
  return 'members' in entry ? entry.members.map((member) => member.name).join(', ') : entry.description || '@' + entry.handle;
}

export function matches(entry: DirectoryEntry, query: string) {
  const term = query.trim().toLowerCase();
  if (!term) {
    return true;
  }
  const people = 'members' in entry ? entry.members : [entry];
  return [entry.name, ...people.flatMap((member) => [member.name, '@' + member.handle, member.description]), ...(entry.workspaces ?? [])].some((text) =>
    text?.toLowerCase().includes(term),
  );
}

export async function openConversation(entry: DirectoryEntry) {
  const id = connection.publicSessionId(entry.id);
  if (sessionRegistry.isActiveSession(id)) {
    switchToSession(id);
  } else if ('members' in entry) {
    await openTeam(entry);
  } else {
    if (!entry.workspacePath) {
      throw new Error('Agent unavailable.');
    }
    const response = await openNewSession(entry.workspacePath, 'agent');
    if (!response.success) {
      if (isSessionOpenCancelledResponse(response)) {
        return;
      }
      throw new Error(response.error || 'Could not open conversation.');
    }
  }
  homeNavigation.agents = true;
}
