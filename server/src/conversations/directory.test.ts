import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { conversationMentions, isTeamConversationId, MAX_AGENT_ICON_BYTES } from '../../../shared/dist/index.js';
import { readAgentConfig } from '../agents/config.js';
import { agentConversationId } from '../agents/id.js';
import type { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationDirectoryStore } from './directory.js';
import { Conversations } from './router.js';

let root: string;
let managerRoot: string;
let agent: string;
let store: ConversationDirectoryStore;
const primary = join(homedir(), 'projects', 'pimote');
const options = () => ({
  stateDir: join(root, 'state'),
  managerRoot,
  users: () => ['Bob', 'Ada', 'Iris', 'coding'],
  primary: (path: string) => (path === '/tasks/test' ? primary : path),
  workspaces: async () => [
    { name: 'iris', path: agent, nature: 'agent' as const },
    { name: 'manager', path: managerRoot, nature: 'agent' as const },
    { name: 'pimote', path: primary, nature: 'code' as const },
  ],
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'conversations-'));
  managerRoot = join(root, 'manager');
  agent = join(root, 'iris');
  await mkdir(managerRoot);
  await mkdir(join(agent, '.pimote'), { recursive: true });
  await writeFile(join(agent, '.pimote', 'agent.json'), JSON.stringify({ name: 'Iris', model: 'local/iris', description: 'Research' }));
  store = new ConversationDirectoryStore(options());
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

function restart() {
  store.close();
  store = new ConversationDirectoryStore(options());
}

it('resolves collisions across users, the coding agent and durable Agents, without listing code workspaces', async () => {
  const { agents, members, humans } = await store.list('Ada', primary, 'conversation');
  expect(agents.map((row) => row.name)).toEqual(['Manager', 'Iris']);
  const people = [...agents, ...humans, members.find((member) => member.kind === 'coding')!];
  for (const person of people) {
    expect(conversationMentions(`@${person.handle}, hello`, people)).toEqual([person]);
  }
  expect(agents.find((member) => member.handle === 'manager')?.id).toBe(agentConversationId(managerRoot));
});

it('restores membership, attributed posts, and independent board sequences without trusting client identities', async () => {
  const {
    agents: [manager, iris],
    humans: [ada, bob],
  } = await store.list('Ada');
  const team = await store.saveTeam('Ada', { name: 'Research', members: [{ ...iris, name: 'Fake', workspacePath: '/other' }, bob, bob], workspaces: [] });
  expect(isTeamConversationId(team.id)).toBe(true);
  expect(team.members).toEqual([ada, iris, bob]);
  const other = await store.saveTeam('Ada', { name: 'Ops', members: [manager], workspaces: [] });
  const notifications: Array<string> = [];
  const unsubscribe = store.subscribe((id, post) => notifications.push(`${id}/${post.sequence}`));
  const [first, second, separate] = await Promise.all([
    store.post(team.id, { ...ada, name: 'Bob' }, '@iris, results?', [iris, iris]),
    store.post(team.id, iris, '@Bob ready', [bob]),
    store.post(other.id, manager, 'done', []),
  ]);
  unsubscribe();
  expect([first.sequence, second.sequence, separate.sequence]).toEqual([1, 2, 1]);
  expect(notifications).toEqual([`${team.id}/1`, `${team.id}/2`, `${other.id}/1`]);
  expect(first).toMatchObject({ author: ada, mentions: [iris] });
  restart();
  expect((await store.list('Bob', team.workspacePath, team.id)).teams).toEqual([team]);
  expect((await store.list('Ada', agent, iris.id, iris.id)).teams).toEqual([team]);
  expect(store.posts(team.id)).toEqual([first, second]);
  expect(store.posts(team.id, 1)).toEqual([second]);
  await store.saveTeam('Ada', { ...team, teamId: team.id, members: [iris], name: 'Lab' });
  await expect(store.list('Bob', team.workspacePath, team.id)).rejects.toThrow(/Team not found/);
  await expect(store.saveTeam('Bob', { ...team, teamId: team.id })).rejects.toThrow(/Team not found/);
  await expect(store.post(team.id, bob, 'hello', [])).rejects.toThrow(/member/);
  await expect(store.post(team.id, ada, '@bob', [bob])).rejects.toThrow(/member/);
  const third = await store.post(team.id, ada, 'confirmed', []);
  expect(third.sequence).toBe(3);
  expect(store.recentPosts(team.id, 2)).toEqual([second, third]);
});

