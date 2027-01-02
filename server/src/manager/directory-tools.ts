import { arr, bool, int, nullable, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import type { ConversationDirectory, ConversationMember, SaveTeamInput, TeamInfo } from '../../../shared/dist/index.js';
import { raceSignal } from '../concurrency.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import type { ToolRegistry } from './registry.js';
import { rowResult } from './row-result.js';
import { spillRows } from './spill.js';

export interface DirectoryPort {
  list(user: string): Promise<ConversationDirectory>;
  saveTeam(user: string, input: SaveTeamInput): Promise<TeamInfo>;
}

const memberRef = obj({
  kind: oneOf(['agent', 'human'], { description: 'Local Agent or Pimote user.' }),
  id: str({ minLength: 1, description: 'Exact Agent ID or username, not a handle.' }),
});
type MemberRef = Static<typeof memberRef>;
const pattern = str({ minLength: 1, maxLength: 4096 });
const findAgents = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of name, handle, ID, description or home path; default all Agents.' })),
});
const findTeams = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of Team name or ID, or member name, handle or ID; default all visible Teams.' })),
});
const createTeam = toolObject({
  name: str({ minLength: 1, description: 'Team display name.' }),
  members: opt(arr(memberRef, { description: 'Initial roster besides the requester, default empty.' })),
  workspaces: opt(arr(pattern, { description: 'Workspace affinity path globs, default none.' })),
});
const updateTeam = toolObject({
  teamId: str({ minLength: 1, description: 'Exact Team ID.' }),
  revision: int({ minimum: 0, description: 'Revision of the roster and settings being edited.' }),
  name: opt(str({ description: 'New display name, default unchanged.' })),
  addMembers: opt(arr(memberRef, { description: 'People and Agents to add, default none.' })),
  removeMembers: opt(arr(memberRef, { description: 'Current members to remove, excluding the requester; default none.' })),
  workspaces: opt(arr(pattern, { description: 'Replacement affinity path globs, default unchanged; [] clears affinity.' })),
});
const teamFields = { id: str(), name: str(), workspaces: arr(str()) };
const identity = { id: str(), name: str(), handle: str() };
const teamSchema = obj({ ...teamFields, revision: int(), workspacePath: str(), members: arr(obj({ ...identity, kind: oneOf(['human', 'agent']) })) });
const agentSchema = obj({
  ...identity,
  workspacePath: str(),
  description: nullable(str()),
  workspaces: arr(str()),
  teams: arr(obj(teamFields)),
  hasIcon: bool(),
  overrideCount: int(),
});

function teamRow(team: TeamInfo) {
  return { ...team, members: team.members.map(({ kind, id, name, handle }) => ({ kind, id, name, handle })) };
}

function matches(member: ConversationMember, query: string): boolean {
  return [member.id, member.name, `@${member.handle}`].some((value) => value.toLowerCase().includes(query));
}

