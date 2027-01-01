import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { SessionIdentity, ToolContext, ToolRegistry } from './registry.js';
import { arr, obj, str } from '@earendil-works/pi-schema';
import type { Topology } from '../federation/topology.js';
import { piConversationSender } from '../conversation-message.js';
import type { ConversationDelivery } from '../conversation-message.js';
import { toolObject } from '../tool-parameters.js';
import { jsonToolResult } from '../tool-result.js';
import { enableToolSearch } from './tool-search.js';

const message = str({ minLength: 1, description: 'A self-contained request including any context the Manager needs.' });
const outputSchema = obj({ conversationId: str(), url: str() });

export const askManagerTool = {
  name: 'pimote_ask_manager',
  label: 'Ask Manager',
  exposure: 'deferred' as const,
  executionMode: 'sequential' as const,
  promptSnippet: 'Send a request to the local Pimote Manager.',
  promptGuidelines: ['Only use pimote_ask_manager when the user explicitly asks you to contact the Manager.'],
  description: 'Sends your message and originating Conversation ID to the shared local Manager chat. Returns conversationId and url after dispatch, without waiting for a reply.',
  parameters: toolObject({ message }),
  outputSchema,
};

async function ask(delivery: ConversationDelivery, ctx: ToolContext, text: string, origin?: string) {
  const conversationId = await delivery.askFrom(piConversationSender(ctx.sessionManager, ctx.cwd), text, origin);
  return jsonToolResult({ conversationId, url: `/conversations/${encodeURIComponent(conversationId)}` }, { details: { conversationId } });
}

export function createAskManagerExtension(delivery: ConversationDelivery): ExtensionFactory {
  return (pi) => {
    enableToolSearch(pi);
    registerAskManager(pi, delivery);
  };
}

export function registerAskManager(pi: ToolRegistry, delivery: ConversationDelivery) {
  pi.registerTool({
    ...askManagerTool,
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      signal?.throwIfAborted();
      return ask(delivery, ctx, params.message);
    },
  });
}

export function createRemoteManagerExtension(delivery: ConversationDelivery, topology: Topology, root: SessionIdentity) {
  return (pi: ToolRegistry) => {
    pi.registerTool({
      name: 'pimote_list_managers',
      label: 'List remote Managers',
      exposure: 'direct',
      promptSnippet: 'Discover reachable Managers for work on other deployments.',
      description: 'Returns reachable shared Managers with each deployment’s serverId and local display name, including those reached through relays.',
      parameters: toolObject({}),
      annotations: { readOnlyHint: true },
      outputSchema: obj({ managers: arr(obj({ serverId: str(), name: str() })) }),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        if (ctx.sessionManager !== root) {
          throw new Error('Only Manager conversations can discover remote Managers.');
        }
        return jsonToolResult({ managers: topology.managers() });
      },
    });
    pi.registerTool({
      name: 'pimote_ask_manager',
      label: 'Ask remote Manager',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Delegate work to the Manager on another deployment.',
      promptGuidelines: ['For follow-ups to an existing Manager Conversation, use pimote_send_message instead of pimote_ask_manager.'],
      description:
        'Sends your request and originating Conversation ID to the shared remote Manager chat. Returns conversationId and url after dispatch, without waiting for a reply.',
      parameters: toolObject({ serverId: str({ minLength: 1, description: 'Deployment ID from pimote_list_managers.' }), message }),
      outputSchema,
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root || !topology.sharesManager(params.serverId)) {
          throw new Error('Remote Manager is unavailable.');
        }
        return ask(delivery, ctx, params.message, params.serverId);
      },
    });
  };
}
