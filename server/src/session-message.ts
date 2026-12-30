import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Static } from '@earendil-works/pi-schema';
import { obj, oneOf, str } from '@earendil-works/pi-schema';
import { localSessionId, originOf, qualifyId } from './federation/identity.js';
import type { QueuePeers } from './federation/queue-link.js';
import type { Dispatch, Reply } from './federation/wire.js';
import type { SessionMessageDetails } from '../../shared/dist/index.js';
import { matchesSessionFile } from './session-file.js';
import { isAgentSessionId } from './agents/id.js';
import type { SessionIdentity, ToolRegistry } from './manager/registry.js';
import type { PimoteSessionManager } from './session-manager.js';
import type { SessionSurface } from './session-surface.js';
import type { SessionRecordLocation } from './session-records.js';
import { jsonToolResult } from './tool-result.js';

export function sessionMessageHeader(sessionId: string, name?: string): string {
  return `Message from agent session${name ? ` ${JSON.stringify(name)}` : ''} (sessionId: ${sessionId}).
Your normal responses are visible to the user, not the sending agent. To reply to the sending agent, you must use pimote_send_message with the session ID above.

`;
}

type Root = ExtensionContext['sessionManager'];
interface SessionRecipients {
  has(id: string): boolean;
  receiveSessionMessage(id: string, sender: SessionMessageDetails, message: string, allowed?: () => boolean): Promise<'started' | 'queued'>;
}

