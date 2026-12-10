import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { APP_LIST_TOOL_DESCRIPTION, APP_REGISTER_TOOL_DESCRIPTION, APP_REGISTER_TOOL_GUIDELINES, APP_REMOVE_TOOL_DESCRIPTION } from './apps/prompt.js';
import type { AppService } from './apps/service.js';
import { executeListAppsTool, executeRegisterAppTool, executeRemoveAppTool } from './apps/tools.js';
import type { AppToolContext } from './apps/tools.js';
import { APP_SLUG_RE, MAX_APP_DESCRIPTION_LENGTH, MAX_APP_ICON_LENGTH, MAX_APP_SLUG_LENGTH, MAX_APP_TITLE_LENGTH } from './apps/validation.js';
import type { JsonToolResult, JsonValue } from './tool-result.js';

interface AppToolScope {
  getService(): AppService | undefined;
  sessionId: string;
  folderPath: string;
  signal: AbortSignal;
  acceptsToolCalls(): boolean;
}

const appSlug = z.string().max(MAX_APP_SLUG_LENGTH).regex(APP_SLUG_RE).describe('Unique DNS-label slug of lowercase letters, digits, and single separating hyphens.');

function optionalAppText(maxLength: number) {
  return z.union([z.string().max(maxLength), z.string().regex(/^\s*$/)]).optional();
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
    throw new Error('Session does not accept tool calls');
  }
  const service = scope.getService();
  if (!service?.isEnabled()) {
    throw new Error('Apps gateway is not configured');
  }
  const { content, isError, structuredContent } = await execute({ service, sessionId: scope.sessionId, folderPath: scope.folderPath }, signal);
  if (!isJsonObject(structuredContent)) {
    throw new TypeError('Apps tools must return a JSON object');
  }
  return { content, isError, structuredContent };
}

export function registerAppTools(server: McpServer, scope: AppToolScope): void {
  if (!scope.getService()?.isEnabled()) {
    return;
  }

  server.registerTool(
    'pimote_app_register',
    {
      description: [APP_REGISTER_TOOL_DESCRIPTION, ...APP_REGISTER_TOOL_GUIDELINES.map((guideline) => guideline.replace('<pimote-docs> section', 'pimote_docs tool'))].join(' '),
      inputSchema: z.strictObject({
        slug: appSlug,
        title: z.string().min(1).max(MAX_APP_TITLE_LENGTH).describe('Display title shown on the Pimote Home screen.'),
        target: z.string().min(1).describe('Upstream HTTP or HTTPS origin reachable from the Pimote host, without credentials, path, query, or hash.'),
        description: optionalAppText(MAX_APP_DESCRIPTION_LENGTH).describe('Short summary shown on the Home card.'),
        icon: optionalAppText(MAX_APP_ICON_LENGTH).describe('Optional icon image URL (HTTP or HTTPS, or a data:image URI).'),
        overwrite: z.boolean().optional().describe('Replace an existing App with the same slug when true. Defaults to false.'),
      }),
      annotations: { openWorldHint: true },
    },
    (input, { signal }) => callAppTool(scope, signal, (context, callSignal) => executeRegisterAppTool(input, context, callSignal)),
  );
  server.registerTool(
    'pimote_app_list',
    {
      description: APP_LIST_TOOL_DESCRIPTION,
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    (_input, { signal }) => callAppTool(scope, signal, executeListAppsTool),
  );
  server.registerTool(
    'pimote_app_remove',
    {
      description: APP_REMOVE_TOOL_DESCRIPTION,
      inputSchema: z.strictObject({ slug: appSlug.describe('Slug of the registered App to remove.') }),
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (input, { signal }) => callAppTool(scope, signal, (context, callSignal) => executeRemoveAppTool(input, context, callSignal)),
  );
}
