import { on } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createServer } from '../server.js';
import type { FolderRegistry } from '../folder-registry.js';
import type { HttpMcpServer } from './pimote-mcp.js';

it('registers the existing listener with ACP and serves the docs tool only during the chat', async () => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'pimote-http-mcp-'));
  const server = await createServer(
    { roots: [folder], managerRoot: folder, idleTimeout: 60_000, bufferSize: 10, port: 0 },
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    {} as any,
    {} as any,
    undefined,
    undefined,
    { onChange() {}, listLazy: async () => [{ path: folder }] } as unknown as FolderRegistry,
    undefined,
    { antigravityExecutable: fileURLToPath(new URL('./antigravity-fixture.mjs', import.meta.url)) },
  );
  const client = new Client({ name: 'test', version: '1' });
  try {
    const port = await server.start(0, '127.0.0.1');
    const origin = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/antigravity?folder=${encodeURIComponent(folder)}`, { origin });
    const messages = on(ws, 'message');
    const frame = async () => JSON.parse((await messages.next()).value![0].toString());
    expect(await frame()).toMatchObject({ type: 'ready' });
    // The fixture returns the session/new parameters it received from Pimote.
    ws.send(JSON.stringify({ type: 'prompt', text: 'config' }));
    const config = JSON.parse((await frame()).text);
    const [descriptor]: Array<HttpMcpServer> = config.mcpServers;
    expect(descriptor).toMatchObject({ type: 'http', name: 'pimote', url: `${origin}/mcp` });
    const headers = Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value]));
    expect((await fetch(descriptor.url, { method: 'POST' })).status).toBe(401);
    expect((await fetch(descriptor.url, { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' } })).status).toBe(403);
    await client.connect(new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } }));
    const { tools } = await client.listTools();
    expect(tools).toContainEqual(expect.objectContaining({ name: 'pimote_docs' }));
    const path = 'docs/shipped/sessions.md';
    const index = await client.callTool({ name: 'pimote_docs', arguments: {} });
    expect(index.content).toContainEqual({ type: 'text', text: expect.stringContaining(path) });
    const guide = await client.callTool({ name: 'pimote_docs', arguments: { path } });
    expect(guide.content).toContainEqual({ type: 'text', text: await readFile(new URL(`../../../${path}`, import.meta.url), 'utf8') });
    const denied = await client.callTool({ name: 'pimote_docs', arguments: { path: 'docs/shipped/../../package.json' } });
    expect(denied.isError).toBe(true);
    ws.close();
    await vi.waitFor(async () => expect((await fetch(descriptor.url, { method: 'POST', headers })).status).toBe(401));
  } finally {
    await client.close();
    await server.close();
    await rm(folder, { recursive: true, force: true });
  }
});
