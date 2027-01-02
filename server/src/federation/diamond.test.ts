import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type {
  ConversationDirectory,
  ListWorkspacesResponseData,
  OpenConversationResponseData,
  PimoteCommand,
  PimoteEvent,
  PimoteResponse,
  PimoteServerMessage,
  RotationSnapshot,
  SearchLauncherResponseData,
  UserConversationsChangedEvent,
} from '../../../shared/dist/index.js';
import { iconRevision } from '../icon.js';
import { UserProfiles } from '../user-profiles.js';
import { projectUser } from './config.js';
import type { FederationConfig } from './config.js';
import { controlPath } from './control.js';
import { sessionDirFor } from '../conversation-summaries.js';
import { originOf, qualifyId, qualifyPath } from './identity.js';

let directory: string;
let workspace: string;
let embeddingUrl: string;
const sockets: Array<WebSocket> = [];
const stops: Array<() => Promise<void>> = [];
const eventual = { timeout: 10_000, interval: 100 };

const [rootId, leftId, rightId, leafId] = Array.from({ length: 4 }, () => randomUUID()).sort();
const ids = { root: rootId, left: leftId, right: rightId, leaf: leafId };
const savedManagerId = randomUUID();
const savedIcon = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
type NodeName = keyof typeof ids;
function pairing(self: NodeName, other: NodeName, url?: string) {
  const shareManager = self === 'leaf' || (self === 'left' && other === 'root');
  return { id: ids[other], name: other, token: [ids[self], ids[other]].sort().join(':'), import: true, share: 'everything' as const, allowReshare: true, shareManager, url };
}

async function status(url: string) {
  const response = await fetch(`${url}/_federation/status`);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: string;
    origins: Array<{ id: string; name: string; path: Array<string> | null; alternatives: Array<Array<string>> }>;
    peers: Array<{ id: string; online: boolean }>;
  };
}

