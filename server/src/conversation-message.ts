import { obj, oneOf, str } from '@earendil-works/pi-schema';
import { localConversationId, originOf, qualifyId } from './federation/identity.js';
import type { QueuePeers } from './federation/queue-link.js';
import type { Dispatch, Reply } from './federation/wire.js';
import { isTeamConversationId } from '../../shared/dist/index.js';
import type { Conversations } from './conversations/router.js';
import type { ConversationMessageDetails } from '../../shared/dist/index.js';
import { matchesSessionFile } from './session-file.js';
import { isAgentConversationId } from './agents/id.js';
import type { SessionIdentity, ToolRegistry } from './manager/registry.js';
import type { PimoteConversationManager } from './conversation-manager.js';
import type { ConversationSurface } from './conversation-surface.js';
import type { ConversationRecordLocation } from './conversation-records.js';
import { toolObject } from './tool-parameters.js';
import { jsonToolResult } from './tool-result.js';

export function conversationMessageHeader(conversationId: string, name?: string): string {
  return `Message from agent conversation${name ? ` ${JSON.stringify(name)}` : ''} (conversationId: ${conversationId}).
Your normal responses are visible to the user, not the sending agent. To reply to the sending agent, you must use pimote_send_message with the conversation ID above.

`;
}

interface ConversationRecipients {
  has(id: string): boolean;
  receiveConversationMessage(id: string, sender: ConversationMessageDetails, message: string, allowed?: () => boolean): Promise<'started' | 'queued'>;
}

type MessageScope = 'server' | 'queue';

export function piConversationSender(root: SessionIdentity, workspacePath: string): ConversationMessageDetails {
  return { conversationId: root.getSessionId(), conversationName: root.getSessionName(), workspacePath };
}

interface SavedRecipients {
  find(id: string): Promise<ConversationRecordLocation | undefined>;
  isArchived(path: string): boolean;
  prepareWorkspace?(path: string): Promise<void>;
}
type Remote = (origin: string, request: Dispatch) => Promise<Reply>;

export class ConversationDelivery {
  private remote?: Remote;
  conversations?: Conversations;
  private readonly privateRecipients = new Map<
    string,
    {
      recipient: Pick<ConversationSurface, 'receiveConversationMessage'>;
      includes: (id: string) => boolean;
      peers?: QueuePeers;
      signal: AbortSignal;
    }
  >();

  constructor(
    private readonly serverId: string,
    private readonly manager: () => PimoteConversationManager,
    private readonly records?: SavedRecipients,
    private readonly startManager?: (message: string) => Promise<string>,
    private readonly onSent?: (root: SessionIdentity, conversationId: string) => Promise<void>,
    private readonly additionalRecipients?: () => ConversationRecipients | undefined,
  ) {}

  connect(remote: Remote) {
    this.remote = remote;
  }

  /** Private calls can exchange messages with the caller's open roots without becoming public slots. */
  connectPrivateRoot(id: string, recipient: Pick<ConversationSurface, 'receiveConversationMessage'>, includes: (id: string) => boolean, peers?: QueuePeers) {
    const controller = new AbortController();
    this.privateRecipients.set(id, { recipient, includes, peers, signal: controller.signal });
    return () => {
      controller.abort();
      this.privateRecipients.delete(id);
    };
  }

  private sender({ conversationId, conversationName, workspacePath }: ConversationMessageDetails): ConversationMessageDetails {
    const id = localConversationId(this.serverId, conversationId);
    return { conversationId: qualifyId(this.serverId, id), conversationName, workspacePath };
  }

  async send(root: SessionIdentity, workspacePath: string, recipient: string, message: string, scope: MessageScope = 'server') {
    const result = await this.sendFrom(piConversationSender(root, workspacePath), recipient, message, scope);
    await this.onSent?.(root, result.conversationId).catch((error: unknown) => console.warn('[rotation] Could not advance after delivery:', error));
    return result;
  }

  async sendFrom(local: ConversationMessageDetails, recipient: string, message: string, scope: MessageScope = 'server') {
    const sender = this.sender(local);
    const target = recipient.trim();
    if (!message.trim() || !target) {
      throw new Error('Conversation ID and message cannot be blank.');
    }
    const origin = originOf(target) || this.serverId;
    const conversationId = qualifyId(origin, localConversationId(origin, target));
    if (conversationId === sender.conversationId) {
      throw new Error('Cannot send a message to your own conversation.');
    }
    const request = { type: 'sendMessage' as const, conversationId, sender, message };
    let data: unknown;
    if (scope === 'server' && origin === this.serverId && isTeamConversationId(conversationId)) {
      if (!this.conversations) {
        throw new Error('Team unavailable');
      }
      await this.conversations.postAsAgent(localConversationId(origin, conversationId), localConversationId(this.serverId, sender.conversationId), message);
      return { conversationId, outcome: 'posted' as const };
    }
    if (scope === 'server') {
      data = await this.dispatch(origin, request);
    } else {
      const call = this.privateRecipients.get(localConversationId(this.serverId, sender.conversationId));
      if (!call) {
        throw new Error('No active interpreter call.');
      }
      if (origin === this.serverId) {
        const id = localConversationId(origin, target);
        data = this.unwrap(await this.receive(request, () => !call.signal.aborted && call.includes(id)));
      } else {
        data = this.unwrap(await call.peers?.request(origin, { type: 'message', conversationId, message }));
      }
    }
    if (!data || typeof data !== 'object' || !('outcome' in data) || (data.outcome !== 'started' && data.outcome !== 'queued')) {
      throw new Error('Missing conversation message acknowledgement');
    }
    return { conversationId, outcome: data.outcome };
  }