function sameMember(a: Pick<ConversationMember, 'kind' | 'id'>, b: MemberRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function resolveMembers(directory: ConversationDirectory, refs: Array<MemberRef> = []) {
  return refs.map((ref) => {
    const people = ref.kind === 'agent' ? directory.agents : directory.humans;
    const member = people.find((person) => sameMember(person, ref));
    if (!member) {
      throw new Error(`Unknown Team member: ${ref.kind} ${ref.id}.`);
    }
    return member;
  });
}

function editTeam(directory: ConversationDirectory, user: string, params: Static<typeof updateTeam>): SaveTeamInput {
  const { teamId, revision, workspaces } = params;
  const team = directory.teams.find((row) => row.id === teamId);
  if (!team) {
    throw new Error('Team not found.');
  }
  if (team.revision !== revision) {
    throw new Error('This Team has changed. Review the current roster and settings with pimote_find_teams.');
  }
  const name = params.name?.trim();
  const additions = params.addMembers ?? [];
  const removals = params.removeMembers ?? [];
  if (!name && !workspaces && !additions.length && !removals.length) {
    throw new Error('Specify a Team name, roster change or workspace affinity.');
  }
  const members = [...team.members];
  for (const ref of removals) {
    if (ref.kind === 'human' && ref.id === user) {
      throw new Error('The requester must remain on the Team.');
    }
    if (additions.some((addition) => sameMember(addition, ref))) {
      throw new Error('Cannot add and remove the same Team member.');
    }
    const index = members.findIndex((member) => sameMember(member, ref));
    if (index < 0) {
      throw new Error(`Not on this Team: ${ref.kind} ${ref.id}.`);
    }
    members.splice(index, 1);
  }
  members.push(...resolveMembers(directory, additions));
  return { teamId, revision, name: name || team.name, workspaces: workspaces ?? team.workspaces, members };
}

export function registerDirectoryTools(pi: ToolRegistry, port: DirectoryPort, requester: () => string): void {
  async function run(signal: AbortSignal | undefined, action: (directory: ConversationDirectory, user: string) => Promise<JsonToolResult>) {
    signal?.throwIfAborted();
    try {
      const user = requester();
      if (!user?.trim()) {
        throw new Error('Expected a request from one Pimote user.');
      }
      const pending = port.list(user);
      const directory = await (signal ? raceSignal(pending, signal) : pending);
      signal?.throwIfAborted();
      return await action(directory, user);
    } catch (error) {
      signal?.throwIfAborted();
      return errorToolResult(error instanceof Error ? error.message : String(error));
    }
  }

  async function save(user: string, input: SaveTeamInput) {
    const team = teamRow(await port.saveTeam(user, input));
    const { spill, warning } = await spillRows(input.teamId ? 'pimote_update_team' : 'pimote_create_team', [team]);
    const modelView = spill || warning ? { team: { id: team.id, revision: team.revision }, spill, warning } : { team };
    return jsonToolResult({ team }, { modelView, details: spill });
  }

  pi.registerTool({
    name: 'pimote_find_agents',
    label: 'Find Agents',
    exposure: 'direct',
    promptSnippet: 'Identify local Agents and check workspace affinity and Team membership.',
    description:
      'Returns agents with ID, handle, name, description, home workspacePath, icon status, override count, direct workspaces and Teams visible to the requester with their affinity. Oversized lists include a JSONL spill or warning.',
    annotations: { readOnlyHint: true },
    parameters: findAgents,
    outputSchema: obj({ agents: arr(agentSchema) }),
    execute: (_id, params, signal) =>
      run(signal, async ({ agents, teams, agentIcons, agentOverrideCounts }) => {
        const query = params.query?.trim().toLowerCase() ?? '';
        const rows = agents
          .filter((agent) => matches(agent, query) || agent.description?.toLowerCase().includes(query) || agent.workspacePath?.toLowerCase().includes(query))
          .map(({ id, handle, name, workspacePath, description, workspaces }) => ({
            id,
            handle,
            name,
            workspacePath,
            description: description ?? null,
            workspaces: workspaces ?? [],
            teams: teams.filter((team) => team.members.some((member) => member.kind === 'agent' && member.id === id)).map(({ id, name, workspaces }) => ({ id, name, workspaces })),
            hasIcon: !!agentIcons?.[id],
            overrideCount: agentOverrideCounts?.[id] ?? 0,
          }));
        return rowResult('pimote_find_agents', 'agents', rows, signal);
      }),
  });
  pi.registerTool({
    name: 'pimote_find_teams',
    label: 'Find Teams',
    exposure: 'direct',
    promptSnippet: 'Look up Team rosters, revisions and workspace affinity.',
    description:
      'Returns teams the requester belongs to, with ID, revision, name, board workspacePath, members and workspace globs. Oversized lists include a JSONL spill or warning.',
    annotations: { readOnlyHint: true },
    parameters: findTeams,
    outputSchema: obj({ teams: arr(teamSchema) }),
    execute: (_id, params, signal) =>
      run(signal, async ({ teams }) => {
        const query = params.query?.trim().toLowerCase() ?? '';
        const found = teams.filter(
          (team) => team.name.toLowerCase().includes(query) || team.id.toLowerCase().includes(query) || team.members.some((member) => matches(member, query)),
        );
        return rowResult('pimote_find_teams', 'teams', found.map(teamRow), signal);
      }),
  });
  pi.registerTool({
    name: 'pimote_create_team',
    label: 'Create Team',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Create a Team and its shared board.',
    promptGuidelines: ['For roster additions in pimote_create_team and pimote_update_team, resolve identities with pimote_find_agents and pimote_list_users.'],
    description:
      'Creates a Team with the requester included and gives members board access. Returns team with ID, revision, roster and affinity, or ID and revision with a spill or warning for oversized Teams.',
    annotations: { destructiveHint: false },
    parameters: createTeam,
    outputSchema: obj({ team: teamSchema }),
    execute: (_id, { name, members, workspaces }, signal) =>
      run(signal, async (directory, user) => save(user, { name, members: resolveMembers(directory, members), workspaces: workspaces ?? [] })),
  });
  pi.registerTool({
    name: 'pimote_update_team',
    label: 'Update Team',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Rename a Team, change membership or edit workspace affinity.',
    promptGuidelines: ['Before pimote_update_team, check the current roster and revision with pimote_find_teams.'],
    description:
      'Applies changes only at the supplied revision. Joining grants board history access; removal revokes access and archives an Agent’s Team context. Returns team with ID, new revision, roster and affinity, or ID and revision with a spill or warning for oversized Teams.',
    annotations: { destructiveHint: true },
    parameters: updateTeam,
    outputSchema: obj({ team: teamSchema }),
    execute: (_id, params, signal) => run(signal, async (directory, user) => save(user, editTeam(directory, user, params))),
  });
}