// Separate homes keep Pi session files and Pimote profiles independent even though every server discovers exactly the same checkout.
async function launch(name: NodeName, config: FederationConfig, port = 0) {
  const home = join(directory, name);
  const configDir = join(home, '.config', 'pimote');
  const federation = join(configDir, 'federation.json');
  await mkdir(configDir, { recursive: true });
  const state = join(home, '.local', 'state', 'pimote');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'federation-id'), ids[name]);
  await writeFile(join(configDir, 'embedding-key'), 'fixture');
  const agents = { embedding: { model: 'openai:fixture', dimensions: 3, apiKeyFile: 'embedding-key', baseUrl: embeddingUrl } };
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({ agents, appName: `Machine ${name}`, roots: [join(directory, 'repos')], managerRoot: join(home, 'manager'), updateCheck: false }),
  );
  await writeFile(federation, JSON.stringify({ ...config, retryMs: 100 }));
  const boot = `
    import { subscribe } from 'node:diagnostics_channel';
    import { main } from './src/index.ts';
    subscribe('http.client.request.start', ({ request }) => {
      if (request.getHeader('upgrade')?.toLowerCase() === 'websocket') console.log('upgrade:', request.path.split('?')[0]);
    });
    await main({ loopback: true, portOverride: ${port} });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', boot], {
    cwd: join(import.meta.dirname, '../..'),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OPENAI_API_KEY: 'fixture',
      TYPESAFE_API_KEY: 'fixture',
      PI_OFFLINE: '1',
      AWS_EC2_METADATA_DISABLED: 'true',
      TEST_ACCESS_SECRET: 'proxy-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await closed;
  }
  stops.push(stop);
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-4000);
  });
  const lines = createInterface({ input: child.stdout });
  const upgrades: Array<string> = [];
  lines.on('line', (line) => {
    if (line.startsWith('upgrade: ')) {
      upgrades.push(line.slice('upgrade: '.length));
    }
  });
  for await (const [line] of on(lines, 'line', { close: ['close'], signal: AbortSignal.timeout(30_000) })) {
    const url = /Server listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(line)?.[1];
    if (url) {
      return { url, id: (await status(url)).id, stop, upgrades };
    }
  }
  throw new Error(`${name} failed to launch: ${diagnostics}`);
}

type Server = Awaited<ReturnType<typeof launch>>;

async function connect(server: Server, user: string) {
  const ws = new WebSocket(`${server.url.replace('http:', 'ws:')}/ws?clientId=${randomUUID()}&user=${user}`);
  sockets.push(ws);
  const events: Array<PimoteEvent> = [];
  let profile: UserConversationsChangedEvent | undefined;
  ws.on('message', (data) => {
    const message: PimoteServerMessage = JSON.parse(data.toString());
    if ('type' in message) {
      events.push(message);
      if (message.type === 'user_conversations_changed') {
        profile = message;
      }
    }
  });
  await once(ws, 'open');
  await expect.poll(() => profile, eventual).toBeDefined();
  async function request(command: PimoteCommand): Promise<PimoteResponse> {
    const id = randomUUID();
    const frames = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(10_000) });
    ws.send(JSON.stringify({ ...command, id }));
    for await (const [raw] of frames) {
      const response: PimoteResponse = JSON.parse(raw.toString());
      if (response.id === id) {
        return response;
      }
    }
    throw new Error(`WebSocket closed during ${command.type}`);
  }
  async function send<T = unknown>(command: PimoteCommand) {
    const response = await request(command);
    expect(response, `${command.type}: ${response.error ?? ''}`).toMatchObject({ success: true });
    return response.data as T;
  }
  return {
    request,
    send,
    events,
    profile: () => profile,
    paths: async () => (await send<ListWorkspacesResponseData>({ type: 'list_workspaces', repin: true })).workspaces.map((item) => item.path).sort(),
    rotation: async () => (await send<RotationSnapshot>({ type: 'get_rotation' })).rows,
  };
}

let root: Server;
let left: Server;
let right: Server;
let leaf: Server;
let remotePath: string;
let allPaths: Array<string>;

async function branch(name: 'left' | 'right') {
  const node = await launch(name, {
    peers: [{ ...pairing(name, 'root', root.url), headers: { 'CF-Access-Client-Secret': '$TEST_ACCESS_SECRET' } }, pairing(name, 'leaf', leaf.url)],
  });
  await vi.waitFor(async () => expect((await status(node.url)).peers.every((p) => p.online)).toBe(true), eventual);
  return node;
}

async function leafRoute() {
  return (await status(root.url)).origins.find((r) => r.id === leaf.id);
}

beforeAll(async () => {
  const embeddings = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  });
  embeddings.listen(0, '127.0.0.1');
  await once(embeddings, 'listening');
  const address = embeddings.address();
  if (!address || typeof address === 'string') {
    throw new Error('No embedding fixture port');
  }
  embeddingUrl = `http://127.0.0.1:${address.port}/v1`;
  stops.push(async () => {
    embeddings.close();
  });
  directory = await mkdtemp(join(await realpath(tmpdir()), 'pimote-diamond-'));
  const cwd = join(directory, 'right', 'manager');
  const conversations = sessionDirFor(cwd, join(directory, 'right', '.pi', 'agent'));
  await mkdir(conversations, { recursive: true });
  await writeFile(
    join(conversations, 'saved.jsonl'),
    [JSON.stringify({ type: 'session', version: 3, id: savedManagerId, cwd, timestamp: new Date() }), JSON.stringify({ type: 'session_info', name: 'saved manager' })].join('\n'),
  );

  workspace = join(directory, 'repos', 'notebook');
  execFileSync('git', ['init', '-q', workspace]);
  const profiles = new UserProfiles(join(directory, 'root', '.local', 'state', 'pimote', 'user-profiles.json'));
  await profiles.saveIcon('alice', savedIcon);
  [root, leaf] = await Promise.all([
    launch('root', { peers: [pairing('root', 'left'), pairing('root', 'right')] }),
    launch('leaf', {
      peers: [pairing('leaf', 'left'), pairing('leaf', 'right')],
      users: { [rootId]: { alice: 'mapped-alice', 'team-member': 'team-member' }, [leftId]: { alice: 'mapped-alice' } },
    }),
  ]);
  remotePath = qualifyPath(leaf.id, workspace);
  [left, right] = await Promise.all([branch('left'), branch('right')]);
  allPaths = [workspace, qualifyPath(left.id, workspace), qualifyPath(right.id, workspace), remotePath].sort();
  await vi.waitFor(async () => expect(await leafRoute()).toMatchObject({ path: [root.id, left.id, leaf.id], alternatives: [[root.id, right.id, leaf.id]] }), eventual);
}, 90_000);

afterEach(() => {
  for (const ws of sockets.splice(0)) {
    ws.terminate();
  }
});