it('keeps each human’s last explicit recipients per Team across replies, restarts and roster edits', async () => {
  const {
    agents: [manager, iris],
    humans: [ada, bob],
  } = await store.list('Ada');
  const team = await store.saveTeam('Ada', { name: 'Research', members: [iris, bob, manager], workspaces: [] });
  const other = await store.saveTeam('Ada', { name: 'Planning', members: [iris, bob], workspaces: [] });
  await store.post(team.id, ada, '@iris @bob thoughts?');
  await store.post(team.id, bob, '@manager check this');
  await store.post(team.id, iris, '@manager a question');
  expect((await store.post(team.id, iris, 'An update')).mentions).toEqual([]);
  expect((await store.post(other.id, ada, 'Separate topic')).mentions).toEqual([]);
  restart();
  expect((await store.list('Ada', undefined, team.id)).teamRecipients).toEqual([iris, bob]);
  expect(await store.post(team.id, ada, 'And why?')).toMatchObject({ message: 'And why?', mentions: [iris, bob] });
  expect((await store.post(team.id, bob, 'Any luck?')).mentions).toEqual([manager]);
  await store.post(team.id, ada, '@iris just you');
  await writeFile(join(agent, '.pimote', 'agent.json'), JSON.stringify({ name: 'Researcher' }));
  expect((await store.post(team.id, ada, 'More?')).mentions).toMatchObject([{ id: iris.id, handle: 'researcher' }]);
  await store.saveTeam('Ada', { ...team, teamId: team.id, members: [manager, bob] });
  expect((await store.post(team.id, ada, 'Anyone?')).mentions).toEqual([]);
});

it('uses current handles to address an existing Team after an Agent rename without changing earlier posts', async () => {
  const {
    agents: [, iris],
    humans: [ada, bob],
  } = await store.list('Ada');
  const team = await store.saveTeam('Ada', { name: 'Research', members: [iris, bob], workspaces: [] });
  const original = await store.post(team.id, iris, '@bob, ready?', [bob]);
  await writeFile(join(agent, '.pimote', 'agent.json'), JSON.stringify({ name: 'Bob', description: 'Research assistant' }));
  const current = await store.list('Ada', team.workspacePath, team.id);
  const renamed = { ...iris, name: 'Bob', handle: 'bob', description: 'Research assistant' };
  expect(current.members).toEqual([ada, renamed, { ...bob, handle: 'bob-2' }]);
  expect(current.teams).toEqual([{ ...team, members: current.members }]);

  const participate = vi.fn(async () => 'Ready.');
  const router = new Conversations(store, {
    manager: { resolveAgentFolder: async () => agent, openAgent: async () => ({ id: iris.id, participate }) } as unknown as PimoteConversationManager,
    rotation: { mention: vi.fn(), messageSent: vi.fn() },
    holders: () => ['Ada'],
    linked: vi.fn(),
    changed: vi.fn(),
    error: vi.fn(),
  });
  const question = await router.postTeam(team.id, 'Ada', '@bob, any updates?');
  expect(question.mentions).toEqual([renamed]);
  await vi.waitFor(() => expect(router.busy(team.id)).toBe(false));
  expect(participate.mock.calls[0]).toEqual(expect.arrayContaining([team.id, expect.stringContaining('You are @bob ')]));
  expect(store.posts(team.id)).toEqual([original, question, expect.objectContaining({ author: renamed })]);
});

