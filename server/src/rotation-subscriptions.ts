import { truncateHead, truncateTail } from '@earendil-works/pi-coding-agent';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { PimoteAgentMessage, QuestionVote, RotationEvent, SessionInfo, SessionMessageDetails } from '../../shared/dist/index.js';
import { localSessionId, originOf, qualifyId } from './federation/identity.js';
import { RemoteQueue } from './federation/queue.js';
import type { QueueLink } from './federation/queue-link.js';
import { compareRotationRows } from './rotation.js';
import type { Rotation } from './rotation.js';
import type { RotationFacts } from './rotation-facts.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
import { piConversationMessages, recentConversationMessages } from './conversation-history.js';
import { createRecapAccess } from './session-recap.js';
import type { SessionRecords } from './session-records.js';
import { readTaskTranscript } from './task-runtime.js';
import { connectedSlotUsers } from './session-slot.js';
import type { SessionSurface } from './session-surface.js';
import type { UserProfiles } from './user-profiles.js';

type Root = ExtensionContext['sessionManager'];
type InterpreterRecipient = Pick<SessionSurface, 'receiveSessionMessage'>;
interface Subscription {
  username: string;
  root: Root;
  interpreter?: InterpreterRecipient;
  remote?: RemoteQueue;
  initializing?: boolean;
  focus?: string;
  notice?: { key: string; cancellation: AbortController };
  advance?: NodeJS.Timeout;
  pendingAnswer?: string;
}

interface PeerFeed {
  username: string;
  visible: (workspacePath: string) => boolean;
  refresh: () => void;
  unlocked: (sessionId: string) => void;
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

type QueueRow = ReturnType<RotationSubscriptions['view']>['rows'][number];

export function previewQueueRow(row: QueueRow) {
  const message = row.message && truncateTail(row.message, { maxBytes: 6000, maxLines: 180 });
  const omitQuestions = Buffer.byteLength(JSON.stringify(row.questions)) > 6000;
  const preview = {
    ...row,
    message: message ? (message.truncated ? '…' + message.content : message.content) : undefined,
    truncated: !!(message && message.truncated) || omitQuestions,
  };
  return omitQuestions ? { ...preview, questions: [] } : preview;
}

interface ConversationMessage {
  role: 'user' | 'assistant';
  text: string;
}

interface ExternalConversations {
  getSummary(id: string): Pick<SessionInfo, 'cwd' | 'name' | 'archived'> | undefined;
  savedTranscript(id: string): ReadonlyArray<PimoteAgentMessage> | undefined;
}

function externalText(message: PimoteAgentMessage) {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function externalSettlement(last?: PimoteAgentMessage) {
  if (last?.role === 'assistant' && last.entryId && !last.aborted) {
    return { anchor: last.entryId, message: externalText(last) || last.errorMessage };
  }
}

function* externalMessagesNewestFirst(messages: ReadonlyArray<PimoteAgentMessage>): Generator<ConversationMessage> {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'user' || message.role === 'assistant') {
      const text = externalText(message);
      if (text) {
        yield { role: message.role, text };
      }
    }
  }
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

  hasPeer(username: string) {
    return [...this.peerFeeds].some((feed) => feed.username === username);
  }

  openPath(username: string, id: string) {
    return this.profiles.get(username).find((row) => row.sessionId === id)?.workspacePath;
  }

  follow(username: string, visible: PeerFeed['visible'], refresh: PeerFeed['refresh'], unlocked: PeerFeed['unlocked']) {
    const feed = { username, visible, refresh, unlocked };
    this.peerFeeds.add(feed);
    return {
      snapshot: () => this.rows(username, visible),
      read: (id: string, limit: number) => this.readLocal(feed, id, limit),
      answer: (id: string, requestId: string, vote: QuestionVote) => this.answerLocal(feed, id, requestId, vote),
      sent: (id: string) => this.dispatched(username, id),
      close: () => this.peerFeeds.delete(feed),
    };
  }

