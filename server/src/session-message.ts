import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { obj, oneOf, str } from '@earendil-works/pi-schema';
import type { SessionSurface } from './session-surface.js';
import { toolObject } from './tool-parameters.js';
import { jsonToolResult } from './tool-result.js';

export function sessionMessage(sender: ExtensionContext['sessionManager'], message: string): string {
  const name = sender.getSessionName();
  return `Message from agent session${name ? ` ${JSON.stringify(name)}` : ''} (sessionId: ${sender.getSessionId()}):\n\n${message}`;
}

export function createSessionMessageExtension(root: ExtensionContext['sessionManager'], findOpenRoot: (sessionId: string) => SessionSurface | undefined): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: 'pimote_send_message',
      label: 'Send session message',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Message another open root session by its known ID.',
      promptGuidelines: ['Use pimote_send_message to reply to another agent only when a response is useful.'],
      description:
        'Sends text with your session name and ID. Returns sessionId and dispatch outcome: started a turn, queued a follow-up, or handled by an extension. Does not reopen sessions or wait for a reply.',
      parameters: toolObject({
        sessionId: str({ minLength: 1, description: 'ID of another open root session on this server.' }),
        message: str({ minLength: 1, description: 'Message for the receiving agent.' }),
      }),
      outputSchema: obj({ sessionId: str(), outcome: oneOf(['started', 'queued', 'handled']) }),
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root) {
          throw new Error('Only root sessions can send messages.');
        }
        const sessionId = params.sessionId.trim();
        const message = params.message.trim();
        if (!message || !sessionId) {
          throw new Error('Session ID and message cannot be blank.');
        }
        if (sessionId === root.getSessionId()) {
          throw new Error('Cannot send a message to your own session.');
        }
        const recipient = findOpenRoot(sessionId);
        if (!recipient) {
          throw new Error(`Session is not open: ${sessionId}`);
        }
        const result = await recipient.dispatch({ type: 'follow_up', message: sessionMessage(root, message) });
        if (!result || !('outcome' in result)) {
          throw new Error('Session did not confirm message dispatch.');
        }
        return jsonToolResult({ sessionId, outcome: result.outcome });
      },
    });
  };
}
