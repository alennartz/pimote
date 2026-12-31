import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, onTestFinished } from 'vitest';
import type { PimoteEvent } from '../../shared/dist/index.js';
import { bootstrapFileDownloads } from './file-download/bootstrap.js';
import { createDeliveryConversations } from './pimote-delivery-conversation.js';
import { registerDeliveryTools } from './pimote-mcp-delivery.js';
import { FileStaticHostStore, InMemoryStaticHostRegistry } from './static-host/index.js';
import type { JsonValue } from './tool-result.js';

async function connectClient(): Promise<Client> {
  const server = new McpServer({ name: 'pimote', version: '1' });
  registerDeliveryTools(server, {
    async offer({ path }) {
      if (path === 'missing.csv') {
        throw new Error('File does not exist');
      }
      return { id: 'offer-1', filename: basename(path), sizeBytes: 128 };
    },
    async cancel({ id }) {
      return { cancelled: id === 'offer-1' };
    },
    async host({ slug }) {
      return { slug, url: `/s/${slug}/`, alreadyHosted: true, message: 'The existing bundle serves live files.' };
    },
    async remove({ slug }) {
      return { removed: slug === 'summary' };
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fixture', version: '1' });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function expectPayload(result: Awaited<ReturnType<Client['callTool']>>, expected: JsonValue): void {
  const { content, isError } = CallToolResultSchema.parse(result);
  expect(isError).not.toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const block = content.find((block) => block.type === 'text');
  expect(JSON.parse(block?.text ?? 'null')).toEqual(expected);
}

it('keeps downloads and reports live across failed and successful harness replacements', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-mcp-replace-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'index.html'), '<h1>Report</h1>');
  const { manager } = await bootstrapFileDownloads({ storeDir: join(cwd, 'downloads'), validConversationIds: null });
  const registry = new InMemoryStaticHostRegistry();
  const acquire = createDeliveryConversations({ downloads: manager, registry, store: new FileStaticHostStore(join(cwd, 'reports')) });
  const conversationId = 'delivery';
  const scope = { conversationId, cwd, signal: new AbortController().signal, acceptsToolCalls: () => true, send: () => {} };
  const original = await acquire(scope);
  await original.actions.host({ folder: cwd, slug: 'report', title: 'Report' });
  const offer = await original.actions.offer({ path: 'index.html' });

  const pending = await acquire({ ...scope, acceptsToolCalls: () => false });
  await expect(pending.actions.cancel({ id: offer.id })).rejects.toThrow('active conversation turn');
  await pending.dispose();
  expect(registry.listForConversation(conversationId)).toHaveLength(1);
  expect(manager.snapshot(conversationId)).toHaveLength(1);

  const updates: Array<PimoteEvent> = [];
  const replacement = await acquire({ ...scope, send: (event) => updates.push(event) });
  await original.dispose();
  expect(registry.listForConversation(conversationId)).toHaveLength(1);
  expect(manager.snapshot(conversationId)).toHaveLength(1);
  await replacement.actions.cancel({ id: offer.id });
  expect(updates).toContainEqual(expect.objectContaining({ type: 'download_update', downloads: [] }));
  await replacement.dispose();
  expect(registry.listForConversation(conversationId)).toHaveLength(0);
});

it('advertises the four delivery tools', async () => {
  const client = await connectClient();
  const { tools } = await client.listTools();
  expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['pimote_send_file', 'pimote_cancel_file_send', 'pimote_static_host', 'pimote_static_host_remove']));
  const host = tools.find(({ name }) => name === 'pimote_static_host');
  expect(host?.description).toContain('<pimote-docs>');
  expect(host?.description).not.toContain('pimote_docs');
  expect(host?.inputSchema.properties).toMatchObject({ color: { enum: expect.arrayContaining(['active', 'success']) } });
});

it('returns download offer metadata and the cancellation outcome', async () => {
  const client = await connectClient();
  const offered = await client.callTool({ name: 'pimote_send_file', arguments: { path: 'reports/data.csv' } });
  expectPayload(offered, { id: 'offer-1', filename: 'data.csv', sizeBytes: 128 });

  const cancelled = await client.callTool({ name: 'pimote_cancel_file_send', arguments: { id: 'offer-1' } });
  expectPayload(cancelled, { cancelled: true });

  const unavailable = await client.callTool({ name: 'pimote_cancel_file_send', arguments: { id: 'another-offer' } });
  expectPayload(unavailable, { cancelled: false });
});

it('returns existing bundle metadata and the removal outcome', async () => {
  const client = await connectClient();
  const hosted = await client.callTool({
    name: 'pimote_static_host',
    arguments: { slug: 'summary', folder: '/reports/summary', title: 'Summary' },
  });
  expectPayload(hosted, { slug: 'summary', url: '/s/summary/', alreadyHosted: true, message: 'The existing bundle serves live files.' });

  const removed = await client.callTool({ name: 'pimote_static_host_remove', arguments: { slug: 'summary' } });
  expectPayload(removed, { removed: true });

  const unavailable = await client.callTool({ name: 'pimote_static_host_remove', arguments: { slug: 'unknown' } });
  expectPayload(unavailable, { removed: false });
});

for (const [name, args] of [
  ['pimote_send_file', { path: 'data.csv', conversationId: 'other' }],
  ['pimote_cancel_file_send', { id: 'offer-1', conversationId: 'other' }],
  ['pimote_static_host', { slug: 'summary', folder: '/reports/summary', title: 'Summary', conversationId: 'other' }],
  ['pimote_static_host_remove', { slug: 'summary', conversationId: 'other' }],
  ['pimote_static_host', { slug: 'summary', folder: '/reports/summary', title: 'Summary', color: 'blue' }],
  ['pimote_static_host', { slug: 'summary', folder: '/reports/summary' }],
] as const) {
  it(`rejects invalid arguments for ${name}: ${JSON.stringify(args)}`, async () => {
    const client = await connectClient();
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
  });
}

it('reports a delivery failure as an MCP tool error', async () => {
  const client = await connectClient();
  const result = await client.callTool({ name: 'pimote_send_file', arguments: { path: 'missing.csv' } });
  expect(result.isError).toBe(true);
  expect(result.content).toContainEqual({ type: 'text', text: 'File does not exist' });
});
