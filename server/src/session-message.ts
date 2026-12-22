import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { obj, oneOf, str } from '@earendil-works/pi-schema';
import { localSessionId, originOf, qualifyId } from './federation/identity.js';
import type { Dispatch, Reply } from './federation/wire.js';
import { matchesSessionFile } from './session-file.js';
import type { PimoteSessionManager } from './session-manager.js';
import type { SessionRecordLocation } from './session-records.js';
import { toolObject } from './tool-parameters.js';
import { jsonToolResult } from './tool-result.js';

export function sessionMessageHeader(sessionId: string, name?: string): string {
  return `Message from agent session${name ? ` ${JSON.stringify(name)}` : ''} (sessionId: ${sessionId}).
Your normal responses are visible to the user, not the sending agent. To reply to the sending agent, you must use pimote_send_message with the session ID above.

`;
}

type Root = ExtensionContext['sessionManager'];
interface SavedRecipients {
  find(id: string): Promise<SessionRecordLocation | undefined>;
  isArchived(path: string): boolean;
  prepareWorkspace?(path: string): Promise<void>;
}
type Remote = (origin: string, request: Dispatch) => Promise<Reply>;

export class SessionDelivery {
  private remote?: Remote;

  constructor(
    private readonly serverId: string,
    private readonly sessions: () => PimoteSessionManager,
    private readonly records?: SavedRecipients,
    private readonly startManager?: (message: string) => Promise<string>,
  ) {}

  connect(remote: Remote) {
    this.remote = remote;
  }

  private sender(root: Root, workspacePath: string) {
    return { sessionId: qualifyId(this.serverId, root.getSessionId()), sessionName: root.getSessionName(), workspacePath };
  }

  async send(root: Root, workspacePath: string, target: string, message: string) {
    const sender = this.sender(root, workspacePath);
    const origin = originOf(target) || this.serverId;
    const sessionId = qualifyId(origin, localSessionId(origin, target));
    if (sessionId === sender.sessionId) {
      throw new Error('Cannot send a message to your own session.');
    }
    const data = await this.dispatch(origin, { type: 'sendMessage', sessionId, sender, message });
    if (!data || typeof data !== 'object' || !('outcome' in data) || (data.outcome !== 'started' && data.outcome !== 'queued')) {
      throw new Error('Missing session message acknowledgement');
    }
    return { sessionId, outcome: data.outcome };
  }

  async ask(root: Root, workspacePath: string, message: string, origin = this.serverId) {
    const data = await this.dispatch(origin, { type: 'askManager', sender: this.sender(root, workspacePath), message });
    if (!data || typeof data !== 'object' || !('sessionId' in data) || typeof data.sessionId !== 'string' || originOf(data.sessionId) !== origin) {
      throw new Error('Missing Manager session acknowledgement');
    }
    return data.sessionId;
  }

  private async dispatch(origin: string, request: Dispatch) {
    const reply = origin === this.serverId ? await this.receive(request) : await this.remote?.(origin, request);
    if (!reply?.success) {
      throw new Error(reply?.error ?? 'Origin server is unavailable');
    }
    return reply.data;
  }

  async receive(request: Dispatch): Promise<Reply> {
    const { sender, message } = request;
    if (request.type === 'askManager') {
      if (!this.startManager) {
        throw new Error('Manager is unavailable');
      }
      const id = await this.startManager(sessionMessageHeader(sender.sessionId, sender.sessionName) + message);
      return { success: true, data: { sessionId: qualifyId(this.serverId, id) } };
    }
    const id = localSessionId(this.serverId, request.sessionId);
    const sessions = this.sessions();
    // Keep the archive check, any reopen, and turn admission together with respect to idle reaping and archiving.
    return sessions.withSessionOperation(id, async () => {
      const live = sessions.getSession(id);
      const saved = live ? undefined : await this.records?.find(id);
      const path = live?.session.sessionFile ?? saved?.sessionFilePath;
      if (path && this.records?.isArchived(path)) {
        return { success: false, error: `Session is archived: ${request.sessionId}` };
      }
      if (!live) {
        if (!saved || !(await matchesSessionFile(saved.sessionFilePath, id))) {
          return { success: false, error: `Session not found: ${request.sessionId}` };
        }
        await this.records?.prepareWorkspace?.(saved.workspacePath);
        const opened = await sessions.openSession(saved.workspacePath, saved.sessionFilePath);
        if (opened !== id) {
          await sessions.closeSession(opened);
          return { success: false, error: 'Session identity changed during reopen' };
        }
      }
      const recipient = sessions.messageRecipient(id);
      if (!recipient) {
        return { success: false, error: `Session unavailable: ${request.sessionId}` };
      }
      const outcome = await recipient.receiveSessionMessage(sender, message);
      return { success: true, data: { outcome } };
    });
  }
}

export function createSessionMessageExtension(root: Root, workspacePath: string, delivery: SessionDelivery): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: 'pimote_send_message',
      label: 'Send session message',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Message another root session by its known ID.',
      promptGuidelines: ['Use pimote_send_message to reply to another agent only when a response is useful.'],
      description:
        'Sends text with your session name and ID, resuming a closed session unless archived. Returns sessionId and outcome: started a turn or queued a steering message for the active run. Does not wait for a reply.',
      parameters: toolObject({
        sessionId: str({ minLength: 1, description: 'ID of another root session, local or federated.' }),
        message: str({ minLength: 1, description: 'Message for the receiving agent.' }),
      }),
      outputSchema: obj({ sessionId: str(), outcome: oneOf(['started', 'queued']) }),
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root) {
          throw new Error('Only root sessions can send messages.');
        }
        const sessionId = params.sessionId.trim();
        if (!params.message.trim() || !sessionId) {
          throw new Error('Session ID and message cannot be blank.');
        }
        return jsonToolResult(await delivery.send(root, workspacePath, sessionId, params.message));
      },
    });
  };
}
