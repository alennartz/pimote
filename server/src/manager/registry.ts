import type { AgentToolResult, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Static, TSchema } from 'typebox';
import type { RegisterToolInput } from '../static-host/index.js';
import type { JsonToolResult } from '../tool-result.js';

export type SessionIdentity = Pick<ExtensionContext['sessionManager'], 'getSessionId' | 'getSessionName'>;

export interface ToolContext {
  cwd: string;
  sessionManager: SessionIdentity;
  executeTool?(name: 'pimote_static_host', input: RegisterToolInput, options: { signal?: AbortSignal }): Promise<{ isError: boolean; result: AgentToolResult<unknown> }>;
}

// Both runtimes register the same definitions. Pi-only hooks (including private
// queue subscriptions) stay outside this shared surface.
export interface ToolRegistry {
  registerTool<T extends TSchema>(
    tool: Omit<ToolDefinition<T>, 'execute' | 'renderCall' | 'renderResult'> & {
      execute(id: string, params: Static<T>, signal: AbortSignal | undefined, update: unknown, ctx: ToolContext): Promise<JsonToolResult>;
    },
  ): void;
}
