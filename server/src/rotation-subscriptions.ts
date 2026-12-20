import { truncateHead } from '@earendil-works/pi-coding-agent';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { QuestionVote, SessionMessageDetails } from '../../shared/dist/index.js';
import { localSessionId, qualifyId } from './federation/identity.js';
import type { Rotation } from './rotation.js';
import type { RotationFacts } from './rotation-facts.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
import { createRecapAccess } from './session-recap.js';
import { connectedSlotUsers } from './session-slot.js';
import type { UserProfiles } from './user-profiles.js';

type Root = ExtensionContext['sessionManager'];
interface Subscription {
  root: Root;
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

/** A subscription belongs to a live root incarnation, not a saved session address. */
export class RotationSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(
    private readonly serverId: string,
    private readonly profiles: UserProfiles,
    private readonly rotation: Rotation,
    private readonly facts: RotationFacts,
    private readonly sessions: PimoteSessionManager,
  ) {}

  private recipient({ root, username }: Subscription) {
    const id = root.getSessionId();
    const slot = this.sessions.getSession(id);
    if (!slot || slot.session.sessionManager !== root || connectedSlotUsers(slot).some((user) => user !== username)) {
      return;
    }
    const holders = this.profiles.holders(new Set([id]));
    return holders.length === 1 && holders[0] === username ? this.sessions.messageRecipient(id) : undefined;
  }

  subscribe(root: Root, username: string) {
    const subscription: Subscription = { root, username, notices: new Map(), lastReplies: new Map() };
    if (!this.recipient(subscription)) {
      throw new Error('Subscribe from a live root open only in the specified user’s queue.');
    }
    this.unsubscribe(root);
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

  async answer(root: Root, username: string, target: string, requestId: string, vote: QuestionVote) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (!subscription || subscription.root !== root || subscription.username !== username || !this.recipient(subscription)) {
      throw new Error('Subscribe to this user’s work queue first.');
    }
    const id = localSessionId(this.serverId, target);
    if (!this.profiles.hasOpenSession(username, id) || this.subscriptions.has(id)) {
      throw new Error('Expected another open root in this user’s work queue.');
    }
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
