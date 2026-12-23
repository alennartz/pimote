import { contentText } from '@earendil-works/pi-ai';
import { truncateHead, truncateTail } from '@earendil-works/pi-coding-agent';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { QuestionVote, SessionMessageDetails } from '../../shared/dist/index.js';
import { localSessionId, originOf, qualifyId } from './federation/identity.js';
import { RemoteQueue } from './federation/queue.js';
import type { QueueLink } from './federation/queue-link.js';
import { compareRotationRows } from './rotation.js';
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
interface Subscription extends Feed {
  root: Root;
  interpreter?: InterpreterRecipient;
  remote?: RemoteQueue;
}
interface Feed {
  username: string;
  notices: Map<string, AbortController>;
  lastReplies: Map<string, string>;
}

interface PeerFeed extends Feed {
  visible: (workspacePath: string) => boolean;
  publish: (key: string, sender: SessionMessageDetails, phase: string, body: string, signal: AbortSignal) => void;
}

function questions(slot: ManagedSlot, username: string) {
  return [...slot.sessionState.pendingUiResponses].flatMap(([requestId, { event, question }]) => {
    if (!question || event.type !== 'extension_ui_request' || event.method !== 'select' || typeof event.title !== 'string' || !Array.isArray(event.options)) {
      return [];
    }
    const { voteCount, ownVote } = question.snapshot(username);
    return [{ requestId, title: event.title, options: event.options, voteCount, ownVote }];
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
  private readonly peerFeeds = new Set<PeerFeed>();
  private link?: QueueLink;

  connect(link: QueueLink) {
    this.link = link;
  }

  peers(root: Root) {
    const subscription = this.subscriptions.get(root.getSessionId());
    return subscription?.root === root ? subscription.remote?.peers : undefined;
  }

  openPath(username: string, id: string) {
    return this.profiles.get(username).find((row) => row.sessionId === id)?.workspacePath;
  }

  follow(username: string, visible: PeerFeed['visible'], publish: PeerFeed['publish']) {
    const feed: PeerFeed = { username, visible, publish, notices: new Map(), lastReplies: new Map() };
    this.peerFeeds.add(feed);
    this.reconcile(feed, true);
    return {
      snapshot: () => this.reconcile(feed, true),
      read: (id: string, limit: number) => this.readLocal(feed, id, limit),
      answer: (id: string, requestId: string, vote: QuestionVote) => this.answerLocal(feed, id, requestId, vote),
      close: () => {
        this.peerFeeds.delete(feed);
        for (const notice of feed.notices.values()) {
          notice.abort();
        }
      },
    };
  }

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
    const subscription: Subscription = { root, username, interpreter: recipient, notices: new Map(), lastReplies: new Map() };
    const local = this.start(subscription);
    if (this.link) {
      subscription.remote = new RemoteQueue(this.link, username, root.getSessionId(), (sender, phase, body, signal) => this.deliver(subscription, sender, phase, body, signal));
    }
    return this.aggregate(subscription, local);
  }

  refreshInterpreter(root: Root, username: string) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (!subscription?.interpreter || subscription.root !== root || subscription.username !== username) {
      throw new Error('This call is no longer subscribed.');
    }
    return this.aggregate(subscription, this.reconcile(subscription, true));
  }

  private async aggregate(subscription: Subscription, local: ReturnType<RotationSubscriptions['reconcile']>) {
    if (!subscription.remote) {
      return local;
    }
    const remote = await subscription.remote.snapshot();
    return [...local, ...remote].sort(compareRotationRows);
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
    subscription.remote?.close();
    for (const notice of subscription.notices.values()) {
      notice.abort();
    }
    return true;
  }

  refresh(username?: string) {
    for (const subscription of [...this.subscriptions.values(), ...this.peerFeeds]) {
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

  private reconcile(subscription: Subscription | PeerFeed, initial: boolean) {
    const { username, notices, lastReplies } = subscription;
    if ('root' in subscription && !this.recipient(subscription)) {
      this.unsubscribe(subscription.root);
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
    const rows = work.flatMap(({ sessionId: id, workspacePath, phase, since, parked }) => {
      if (this.subscriptions.has(id) || ('visible' in subscription && !subscription.visible(workspacePath))) {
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
          if ('publish' in subscription) {
            subscription.publish(key, sender, phase, body, cancellation.signal);
          } else {
            void this.deliver(subscription, sender, phase, body, cancellation.signal);
          }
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
      return [{ sessionId: sender.sessionId, name: sender.sessionName, workspacePath, phase, since, parked, message: reply?.message, questions: pending }];
    });
    for (const [key, notice] of notices) {
      if (!current.has(key)) {
        notice.abort();
        notices.delete(key);
      }
    }
    return rows;
  }

  private current(root: Root, username: string) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (!subscription || subscription.root !== root || subscription.username !== username || !this.recipient(subscription)) {
      throw new Error('Subscribe to this user’s work queue first.');
    }
    return subscription;
  }

  private target(subscription: Subscription | PeerFeed, target: string) {
    if ('root' in subscription) {
      if (this.current(subscription.root, subscription.username) !== subscription) {
        throw new Error('The queue subscription changed.');
      }
    } else if (!this.peerFeeds.has(subscription)) {
      throw new Error('The call has ended.');
    }
    const id = localSessionId(this.serverId, target);
    const workspacePath = this.openPath(subscription.username, id);
    if (!workspacePath || this.subscriptions.has(id) || ('visible' in subscription && !subscription.visible(workspacePath))) {
      throw new Error('Expected another open root in this user’s work queue.');
    }
    return { id, workspacePath };
  }

  async readSession(root: Root, username: string, target: string, limit: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const subscription = this.current(root, username);
    const origin = originOf(target);
    if (origin && origin !== this.serverId && subscription.remote) {
      return subscription.remote.read(origin, target, limit);
    }
    return this.readLocal(subscription, target, limit, signal);
  }

  private async readLocal(subscription: Subscription | PeerFeed, target: string, limit: number, signal?: AbortSignal) {
    const { id, workspacePath } = this.target(subscription, target);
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
    if (this.target(subscription, target).workspacePath !== workspacePath) {
      throw new Error('The queue changed while reading this session.');
    }
    return { sessionId, ...recentMessages(rows.reverse(), limit) };
  }

  async answer(root: Root, username: string, target: string, requestId: string, vote: QuestionVote) {
    const subscription = this.current(root, username);
    const origin = originOf(target);
    if (origin && origin !== this.serverId && subscription.remote) {
      return subscription.remote.answer(origin, target, requestId, vote);
    }
    return this.answerLocal(subscription, target, requestId, vote);
  }

  private async answerLocal(subscription: Subscription | PeerFeed, target: string, requestId: string, vote: QuestionVote) {
    const { username } = subscription;
    const { id } = this.target(subscription, target);
    const slot = this.sessions.getSession(id);
    const pending = slot?.sessionState.pendingUiResponses.get(requestId);
    if (!slot || !this.sessions.messageRecipient(id) || !pending?.question || pending.event.type !== 'extension_ui_request' || pending.event.method !== 'select') {
      throw new Error('This question is no longer pending.');
    }
    const anchor = slot.session.sessionManager.getLeafId();
    const accepted = pending.question.respond({ type: 'extension_ui_response', sessionId: id, requestId, vote }, username);
    const voting = slot.sessionState.pendingUiResponses.has(requestId);
    if (!accepted && !voting) {
      throw new Error('This question is no longer pending.');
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
