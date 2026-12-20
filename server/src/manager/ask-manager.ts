import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { arr, obj, str } from '@earendil-works/pi-schema';
import type { Topology } from '../federation/topology.js';
import type { SessionDelivery } from '../session-message.js';
import { toolObject } from '../tool-parameters.js';
import { jsonToolResult } from '../tool-result.js';
import { enableToolSearch } from './tool-search.js';

const message = str({ minLength: 1, description: 'A self-contained request including any context the Manager needs.' });
const outputSchema = obj({ sessionId: str(), url: str() });

async function ask(delivery: SessionDelivery, ctx: ExtensionContext, text: string, origin?: string) {
  const request = text.trim();
  if (!request) {
    throw new Error('Manager message cannot be blank.');
  }
  const sessionId = await delivery.ask(ctx.sessionManager, ctx.cwd, request, origin);
  return jsonToolResult({ sessionId, url: `/sessions/${encodeURIComponent(sessionId)}` }, { details: { sessionId } });
}

export function createAskManagerExtension(delivery: SessionDelivery): ExtensionFactory {
  return (pi) => {
    enableToolSearch(pi);
    pi.registerTool({
      name: 'pimote_ask_manager',
      label: 'Ask Manager',
      exposure: 'deferred',
      executionMode: 'sequential',
      promptSnippet: 'Send a request to the local Pimote Manager.',
      promptGuidelines: ['Only use pimote_ask_manager when the user explicitly asks you to contact the Manager.'],
      description: 'Starts a new local Manager session with your message and originating session ID. Returns sessionId and url after dispatch, without waiting for a reply.',
      parameters: toolObject({ message }),
      outputSchema,
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        return ask(delivery, ctx, params.message);
      },
    });
  };
}

export function createRemoteManagerExtension(delivery: SessionDelivery, topology: Topology, root: ExtensionContext['sessionManager']): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: 'pimote_list_managers',
      label: 'List remote Managers',
      exposure: 'direct',
      promptSnippet: 'Discover reachable Managers for work on other deployments.',
      description: 'Returns managers with each remote deployment’s serverId and display name. Indirect deployments without a local label use their ID as the name.',
      parameters: toolObject({}),
      annotations: { readOnlyHint: true },
      outputSchema: obj({ managers: arr(obj({ serverId: str(), name: str() })) }),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        if (ctx.sessionManager !== root) {
          throw new Error('Only Manager sessions can discover remote Managers.');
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
      promptGuidelines: ['For follow-ups to an existing Manager session, use pimote_send_message instead of pimote_ask_manager.'],
      description: 'Starts a new remote Manager session with your request and originating session ID. Returns sessionId and url after dispatch, without waiting for a reply.',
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
