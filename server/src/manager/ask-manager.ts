import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { obj, str } from '@earendil-works/pi-schema';
import { sessionMessage } from '../session-message.js';
import { toolObject } from '../tool-parameters.js';
import { jsonToolResult } from '../tool-result.js';
import { enableToolSearch } from './tool-search.js';

export function createAskManagerExtension(start: (message: string) => Promise<string>): ExtensionFactory {
  return (pi) => {
    enableToolSearch(pi);
    pi.registerTool({
      name: 'pimote_ask_manager',
      label: 'Ask Manager',
      exposure: 'deferred',
      executionMode: 'sequential',
      promptSnippet: 'Send a request to the Pimote Manager.',
      promptGuidelines: ['Only use pimote_ask_manager when the user explicitly asks you to contact the Manager.'],
      description: 'Starts a new Manager session with your message and originating session ID. Returns sessionId and url after dispatch, without waiting for a reply.',
      parameters: toolObject({
        message: str({ description: 'A self-contained request including any context the Manager needs.' }),
      }),
      outputSchema: obj({ sessionId: str(), url: str() }),
      execute: async (_callId, { message }, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        const request = message.trim();
        if (!request) {
          throw new Error('Manager message cannot be blank.');
        }
        const sessionId = await start(sessionMessage(ctx.sessionManager, request));
        return jsonToolResult({ sessionId, url: `/sessions/${encodeURIComponent(sessionId)}` }, { details: { sessionId } });
      },
    });
  };
}