afterAll(async () => {
  await Promise.all(stops.map((stop) => stop()));
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
});

it('shares control links across Home tabs, lists the leaf once and opens only the requested command route', async () => {
  const [client, mirror] = await Promise.all([connect(root, 'searcher'), connect(root, 'searcher')]);
  expect(await client.paths()).toEqual(allPaths);
  expect(await mirror.paths()).toEqual(allPaths);
  expect(await mirror.rotation()).toEqual([]);
  const links = () => [root, left, right, leaf].flatMap((server) => server.upgrades.filter((url) => url === controlPath));
  expect(links()).toHaveLength(4);
  const results = await client.send<SearchLauncherResponseData>({ type: 'search_launcher', query: 'notebook' });
  expect(results.workspaces.map((item) => item.path).sort()).toEqual(allPaths);
  const path = join(remotePath, 'notes.md');
  await Promise.all([client.send({ type: 'file_put', path, content: 'on the leaf' }), client.send({ type: 'list_conversations', workspacePath: remotePath })]);
  expect(await client.send({ type: 'file_get', path })).toMatchObject({ path, content: 'on the leaf' });
  expect(links()).toHaveLength(4);
  const reverse = await connect(leaf, 'reverse');
  expect(await reverse.paths()).toEqual([workspace, ...[left, right, root].map((server) => qualifyPath(server.id, workspace))].sort());
  expect(await reverse.send({ type: 'file_get', path: join(qualifyPath(root.id, workspace), 'notes.md') })).toMatchObject({ content: 'on the leaf' });
}, 20_000);

it('streams an asset through a reverse hop without exposing the internal HTTP endpoint', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
  const upload = await fetch(leaf.url + '/api/images', { method: 'POST', body: svg, headers: { 'content-type': 'image/svg+xml' } });
  expect(upload.status).toBe(201);
  const { url } = (await upload.json()) as { url: string };
  const response = await fetch(root.url + url.replace('/i/', `/i/~${leaf.id}/`));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(svg);
  expect((await fetch(leaf.url + '/_federation/assets' + url)).status).toBe(404);
});

it('projects only the saved home icon across two passive hops and keeps live changes behind a local override', async () => {
  const upgrades = () => [root, left, right, leaf].flatMap((server) => server.upgrades.filter((url) => url === '/_federation/ws')).length;
  const before = upgrades();
  const owner = await connect(leaf, 'mapped-alice');
  const client = await connect(root, 'alice');
  const originIcon = async () => (await owner.send<ConversationDirectory>({ type: 'conversation_directory' })).userIcons?.['mapped-alice'];
  const reverse = projectUser(new Map(), leaf.id, 'mapped-alice');
  const reverseIcon = async () => (await client.send<ConversationDirectory>({ type: 'conversation_directory' })).userIcons?.[reverse];
  await expect.poll(originIcon, eventual).toBe(iconRevision(savedIcon));
  expect(await owner.send({ type: 'conversation_directory' })).toMatchObject({ inheritedUserIcon: true });
  expect(await owner.send({ type: 'get_user_icon', username: 'mapped-alice', revision: iconRevision(savedIcon) })).toBe(Buffer.from(savedIcon).toString('base64'));

  // Another home mapped to the same account has no icon to contribute.
  const other = await connect(left, 'alice');
  await other.rotation();
  expect(await originIcon()).toBe(iconRevision(savedIcon));

  const override = savedIcon.replace('5', '6');
  const replacement = savedIcon.replace('5', '7');
  await owner.send({ type: 'save_user_icon', svg: override });
  await expect.poll(reverseIcon, eventual).toBe(iconRevision(override));
  await client.send({ type: 'save_user_icon', svg: replacement });
  // A control read follows the update even while the override masks it.
  await client.rotation();
  expect(await originIcon()).toBe(iconRevision(override));

  await owner.send({ type: 'save_user_icon', svg: null });
  expect(await originIcon()).toBe(iconRevision(replacement));
  await expect.poll(reverseIcon, eventual).toBeUndefined();
  await client.send({ type: 'save_user_icon', svg: null });
  await expect.poll(originIcon, eventual).toBeUndefined();
  expect(upgrades()).toBe(before);
}, 20_000);