it('rejects a stale affinity edit rather than restoring a removed Team member', async () => {
  const {
    humans: [, bob, iris],
  } = await store.list('Ada');
  const team = await store.saveTeam('Ada', { name: 'Ops', members: [bob, iris], workspaces: [] });
  const [draft] = (await store.list('Bob')).teams;
  const current = await store.saveTeam('Ada', { ...team, teamId: team.id, members: [bob] });
  restart();
  await expect(store.saveTeam('Bob', { ...draft, teamId: team.id, workspaces: ['**/app'] })).rejects.toThrow(/Team has changed/);
  expect((await store.list(iris.id)).teams).toEqual([]);
  expect(store.team(team.id)).toEqual(current);
  const updated = await store.saveTeam('Bob', { ...current, teamId: team.id, workspaces: ['**/app'] });
  expect(updated.workspaces).toEqual(['**/app']);
});

it('retains offline members when editing but never transfers their access to a new username', async () => {
  const {
    humans: [, bob],
  } = await store.list('Ada');
  const team = await store.saveTeam('Ada', { name: 'Ops', members: [bob], workspaces: [] });
  store.close();
  store = new ConversationDirectoryStore({ ...options(), users: () => ['Ada', 'Robert'] });
  const renamed = await store.saveTeam('Ada', { ...team, teamId: team.id, name: 'Support' });
  expect(renamed.members).toContainEqual(bob);
  expect((await store.list('Robert')).teams).toEqual([]);
  expect((await store.list('Bob')).teams).toEqual([renamed]);
  await expect(store.saveTeam('Ada', { ...team, name: 'Another' })).rejects.toThrow(/member/);
});

it('keeps invitations and delivery cursors independent per Agent and per conversation across restart', async () => {
  const {
    agents: [manager, iris],
  } = await store.list('Ada');
  await store.invite('conversation', [iris.id, manager.id, iris.id]);
  await store.invite(iris.id, [manager.id]);
  await store.markDelivered('conversation', manager.id, 'pi:1');
  await store.markDelivered('conversation', iris.id, 'pi:2');
  await store.markDelivered(iris.id, manager.id, 'direct:3');
  await store.markDelivered('conversation', manager.id, 'pi:4');
  restart();
  expect(store.members('conversation')).toEqual([iris.id, manager.id]);
  expect(store.delivered('conversation', manager.id)).toBe('pi:4');
  expect(store.delivered('conversation', iris.id)).toBe('pi:2');
  expect(store.delivered(iris.id, manager.id)).toBe('direct:3');
  expect(store.delivered('other', iris.id)).toBeUndefined();
  expect((await store.list('Ada', agent, iris.id)).members.filter((member) => member.kind === 'agent')).toEqual([iris]);
  expect((await store.list('Ada', primary, 'other')).members.map((row) => row.kind)).toEqual(['coding', 'human']);
  store.removeGuest('conversation', manager.id);
  restart();
  expect(store.members('conversation')).toEqual([iris.id]);
  expect(store.delivered('conversation', manager.id)).toBeUndefined();
  expect(store.delivered('conversation', iris.id)).toBe('pi:2');
  expect(store.delivered(iris.id, manager.id)).toBe('direct:3');
});

it('matches Team and Agent globs against the task primary without inviting anyone or exposing private Teams', async () => {
  const {
    agents: [manager, iris],
  } = await store.list('Ada');
  await expect(store.saveAgentAffinity(iris.id, ['\n'])).rejects.toThrow(/workspace/);
  await expect(store.saveTeam('Ada', { name: 'Ops', members: [], workspaces: ['a\nb'] })).rejects.toThrow(/workspace/);
  await store.saveAgentAffinity(iris.id, ['~/projects/pi*']);
  expect(await readAgentConfig(agent)).toMatchObject({ model: 'local/iris', workspaces: ['~/projects/pi*'] });
  await store.saveTeam('Ada', { name: 'Ops', members: [manager, iris], workspaces: ['**/pimote'] });
  restart();
  const directory = await store.list('Ada', '/tasks/test', 'conversation');
  expect(directory.affinity.sort()).toEqual([manager.id, iris.id].sort());
  expect(directory.members.some((member) => member.kind === 'agent')).toBe(false);
  expect((await store.list('Bob', primary)).affinity).toEqual([iris.id]);
  expect((await store.list('Ada', '/elsewhere')).affinity).toEqual([]);
  await store.saveAgentAffinity(iris.id, []);
  expect((await store.list('Bob', primary)).affinity).toEqual([]);
});

