import { obj, oneOf, str } from '@earendil-works/pi-schema';
import { localSessionId, originOf, qualifyId } from './federation/identity.js';
import type { QueuePeers } from './federation/queue-link.js';
import type { Dispatch, Reply } from './federation/wire.js';
import { isTeamSessionId } from '../../shared/dist/index.js';
import type { Conversations } from './conversations/router.js';
import type { SessionMessageDetails } from '../../shared/dist/index.js';
import { matchesSessionFile } from './session-file.js';
import { isAgentSessionId } from './agents/id.js';
import type { SessionIdentity, ToolRegistry } from './manager/registry.js';
import type { PimoteSessionManager } from './session-manager.js';
import type { SessionRecordLocation } from './session-records.js';
import { toolObject } from './tool-parameters.js';
import { jsonToolResult } from './tool-result.js';

export function sessionMessageHeader(sessionId: string, name?: string): string {
  return `Message from agent session${name ? ` ${JSON.stringify(name)}` : ''} (sessionId: ${sessionId}).
Your normal responses are visible to the user, not the sending agent. To reply to the sending agent, you must use pimote_send_message with the session ID above.

`;
}

interface QueueScope {
  active: () => boolean;
  includes: (id: string) => boolean;
  peers?: QueuePeers;
}

export function piSessionSender(root: SessionIdentity, workspacePath: string): SessionMessageDetails {
  return { sessionId: root.getSessionId(), sessionName: root.getSessionName(), workspacePath };
}

interface SavedRecipients {
  find(id: string): Promise<SessionRecordLocation | undefined>;
  isArchived(path: string): boolean;
  prepareWorkspace?(path: string): Promise<void>;
}
type Remote = (origin: string, request: Dispatch) => Promise<Reply>;

export class SessionDelivery {
  private remote?: Remote;
  conversations?: Conversations;

  constructor(
    private readonly serverId: string,
    private readonly sessions: () => PimoteSessionManager,
    private readonly records?: SavedRecipients,
    private readonly startManager?: (message: string) => Promise<string>,
    private readonly onSent?: (root: SessionIdentity, sessionId: string) => Promise<void>,
  ) {}

  connect(remote: Remote) {
    this.remote = remote;
  }

  private sender({ sessionId, sessionName, workspacePath }: SessionMessageDetails): SessionMessageDetails {
    const id = localSessionId(this.serverId, sessionId);
    return { sessionId: qualifyId(this.serverId, id), sessionName, workspacePath };
  }

  async send(root: SessionIdentity, workspacePath: string, recipient: string, message: string, resolveScope?: () => QueueScope | undefined) {
    const scope = resolveScope?.();
    const result = await this.sendFrom(piSessionSender(root, workspacePath), recipient, message, scope);
    // Pi has no scope resolver. A Manager without a subscription at dispatch must never credit a later subscriber.
    if (!resolveScope || scope?.active()) {
      await this.onSent?.(root, result.sessionId).catch((error: unknown) => console.warn('[rotation] Could not advance after delivery:', error));
    }
    return result;
  }

  async sendFrom(local: SessionMessageDetails, recipient: string, message: string, scope?: QueueScope) {
    const sender = this.sender(local);
    const target = recipient.trim();
    if (!message.trim() || !target) {
      throw new Error('Session ID and message cannot be blank.');
    }
    const origin = originOf(target) || this.serverId;
    const sessionId = qualifyId(origin, localSessionId(origin, target));
    if (sessionId === sender.sessionId) {
      throw new Error('Cannot send a message to your own session.');
    }
    const request = { type: 'sendMessage' as const, sessionId, sender, message };
    let data: unknown;
    if (!scope && origin === this.serverId && isTeamSessionId(sessionId)) {
      if (!this.conversations) {
        throw new Error('Team unavailable');
      }
      await this.conversations.postAsAgent(localSessionId(origin, sessionId), localSessionId(this.serverId, sender.sessionId), message);
      return { sessionId, outcome: 'posted' as const };
    }
    if (!scope) {
      data = await this.dispatch(origin, request);
    } else if (origin === this.serverId) {
      const id = localSessionId(origin, target);
      data = this.unwrap(await this.receive(request, () => scope.includes(id)));
    } else {
      data = this.unwrap(await scope.peers?.request(origin, { type: 'message', sessionId, message }));
    }
    if (!data || typeof data !== 'object' || !('outcome' in data) || (data.outcome !== 'started' && data.outcome !== 'queued')) {
      throw new Error('Missing session message acknowledgement');
    }
    return { sessionId, outcome: data.outcome };
  }

