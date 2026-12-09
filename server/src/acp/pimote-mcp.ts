import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { PIMOTE_DOC_FILES } from '../pimote-docs/index.js';
import { getVersion } from '../version.js';

export type HttpMcpServer = Extract<AcpMcpServer, { type: 'http' }>;
const packageRoot = new URL('../../../', import.meta.url);

function createTools(version: string): McpServer {
  const server = new McpServer({ name: 'pimote', version });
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
  return server;
}

export async function createPimoteMcpEndpoint(listener: Pick<Server, 'address'>) {
  const version = await getVersion();
  const grants = new Set<string>();
  return {
    register: (signal: AbortSignal): HttpMcpServer => {
      signal.throwIfAborted();
      const address = listener.address();
      if (!address || typeof address === 'string') {
        throw new Error('Pimote needs a listening TCP port for MCP.');
      }
      const bearer = `Bearer ${randomBytes(32).toString('base64url')}`;
      grants.add(bearer);
      signal.addEventListener('abort', () => grants.delete(bearer), { once: true });
      return { type: 'http', name: 'pimote', url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: 'Authorization', value: bearer }] };
    },
    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const peer = req.socket.remoteAddress;
      if ((peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1') || req.headers.host !== `127.0.0.1:${req.socket.localPort}` || req.headers.origin !== undefined) {
        res.writeHead(403).end();
        return;
      }
      if (!grants.has(req.headers.authorization ?? '')) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end();
        return;
      }
      const tools = createTools(version);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await tools.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        await tools.close();
      }
    },
  };
}
