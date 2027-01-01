import type { ConversationMember, TeamInfo } from '@pimote/shared';
import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewConversation, openTeam, conversationRegistry, switchToConversation } from '#lib/stores/conversation-registry.svelte.js';
import { isConversationOpenCancelledResponse } from '#lib/conversation-open-response.js';
import { homeNavigation } from '#lib/home/navigation.svelte.js';

export type DirectoryEntry = ConversationMember | TeamInfo;

export function conversationEntry(conversationId: string | null | undefined) {
  return [...conversationDirectory.agents, ...conversationDirectory.teams].find((entry) => connection.publicConversationId(entry.id) === conversationId);
}

export function manageEntry(entry: DirectoryEntry) {
  homeNavigation.dialog = { kind: 'members' in entry ? 'team' : 'agent', id: entry.id };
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
  const id = connection.publicConversationId(entry.id);
  if (conversationRegistry.isActiveConversation(id)) {
    switchToConversation(id);
  } else if ('members' in entry) {
    await openTeam(entry);
  } else {
    if (!entry.workspacePath) {
      throw new Error('Agent unavailable.');
    }
    const response = await openNewConversation(entry.workspacePath, 'agent');
    if (!response.success) {
      if (isConversationOpenCancelledResponse(response)) {
        return;
      }
      throw new Error(response.error || 'Could not open conversation.');
    }
  }
  homeNavigation.agents = true;
}
