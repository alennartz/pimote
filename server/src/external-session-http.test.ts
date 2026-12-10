import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ExternalHarness, ExternalMcpServer } from '@pimote/sdk/pimote';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { PimoteCommand } from '../../shared/dist/index.js';
import type { FolderRegistry } from './folder-registry.js';
import { createServer } from './server.js';

async function browser(port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages = onMessages(socket);
  await once(socket, 'open');
  return { socket, ...messages };
}

function onMessages(socket: WebSocket) {
  const frames: Array<any> = [];
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    frames.push(...(frame.type === 'event_batch' ? frame.events : [frame]));
  });
  return {
    frame: (type: string) =>
      vi.waitFor(() => {
        const frame = frames.find((message) => message.type === type);
        expect(frame).toBeDefined();
        return frame;
      }),
    async send(command: PimoteCommand) {
      const id = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, id }));
      return vi.waitFor(() => {
        const response = frames.find((message) => message.id === id && typeof message.success === 'boolean');
        expect(response).toBeDefined();
        return response;
      });
    },
  };
}

it('keeps one MCP grant across observers and rotates it on cold reopen of the same conversation', async () => {
  const folderPath = await mkdtemp(join(await realpath(tmpdir()), 'pimote-external-http-'));
  const folder = { path: folderPath, name: 'Test', nature: 'code', tags: [], missing: false, activeSessionCount: 0 };
  const grants: Array<ExternalMcpServer> = [];
  const harness: ExternalHarness = {
    id: 'fixture',
    label: 'Fixture',
    async open(options) {
      const [grant] = options.mcpServers;
      grants.push(grant);
      return {
        externalId: options.externalId ?? 'fixture-conversation',
        async prompt(text) {
          options.emit({ type: 'text', text: text.toUpperCase() });
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const start = () =>
    createServer(
      { roots: [folderPath], managerRoot: folderPath, idleTimeout: 60_000, bufferSize: 20, port: 0 },
      { getAllSessions: () => [] } as any,
      { listSessionRecords: async () => [] } as any,
      {} as any,
      { getArchivedLookup: () => new Map() } as any,
      undefined,
      {} as any,
      {} as any,
      undefined,
      undefined,
      { onChange() {}, listLazy: async () => [folder], requestStatusRefresh: async () => {} } as unknown as FolderRegistry,
      undefined,
      { getExternalHarnesses: () => [harness], externalSessionsDirectory: join(folderPath, 'state') },
    );
  let server = await start();
  const sockets: Array<WebSocket> = [];
  const mcp = new Client({ name: 'fixture', version: '1' });
  try {
    const port = await server.start(0, '127.0.0.1');
    const first = await browser(port);
    sockets.push(first.socket);
    expect(await first.frame('server_capabilities')).toMatchObject({
      harnesses: expect.arrayContaining([
        expect.objectContaining({ id: 'pi', label: 'Pi', default: true }),
        expect.objectContaining({ id: 'fixture', label: 'Fixture', features: ['cancel'] }),
      ]),
    });
    const opened = await first.send({ type: 'open_session', folderPath, harnessId: 'fixture' });
    expect(opened).toMatchObject({ success: true, data: { initialSnapshot: { state: { harnessId: 'fixture', features: ['cancel'] } } } });
    const sessionId = opened.data.sessionId;
    const [grant] = grants;
    expect(grant.url).toBe(`http://127.0.0.1:${port}/mcp`);
    const headers = Object.fromEntries(grant.headers.map(({ name, value }) => [name, value]));
    expect((await fetch(grant.url, { method: 'POST' })).status).toBe(401);
    expect((await fetch(grant.url, { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' } })).status).toBe(403);
    await mcp.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }));

    const disconnected = once(first.socket, 'close');
    first.socket.close();
    await disconnected;
    const path = 'docs/shipped/sessions.md';
    const guide = await mcp.callTool({ name: 'pimote_docs', arguments: { path } });
    expect(guide.content).toContainEqual({ type: 'text', text: await readFile(new URL(`../../${path}`, import.meta.url), 'utf8') });
    const denied = await mcp.callTool({ name: 'pimote_docs', arguments: { path: 'docs/shipped/../../package.json' } });
    expect(denied.isError).toBe(true);

    const second = await browser(port);
    sockets.push(second.socket);
    expect(await second.send({ type: 'open_session', sessionId })).toMatchObject({ success: true, data: { sessionId } });
    expect(await second.send({ type: 'steer', sessionId, message: 'Unsupported' })).toMatchObject({ success: false });
    expect(await second.send({ type: 'prompt', sessionId, message: 'one prompt' })).toMatchObject({ success: true });
    await second.frame('agent_settled');
    expect(grants).toHaveLength(1);
    await mcp.close();
    second.socket.terminate();
    await server.close();

    server = await start();
    const restartedPort = await server.start(0, '127.0.0.1');
    const third = await browser(restartedPort);
    sockets.push(third.socket);
    expect(await third.send({ type: 'open_session', sessionId })).toMatchObject({ success: true, data: { sessionId, restoreMode: 'disk_full_resync' } });
    expect((await third.frame('full_resync')).messages).toEqual([
      expect.objectContaining({ role: 'user', content: [expect.objectContaining({ text: 'one prompt' })] }),
      expect.objectContaining({ role: 'assistant', content: [expect.objectContaining({ text: 'ONE PROMPT' })] }),
    ]);
    expect(grants).toHaveLength(2);
    expect((await fetch(grants[1].url, { method: 'POST', headers })).status).toBe(401);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await mcp.close();
    await server.close();
    await rm(folderPath, { recursive: true, force: true });
  }
});