it('persists an Agent icon alongside simultaneous affinity edits, without embedding images in rosters or posts', async () => {
  const id = agentConversationId(agent);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><style>.petal{fill:url(#pink)}</style><linearGradient id="pink"/><text class="petal">🌸</text></svg>';
  await Promise.all([store.saveAgentIcon(id, svg), store.saveAgentAffinity(id, ['**/docs'])]);
  restart();
  const directory = await store.list('Ada');
  const iris = directory.agents.find((member) => member.id === id)!;
  const team = await store.saveTeam('Ada', { name: 'Docs', members: [iris], workspaces: [] });
  const post = await store.post(team.id, iris, 'Hello', []);
  expect(JSON.stringify({ directory, team, post })).not.toContain('🌸');
  const revision = directory.agentIcons![id];
  expect(Buffer.from(await store.agentIcon(id, revision), 'base64').toString()).toBe(svg);
  await store.saveAgentIcon(id, null);
  restart();
  expect((await store.list('Ada')).agentIcons?.[id]).toBeUndefined();
  await expect(store.agentIcon(id, revision)).rejects.toThrow(/unavailable/);
  expect(await readAgentConfig(agent)).toEqual({ model: 'local/iris', name: 'Iris', description: 'Research', workspaces: ['**/docs'] });
});

it('rejects invalid or oversized SVGs on import and refuses active content in hand-edited icon settings', async () => {
  const id = agentConversationId(agent);
  const wrap = (content: string) => `<svg xmlns="http://www.w3.org/2000/svg">${content}</svg>`;
  const active = wrap('<script>alert(1)</script>');
  for (const bad of [
    'not an image',
    '<svg/>',
    wrap('<path>'),
    active,
    wrap('<g onload="go()"/>'),
    wrap('<image href="https://example.com"/>'),
    wrap('<style><![CDATA[@import "https://example.com/style.css";]]></style>'),
    wrap('<path fill="url(https://example.com/paint.svg#red)"/>'),
    wrap('<use xml:base="https://example.com" href="#shape"/>'),
    wrap('<set attributeName="href" to="https://example.com"/>'),
    wrap('é'.repeat(MAX_AGENT_ICON_BYTES / 2)),
  ]) {
    await expect(store.saveAgentIcon(id, bad)).rejects.toThrow(/SVG/);
  }
  await expect(store.saveAgentIcon(agent, wrap(''))).rejects.toThrow(/Agent not found/);
  await writeFile(join(agent, '.pimote', 'agent.json'), JSON.stringify({ iconSvg: active }));
  await expect(store.agentIcon(id, (await store.list('Ada')).agentIcons![id])).rejects.toThrow(/SVG/);
});

it('will not overwrite invalid settings or follow a linked settings directory when changing Agent affinity', async () => {
  const path = join(agent, '.pimote', 'agent.json');
  await writeFile(path, 'invalid');
  await expect(store.saveAgentAffinity(agentConversationId(agent), ['**'])).rejects.toThrow(/Invalid JSON/);
  await symlink(join(agent, '.pimote'), join(managerRoot, '.pimote'));
  await expect(store.saveAgentAffinity(agentConversationId(managerRoot), ['**'])).rejects.toThrow(/Cannot read/);
  expect(await readFile(path, 'utf8')).toBe('invalid');
  await expect(store.saveAgentAffinity(agentConversationId(root), ['**'])).rejects.toThrow(/Agent not found/);
});