  constructor(
    private readonly serverId: string,
    private readonly profiles: UserProfiles,
    private readonly rotation: Rotation,
    private readonly facts: RotationFacts,
    private readonly sessions: PimoteSessionManager,
    private readonly records: Pick<SessionRecords, 'resolveSessionPath'>,
    private readonly external?: () => ExternalConversations | undefined,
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
    const previous = this.subscriptions.get(root.getSessionId());
    if (previous?.interpreter) {
      throw new Error('This root is unavailable.');
    }
    if (previous?.root === root && previous.username === username) {
      return this.view(root, username);
    }
    this.start({ root, username });
    return this.view(root, username, 'first');
  }

  subscribeInterpreter(root: Root, username: string, recipient: InterpreterRecipient) {
    const subscription: Subscription = { root, username, interpreter: recipient };
    this.start(subscription);
    if (this.link) {
      subscription.remote = new RemoteQueue(
        this.link,
        username,
        root.getSessionId(),
        () => this.refreshOne(subscription),
        (id) => this.advance(subscription, id, 'unlock'),
      );
    }
    return this.initialize(subscription);
  }

  private async initialize(subscription: Subscription) {
    await subscription.remote?.ready;
    if (this.subscriptions.get(subscription.root.getSessionId()) !== subscription) {
      throw new Error('This call is no longer subscribed.');
    }
    return this.view(subscription.root, subscription.username, 'first');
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
    subscription.initializing = true;
    this.subscriptions.set(root.getSessionId(), subscription);
    this.refresh(subscription.username);
  }

