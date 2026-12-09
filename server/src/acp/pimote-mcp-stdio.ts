import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { PIMOTE_DOC_FILES } from '../pimote-docs/index.js';
import { getVersion } from '../version.js';

const packageRoot = new URL('../../../', import.meta.url);
const server = new McpServer({ name: 'pimote', version: await getVersion() });

server.registerTool(
  'pimote_docs',
  {
    description: 'List shipped Pimote guides and their purposes. Pass a listed path to read that guide.',
    inputSchema: z.strictObject({ path: z.string().optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ path }) => {
    if (path === undefined) {
      const index = PIMOTE_DOC_FILES.map((file) => `${file.path}: ${file.purpose}`).join('\n');
      return { content: [{ type: 'text', text: index }] };
    }
    const guide = PIMOTE_DOC_FILES.find((file) => file.path === path);
    if (!guide) {
      return { isError: true, content: [{ type: 'text', text: 'Unknown guide. Call pimote_docs without a path to list shipped guides.' }] };
    }
    const text = await readFile(new URL(guide.path, packageRoot), 'utf8');
    return { content: [{ type: 'text', text }] };
  },
);

await server.connect(new StdioServerTransport());
