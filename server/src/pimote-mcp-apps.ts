import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AppService } from './apps/service.js';
import { appTools, executeListAppsTool, executeRegisterAppTool, executeRemoveAppTool } from './apps/tools.js';
import type { AppToolContext } from './apps/tools.js';
import { registerMcpTool } from './pimote-mcp-tools.js';
import type { JsonToolResult, JsonValue } from './tool-result.js';

interface AppToolScope {
  serverId?: string;
  getService(): AppService | undefined;
  conversationId: string;
  workspacePath: string;
  signal: AbortSignal;
  acceptsToolCalls(): boolean;
}

function isJsonObject(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function callAppTool(
  scope: AppToolScope,
  requestSignal: AbortSignal,
  execute: (context: AppToolContext, signal: AbortSignal) => JsonToolResult | Promise<JsonToolResult>,
): Promise<CallToolResult> {
  const signal = AbortSignal.any([scope.signal, requestSignal]);
  signal.throwIfAborted();
  if (!scope.acceptsToolCalls()) {
    throw new Error('Conversation does not accept tool calls');
  }
  const service = scope.getService();
  if (!service?.isEnabled()) {
    throw new Error('Apps gateway is not configured');
  }
  const { content, isError, structuredContent } = await execute(
    { service, serverId: scope.serverId, conversationId: scope.conversationId, workspacePath: scope.workspacePath },
    signal,
  );
  if (!isJsonObject(structuredContent)) {
    throw new TypeError('Apps tools must return a JSON object');
  }
  return { content, isError, structuredContent };
}

export function registerAppTools(server: McpServer, scope: AppToolScope): void {
  if (!scope.getService()?.isEnabled()) {
    return;
  }

  registerMcpTool(server, appTools.register, (input, { signal }) => callAppTool(scope, signal, (context, callSignal) => executeRegisterAppTool(input, context, callSignal)));
  registerMcpTool(server, appTools.list, (_input, { signal }) => callAppTool(scope, signal, executeListAppsTool));
  registerMcpTool(server, appTools.remove, (input, { signal }) => callAppTool(scope, signal, (context, callSignal) => executeRemoveAppTool(input, context, callSignal)));
}
