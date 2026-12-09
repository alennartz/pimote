import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { PIMOTE_DOC_FILES } from '../pimote-docs/index.js';
import { pimoteMcpServer } from './pimote-mcp.js';

it('serves shipped documentation over MCP from outside the Pimote package', async () => {
  const { command, args } = pimoteMcpServer();
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({ command, args, cwd: tmpdir() });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['pimote_docs']);
    expect(tools[0].annotations?.readOnlyHint).toBe(true);

    const index = await client.callTool({ name: 'pimote_docs', arguments: {} });
    for (const guide of PIMOTE_DOC_FILES) {
      expect(index.content).toContainEqual(expect.objectContaining({ type: 'text', text: expect.stringContaining(guide.path) }));
    }
    const path = 'docs/shipped/sessions.md';
    const expected = await readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const guide = await client.callTool({ name: 'pimote_docs', arguments: { path } });
    expect(guide.content).toContainEqual({ type: 'text', text: expected });

    for (const path of ['package.json', 'docs/shipped/../../package.json', '/etc/passwd']) {
      const denied = await client.callTool({ name: 'pimote_docs', arguments: { path } });
      expect(denied.isError).toBe(true);
    }
  } finally {
    await client.close();
  }
});