it('maps a user once at the origin, merges rotation, and routes conversation events, reattachment and close to the owner', async () => {
  const [client, mirror, owner] = await Promise.all([connect(root, 'alice'), connect(root, 'alice'), connect(leaf, 'mapped-alice')]);
  const local = await client.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: workspace });
  const remote = await client.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: remotePath });
  const { conversationId } = remote;
  expect(remote).toMatchObject({ workspacePath: remotePath, workspace: { path: remotePath }, initialSnapshot: { conversationId, state: { conversationId } } });
  await expect.poll(owner.profile, eventual).toMatchObject({ conversations: [{ workspacePath: workspace }] });
  expect(originOf(conversationId)).toBe(leaf.id);
  expect(owner.profile()!.conversations[0].conversationId).toBe(conversationId);
  await expect.poll(mirror.profile, eventual).toMatchObject({
    conversations: expect.arrayContaining([{ conversationId, workspacePath: remotePath }]),
    order: expect.arrayContaining([local.conversationId, conversationId]),
  });
  expect(mirror.events.filter((event) => event.type === 'conversation_opened' && event.conversationId === conversationId)).toMatchObject([{ workspace: { path: remotePath } }]);

  const execution = await client.send({ type: 'bash', conversationId, command: 'printf %s "$HOME"', excludeFromContext: true });
  expect(execution).toMatchObject({ result: { exitCode: 0, output: join(directory, 'leaf') } });
  await client.send({ type: 'set_conversation_name', conversationId, name: 'Two hops' });
  expect(await client.send({ type: 'list_conversations', workspacePath: remotePath })).toMatchObject({ conversations: [{ id: conversationId, name: 'Two hops' }] });
  expect(await owner.send({ type: 'list_conversations', workspacePath: workspace })).toMatchObject({ conversations: [{ id: conversationId, openUsers: ['mapped-alice'] }] });
  await owner.send({ type: 'rotation_action', action: { op: 'auto', enabled: false } });
  await client.send({ type: 'rotation_action', action: { op: 'park', conversationId, park: { kind: 'manual' } } });
  await expect.poll(() => client.events, eventual).toContainEqual({ type: 'rotation_advance', sourceId: conversationId, reason: 'park' });
  expect(owner.events.some((event) => event.type === 'rotation_advance')).toBe(false);
  await mirror.send({ type: 'rotation_action', action: { op: 'auto', enabled: false } });
  await client.send({ type: 'rotation_action', action: { op: 'park', conversationId, park: null } });
  await client.send({ type: 'rotation_action', action: { op: 'park', conversationId, park: { kind: 'manual' } } });
  expect(client.events.filter((event) => event.type === 'rotation_advance')).toHaveLength(1);
  const rows = await client.rotation();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({ conversationId, workspacePath: remotePath, park: { kind: 'manual' } }));
  expect(rows).toContainEqual(expect.objectContaining({ conversationId: local.conversationId, workspacePath: workspace, phase: 'draft' }));
  expect(await owner.rotation()).toMatchObject([{ conversationId, park: { kind: 'manual' } }]);

  const order = [conversationId, local.conversationId];
  expect(await mirror.send({ type: 'reorder_conversations', order, baseVersion: mirror.profile()!.orderVersion })).toMatchObject({ accepted: true });
  await client.send({ type: 'view_conversation', conversationId, workspacePath: remotePath });
  const returning = await connect(root, 'alice');
  expect(returning.profile()).toMatchObject({ order, selectedConversationId: conversationId });
  expect(await returning.send({ type: 'open_conversation', conversationId, transcript: {} })).toMatchObject({ conversationId, workspacePath: remotePath });
  expect(returning.events).toContainEqual(expect.objectContaining({ type: 'transcript_sync', conversationId }));
  await returning.send({ type: 'close_conversation', conversationId });
  await expect.poll(mirror.profile, eventual).toMatchObject({ order: [local.conversationId] });
  await expect.poll(() => client.events, eventual).toContainEqual(expect.objectContaining({ type: 'conversation_closed', conversationId }));
  expect(await owner.rotation()).toEqual([]);
  expect(await client.rotation()).toMatchObject([{ conversationId: local.conversationId }]);
  await client.send({ type: 'close_conversation', conversationId: local.conversationId });
}, 40_000);

