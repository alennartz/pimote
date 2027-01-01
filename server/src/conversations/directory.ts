import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, matchesGlob } from 'node:path';
import { conversationMentions, countAgentOverrides, isTeamConversationId } from '../../../shared/dist/index.js';
import type { ConversationDirectory, ConversationMember, SaveTeamInput, TeamInfo, TeamPost, WorkspaceInfo } from '../../../shared/dist/index.js';
import { readAgentConfig, updateAgentConfig, workspacePatterns } from '../agents/config.js';
import { iconRevision, validateAgentIcon } from '../agents/icon.js';
import { agentConversationId, isAgentConversationId } from '../agents/id.js';
import { mapWithConcurrency } from '../concurrency.js';
import { expandHomePath } from '../config.js';
import type { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationRecords } from './records.js';

type Workspace = Pick<WorkspaceInfo, 'path' | 'name' | 'nature' | 'agent'>;
type DirectoryOptions = {
  stateDir: string;
  managerRoot: string;
  workspaces: () => Promise<ReadonlyArray<Workspace>>;
  users: () => ReadonlyArray<string>;
  primary: (path: string) => string;
  agents?: () => Pick<PimoteConversationManager, 'resolveAgentFolder' | 'openAgent' | 'archiveGuest'>;
};

function handles(reserved: Array<string> = []) {
  const taken = new Set(['coding', ...reserved]);
  return (name: string) => {
    const stem =
      name
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}_.-]+/gu, '-')
        .replaceAll(/\.{2,}/g, '.')
        .replaceAll(/^[.-]+|[.-]+$/g, '') || 'member';
    let handle = stem;
    for (let suffix = 2; taken.has(handle); suffix++) {
      handle = `${stem}-${suffix}`;
    }
    taken.add(handle);
    return handle;
  };
}

function matches(primary: string, globs: Array<string> = []): boolean {
  return globs.some((glob) => matchesGlob(primary, expandHomePath(glob, homedir())));
}

function rosterMember(members: Array<ConversationMember>, requested: ConversationMember): ConversationMember {
  const member = members.find((candidate) => candidate.id === requested?.id && candidate.kind === requested.kind);
  if (!member) {
    throw new Error('Unknown Team member.');
  }
  return member;
}

function agentIds(roster: Array<ConversationMember>) {
  return new Set(roster.flatMap((m) => (m.kind === 'agent' ? [m.id] : [])));
}

// Team membership is durable by kind and ID. Offline members keep their saved identity,
// but may need a new handle if someone in the directory now uses theirs.
function liveRoster(team: TeamInfo, agents: Array<ConversationMember>, humans: Array<ConversationMember>): TeamInfo {
  const fallback = handles([...agents, ...humans].map((person) => person.handle));
  const members = team.members.map((member) => {
    const people = member.kind === 'agent' ? agents : humans;
    return people.find((person) => person.id === member.id) ?? { ...member, handle: fallback(member.handle) };
  });
  return { ...team, members };
}

type PostListener = (teamId: string, post: TeamPost) => void;

export class ConversationDirectoryStore extends ConversationRecords {
  private readonly listeners = new Set<PostListener>();
  private settingsWrite = Promise.resolve();

  constructor(private readonly options: DirectoryOptions) {
    super(options.stateDir);
  }

  private async folders(): Promise<Array<Workspace>> {
    const { managerRoot } = this.options;
    const rows = (await this.options.workspaces()).filter((row) => row.nature === 'agent' && row.path !== managerRoot);
    rows.sort((a, b) => a.path.localeCompare(b.path));
    return [{ path: managerRoot, name: 'Manager', nature: 'agent' }, ...rows];
  }

  private async people(user: string) {
    const folders = await this.folders();
    const settings = await mapWithConcurrency(folders, 8, (row) => readAgentConfig(row.path).catch(() => undefined));
    const handle = handles();
    const agents: Array<ConversationMember> = folders.map((row, index) => {
      const local = settings[index];
      const name = row.path === this.options.managerRoot ? 'Manager' : local?.name?.trim() || row.agent?.name?.trim() || row.name || basename(row.path);
      return {
        kind: 'agent',
        id: agentConversationId(row.path),
        name,
        handle: handle(name),
        workspacePath: row.path,
        description: local?.description ?? row.agent?.description,
        workspaces: local?.workspaces ?? [],
      };
    });
    const users = [...new Set([...this.options.users(), user])].filter(Boolean).sort();
    const humans: Array<ConversationMember> = users.map((name) => ({ kind: 'human', id: name, name, handle: handle(name) }));
    return { agents, humans, settings };
  }

