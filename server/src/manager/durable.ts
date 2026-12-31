import { copyJson } from '@earendil-works/chord/json';
import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import type { Topology } from '../federation/topology.js';
import { pimoteDocsSection } from '../pimote-docs/index.js';
import { createConversationMessageExtension } from '../conversation-message.js';
import type { ConversationDelivery } from '../conversation-message.js';
import type { StaticHostRegistry, StaticHostStore } from '../static-host/index.js';
import { createStaticHostConversation } from '../static-host/conversation.js';
import { jsonToolResult } from '../tool-result.js';
import { createRemoteManagerExtension, registerAskManager } from './ask-manager.js';
import { DISCOVERY } from './attachment.js';
import { registerManagerTools } from './extension.js';
import type { ToolContext, ToolRegistry } from './registry.js';
import type { ManagerToolContext } from './types.js';

interface Options {
  folder: string;
  conversationId: string;
  manager: ManagerToolContext;
  delivery: ConversationDelivery;
  topology?: Topology;
  awareness?: () => Promise<string>;
  staticHost?: { registry: StaticHostRegistry; store: StaticHostStore };
}

/** Both paths are canonical: the server resolves the Manager at boot, and AgentService resolves its owner before registration. */
export function createAgentMessagingExtension({ folder, conversationId, manager, delivery, topology, staticHost, awareness }: Options): Extension {
  const privileged = folder === manager.config.managerRoot;
  const root = { getSessionId: () => conversationId, getSessionName: () => (privileged ? 'Manager' : undefined) };
  const ctx: ToolContext = { cwd: folder, sessionManager: root };
  const tools: Array<ToolRegistration> = [];
  const guidelines = new Set<string>();
  const registry: ToolRegistry = {
    registerTool(tool: Parameters<ToolRegistry['registerTool']>[0]) {
      for (const rule of tool.promptGuidelines ?? []) {
        guidelines.add(rule);
      }
      tools.push(
        defineTool({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          structuredOutputSchema: tool.outputSchema,
          prepareArguments: tool.prepareArguments,
          executionMode: tool.executionMode,
          callers: tool.exposure === 'model-only' ? ['model'] : undefined,
          replay: 'unsafe',
          async execute(args, api, context) {
            const result = await tool.execute(api.callId, args, context.abortSignal, undefined, ctx);
            return {
              output: result.content,
              isError: result.isError,
              structuredOutput: tool.outputSchema && !result.isError ? copyJson(result.structuredContent) : undefined,
              details: result.details === undefined ? undefined : copyJson(result.details, { omitUndefinedProperties: true }),
            };
          },
        }),
      );
    },
  };
  createConversationMessageExtension(root, folder, delivery)(registry);
  if (privileged) {
    if (staticHost) {
      const host = createStaticHostConversation({ ...staticHost, conversationId, emitCards() {}, emitNavigate() {} });
      let active: Promise<void> | undefined;
      ctx.executeTool = async (_name, input, { signal }) => {
        signal?.throwIfAborted();
        await (active ??= host.activate());
        signal?.throwIfAborted();
        return { isError: false, result: jsonToolResult(await host.register(input)) };
      };
    }
    registerManagerTools(manager, 'root')(registry);
    if (topology) {
      createRemoteManagerExtension(delivery, topology, root)(registry);
    }
  } else {
    registerAskManager(registry, delivery);
  }
  return defineExtension({
    name: 'pimote',
    tools,
    sections: [
      ...(awareness ? [section('participants', awareness)] : []),
      section('pimote-tools', () => [...guidelines].join('\n')),
      ...(privileged ? [section('pimote-docs', () => pimoteDocsSection()), section('manager-discovery', () => DISCOVERY)] : []),
    ],
  });
}