it('reads participant icons from a shared Manager chat without exposing other profiles or allowing remote saves', async () => {
  const [client, owner, other] = await Promise.all([connect(root, 'icon-viewer'), connect(leaf, 'icon-owner'), connect(leaf, 'unrelated')]);
  const managerRoot = join(directory, 'leaf', 'manager');
  const { conversationId } = await client.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: qualifyPath(leaf.id, managerRoot) });
  const agentId = conversationId.split('~')[1];
  await owner.send({ type: 'open_conversation', workspacePath: managerRoot });
  const agent = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  const person = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="6"/></svg>';
  await other.send({ type: 'save_user_icon', svg: person });
  await owner.send({ type: 'save_user_icon', svg: person });
  await owner.send({ type: 'save_agent_icon', agentId, svg: agent });
  await expect.poll(() => client.events, eventual).toContainEqual({ type: 'conversations_changed', origin: leaf.id });

  const roster = await client.send<ConversationDirectory>({ type: 'conversation_directory', conversationId });
  expect(roster.projectedUser).toBe(projectUser(new Map(), root.id, 'icon-viewer'));
  expect(roster.userIcons).toEqual({ 'icon-owner': iconRevision(person) });
  expect(roster.agentIcons).toEqual({ [agentId]: iconRevision(agent) });
  expect(JSON.stringify(roster)).not.toContain(managerRoot);
  expect(JSON.stringify(roster)).not.toContain('unrelated');
  const get = { type: 'get_user_icon', conversationId, username: 'icon-owner', revision: iconRevision(person) } as const;
  expect(await client.send(get)).toBe(Buffer.from(person).toString('base64'));
  expect(await client.send({ type: 'get_agent_icon', conversationId, agentId, revision: iconRevision(agent) })).toBe(Buffer.from(agent).toString('base64'));
  expect(await client.request({ ...get, username: 'unrelated' })).toMatchObject({ success: false });
  expect(await client.request({ type: 'save_user_icon', conversationId, svg: agent })).toMatchObject({ success: false });
  await owner.send({ type: 'save_agent_icon', agentId, svg: null });
  await owner.send({ type: 'close_conversation', conversationId });
  await client.send({ type: 'close_conversation', conversationId });
  expect(await client.request({ type: 'conversation_directory', conversationId })).toMatchObject({ success: false });
}, 30_000);

it('searches as the mapped user and shares a read-only archive preview across two hops', async () => {
  const [client, mirror, owner] = await Promise.all([connect(root, 'alice'), connect(root, 'alice'), connect(leaf, 'mapped-alice')]);
  const native = randomUUID();
  const conversationId = qualifyId(leaf.id, native);
  const dir = sessionDirFor(workspace, join(directory, 'leaf', '.pi', 'agent'));
  await mkdir(dir, { recursive: true });
  const timestamp = new Date();
  const message = { role: 'user', content: [{ type: 'text', text: 'Winter notebook' }], timestamp: timestamp.getTime() };
  const header = { type: 'session', version: 3, id: native, cwd: workspace, timestamp };
  const post = { type: 'message', id: '1', parentId: null, timestamp, message };
  await writeFile(join(dir, `${native}.jsonl`), [JSON.stringify(header), JSON.stringify(post)].join('\n'));
  expect(await owner.send({ type: 'archive_conversation', workspacePath: workspace, conversationIds: [conversationId], archived: true })).toMatchObject({ count: 1 });
  const request = { op: 'archives', scope: 'mine', query: 'winter' } as const;
  expect(await client.send({ type: 'task_workspace', request })).toMatchObject({
    archives: { total: 1, rows: [{ kind: 'conversation', primary: remotePath, conversation: { id: conversationId, cwd: remotePath } }] },
  });
  const preview = { conversationId, workspacePath: remotePath, archived: true } as const;
  expect(await client.send({ type: 'open_conversation', ...preview })).toMatchObject(preview);
  expect(client.events.find((event) => event.type === 'full_resync' && event.conversationId === conversationId)).toMatchObject({
    state: { conversationId, cwd: remotePath },
    messages: [{ content: message.content }],
  });
  await expect.poll(mirror.profile, eventual).toMatchObject({ conversations: [preview] });
  await client.send({ type: 'archive_view_state', conversationId, protected: true });
  await mirror.send({ type: 'expire_draft', conversationId });
  expect(await mirror.rotation()).toMatchObject([preview]);
  expect(await client.request({ type: 'get_state', conversationId })).toMatchObject({ success: false });
  expect(await client.request({ type: 'open_conversation', conversationId, workspacePath: remotePath })).toMatchObject({ success: false, error: 'conversation_archived' });
  await client.send({ type: 'close_conversation', conversationId });
}, 20_000);

