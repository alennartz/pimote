import { fileURLToPath } from 'node:url';
import type { McpServerStdio } from '@agentclientprotocol/sdk';

/** The stdio MCP server supplied to Antigravity for this Pimote installation. */
export function pimoteMcpServer(): McpServerStdio {
  const source = import.meta.filename.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? './pimote-mcp-stdio.ts' : './pimote-mcp-stdio.js', import.meta.url));
  return {
    name: 'pimote',
    command: process.execPath,
    args: source ? ['--import', import.meta.resolve('tsx'), entry] : [entry],
    env: [],
  };
}