  async list(user: string, workspacePath?: string, conversationId?: string, actingAgentId?: string): Promise<ConversationDirectory> {
    const { agents, humans, settings } = await this.people(user);
    const agentOverrideCounts = Object.fromEntries(agents.map((agent, i) => [agent.id, countAgentOverrides(settings[i] ?? {})]));
    const agentIcons: Record<string, string> = {};
    for (const [index, local] of settings.entries()) {
      if (local?.iconSvg !== undefined) {
        agentIcons[agents[index].id] = iconRevision(local.iconSvg);
      }
    }
    const teams = this.teams()
      .filter((team) => team.members.some((member) => member.kind === (actingAgentId ? 'agent' : 'human') && member.id === (actingAgentId ?? user)))
      .map((team) => liveRoster(team, agents, humans));
    const members: Array<ConversationMember> = [];
    const affinity = new Set<string>();
    let teamRecipients: Array<ConversationMember> | undefined;
    if (conversationId && isTeamConversationId(conversationId)) {
      const team = teams.find((candidate) => candidate.id === conversationId);
      if (!team) {
        throw new Error('Team not found.');
      }
      members.push(...team.members);
      if (!actingAgentId) {
        teamRecipients = this.followUp(team, user);
      }
    } else {
      if (conversationId) {
        const ids = new Set(this.members(conversationId));
        if (isAgentConversationId(conversationId)) {
          ids.add(conversationId);
        } else {
          members.push({ kind: 'coding', name: 'Coding agent', handle: 'coding', id: conversationId });
        }
        members.push(...agents.filter((agent) => ids.has(agent.id)), ...humans.filter((human) => human.id === user));
      }
      if (workspacePath) {
        const primary = this.options.primary(workspacePath);
        for (const agent of agents) {
          if (matches(primary, agent.workspaces)) {
            affinity.add(agent.id);
          }
        }
        for (const team of teams) {
          if (matches(primary, team.workspaces)) {
            for (const member of team.members) {
              if (member.kind === 'agent') {
                affinity.add(member.id);
              }
            }
          }
        }
      }
    }
    return { agents, humans, teams, members, affinity: [...affinity], agentOverrideCounts, agentIcons, teamRecipients };
  }

  private async agentFolder(agentId: string) {
    const agent = (await this.folders()).find((row) => agentConversationId(row.path) === agentId);
    if (!agent) {
      throw new Error('Agent not found.');
    }
    return agent.path;
  }

  private updateSettings(agentId: string, patch: Parameters<typeof updateAgentConfig>[1]) {
    // Affinity and icon edits read-modify-write the same portable settings file.
    const write = this.settingsWrite.then(async () => updateAgentConfig(await this.agentFolder(agentId), patch));
    this.settingsWrite = write.catch(() => {});
    return write;
  }

  async saveAgentAffinity(agentId: string, workspaces: Array<string>): Promise<void> {
    await this.updateSettings(agentId, { workspaces: workspacePatterns(workspaces) });
  }

  async saveAgentIcon(agentId: string, svg: string | null): Promise<void> {
    if (svg !== null) {
      validateAgentIcon(svg);
    }
    await this.updateSettings(agentId, { iconSvg: svg ?? undefined });
  }

  async agentIcon(agentId: string, revision: string): Promise<string> {
    const { iconSvg } = await readAgentConfig(await this.agentFolder(agentId));
    if (!iconSvg || iconRevision(iconSvg) !== revision) {
      throw new Error('Agent icon unavailable.');
    }
    validateAgentIcon(iconSvg);
    return Buffer.from(iconSvg).toString('base64');
  }

  // A directory scan may have finished before the Agent was moved to recovery.
  private checkNewMembers(members: Array<ConversationMember>, existing = new Set<string>()) {
    for (const member of members) {
      if (
        member.kind === 'agent' &&
        !existing.has(member.id) &&
        member.workspacePath !== this.options.managerRoot &&
        (!member.workspacePath || !existsSync(member.workspacePath))
      ) {
        throw new Error('Agent no longer available.');
      }
    }
  }

  inviteAgents(id: string, agents: Array<ConversationMember>) {
    this.checkNewMembers(agents);
    return this.invite(
      id,
      agents.map((agent) => agent.id),
    );
  }

  isGuest(host: string, agentId: string): boolean {
    return isTeamConversationId(host) ? !!this.team(host)?.members.some((member) => member.kind === 'agent' && member.id === agentId) : this.members(host).includes(agentId);
  }