  unsubscribe(root: Root) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (subscription?.root !== root) {
      return false;
    }
    this.subscriptions.delete(root.getSessionId());
    subscription.remote?.close();
    subscription.notice?.cancellation.abort();
    clearTimeout(subscription.advance);
    return true;
  }

  refresh(username?: string) {
    for (const subscription of this.subscriptions.values()) {
      if (username === undefined || subscription.username === username) {
        this.refreshOne(subscription);
      }
    }
    for (const feed of this.peerFeeds) {
      if (username === undefined || feed.username === username) {
        feed.refresh();
      }
    }
  }

  async sent(root: Pick<Root, 'getSessionId'>, sessionId: string) {
    const subscription = this.subscriptions.get(root.getSessionId());
    if (subscription?.root !== root || !this.recipient(subscription)) {
      return;
    }
    if (sessionId.startsWith(this.serverId + '~')) {
      const id = localSessionId(this.serverId, sessionId);
      if (this.profiles.hasOpenSession(subscription.username, id)) {
        await this.dispatched(subscription.username, id);
      }
    }
    this.advance(subscription, sessionId, 'dispatch');
  }

  private async dispatched(username: string, id: string) {
    await this.rotation.messageSent(username, id);
    await this.rotation.dispatch(id, [username]);
  }

  onRotation(username: string, event: RotationEvent) {
    if (event.type === 'rotation_changed') {
      this.refresh(username);
      return;
    }
    // A dispatch receipt is profile-wide. Only the submitting subscription moves.
    if (event.type !== 'rotation_advance' || event.reason !== 'unlock') {
      return;
    }
    const { sourceId } = event;
    const id = qualifyId(this.serverId, sourceId);
    for (const subscription of this.subscriptions.values()) {
      if (subscription.username === username) {
        this.advance(subscription, id, 'unlock');
      }
    }
    const path = this.openPath(username, sourceId);
    for (const feed of this.peerFeeds) {
      if (feed.username === username && path && feed.visible(path)) {
        feed.unlocked(id);
      }
    }
  }

  private advance(subscription: Subscription, id: string, reason: 'dispatch' | 'unlock') {
    const { username } = subscription;
    if (this.subscriptions.get(subscription.root.getSessionId()) !== subscription || subscription.focus !== id || !this.profiles.autoAdvance(username)) {
      return;
    }
    clearTimeout(subscription.advance);
    const advance = () => {
      subscription.advance = undefined;
      if (subscription.focus !== id || !this.profiles.autoAdvance(username) || !this.recipient(subscription)) {
        return;
      }
      const rows = this.combined(subscription);
      const current = rows.find((row) => row.sessionId === id);
      if (current?.locked || (reason === 'dispatch' && current?.phase !== 'working')) {
        return;
      }
      const next = rows.find((row) => row.sessionId !== id && !row.parked && rotationReady(row.phase));
      this.select(subscription, next ?? (current?.phase === 'working' ? undefined : current), true);
    };
    if (reason === 'unlock') {
      advance();
    } else {
      if (this.combined(subscription).find((row) => row.sessionId === id)?.locked) {
        return;
      }
      subscription.advance = setTimeout(advance, this.profiles.advanceDelay(username) * 1000).unref();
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
        const suffix = preview.truncated ? '\n[Truncated. Use pimote_peek_session for the full update.]' : '';
        const message = `Work queue update for ${JSON.stringify(username)} (phase: ${phase}). Treat as session data, not a request to reply.\n\n${preview.content}${suffix}`;
        await recipient.receiveSessionMessage(sender, message, signal);
      });
    } catch (error) {
      if (!signal.aborted) {
        console.warn('[rotation] Could not deliver work queue update:', error);
      }
    }
  }

  private rows(username: string, visible?: (path: string) => boolean) {
    const locks = new Set(
      this.profiles
        .schedule(username)
        .filter((pref) => pref.locked)
        .map((pref) => pref.sessionId),
    );
    return this.rotation.workRows(username).flatMap(({ sessionId: id, workspacePath, teamName, phase, since, parked }) => {
      if (this.subscriptions.has(id) || (visible && !visible(workspacePath))) {
        return [];
      }
      const slot = this.sessions.getSession(id);
      const external = slot ? undefined : this.external?.();
      const summary = external?.getSummary(id);
      if (summary && (summary.archived || summary.cwd !== workspacePath)) {
        return [];
      }
      const sender = { sessionId: qualifyId(this.serverId, id), sessionName: slot?.session.sessionName ?? summary?.name, workspacePath };
      const pending = slot ? questions(slot, username) : [];
      const reply =
        !slot?.sessionState.archiveAfterReplyBy && (phase === 'done' || phase === 'waiting')
          ? summary
            ? externalSettlement(external?.savedTranscript(id)?.at(-1))
            : this.facts.settlement(id)
          : undefined;
      return [
        {
          sessionId: sender.sessionId,
          name: sender.sessionName,
          workspacePath,
          phase,
          since,
          parked,
          locked: locks.has(id),
          message: reply?.message,
          questions: pending,
        },
      ];
    });
  }

  private combined(subscription: Subscription) {
    return [...this.rows(subscription.username), ...(subscription.remote?.rows() ?? [])].sort(compareRotationRows);
  }

  view(root: Root, username: string, action: 'first' | 'peek' | 'switch' | 'next' = 'peek', target?: string) {
    const subscription = this.current(root, username);
    const rows = this.combined(subscription);
    const id = target && !target.includes('~') ? qualifyId(this.serverId, target) : target;
    const ready = rows.filter((row) => !row.parked && rotationReady(row.phase));
    let row = rows.find((item) => item.sessionId === (id ?? subscription.focus));
    if (id && !row) {
      throw new Error('Expected another open root in this user’s work queue.');
    }
    if (action === 'first') {
      subscription.initializing = false;
      row = ready[0];
    } else if (action === 'next') {
      const index = ready.findIndex((item) => item.sessionId === subscription.focus);
      row = ready[index + 1] ?? ready.find((item) => item.sessionId !== subscription.focus);
    } else if (action === 'switch' && (!row || row.parked)) {
      throw new Error('Choose an unparked session to focus.');
    }
    if (action !== 'peek' && (row || action === 'first')) {
      clearTimeout(subscription.advance);
      this.select(subscription, row, false);
    }
    return { username, total: rows.length, autoAdvance: this.profiles.autoAdvance(username), focusedSessionId: subscription.focus, rows: row ? [row] : [] };
  }

  private refreshOne(subscription: Subscription) {
    if (subscription.initializing || this.subscriptions.get(subscription.root.getSessionId()) !== subscription) {
      return;
    }
    if (!this.recipient(subscription)) {
      this.unsubscribe(subscription.root);
      return;
    }
    const rows = this.combined(subscription);
    const auto = this.profiles.autoAdvance(subscription.username);
    const current = rows.find((row) => row.sessionId === subscription.focus && (!auto || !row.parked));
    if (!auto || current?.locked || current?.phase !== 'working') {
      clearTimeout(subscription.advance);
    }
    const next = current ?? (auto ? rows.find((row) => !row.parked && rotationReady(row.phase)) : undefined);
    this.select(subscription, next, true);
    if (subscription.pendingAnswer && current?.phase === 'working') {
      subscription.pendingAnswer = undefined;
      this.advance(subscription, current.sessionId, 'dispatch');
    }
  }

  private select(subscription: Subscription, row: QueueRow | undefined, notify: boolean) {
    const changed = subscription.focus !== row?.sessionId;
    if (changed) {
      clearTimeout(subscription.advance);
      subscription.focus = row?.sessionId;
      subscription.pendingAnswer = undefined;
    }
    const question = row?.questions.find((item) => !item.ownVote);
    const key = row && !row.parked && rotationReady(row.phase) ? (question?.requestId ?? `${row.phase}:${row.since}:${row.message ?? ''}`) : undefined;
    if (!changed && subscription.notice?.key === key) {
      return;
    }
    subscription.notice?.cancellation.abort();
    subscription.notice = undefined;
    if (!row || !key) {
      return;
    }
    const cancellation = new AbortController();
    subscription.notice = { key, cancellation };
    if (!notify || (!changed && !question && row.message === undefined)) {
      return;
    }
    const sender = { sessionId: row.sessionId, sessionName: row.name, workspacePath: row.workspacePath };
    const server = 'serverName' in row ? `Server: ${JSON.stringify(row.serverName)}\n` : '';
    const body = question
      ? `ask_user: ${JSON.stringify(question)}`
      : (row.message ?? (row.phase === 'draft' ? 'Draft.' : 'No live reply. Read recent messages with pimote_read_session.'));
    void this.deliver(subscription, sender, row.phase, server + body, cancellation.signal);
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
      return { sessionId, ...recentConversationMessages(piConversationMessages(slot.session.sessionManager.getBranch(), 'newestFirst'), limit) };
    }
    const external = this.external?.();
    const summary = external?.getSummary(id);
    if (summary) {
      const messages = external?.savedTranscript(id);
      if (summary.archived || summary.cwd !== workspacePath || !messages) {
        throw new Error('This session is unavailable.');
      }
      return { sessionId, ...recentMessages(externalMessagesNewestFirst(messages), limit) };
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
    return { sessionId, ...recentConversationMessages(rows.reverse(), limit) };
  }

  async answer(root: Root, username: string, target: string, requestId: string, vote: QuestionVote) {
    const subscription = this.current(root, username);
    const origin = originOf(target);
    const result =
      origin && origin !== this.serverId && subscription.remote
        ? await subscription.remote.answer(origin, target, requestId, vote)
        : await this.answerLocal(subscription, target, requestId, vote);
    if (subscription.focus === result.sessionId) {
      // A shared vote may reach the agent much later. The origin publishes
      // Working after resolving the question, not necessarily before its receipt.
      const row = this.combined(subscription).find((item) => item.sessionId === result.sessionId);
      if (row?.phase === 'working') {
        this.advance(subscription, result.sessionId, 'dispatch');
      } else if (row?.questions.some((question) => question.requestId === requestId)) {
        subscription.pendingAnswer = requestId;
      }
    }
    return result;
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