  async askFrom(local: ConversationMessageDetails, message: string, origin = this.serverId) {
    const request = message.trim();
    if (!request) {
      throw new Error('Manager message cannot be blank.');
    }
    const data = await this.dispatch(origin, { type: 'askManager', sender: this.sender(local), message: request });
    if (!data || typeof data !== 'object' || !('conversationId' in data) || typeof data.conversationId !== 'string' || originOf(data.conversationId) !== origin) {
      throw new Error('Missing Manager conversation acknowledgement');
    }
    return data.conversationId;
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
      const id = await this.startManager(conversationMessageHeader(sender.conversationId, sender.conversationName) + message);
      return { success: true, data: { conversationId: qualifyId(this.serverId, id) } };
    }
    const id = localConversationId(this.serverId, request.conversationId);
    const conversations = this.manager();
    // Keep the archive check, any reopen, and turn admission together with respect to idle reaping and archiving.
    return conversations.withConversationOperation(id, async () => {
      if (allowed && !allowed()) {
        return { success: false, error: 'Conversation unavailable.' };
      }
      const recipients = this.additionalRecipients?.();
      if (recipients?.has(id)) {
        const outcome = await recipients.receiveConversationMessage(id, sender, message, allowed);
        return { success: true, data: { outcome } };
      }
      const call = this.privateRecipients.get(id);
      if (call) {
        const origin = originOf(sender.conversationId);
        const remote = origin && origin !== this.serverId;
        const member = remote ? await call.peers?.request(origin, { type: 'member', conversationId: sender.conversationId }) : undefined;
        if (remote ? !member?.success || member.data !== true : !call.includes(localConversationId(this.serverId, sender.conversationId))) {
          return { success: false, error: 'Conversation unavailable.' };
        }
        const outcome = await call.recipient.receiveConversationMessage(sender, message, call.signal);
        return { success: true, data: { outcome } };
      }
      if (isAgentConversationId(id)) {
        let agent = conversations.getAgent(id);
        if (!agent) {
          const folder = await conversations.resolveAgentFolder(id);
          if (folder && (!allowed || allowed())) {
            agent = await conversations.openAgent(folder);
          }
        }
        if (!agent || agent.id !== id || (allowed && !allowed())) {
          return { success: false, error: `Conversation unavailable: ${request.conversationId}` };
        }
        const { outcome } = await agent.submit(
          conversationMessageHeader(sender.conversationId, sender.conversationName) + message,
          undefined,
          agent.isStreaming ? 'steer' : undefined,
        );
        return { success: true, data: { outcome } };
      }
      const live = conversations.getConversation(id);
      const saved = live ? undefined : await this.records?.find(id);
      const path = live?.session.sessionFile ?? saved?.sessionFilePath;
      if (path && this.records?.isArchived(path)) {
        return { success: false, error: `Conversation is archived: ${request.conversationId}` };
      }
      if (!live) {
        if (!saved || !(await matchesSessionFile(saved.sessionFilePath, id))) {
          return { success: false, error: `Conversation not found: ${request.conversationId}` };
        }
        await this.records?.prepareWorkspace?.(saved.workspacePath);
        if (allowed && !allowed()) {
          return { success: false, error: 'Conversation unavailable.' };
        }
        const opened = await conversations.openConversation(saved.workspacePath, saved.sessionFilePath);
        if (opened !== id) {
          await conversations.closeConversation(opened);
          return { success: false, error: 'Conversation identity changed during reopen' };
        }
      }
      const recipient = conversations.messageRecipient(id);
      if (!recipient || (allowed && !allowed())) {
        return { success: false, error: `Conversation unavailable: ${request.conversationId}` };
      }
      const outcome = await recipient.receiveConversationMessage(sender, message);
      return { success: true, data: { outcome } };
    });
  }
}

function messageTool(scope: MessageScope) {
  return {
    name: 'pimote_send_message',
    label: 'Send Conversation message',
    exposure: 'direct' as const,
    executionMode: 'sequential' as const,
    promptSnippet: 'Message another Conversation by its known ID.',
    promptGuidelines: ['Use pimote_send_message to reply to another agent only when a response is useful.'],
    description:
      scope === 'queue'
        ? 'Sends text to another open Conversation in the caller’s work queue, including federated Conversations where messaging is allowed. Returns conversationId and outcome (started or queued), not the reply.'
        : 'Sends text with your identity to another Conversation, reopening it unless archived, or posts to a local Team you belong to. Returns conversationId and outcome: started, queued or posted; only @mentions wake Team members.',
    parameters: toolObject({
      conversationId: str({
        minLength: 1,
        description: scope === 'queue' ? 'ID of an open Conversation in the caller’s queue.' : 'ID of a local or federated Conversation or a local Team.',
      }),
      message: str({ minLength: 1, description: 'Message for the receiving agent.' }),
    }),
  };
}

export const conversationMessageTool = messageTool('server');

export function createConversationMessageExtension(root: SessionIdentity, workspacePath: string, delivery: ConversationDelivery, scope: MessageScope = 'server') {
  return (pi: ToolRegistry) => {
    pi.registerTool({
      ...messageTool(scope),
      outputSchema: obj({ conversationId: str(), outcome: oneOf(['started', 'queued', 'posted']) }),
      execute: async (_id, params, signal, _onUpdate, ctx) => {
        signal?.throwIfAborted();
        if (ctx.sessionManager !== root) {
          throw new Error('Only root conversations can send messages.');
        }
        return jsonToolResult(await delivery.send(root, workspacePath, params.conversationId, params.message, scope));
      },
    });
  };
}
