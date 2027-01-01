import type { ConversationDirectory, ConversationMember, SaveTeamInput, TeamInfo } from '@pimote/shared';
import { connection } from './connection.svelte.js';

function isMember(value: unknown): value is ConversationMember {
  return (
    !!value &&
    typeof value === 'object' &&
    'kind' in value &&
    (value.kind === 'agent' || value.kind === 'human' || value.kind === 'coding') &&
    'id' in value &&
    typeof value.id === 'string' &&
    'handle' in value &&
    typeof value.handle === 'string' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}
function isTeam(value: unknown): value is TeamInfo {
  return (
    !!value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'revision' in value &&
    typeof value.revision === 'number' &&
    'workspacePath' in value &&
    typeof value.workspacePath === 'string' &&
    'members' in value &&
    Array.isArray(value.members) &&
    value.members.every(isMember) &&
    'workspaces' in value &&
    Array.isArray(value.workspaces)
  );
}
function isRevisions(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((revision) => typeof revision === 'string');
}

function isDirectory(value: unknown): value is ConversationDirectory {
  return (
    !!value &&
    typeof value === 'object' &&
    (!('agentIcons' in value) || isRevisions(value.agentIcons)) &&
    (!('userIcons' in value) || isRevisions(value.userIcons)) &&
    (!('teamRecipients' in value) || (Array.isArray(value.teamRecipients) && value.teamRecipients.every(isMember))) &&
    'agents' in value &&
    Array.isArray(value.agents) &&
    value.agents.every(isMember) &&
    'humans' in value &&
    Array.isArray(value.humans) &&
    value.humans.every(isMember) &&
    'teams' in value &&
    Array.isArray(value.teams) &&
    value.teams.every(isTeam) &&
    'members' in value &&
    Array.isArray(value.members) &&
    value.members.every(isMember) &&
    'affinity' in value &&
    Array.isArray(value.affinity)
  );
}
class ConversationDirectoryStore {
  agents = $state.raw<Array<ConversationMember>>([]);
  agentIcons = $state.raw<Record<string, string>>({});
  userIcons = $state.raw<Record<string, string>>({});
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- icons are invalidated by directory revisions, not cache writes
  private icons = new Map<string, Promise<string | undefined>>();
  humans = $state.raw<Array<ConversationMember>>([]);
  teams = $state.raw<Array<TeamInfo>>([]);
  members = $state.raw<Array<ConversationMember>>([]);
  teamRecipients = $state.raw<Array<ConversationMember>>([]);
  affinity = $state.raw<Array<string>>([]);
  agentOverrideCounts = $state.raw<Record<string, number>>({});
  conversationId = $state<string>();
  loaded = $state(false);
  loading = $state(false);
  error = $state('');
  private sequence = 0;

  async load(conversationId = this.conversationId): Promise<void> {
    const generation = ++this.sequence;
    const local = connection.isLocalConversation(conversationId);
    const id = local && !conversationId?.startsWith('pending-') ? conversationId : undefined;
    if (id !== this.conversationId) {
      this.members = [];
      this.teamRecipients = [];
      this.affinity = [];
      this.conversationId = id;
    }
    this.loading = true;
    this.error = '';
    try {
      const response = await connection.send({ type: 'conversation_directory', conversationId: id?.split('~').at(-1) });
      if (generation !== this.sequence) {
        return;
      }
      if (!response.success || !isDirectory(response.data)) {
        throw new Error(response.error ?? 'Could not load agents');
      }
      const data = response.data;
      this.agents = data.agents;
      this.agentIcons = data.agentIcons ?? {};
      this.userIcons = data.userIcons ?? {};
      const revisions = new Set([...Object.values(this.agentIcons), ...Object.values(this.userIcons)]);
      for (const revision of this.icons.keys()) {
        if (!revisions.has(revision)) {
          this.icons.delete(revision);
        }
      }
      this.humans = data.humans;
      this.teams = data.teams;
      this.members = data.members;
      this.teamRecipients = data.teamRecipients ?? [];
      this.affinity = data.affinity;
      this.agentOverrideCounts = data.agentOverrideCounts ?? {};
      this.loaded = true;
    } catch (error) {
      if (generation === this.sequence) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (generation === this.sequence) {
        this.loading = false;
      }
    }
  }

  async removeGuest(conversationId: string, agentId: string): Promise<void> {
    const result = await connection.send({ type: 'remove_guest', conversationId, agentId });
    if (!result.success) {
      throw new Error(result.error ?? 'Could not remove guest');
    }
    if (this.conversationId === conversationId) {
      await this.load();
    }
  }

  async saveTeam(input: SaveTeamInput): Promise<TeamInfo> {
    const result = await connection.send({ type: 'save_team', ...input });
    if (!result.success || !isTeam(result.data)) {
      throw new Error(result.error ?? 'Could not save team');
    }
    await this.load();
    return result.data;
  }

  iconRevision(kind: 'agent' | 'human', id: string) {
    const revisions = kind === 'human' ? this.userIcons : this.agentIcons;
    return Object.hasOwn(revisions, id) ? revisions[id] : undefined;
  }

  icon(kind: 'agent' | 'human', id: string) {
    const revision = this.iconRevision(kind, id);
    if (!revision) {
      return;
    }
    let request = this.icons.get(revision);
    if (!request) {
      request = connection
        .send(kind === 'human' ? { type: 'get_user_icon', username: id, revision } : { type: 'get_agent_icon', agentId: id, revision })
        .then((result) => {
          if (!result.success || typeof result.data !== 'string') {
            if (this.icons.get(revision) === request) {
              this.icons.delete(revision);
            }
            return undefined;
          }
          return `data:image/svg+xml;base64,${result.data}`;
        })
        .catch(() => {
          if (this.icons.get(revision) === request) {
            this.icons.delete(revision);
          }
          return undefined;
        });
      this.icons.set(revision, request);
    }
    return request;
  }

  async saveUserIcon(svg: string | null): Promise<void> {
    const result = await connection.send({ type: 'save_user_icon', svg });
    if (!result.success) {
      throw new Error(result.error ?? 'Could not save profile icon');
    }
    await this.load();
  }

  async saveAgentIcon(agentId: string, svg: string | null): Promise<void> {
    const result = await connection.send({ type: 'save_agent_icon', agentId, svg });
    if (!result.success) {
      throw new Error(result.error ?? 'Could not save Agent icon');
    }
    await this.load();
  }
}
export const conversationDirectory = new ConversationDirectoryStore();