  private async syncMember(team: TeamInfo, agentId: string, joined: boolean) {
    const manager = this.options.agents?.();
    if (!manager) {
      return;
    }
    if (!joined) {
      return manager.archiveGuest(team.id, agentId);
    }
    const folder = await manager.resolveAgentFolder(agentId);
    const chat = folder && (await manager.openAgent(folder));
    if (chat && chat.id === agentId) {
      await chat.joinGuest(team.id, { name: `Team: ${team.name}` }, () => this.team(team.id)?.name === team.name);
    }
  }

  // Concurrent posts share the same scan so disk latency can't reorder them on a board.
  private rosterScan?: ReturnType<ConversationDirectoryStore['people']>;

  async liveTeam(id: string): Promise<TeamInfo | undefined> {
    this.rosterScan ??= this.people('').finally(() => {
      this.rosterScan = undefined;
    });
    const { agents, humans } = await this.rosterScan;
    const team = this.team(id);
    return team && liveRoster(team, agents, humans);
  }

  async saveTeam(user: string, input: SaveTeamInput): Promise<TeamInfo> {
    if (typeof input.name !== 'string' || !input.name.trim() || !Array.isArray(input.members)) {
      throw new Error('A Team needs a name and a roster.');
    }
    const { humans, agents } = await this.people(user);
    const creator = humans.find((member) => member.id === user);
    const existing = input.teamId === undefined ? undefined : this.team(input.teamId);
    if (!creator || (input.teamId !== undefined && !existing?.members.some((member) => member.kind === 'human' && member.id === user))) {
      throw new Error('Team not found.');
    }
    if (input.teamId !== undefined && input.revision !== existing?.revision) {
      throw new Error('This Team has changed. Reopen the editor to review the latest members and settings.');
    }
    const available = [...humans, ...agents];
    if (existing) {
      for (const member of liveRoster(existing, agents, humans).members) {
        if (!available.includes(member)) {
          available.push(member);
        }
      }
    }
    const members = [...new Set([creator, ...input.members.map((member) => rosterMember(available, member))])];
    const id = existing?.id ?? `team-${randomUUID()}`;
    const team = {
      id,
      revision: (existing?.revision ?? 0) + 1,
      name: input.name.trim(),
      workspacePath: id.replace(/^team-/, 'team:'),
      members,
      workspaces: workspacePatterns(input.workspaces),
    };
    const previous = agentIds(existing?.members ?? []);
    const current = agentIds(members);
    this.checkNewMembers(members, previous);
    this.putTeam(
      team,
      [...previous].filter((id) => !current.has(id)),
    );
    const changes: Array<Promise<void>> = [];
    for (const agentId of new Set([...previous, ...current])) {
      const joined = current.has(agentId);
      if (!joined || !previous.has(agentId) || existing?.name !== team.name) {
        changes.push(this.syncMember(team, agentId, joined));
      }
    }
    // The durable roster is authoritative even when a member is offline. Agent startup reconciles it.
    await Promise.all(changes.map((change) => change.catch((error: unknown) => console.warn(`[Team] Could not sync membership for ${id}`, error))));
    return team;
  }

  subscribe(listener: PostListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private followUp(team: TeamInfo, user: string) {
    const prior = this.lastAddress(team.id, user);
    return team.members.filter((member) => prior.some(({ kind, id }) => member.kind === kind && member.id === id));
  }

  async post(id: string, author: ConversationMember, message: string, mentions?: Array<ConversationMember>, entryId: string = randomUUID()): Promise<TeamPost> {
    const generation = author.kind === 'agent' ? this.guestGeneration(id, author.id) : undefined;
    const team = await this.liveTeam(id);
    if (generation !== undefined && generation !== this.guestGeneration(id, author.id)) {
      throw new Error('Team membership changed before the post was sent.');
    }
    if (!team) {
      throw new Error('Team not found.');
    }
    if (!message.trim()) {
      throw new Error('A Team post must contain text.');
    }
    const sender = rosterMember(team.members, author);
    const explicit = mentions
      ? [...new Set(mentions.map((mention) => rosterMember(team.members, mention)))]
      : conversationMentions(message, team.members).filter((member) => member !== sender);
    const inherited = sender.kind === 'human' && !mentions && !explicit.length ? this.followUp(team, sender.id) : [];
    const post = this.append(id, {
      id: entryId,
      timestamp: Date.now(),
      message,
      author: sender,
      mentions: inherited.length ? inherited : explicit,
      implicit: inherited.length ? true : undefined,
    });
    for (const listener of this.listeners) {
      try {
        listener(id, post);
      } catch (error) {
        console.error('[Team] Post listener failed:', error);
      }
    }
    return post;
  }
}