it('restores a Team only on its host while still sharing that user’s coding queue', async () => {
  const user = 'team-member';
  const owner = await connect(leaf, user);
  const team = await owner.send<{ id: string; workspacePath: string }>({ type: 'save_team', name: 'Platform', members: [], workspaces: [] });
  const board = await owner.send<OpenConversationResponseData>({ type: 'open_conversation', conversationId: team.id });
  await owner.send({ type: 'view_conversation', conversationId: board.conversationId, workspacePath: team.workspacePath });
  const returning = await connect(leaf, user);
  expect(returning.profile()).toMatchObject({ order: [board.conversationId], selectedConversationId: board.conversationId });
  expect(await returning.rotation()).toMatchObject([{ conversationId: board.conversationId, phase: 'active' }]);
  const client = await connect(root, user);
  expect(client.profile()).toMatchObject({ conversations: [], order: [], selectedConversationId: null });
  const coding = await owner.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: workspace });
  await expect
    .poll(client.profile, eventual)
    .toMatchObject({ conversations: [{ conversationId: coding.conversationId }], order: [coding.conversationId], selectedConversationId: null });
  expect(await client.rotation()).toMatchObject([{ conversationId: coding.conversationId }]);
  await returning.send({ type: 'rotation_action', action: { op: 'park', conversationId: board.conversationId, park: { kind: 'manual' } } });
  expect(await client.rotation()).toMatchObject([{ conversationId: coding.conversationId }]);
  expect(client.events).not.toContainEqual(expect.objectContaining({ type: 'rotation_advance', sourceId: board.conversationId }));
}, 20_000);

it('keeps a private Manager out of search, membership and live events even with a known public ID or path alias', async () => {
  const [client, owner] = await Promise.all([connect(root, 'private'), connect(right, 'private')]);
  const localRoot = join(directory, 'right', 'manager');
  const manager = qualifyPath(right.id, localRoot);
  const alias = join(directory, 'alias');
  await symlink(localRoot, alias);
  const { conversationId } = await owner.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: localRoot });
  expect(await owner.request({ type: 'set_conversation_name', conversationId, name: 'private manager' })).toMatchObject({ success: false });
  expect(await owner.send({ type: 'open_conversation', workspacePath: alias })).toMatchObject({ conversationId });
  const { remoteManagers } = await client.send<ListWorkspacesResponseData>({ type: 'list_workspaces' });
  expect(remoteManagers?.map(({ id }) => id).sort()).toEqual([left.id, leaf.id].sort());
  const savedId = qualifyId(right.id, savedManagerId);
  const query = { type: 'search_launcher', query: 'manager' } as const;
  const ownerHits = (await owner.send<SearchLauncherResponseData>(query)).conversations.filter((hit) => hit.workspacePath === localRoot);
  expect(ownerHits).toMatchObject([{ conversationId }]);
  const search = await client.send<SearchLauncherResponseData>(query);
  expect(search.workspaces.map(({ path }) => path)).not.toContain(manager);
  expect(search.conversations.some((hit) => hit.workspacePath === manager || hit.conversationId === conversationId || hit.conversationId === savedId)).toBe(false);
  expect(await client.rotation()).toEqual([]);
  for (const command of [
    { type: 'open_conversation', conversationId: savedId },
    { type: 'open_conversation', conversationId: savedId, workspacePath: manager, archived: true },
    { type: 'open_conversation', conversationId: savedId, workspacePath: qualifyPath(right.id, join(directory, 'right-manager')) },
    { type: 'open_conversation', workspacePath: manager },
    { type: 'open_conversation', workspacePath: qualifyPath(right.id, alias) },
    { type: 'open_conversation', workspacePath: manager + '/.' },
    { type: 'list_conversations', workspacePath: manager },
    { type: 'file_get', path: join(manager, 'SOUL.md') },
    { type: 'open_conversation', conversationId },
    { type: 'open_conversation', conversationId, workspacePath: qualifyPath(right.id, workspace) },
    { type: 'get_state', conversationId },
    { type: 'conversation_directory', conversationId },
    { type: 'rotation_action', action: { op: 'park', conversationId, park: { kind: 'manual' } } },
    { type: 'kill_conflicting_conversations', conversationIds: [conversationId] },
    { type: 'close_conversation', conversationId },
  ] satisfies Array<PimoteCommand>) {
    expect(await client.request(command), command.type).toMatchObject({ success: false });
  }
  expect(JSON.stringify(client.events)).not.toContain(conversationId);
  expect((await connect(root, 'private')).profile()).toMatchObject({ conversations: [], order: [], selectedConversationId: null });
  expect(await owner.rotation()).toMatchObject([{ conversationId }]);
  await owner.send({ type: 'close_conversation', conversationId });
}, 30_000);

