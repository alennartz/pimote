import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { setup } from '../../test-utils/queue-monitor.js';
import { agentConversationId } from '../agents/id.js';
import { deleteAgent } from '../agents/delete.js';
import { ConfigRuntime } from '../config-runtime.js';
import { parseConfig } from '../config.js';
import { ConversationDirectoryStore } from '../conversations/directory.js';
import { includedWorkspaces, scanWorkspaceModel } from '../workspace-model/index.js';

async function administration() {
  const { act, administration, dir, manager, profiles, restart, config } = await setup();
  const root = join(dir, 'homes');
  const home = join(root, 'Ada');
  const agentId = agentConversationId(home);
  const configPath = join(dir, 'config.json');
  const content = JSON.stringify({ roots: [root], managerRoot: config.managerRoot, agents: { trustedExtras: { [home]: 'old-approval' } } });
  await writeFile(configPath, content);
  await mkdir(root);
  const runtime = new ConfigRuntime({ configPath, config: parseConfig(content, configPath) });
  const listLazy = async () =>
    includedWorkspaces((await scanWorkspaceModel({ roots: [root] })).roots).map(({ entry }) => ({
      ...entry,
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeConversationCount: 0,
      externalProcessCount: 0,
    }));
  const directory = new ConversationDirectoryStore({
    stateDir: dir,
    managerRoot: config.managerRoot,
    workspaces: listLazy,
    users: () => ['Alice', 'Bob'],
    primary: (path) => path,
  });
  onTestFinished(() => directory.close());
  const removed = vi.fn();
  administration.agents = {
    list: (user) => directory.list(user),
    saveTeam: (user, input) => directory.saveTeam(user, input),
    runtime,
    resolveAgentFolder: async (id) => (await listLazy()).find((row) => agentConversationId(row.path) === id)?.path,
    saveAgentIcon: (id, svg) => directory.saveAgentIcon(id, svg),
    changed: vi.fn(),
    deleteAgent: (id, path, signal) =>
      manager.withConversationOperation(id, () =>
        deleteAgent(
          {
            runtime,
            directory,
            manager,
            activity: { closeIdleConversationsAt: async () => [] },
            workspaces: { listLazy },
            isOpen: () => profiles.holders(new Set([id])).length > 0,
            removed,
          },
          id,
          path,
          signal,
        ),
      ),
  };
  await restart();
  const created = await act('create_workspace', { kind: 'agent', parentPath: root, name: 'Ada', description: 'Design', prompt: 'Review designs.' });
  expect(created.error, created.output).toBe(false);
  return { act, agentId, home, root, runtime, directory, profiles, manager, removed, listLazy };
}

it('uses the human requester for Manager administration, independently of the active work queue', async () => {
  const { act, agentId, directory } = await administration();
  const agents = await act('find_agents', { query: 'Design' });
  expect(agents.error, agents.output).toBe(false);
  expect(agents.output).toContain(agentId);
  const settings = await act('get_agent_settings', { agentId });
  expect(settings.error, settings.output).toBe(false);
  expect(settings.output).toContain('Review designs.');
  const args = { name: 'Design review', members: [{ kind: 'agent', id: agentId }] };
  expect((await act('create_team', args, '')).error).toBe(true);
  expect(directory.teams()).toEqual([]);
  const created = await act('create_team', args);
  expect(created.error, created.output).toBe(false);
  expect((await act('find_teams', {}, 'Bob')).output).not.toContain(args.name);
  const [team] = directory.teams();
  expect(team.members.map((member) => member.id)).toEqual(['Alice', agentId]);
  const saved = await act('update_team', { teamId: team.id, revision: team.revision, addMembers: [{ kind: 'human', id: 'Bob' }] });
  expect(saved.error, saved.output).toBe(false);
  expect((await act('find_teams', {}, 'Bob')).output).toContain(args.name);
});

it('removes only a confirmed, detached Agent, preserving its private state outside discovery and revoking access', async () => {
  const { act, agentId, home, root, directory, profiles, manager, removed, runtime, listLazy } = await administration();
  const remove = (confirmPath = home, user = 'Alice') => act('delete_agent', { agentId, confirmPath }, user);
  expect((await remove(home, '')).error).toBe(true);
  expect((await remove(root)).error).toBe(true);
  const agent = (await directory.list('Alice')).agents.find(({ id }) => id === agentId)!;
  await directory.inviteAgents('code', [agent]);
  const team = await directory.saveTeam('Bob', { name: 'Private', members: [agent], workspaces: [] });
  expect((await remove()).error).toBe(true);
  expect(runtime.snapshot().agents?.trustedExtras?.[home]).toBe('old-approval');
  expect(directory.isGuest('code', agentId)).toBe(true);
  await directory.saveTeam('Bob', { ...team, teamId: team.id, members: [] });
  await profiles.link('Bob', { conversationId: agentId, workspacePath: home });
  expect((await remove()).error).toBe(true);
  await profiles.unlink('Bob', agentId);
  await manager.openAgent(home);
  const detach = manager.agentActivity.observe(agentId);
  expect((await remove()).error).toBe(true);
  detach();
  expect(removed).not.toHaveBeenCalled();
  const result = await remove();
  expect(result.error, result.output).toBe(false);
  expect(removed).toHaveBeenCalledOnce();
  expect(await listLazy()).toEqual([]);
  expect(manager.getAgent(agentId)).toBeUndefined();
  expect(directory.isGuest('code', agentId)).toBe(false);
  expect(runtime.snapshot().agents?.trustedExtras?.[home]).toBeUndefined();
  const trash = join(root, '.pimote-deleted-agents');
  const recovery = join(trash, (await readdir(trash))[0], 'Ada');
  expect(result.output).toContain(recovery);
  expect(await readFile(join(recovery, 'SOUL.md'), 'utf8')).toBe('Review designs.');
  expect(await readdir(join(recovery, '.pimote', 'agent'))).not.toHaveLength(0);
  expect(() => directory.inviteAgents('code', [agent])).toThrow(/available/);
});
