import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type {
  ListWorkspacesResponseData,
  OpenSessionResponseData,
  PimoteCommand,
  PimoteEvent,
  PimoteResponse,
  PimoteServerMessage,
  RotationSnapshot,
  SearchLauncherResponseData,
  UserSessionsChangedEvent,
} from '../../../shared/dist/index.js';
import type { FederationConfig } from './config.js';
import { controlPath } from './control.js';
import { qualifyId, qualifyPath } from './identity.js';

let directory: string;
let workspace: string;
const sockets: Array<WebSocket> = [];
const stops: Array<() => Promise<void>> = [];
const eventual = { timeout: 10_000, interval: 100 };

async function tree(url: string) {
  const response = await fetch(`${url}/_federation/tree`, { headers: { authorization: 'Bearer probe' } });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; routes: Array<{ id: string; parent: string; online: boolean }> };
}

// Separate homes keep Pi session files and Pimote profiles independent even though every server discovers exactly the same checkout.
async function launch(name: string, config: FederationConfig, port = 0) {
  const home = join(directory, name);
  const configDir = join(home, '.config', 'pimote');
  const federation = join(configDir, 'federation.json');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.json'), JSON.stringify({ roots: [join(directory, 'repos')], managerRoot: join(home, 'manager'), updateCheck: false }));
  await writeFile(federation, JSON.stringify({ ...config, incoming: [...(config.incoming ?? []), { token: 'probe' }], retryMs: 100 }));
  const boot = `
    import { subscribe } from 'node:diagnostics_channel';
    import { main } from './src/index.ts';
    subscribe('http.client.request.start', ({ request }) => {
      if (request.getHeader('upgrade')?.toLowerCase() === 'websocket') console.log('upgrade:', request.path.split('?')[0]);
    });
    await main({ loopback: true, portOverride: ${port} });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', boot], {
    cwd: join(import.meta.dirname, '../..'),
    env: { PATH: process.env.PATH, HOME: home, PI_OFFLINE: '1', AWS_EC2_METADATA_DISABLED: 'true', PIMOTE_FEDERATION: federation },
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
      return { url, id: (await tree(url)).id, stop, upgrades };
    }
  }
  throw new Error(`${name} failed to launch: ${diagnostics}`);
}

type Server = Awaited<ReturnType<typeof launch>>;

async function connect(server: Server, user: string) {
  const ws = new WebSocket(`${server.url.replace('http:', 'ws:')}/ws?clientId=${randomUUID()}&user=${user}`);
  sockets.push(ws);
  const events: Array<PimoteEvent> = [];
  let profile: UserSessionsChangedEvent | undefined;
  ws.on('message', (data) => {
    const message: PimoteServerMessage = JSON.parse(data.toString());
    if ('type' in message) {
      events.push(message);
      if (message.type === 'user_sessions_changed') {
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
    expect(response, command.type).toMatchObject({ success: true });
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

async function branch(name: 'left' | 'right', restart?: Server) {
  const node = await launch(
    name,
    {
      incoming: [{ token: `root-${name}`, users: { alice: `${name}-alice` } }],
      upstreams: [{ url: leaf.url, token: `${name}-leaf` }, ...(restart ? [{ url: root.url, token: 'leafward-cycle' }] : [])],
    },
    restart ? Number(new URL(restart.url).port) : 0,
  );
  await vi.waitFor(async () => expect((await tree(node.url)).routes).toEqual([expect.objectContaining({ id: leaf.id, online: true })]), eventual);
  return node;
}

beforeAll(async () => {
  directory = await mkdtemp(join(await realpath(tmpdir()), 'pimote-diamond-'));
  workspace = join(directory, 'repos', 'notebook');
  execFileSync('git', ['init', '-q', workspace]);
  leaf = await launch('leaf', {
    incoming: [
      { token: 'left-leaf', users: { 'left-alice': 'mapped-alice' } },
      { token: 'right-leaf', users: { 'right-alice': 'other-alice' } },
    ],
  });
  remotePath = qualifyPath(leaf.id, workspace);
  [left, right] = await Promise.all([branch('left'), branch('right')]);
  allPaths = [workspace, qualifyPath(left.id, workspace), qualifyPath(right.id, workspace), remotePath].sort();
  root = await launch('root', {
    upstreams: [
      { url: left.url, token: 'root-left' },
      { url: right.url, token: 'root-right' },
    ],
    incoming: [{ token: 'leafward-cycle' }],
  });
  await vi.waitFor(async () => expect((await tree(root.url)).routes).toContainEqual(expect.objectContaining({ id: leaf.id, parent: left.id, online: true })), eventual);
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
  const upgrades = () => [root, left, right].flatMap((server) => server.upgrades).sort();
  const control = Array<string>(4).fill(controlPath);
  expect(upgrades()).toEqual(control);
  const results = await client.send<SearchLauncherResponseData>({ type: 'search_launcher', query: 'notebook' });
  expect(results.workspaces.map((item) => item.path).sort()).toEqual(allPaths);
  expect((await fetch(`${root.url}/_federation/tree`)).status).toBe(403);
  const path = join(remotePath, 'notes.md');
  await Promise.all([client.send({ type: 'file_put', path, content: 'on the leaf' }), client.send({ type: 'list_sessions', workspacePath: remotePath })]);
  expect(await client.send({ type: 'file_get', path })).toMatchObject({ path, content: 'on the leaf' });
  expect(upgrades()).toEqual([...control, '/_federation/ws', '/_federation/ws']);
}, 20_000);

it('maps a user at both hops, merges rotation, and routes session events, reattachment and close to the owner', async () => {
  const [client, mirror, owner] = await Promise.all([connect(root, 'alice'), connect(root, 'alice'), connect(leaf, 'mapped-alice')]);
  const local = await client.send<OpenSessionResponseData>({ type: 'open_session', workspacePath: workspace });
  const remote = await client.send<OpenSessionResponseData>({ type: 'open_session', workspacePath: remotePath });
  const { sessionId } = remote;
  expect(remote).toMatchObject({ workspacePath: remotePath, workspace: { path: remotePath }, initialSnapshot: { sessionId, state: { sessionId } } });
  await expect.poll(owner.profile, eventual).toMatchObject({ sessions: [{ workspacePath: workspace }] });
  const nativeId = owner.profile()!.sessions[0].sessionId;
  expect(sessionId).toBe(qualifyId(leaf.id, nativeId));
  await expect
    .poll(mirror.profile, eventual)
    .toMatchObject({ sessions: expect.arrayContaining([{ sessionId, workspacePath: remotePath }]), order: expect.arrayContaining([local.sessionId, sessionId]) });
  expect(mirror.events.filter((event) => event.type === 'session_opened' && event.sessionId === sessionId)).toMatchObject([{ workspace: { path: remotePath } }]);

  const execution = await client.send({ type: 'bash', sessionId, command: 'printf %s "$HOME"', excludeFromContext: true });
  expect(execution).toMatchObject({ result: { exitCode: 0, output: join(directory, 'leaf') } });
  await client.send({ type: 'set_session_name', sessionId, name: 'Two hops' });
  expect(await client.send({ type: 'list_sessions', workspacePath: remotePath })).toMatchObject({ sessions: [{ id: sessionId, name: 'Two hops' }] });
  expect(await owner.send({ type: 'list_sessions', workspacePath: workspace })).toMatchObject({ sessions: [{ id: nativeId, openUsers: ['mapped-alice'] }] });
  await owner.send({ type: 'rotation_action', action: { op: 'auto', enabled: false } });
  await client.send({ type: 'rotation_action', action: { op: 'park', sessionId, park: { kind: 'manual' } } });
  await expect.poll(() => client.events, eventual).toContainEqual({ type: 'rotation_advance', sourceId: sessionId, reason: 'park' });
  expect(owner.events.some((event) => event.type === 'rotation_advance')).toBe(false);
  await mirror.send({ type: 'rotation_action', action: { op: 'auto', enabled: false } });
  await client.send({ type: 'rotation_action', action: { op: 'park', sessionId, park: null } });
  await client.send({ type: 'rotation_action', action: { op: 'park', sessionId, park: { kind: 'manual' } } });
  expect(client.events.filter((event) => event.type === 'rotation_advance')).toHaveLength(1);
  const rows = await client.rotation();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({ sessionId, workspacePath: remotePath, park: { kind: 'manual' } }));
  expect(rows).toContainEqual(expect.objectContaining({ sessionId: local.sessionId, workspacePath: workspace, phase: 'draft' }));
  expect(await owner.rotation()).toMatchObject([{ sessionId: nativeId, park: { kind: 'manual' } }]);

  const order = [sessionId, local.sessionId];
  expect(await mirror.send({ type: 'reorder_sessions', order, baseVersion: mirror.profile()!.orderVersion })).toMatchObject({ accepted: true });
  await client.send({ type: 'view_session', sessionId, workspacePath: remotePath });
  const returning = await connect(root, 'alice');
  expect(returning.profile()).toMatchObject({ order, selectedSessionId: sessionId });
  expect(await returning.send({ type: 'open_session', sessionId, transcript: {} })).toMatchObject({ sessionId, workspacePath: remotePath });
  expect(returning.events).toContainEqual(expect.objectContaining({ type: 'transcript_sync', sessionId }));
  await returning.send({ type: 'close_session', sessionId });
  await expect.poll(mirror.profile, eventual).toMatchObject({ order: [local.sessionId] });
  await expect.poll(() => client.events, eventual).toContainEqual(expect.objectContaining({ type: 'session_closed', sessionId }));
  expect(await owner.rotation()).toEqual([]);
  expect(await client.rotation()).toMatchObject([{ sessionId: local.sessionId }]);
  await client.send({ type: 'close_session', sessionId: local.sessionId });
}, 40_000);

it('does not silently switch to the other mapped user on loss, then recovers the original route and rejects a back edge', async () => {
  const url = root.url.replace('http:', 'ws:') + controlPath;
  await expect(once(new WebSocket(url), 'open')).rejects.toThrow('403');
  const subscription = new WebSocket(url, { headers: { authorization: 'Bearer probe' } });
  sockets.push(subscription);
  let routes: Awaited<ReturnType<typeof tree>>['routes'] = [];
  subscription.on('message', (raw) => {
    routes = JSON.parse(raw.toString()).routes;
  });
  const branchOnline = () => routes.find((item) => item.id === leaf.id)?.online;
  await expect.poll(branchOnline, eventual).toBe(true);
  const client = await connect(root, 'outage');
  expect(await client.paths()).toEqual(allPaths);
  const { sessionId } = await client.send<OpenSessionResponseData>({ type: 'open_session', workspacePath: remotePath });
  expect(await client.rotation()).toMatchObject([{ sessionId }]);
  await left.stop();
  await expect.poll(branchOnline, eventual).toBe(false);
  await expect.poll(client.paths, eventual).toEqual([workspace, qualifyPath(right.id, workspace)].sort());
  expect(await client.request({ type: 'get_state', sessionId })).toMatchObject({ success: false });
  expect(await client.rotation()).toEqual([]);
  const recovered = await branch('left', left);
  expect(recovered.id).toBe(left.id);
  await expect.poll(branchOnline, eventual).toBe(true);
  await expect.poll(client.paths, eventual).toEqual(allPaths);
  const upstream = await connect(recovered, 'outage');
  expect(await upstream.paths()).toEqual([workspace, remotePath].sort());
  await expect.poll(client.profile, eventual).toMatchObject({ order: [sessionId] });
  expect(recovered.upgrades).not.toContain('/_federation/ws');
  expect(await client.send({ type: 'open_session', sessionId })).toMatchObject({ sessionId, workspacePath: remotePath });
  await client.send({ type: 'close_session', sessionId });
}, 50_000);
