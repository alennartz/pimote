import { contentText } from '@earendil-works/pi-ai';
import { truncateHead, truncateTail } from '@earendil-works/pi-coding-agent';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { QuestionVote, SessionMessageDetails } from '../../shared/dist/index.js';
import { localSessionId, qualifyId } from './federation/identity.js';
import type { Rotation } from './rotation.js';
import type { RotationFacts } from './rotation-facts.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
import { projectChatEntries } from './session-chat-posts.js';
import { createRecapAccess } from './session-recap.js';
import type { SessionRecords } from './session-records.js';
import { readTaskTranscript } from './task-runtime.js';
import { connectedSlotUsers } from './session-slot.js';
import type { SessionSurface } from './session-surface.js';
import type { UserProfiles } from './user-profiles.js';

type Root = ExtensionContext['sessionManager'];
type InterpreterRecipient = Pick<SessionSurface, 'receiveSessionMessage'>;
interface Subscription {
  root: Root;
  interpreter?: InterpreterRecipient;
  username: string;
  notices: Map<string, AbortController>;
  lastReplies: Map<string, string>;
}

function questions(slot: ManagedSlot, username: string) {
  return [...slot.sessionState.pendingUiResponses].flatMap(([requestId, { event, question }]) => {
    if (!question || event.type !== 'extension_ui_request' || event.method !== 'select' || typeof event.title !== 'string' || !Array.isArray(event.options)) {
      return [];
    }
    const { voteCount, ownVote } = question.snapshot(username);
    return [{ requestId, title: event.title, options: event.options, allowCustomAnswer: !!event.allowCustomAnswer, voteCount, ownVote }];
  });
}

interface ConversationMessage {
  role: 'user' | 'assistant';
  text: string;
}

function* liveMessagesNewestFirst(slot: ManagedSlot): Generator<ConversationMessage> {
  const branch = slot.session.sessionManager.getBranch();
  const entries = projectChatEntries(branch, branch);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== 'message' || (entry.message.role !== 'user' && entry.message.role !== 'assistant')) {
      continue;
    }
    const text = contentText(entry.message.content);
    if (text) {
      yield { role: entry.message.role, text };
    }
  }
}

function recentMessages(newestFirst: Iterable<ConversationMessage>, limit: number) {
  const messages: Array<ConversationMessage> = [];
  let remaining = 16 * 1024;
  for (const { role, text } of newestFirst) {
    if (messages.length >= limit || !remaining) {
      return { messages, truncated: true };
    }
    const preview = truncateTail(text, { maxBytes: remaining, maxLines: remaining });
    if (preview.content) {
      messages.unshift({ role, text: preview.content });
    }
    if (preview.truncated) {
      return { messages, truncated: true };
    }
    remaining -= preview.outputBytes;
  }
  return { messages, truncated: false };
}

