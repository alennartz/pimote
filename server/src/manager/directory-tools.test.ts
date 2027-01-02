import { compile } from '@earendil-works/pi-schema';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentConversationId } from '../agents/id.js';
import { ConversationDirectoryStore } from '../conversations/directory.js';
import { registerDirectoryTools } from './directory-tools.js';
import type { ToolRegistry } from './registry.js';

let root: string;
let directory: ConversationDirectoryStore;
let requester: string;
let offline: boolean;
const tools = new Map<string, Parameters<ToolRegistry['registerTool']>[0]>();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'manager-directory-'));
  const path = join(root, 'iris');
  await mkdir(join(path, '.pimote'), { recursive: true });
  await writeFile(join(path, '.pimote', 'agent.json'), JSON.stringify({ name: 'Iris', description: 'Debugger', workspaces: ['/api'] }));
  offline = false;
  requester = 'Ada';
  directory = new ConversationDirectoryStore({
    stateDir: join(root, 'state'),
    managerRoot: join(root, 'manager'),
    users: () => ['Ada', 'Bob', 'Iris'],
    primary: (path) => path,
    workspaces: async () => (offline ? [] : [{ name: 'iris', nature: 'agent', path }]),
  });
  registerDirectoryTools({ registerTool: (tool) => tools.set(tool.name, tool) }, directory, () => requester);
});

afterEach(async () => {
  tools.clear();
  directory.close();
  await rm(root, { recursive: true, force: true });
});

async function call(name: string, input: Record<string, unknown> = {}, signal?: AbortSignal) {
  const tool = tools.get(name)!;
  const args = tool.prepareArguments?.(input) ?? input;
  expect(compile(tool.parameters).errors(args)).toEqual([]);
  const result = await tool.execute('call', args, signal, undefined, { cwd: root, sessionManager: { getSessionId: () => 'manager', getSessionName: () => 'Manager' } });
  if (!result.isError) {
    expect(compile(tool.outputSchema!).errors(result.structuredContent)).toEqual([]);
  }
  return result;
}

it('resolves Agent identities and limits Team discovery, inherited affinity and edits to the requester’s memberships', async () => {
  const agent = { kind: 'agent', id: agentConversationId(join(root, 'iris')) };
  const human = { kind: 'human', id: 'Iris' };
  const created = await call('pimote_create_team', { name: 'Review', members: [agent, human], workspaces: ['/web-*'] });
  const [team] = (await directory.list('Ada')).teams;
  expect(created.structuredContent).toMatchObject({
    team: { id: team.id, revision: 1, members: [{ id: 'Ada' }, { ...agent, handle: 'iris' }, { ...human, handle: 'iris-2' }] },
  });
  expect((await call('pimote_find_agents', { query: ' DebugGer ' })).structuredContent).toMatchObject({
    agents: [{ id: agent.id, name: 'Iris', workspacePath: join(root, 'iris'), workspaces: ['/api'], teams: [{ id: team.id, name: 'Review', workspaces: ['/web-*'] }] }],
  });
  requester = 'Iris';
  expect((await call('pimote_find_teams', { query: '@IRIS-2' })).structuredContent).toMatchObject({ teams: [{ id: team.id, revision: 1 }] });
  requester = 'Bob';
  expect((await call('pimote_find_teams')).structuredContent).toEqual({ teams: [] });
  expect((await call('pimote_find_agents', { query: agent.id })).structuredContent).toMatchObject({ agents: [{ teams: [] }] });
  expect(await call('pimote_update_team', { teamId: team.id, revision: 1, name: 'Changed' })).toMatchObject({ isError: true });
  expect((await directory.list('Ada')).teams).toEqual([team]);
});

it('edits by revision without dropping offline members or resetting unrelated Team settings', async () => {
  const {
    agents: [, iris],
    humans: [, bob],
  } = await directory.list('Ada');
  const team = await directory.saveTeam('Ada', { name: 'Ops', members: [iris, bob], workspaces: ['~/work'] });
  offline = true;
  const target = { teamId: team.id, revision: team.revision };
  const changes = { removeMembers: [{ kind: 'human', id: 'Bob' }], addMembers: [{ kind: 'human', id: 'Iris' }] };
  expect((await call('pimote_update_team', { ...target, ...changes })).structuredContent).toMatchObject({
    team: { name: 'Ops', revision: 2, members: [{ id: 'Ada' }, { id: iris.id }, { id: 'Iris' }], workspaces: ['~/work'] },
  });
  expect((await directory.list('Bob')).teams).toEqual([]);
  expect(await call('pimote_update_team', { ...target, workspaces: [] })).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/changed/) } });
  expect((await call('pimote_update_team', { ...target, revision: 2, name: 'Support', workspaces: [] })).structuredContent).toMatchObject({
    team: { name: 'Support', revision: 3, members: [{ id: 'Ada' }, { id: iris.id }, { id: 'Iris' }], workspaces: [] },
  });
});

it('rejects invalid roster changes and unbound or canceled requests without a write', async () => {
  const team = await directory.saveTeam('Ada', { name: 'Ops', members: [], workspaces: [] });
  const target = { teamId: team.id, revision: team.revision };
  expect(await call('pimote_update_team', { ...target, removeMembers: [{ kind: 'human', id: 'Ada' }] })).toMatchObject({ isError: true });
  expect(await call('pimote_update_team', { ...target, addMembers: [{ kind: 'agent', id: 'Iris' }] })).toMatchObject({ isError: true });
  await expect(call('pimote_update_team', { ...target, name: 'Changed' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  requester = '';
  expect(await call('pimote_find_agents')).toMatchObject({ isError: true });
  expect(await call('pimote_create_team', { name: 'Review' })).toMatchObject({ isError: true });
  expect((await directory.list('Ada')).teams).toEqual([team]);
});