  async askFrom(local: SessionMessageDetails, message: string, origin = this.serverId) {
    const request = message.trim();
    if (!request) {
      throw new Error('Manager message cannot be blank.');
    }
    const data = await this.dispatch(origin, { type: 'askManager', sender: this.sender(local), message: request });
    if (!data || typeof data !== 'object' || !('sessionId' in data) || typeof data.sessionId !== 'string' || originOf(data.sessionId) !== origin) {
      throw new Error('Missing Manager session acknowledgement');
    }
    return data.sessionId;
  }

  private async dispatch(origin: string, request: Dispatch) {
    const reply = origin === this.serverId ? await this.receive(request) : await this.remote?.(origin, request);
    return this.unwrap(reply);
  }

  private unwrap(reply: Reply | undefined) {
    if (!reply?.success) {
      throw new Error(reply?.error ?? 'Origin server is unavailable');
    }
    return reply.data;
  }

  async receive(request: Dispatch, allowed?: () => boolean): Promise<Reply> {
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
      if (allowed && !allowed()) {
        return { success: false, error: 'Session unavailable.' };
      }
      if (isAgentSessionId(id)) {
        let agent = sessions.getAgent(id);
        if (!agent) {
          const folder = await sessions.resolveAgentFolder(id);
          if (folder && (!allowed || allowed())) {
            agent = await sessions.openAgent(folder);
          }
        }
        if (!agent || agent.id !== id || (allowed && !allowed())) {
          return { success: false, error: `Session unavailable: ${request.sessionId}` };
        }
        const { outcome } = await agent.submit(sessionMessageHeader(sender.sessionId, sender.sessionName) + message, undefined, agent.isStreaming ? 'steer' : undefined);
        return { success: true, data: { outcome } };
      }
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
        if (allowed && !allowed()) {
          return { success: false, error: 'Session unavailable.' };
        }
        const opened = await sessions.openSession(saved.workspacePath, saved.sessionFilePath);
        if (opened !== id) {
          await sessions.closeSession(opened);
          return { success: false, error: 'Session identity changed during reopen' };
        }
      }
      const recipient = sessions.messageRecipient(id);
      if (!recipient || (allowed && !allowed())) {
        return { success: false, error: `Session unavailable: ${request.sessionId}` };
      }
      const outcome = await recipient.receiveSessionMessage(sender, message);
      return { success: true, data: { outcome } };
    });
  }
}

export function createSessionMessageExtension(root: SessionIdentity, workspacePath: string, delivery: SessionDelivery, scope?: () => QueueScope | undefined) {
  return (pi: ToolRegistry) => {
    pi.registerTool({
      name: 'pimote_send_message',
      label: 'Send session message',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Message another root session by its known ID.',
      promptGuidelines: ['Use pimote_send_message to reply to another agent only when a response is useful.'],
      description:
        'Sends text with your identity to another session or posts to a local Team you belong to. When following a work queue, use open sessions in that queue. Returns sessionId and outcome: started, queued or posted; only @mentions wake Team members.',
      parameters: toolObject({
        sessionId: str({ minLength: 1, description: 'ID of another root session, local or federated.' }),
        message: str({ minLength: 1, description: 'Message for the receiving agent.' }),
      }),
      outputSchema: obj({ sessionId: str(), outcome: oneOf(['started', 'queued', 'posted']) }),
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root) {
          throw new Error('Only root sessions can send messages.');
        }
        return jsonToolResult(await delivery.send(root, workspacePath, params.sessionId, params.message, scope));
      },
    });
  };
}
