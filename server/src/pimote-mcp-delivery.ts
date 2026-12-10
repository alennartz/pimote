import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CANCEL_FILE_SEND_TOOL_DESCRIPTION, FILE_DOWNLOAD_TOOL_DESCRIPTION, FILE_DOWNLOAD_TOOL_GUIDELINES } from './file-download/prompt.js';
import type { CancelFileSendToolInput, CancelFileSendToolOutput, SendFileToolInput, SendFileToolOutput } from './file-download/tools.js';
import { STATIC_HOST_REMOVE_TOOL_DESCRIPTION, STATIC_HOST_TOOL_DESCRIPTION, STATIC_HOST_TOOL_GUIDELINES } from './static-host/prompt.js';
import type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput } from './static-host/tools.js';
import { jsonToolResult } from './tool-result.js';

export interface DeliveryActions {
  offer(input: SendFileToolInput): Promise<SendFileToolOutput>;
  cancel(input: CancelFileSendToolInput): Promise<CancelFileSendToolOutput>;
  host(input: RegisterToolInput): Promise<RegisterToolOutput>;
  remove(input: RemoveToolInput): Promise<RemoveToolOutput>;
}

export function registerDeliveryTools(server: McpServer, actions: DeliveryActions): void {
  server.registerTool(
    'pimote_send_file',
    {
      description: [FILE_DOWNLOAD_TOOL_DESCRIPTION, ...FILE_DOWNLOAD_TOOL_GUIDELINES].join(' '),
      inputSchema: z.strictObject({ path: z.string().describe('Regular-file path, absolute or relative to the current working directory.') }),
    },
    async (input) => ({ content: jsonToolResult(await actions.offer(input)).content }),
  );
  server.registerTool(
    'pimote_cancel_file_send',
    {
      description: CANCEL_FILE_SEND_TOOL_DESCRIPTION,
      inputSchema: z.strictObject({ id: z.string().describe('Opaque offer id returned by pimote_send_file.') }),
      annotations: { idempotentHint: true },
    },
    async (input) => ({ content: jsonToolResult(await actions.cancel(input)).content }),
  );
  server.registerTool(
    'pimote_static_host',
    {
      description: [STATIC_HOST_TOOL_DESCRIPTION, ...STATIC_HOST_TOOL_GUIDELINES.map((guideline) => guideline.replace('<pimote-docs> section', 'pimote_docs tool'))].join(' '),
      inputSchema: z.strictObject({
        slug: z.string().describe('Requested URL identifier of 1–64 characters, using lowercase letters, digits, and single separating hyphens.'),
        folder: z.string().describe('Absolute path to a bundle directory containing index.html.'),
        title: z.string().describe('Title displayed on the panel card.'),
        tag: z.string().describe('Short tag beside the title, with no tag displayed when omitted or empty.').optional(),
        color: z
          .enum(['accent', 'active', 'success', 'warning', 'error', 'muted'])
          .describe(
            'Semantic card accent: active while work is in flight, success when settled without an error, warning for caution, error for failure, muted for low priority, or accent for general emphasis. Omit for an ordinary border.',
          )
          .optional(),
      }),
      annotations: { idempotentHint: true },
    },
    async (input) => ({ content: jsonToolResult(await actions.host(input)).content }),
  );
  server.registerTool(
    'pimote_static_host_remove',
    {
      description: STATIC_HOST_REMOVE_TOOL_DESCRIPTION,
      inputSchema: z.strictObject({ slug: z.string().describe('Resolved slug returned by pimote_static_host.') }),
      annotations: { destructiveHint: true },
    },
    async (input) => ({ content: jsonToolResult(await actions.remove(input)).content }),
  );
}
