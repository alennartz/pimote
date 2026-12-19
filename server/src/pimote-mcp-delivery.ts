import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { downloadTools } from './file-download/tools.js';
import type { CancelFileSendToolInput, CancelFileSendToolOutput, SendFileToolInput, SendFileToolOutput } from './file-download/tools.js';
import { registerMcpTool } from './pimote-mcp-tools.js';
import { reportTools } from './static-host/tools.js';
import type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput } from './static-host/tools.js';
import { jsonToolResult } from './tool-result.js';

export interface DeliveryActions {
  offer(input: SendFileToolInput): Promise<SendFileToolOutput>;
  cancel(input: CancelFileSendToolInput): Promise<CancelFileSendToolOutput>;
  host(input: RegisterToolInput): Promise<RegisterToolOutput>;
  remove(input: RemoveToolInput): Promise<RemoveToolOutput>;
}

export function registerDeliveryTools(server: McpServer, actions: DeliveryActions): void {
  registerMcpTool(server, downloadTools.offer, async (input) => ({ content: jsonToolResult(await actions.offer(input)).content }));
  registerMcpTool(server, downloadTools.cancel, async (input) => ({ content: jsonToolResult(await actions.cancel(input)).content }));
  registerMcpTool(server, reportTools.host, async (input) => ({ content: jsonToolResult(await actions.host(input)).content }));
  registerMcpTool(server, reportTools.remove, async (input) => ({ content: jsonToolResult(await actions.remove(input)).content }));
}