it('switches paths on loss, resynchronizes the existing observer and keeps the working route when an equal path recovers', async () => {
  const [client, owner] = await Promise.all([connect(root, 'outage'), connect(leaf, 'local')]);
  expect(await client.paths()).toEqual(allPaths);
  const { conversationId } = await client.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: remotePath, transcript: {} });
  const memberships = async () =>
    (await owner.send<{ conversations: Array<{ id: string; openUsers: Array<string> }> }>({ type: 'list_conversations', workspacePath: workspace })).conversations.map(
      ({ id, openUsers }) => ({
        id,
        openUsers,
      }),
    );
  const managers = async () => (await client.send<ListWorkspacesResponseData>({ type: 'list_workspaces' })).remoteManagers;
  const managerRoot = qualifyPath(leaf.id, join(directory, 'leaf', 'manager'));
  expect(await managers()).toContainEqual(expect.objectContaining({ id: leaf.id, name: 'Machine leaf', managerRoot }));
  const manager = await client.send<OpenConversationResponseData>({ type: 'open_conversation', workspacePath: managerRoot, transcript: {} });
  expect(await client.send({ type: 'list_conversations', workspacePath: managerRoot })).toMatchObject({ conversations: [{ id: manager.conversationId }] });
  const before = await memberships();
  expect(await client.rotation()).toContainEqual(expect.objectContaining({ conversationId: manager.conversationId }));
  const syncs = () => client.events.filter((event) => event.type === 'transcript_sync' && event.conversationId === conversationId).length;
  const initial = syncs();
  const beforeSwitch = client.events.length;
  const marker = () => readFile(join(directory, 'leaf', 'executions'), 'utf8');
  const pending = client.request({ type: 'bash', conversationId, command: 'echo started >> "$HOME/executions"; sleep 1', excludeFromContext: true });
  await vi.waitFor(async () => expect(await marker()).toBe('started\n'), eventual);
  await left.stop();
  expect(await pending).toMatchObject({ success: false });
  await expect.poll(leafRoute, eventual).toMatchObject({ name: 'Machine leaf', path: [root.id, right.id, leaf.id], alternatives: [] });
  await expect.poll(syncs, eventual).toBeGreaterThan(initial);
  await expect.poll(client.paths, eventual).toEqual([workspace, qualifyPath(right.id, workspace), remotePath].sort());
  expect(await client.rotation()).toMatchObject([{ conversationId }]);
  expect(await memberships()).toEqual(before);
  expect(await managers()).not.toContainEqual(expect.objectContaining({ id: leaf.id }));
  expect(await client.request({ type: 'open_conversation', conversationId: manager.conversationId })).toMatchObject({ success: false });
  expect(client.events.slice(beforeSwitch).some((event) => event.type === 'transcript_sync' && event.conversationId === manager.conversationId)).toBe(false);
  expect(client.profile()?.order).toEqual([conversationId]);
  expect(await client.request({ type: 'get_state', conversationId })).toMatchObject({ success: true });
  const after = syncs();
  left = await branch('left');
  await expect.poll(leafRoute, eventual).toMatchObject({ path: [root.id, right.id, leaf.id], alternatives: [[root.id, left.id, leaf.id]] });
  expect(syncs()).toBe(after);
  await expect.poll(client.paths, eventual).toEqual(allPaths);
  expect(await client.request({ type: 'get_state', conversationId })).toMatchObject({ success: true });
  const membershipsDuringSwitch = client.events.slice(beforeSwitch).filter((event) => event.type === 'user_conversations_changed');
  for (const event of membershipsDuringSwitch) {
    expect(event.order).toContain(conversationId);
  }
  expect(await marker()).toBe('started\n');
  await client.send({ type: 'close_conversation', conversationId });
}, 50_000);