type MessageScope = 'server' | 'queue';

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
  private readonly privateRecipients = new Map<
    string,
    {
      recipient: Pick<SessionSurface, 'receiveSessionMessage'>;
      includes: (id: string) => boolean;
      peers?: QueuePeers;
      signal: AbortSignal;
    }
  >();

  constructor(
    private readonly serverId: string,
    private readonly sessions: () => PimoteSessionManager,
    private readonly records?: SavedRecipients,
    private readonly startManager?: (message: string) => Promise<string>,
    private readonly onSent?: (root: Root, sessionId: string) => Promise<void>,
    private readonly additionalRecipients?: () => SessionRecipients | undefined,
  ) {}

  connect(remote: Remote) {
    this.remote = remote;
  }

  /** Private calls can exchange messages with the caller's open roots without becoming public slots. */
  connectPrivateRoot(id: string, recipient: Pick<SessionSurface, 'receiveSessionMessage'>, includes: (id: string) => boolean, peers?: QueuePeers) {
    const controller = new AbortController();
    this.privateRecipients.set(id, { recipient, includes, peers, signal: controller.signal });
    return () => {
      controller.abort();
      this.privateRecipients.delete(id);
    };
  }

  private sender({ sessionId, sessionName, workspacePath }: SessionMessageDetails): SessionMessageDetails {
    const id = localSessionId(this.serverId, sessionId);
    return { sessionId: qualifyId(this.serverId, id), sessionName, workspacePath };
  }

  async send(root: Root, workspacePath: string, target: string, message: string, scope: MessageScope = 'server') {
    const receipt = await this.sendFrom(this.sender(root, workspacePath), target, message, scope);
    await this.onSent?.(root, receipt.sessionId).catch((error: unknown) => console.warn('[rotation] Could not advance after delivery:', error));
    return receipt;
  }

  async sendFrom(sender: SessionMessageDetails, target: string, message: string, scope: MessageScope = 'server') {
    if (!message.trim() || !target.trim()) {
      throw new Error('Session ID and message cannot be blank.');
    }
    const origin = originOf(target) || this.serverId;
    const sessionId = qualifyId(origin, localSessionId(origin, target));
    if (sessionId === sender.sessionId) {
      throw new Error('Cannot send a message to your own session.');
    }
    const request = { type: 'sendMessage' as const, sessionId, sender, message };
    let data: unknown;
    if (scope === 'server' && origin === this.serverId && isTeamSessionId(sessionId)) {
      if (!this.conversations) {
        throw new Error('Team unavailable');
      }
      await this.conversations.postAsAgent(localSessionId(origin, sessionId), localSessionId(this.serverId, sender.sessionId), message);
      return { sessionId, outcome: 'posted' as const };
    }
    if (scope === 'server') {
      data = await this.dispatch(origin, request);
    } else {
      const call = this.privateRecipients.get(localSessionId(this.serverId, sender.sessionId));
      if (!call) {
        throw new Error('No active interpreter call.');
      }
      if (origin === this.serverId) {
        const id = localSessionId(origin, target);
        data = this.unwrap(await this.receive(request, () => !call.signal.aborted && call.includes(id)));
      } else {
        data = this.unwrap(await call.peers?.request(origin, { type: 'message', sessionId, message }));
      }
    }
    if (!data || typeof data !== 'object' || !('outcome' in data) || (data.outcome !== 'started' && data.outcome !== 'queued')) {
      throw new Error('Missing session message acknowledgement');
    }
    return { sessionId, outcome: data.outcome };
  }

  async ask(root: Root, workspacePath: string, message: string, origin = this.serverId) {
    return this.askFrom(this.sender(root, workspacePath), message, origin);
  }

  async askFrom(sender: SessionMessageDetails, message: string, origin = this.serverId) {
    if (!message.trim()) {
      throw new Error('Manager message cannot be blank.');
    }
    const data = await this.dispatch(origin, { type: 'askManager', sender, message });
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
      const recipients = this.additionalRecipients?.();
      if (recipients?.has(id)) {
        const outcome = await recipients.receiveSessionMessage(id, sender, message, allowed);
        return { success: true, data: { outcome } };
      }
      const call = this.privateRecipients.get(id);
      if (call) {
        const origin = originOf(sender.sessionId);
        const remote = origin && origin !== this.serverId;
        const member = remote ? await call.peers?.request(origin, { type: 'member', sessionId: sender.sessionId }) : undefined;
        if (remote ? !member?.success || member.data !== true : !call.includes(localSessionId(this.serverId, sender.sessionId))) {
          return { success: false, error: 'Session unavailable.' };
        }
        const outcome = await call.recipient.receiveSessionMessage(sender, message, call.signal);
        return { success: true, data: { outcome } };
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

function messageTool(scope: MessageScope) {
  return {
    name: 'pimote_send_message',
    label: 'Send session message',
    exposure: 'direct' as const,
    executionMode: 'sequential' as const,
    promptSnippet: 'Message another root session by its known ID.',
    promptGuidelines: ['Use pimote_send_message to reply to another agent only when a response is useful.'],
    description:
      scope === 'queue'
        ? 'Sends text to another open session in the caller’s work queue, including federated sessions where messaging is allowed. Returns sessionId and outcome (started or queued), not the reply.'
        : 'Sends text with your session name and ID, resuming a closed session unless archived. Returns sessionId and outcome: started a turn or queued for delivery during or after the active run. Does not wait for a reply.',
    parameters: obj({
      sessionId: str({ minLength: 1, description: scope === 'queue' ? 'ID of an open root in the caller’s queue.' : 'ID of another root session, local or federated.' }),
      message: str({ minLength: 1, description: 'Message for the receiving agent.' }),
    }),
  };
}

export const sessionMessageTool = messageTool('server');

export function createSessionMessageExtension(root: Root, workspacePath: string, delivery: SessionDelivery, scope: MessageScope = 'server'): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      ...messageTool(scope),
      outputSchema: obj({ sessionId: str(), outcome: oneOf(['started', 'queued']) }),
      execute: async (_id, params: Static<typeof sessionMessageTool.parameters>, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root) {
          throw new Error('Only root sessions can send messages.');
        }
        const sessionId = params.sessionId.trim();
        return jsonToolResult(await delivery.send(root, workspacePath, sessionId, params.message, scope));
      },
    });
  };
}
