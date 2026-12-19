import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Schema } from '@earendil-works/pi-schema';
import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

type SharedTool<Input> = Pick<ToolDefinition, 'name' | 'description' | 'promptGuidelines' | 'annotations'> & { parameters: Schema<Input> };

/** MCP has one description field and validates inputs with Zod instead of Pi's coercing validator. */
export function registerMcpTool<Input>(server: McpServer, tool: SharedTool<Input>, call: ToolCallback<z.ZodType<Input>>): void {
  const guidelines = (tool.promptGuidelines ?? []).map((guideline) => guideline.replace('<pimote-docs>', 'the pimote_docs tool'));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fromJSONSchema erases the static input type carried by the same pi-schema object.
  const inputSchema = z.fromJSONSchema(tool.parameters) as z.ZodType<Input>;
  server.registerTool(tool.name, { description: [tool.description, ...guidelines].join(' '), inputSchema, annotations: tool.annotations }, call);
}