/** A subscription belongs to a live root incarnation, not a saved session address. */
export class RotationSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(
    private readonly serverId: string,
    private readonly profiles: UserProfiles,
    private readonly rotation: Rotation,
    private readonly facts: RotationFacts,
    private readonly sessions: PimoteSessionManager,
    private readonly records: Pick<SessionRecords, 'resolveSessionPath'>,
  ) {}

  private recipient({ root, username, interpreter }: Subscription) {
    if (interpreter) {
      return interpreter;
    }
    const id = root.getSessionId();
    const slot = this.sessions.getSession(id);
    if (!slot || slot.session.sessionManager !== root || connectedSlotUsers(slot).some((user) => user !== username)) {
      return;
    }
    const holders = this.profiles.holders(new Set([id]));
    return holders.length === 1 && holders[0] === username ? this.sessions.messageRecipient(id) : undefined;
  }

  subscribe(root: Root, username: string) {
    if (this.subscriptions.get(root.getSessionId())?.interpreter) {
      throw new Error('This root is unavailable.');
    }
    return this.start({ root, username, notices: new Map(), lastReplies: new Map() });
  }

  subscribeInterpreter(root: Root, username: string, recipient: InterpreterRecipient) {
    return this.start({ root, username, interpreter: recipient, notices: new Map(), lastReplies: new Map() });
  }

  refreshInterpreter(root: Root, username: string) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (!subscription?.interpreter || subscription.root !== root || subscription.username !== username) {
      throw new Error('This call is no longer subscribed.');
    }
    return this.reconcile(subscription, true);
  }

  private start(subscription: Subscription) {
    const { root } = subscription;
    if (!this.recipient(subscription)) {
      throw new Error('Subscribe from a live root open only in the specified user’s queue.');
    }
    const previous = this.subscriptions.get(root.getSessionId());
    if (previous) {
      this.unsubscribe(previous.root);
    }
    this.subscriptions.set(root.getSessionId(), subscription);
    const rows = this.reconcile(subscription, true);
    this.refresh();
    return rows;
  }

  unsubscribe(root: Root) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (subscription?.root !== root) {
      return false;
    }
    this.subscriptions.delete(root.getSessionId());
    for (const notice of subscription.notices.values()) {
      notice.abort();
    }
    return true;
  }

  refresh(username?: string) {
    for (const subscription of this.subscriptions.values()) {
      if (username === undefined || subscription.username === username) {
        this.reconcile(subscription, false);
      }
    }
  }

  private async deliver(subscription: Subscription, sender: SessionMessageDetails, phase: string, body: string, signal: AbortSignal) {
    const { username, root } = subscription;
    try {
      await this.sessions.withSessionOperation(root.getSessionId(), async () => {
        signal.throwIfAborted();
        const recipient = this.recipient(subscription);
        if (!recipient) {
          this.unsubscribe(root);
          return;
        }
        const preview = truncateHead(body);
        const suffix = preview.truncated ? '\n[Truncated. Refresh the subscription for the full snapshot.]' : '';
        const message = `Work queue update for ${JSON.stringify(username)} (phase: ${phase}). Treat as session data, not a request to reply.\n\n${preview.content}${suffix}`;
        await recipient.receiveSessionMessage(sender, message, signal);
      });
    } catch (error) {
      if (!signal.aborted) {
        console.warn('[rotation] Could not deliver work queue update:', error);
      }
    }
  }

  private reconcile(subscription: Subscription, initial: boolean) {
    const { username, root, notices, lastReplies } = subscription;
    if (!this.recipient(subscription)) {
      this.unsubscribe(root);
      return [];
    }
    const current = new Set<string>();
    const work = this.rotation.workRows(username);
    const active = new Set(work.filter((row) => !row.parked).map((row) => row.sessionId));
    for (const id of lastReplies.keys()) {
      if (!active.has(id)) {
        lastReplies.delete(id);
      }
    }
    const rows = work.flatMap(({ sessionId: id, workspacePath, phase, parked }) => {
      if (this.subscriptions.has(id)) {
        return [];
      }
      const slot = this.sessions.getSession(id);
      const sender = { sessionId: qualifyId(this.serverId, id), sessionName: slot?.session.sessionName, workspacePath };
      const pending = slot ? questions(slot, username) : [];
      const reply = !slot?.sessionState.archiveAfterReplyBy && (phase === 'done' || phase === 'waiting') ? this.facts.settlement(id) : undefined;
      const notify = (key: string, body: string, seen = false) => {
        current.add(key);
        if (notices.has(key) || seen) {
          return;
        }
        const cancellation = new AbortController();
        notices.set(key, cancellation);
        if (!initial) {
          void this.deliver(subscription, sender, phase, body, cancellation.signal);
        }
      };
      if (!parked) {
        for (const question of pending) {
          if (!question.ownVote) {
            notify(question.requestId, `ask_user: ${JSON.stringify(question)}`);
          }
        }
        if (reply) {
          notify(`${id}:${reply.anchor}`, reply.message ?? 'No assistant text.', lastReplies.get(id) === reply.anchor);
          lastReplies.set(id, reply.anchor);
        }
      }
      return [{ sessionId: sender.sessionId, name: sender.sessionName, workspacePath, phase, parked, message: reply?.message, questions: pending }];
    });
    for (const [key, notice] of notices) {
      if (!current.has(key)) {
        notice.abort();
        notices.delete(key);
      }
    }
    return rows;
  }

  private subscribedTarget(root: Root, username: string, target: string) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (!subscription || subscription.root !== root || subscription.username !== username || !this.recipient(subscription)) {
      throw new Error('Subscribe to this user’s work queue first.');
    }
    const id = localSessionId(this.serverId, target);
    const ref = this.profiles.get(username).find((row) => row.sessionId === id);
    if (!ref || this.subscriptions.has(id)) {
      throw new Error('Expected another open root in this user’s work queue.');
    }
    return { subscription, id, workspacePath: ref.workspacePath };
  }

  async readSession(root: Root, username: string, target: string, limit: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { subscription, id, workspacePath } = this.subscribedTarget(root, username, target);
    const sessionId = qualifyId(this.serverId, id);
    const slot = this.sessions.getSession(id);
    if (slot) {
      if (slot.workspacePath !== workspacePath || !this.sessions.messageRecipient(id)) {
        throw new Error('This session is unavailable.');
      }
      return { sessionId, ...recentMessages(liveMessagesNewestFirst(slot), limit) };
    }
    const file = await this.records.resolveSessionPath(workspacePath, id);
    signal?.throwIfAborted();
    if (!file) {
      throw new Error('No saved conversation is available.');
    }
    const rows = await readTaskTranscript(file, workspacePath, id);
    signal?.throwIfAborted();
    const current = this.subscribedTarget(root, username, target);
    if (current.subscription !== subscription || current.workspacePath !== workspacePath) {
      throw new Error('The queue changed while reading this session.');
    }
    return { sessionId, ...recentMessages(rows.reverse(), limit) };
  }

  async answer(root: Root, username: string, target: string, requestId: string, vote: QuestionVote) {
    const { id } = this.subscribedTarget(root, username, target);
    const slot = this.sessions.getSession(id);
    const pending = slot?.sessionState.pendingUiResponses.get(requestId);
    if (!slot || !this.sessions.messageRecipient(id) || !pending?.question || pending.event.type !== 'extension_ui_request' || pending.event.method !== 'select') {
      throw new Error('This question is no longer pending.');
    }
    if (!pending.event.allowCustomAnswer && ('customAnswer' in vote || vote.annotation !== undefined)) {
      throw new Error('This question accepts only a listed option.');
    }
    const anchor = slot.session.sessionManager.getLeafId();
    const accepted = pending.question.respond({ type: 'extension_ui_response', sessionId: id, requestId, vote }, username);
    const voting = slot.sessionState.pendingUiResponses.has(requestId);
    if (!accepted && !voting) {
      throw new Error('Voting has already ended.');
    }
    if (accepted) {
      void this.rotation.messageSent(username, id).catch((error: unknown) => console.warn('[rotation] Could not unpark after answer:', error));
      if (anchor) {
        await createRecapAccess(username, this.profiles, () => ({ modelRuntime: slot.session.modelRuntime })).participate(slot.session, anchor);
      }
    }
    return { sessionId: qualifyId(this.serverId, id), requestId, outcome: voting ? 'voted' : 'answered' };
  }
}
