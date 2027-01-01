import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AttributedQueuedInputDisposition, NextTurnUserMessage, SessionEntry, UserMessageSubmission } from '@earendil-works/pi-coding-agent';
import type { ChatKickoff, ChatPendingMessage, ConversationMember, PimoteAgentMessage, ConversationChatSnapshot, SubmitChatMessageCommand } from '../../shared/dist/index.js';
import { resolveImageInputs } from './image-registry.js';
import { mapAgentMessage } from './message-mapper.js';
import type { OwnedEntry } from './queue-ownership.js';
import { readChatPost, stagedChatPosts, userMessageForPost } from './conversation-chat-posts.js';
import type { ChatPost } from './conversation-chat-posts.js';
import {
  MAX_CHAT_CONTENT_BYTES,
  MAX_CHAT_PENDING_BYTES,
  MAX_CHAT_QUEUED_POSTS,
  MAX_CHAT_QUEUED_BYTES,
  MAX_CHAT_STAGED_POSTS,
  MAX_CHAT_STAGED_BYTES,
} from './conversation-prompt-admission.js';
import { contributionDeadline, contributionWords } from './shared-countdown.js';

const TYPING_TIMEOUT_MS = 20_000;

interface Kickoff extends ChatKickoff {
  kind: 'solo' | 'shared' | 'restored';
  starter: ChatPost;
  archiveAfterReply?: boolean;
  frozenBatch?: ReadonlyArray<ChatPost>;
}

type Outcome = 'started' | 'queued' | 'handled';
type RunningOutcome = AttributedQueuedInputDisposition;

interface ChatOptions {
  connectedUsers: () => ReadonlyArray<string>;
  hasGuests?: () => boolean;
  busy: () => boolean;
  streaming: () => boolean;
  admit: <T>(action: () => Promise<T>) => Promise<T>;
  readBranch: () => ReadonlyArray<SessionEntry>;
  savePost: (post: ChatPost) => string;
  markHandled: (submissionId: string) => void;
  start: (starter: ChatPost, nextTurnMessages: ReadonlyArray<NextTurnUserMessage>, onStarted: () => void) => Promise<Outcome>;
  nextTurnMessage: (post: ChatPost) => NextTurnUserMessage;
  queue: (post: ChatPost, delivery: ChatPendingMessage['delivery']) => Promise<RunningOutcome>;
  nativeQueueIds: () => ReadonlyArray<string>;
  recall: (submissionId: string) => boolean;
  rotationDispatch?: (users: ReadonlyArray<string>, archiveAfterReply?: boolean) => void;
  doneRevision?: () => string | undefined;
  rotationPending?: (pending: boolean) => void;
  publishChat: (chat: ConversationChatSnapshot) => void;
  publishMessage: (message: PimoteAgentMessage, clientMessageId?: string) => void;
}

interface RunningSubmission {
  pending: ChatPendingMessage;
  shared?: boolean;
  clientId?: string;
  clientMessageId?: string;
  bytes: number;
  queued: boolean;
}

function postBytes(post: ChatPost): number {
  return Buffer.byteLength(post.message) + (post.images?.reduce((bytes, image) => bytes + image.data.length, 0) ?? 0);
}

function postedRow(post: ChatPost, entryId: string): PimoteAgentMessage {
  return { ...mapAgentMessage(userMessageForPost(post)), entryId, submissionId: post.submission.id, username: post.submission.username };
}

function wireKickoff({ held, heldBy, deadlineMs, startedAtMs, pausedAtMs, error }: Kickoff, autoHeld: boolean): ChatKickoff {
  return { held: held || autoHeld, manualHeld: held, heldBy: held ? heldBy : undefined, autoHeld, deadlineMs, startedAtMs, pausedAtMs, error };
}

export class ConversationChat {
  private staged: ReadonlyArray<ChatPost>;
  private running = new Map<string, RunningSubmission>();
  private pending: ReadonlyArray<ChatPendingMessage> = [];
  private queueSize = 0;
  private postedInRun = new Map<string, ChatPost>();
  private kickoff?: Kickoff;
  private committing = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private typingTimer?: ReturnType<typeof setTimeout>;
  private typing = new Map<string, number>();
  private timerAdmission = false;
  private runNowAdmission = false;
  private lastPublished?: string;

  constructor(private readonly options: ChatOptions) {
    this.staged = stagedChatPosts(options.readBranch());
    this.restoreHeldStarter();
    this.lastPublished = JSON.stringify(this.snapshot());
  }

  get blocksReap(): boolean {
    return this.committing || !!this.kickoff || this.staged.some((post) => !post.author);
  }

  snapshot(): ConversationChatSnapshot {
    const snapshot: ConversationChatSnapshot = { participants: [...new Set(this.options.connectedUsers())].sort(), pending: this.pending };
    if (this.typing.size) {
      snapshot.typingUsers = [...this.typing.keys()].sort();
    }
    if (this.kickoff) {
      snapshot.kickoff = wireKickoff(this.kickoff, this.typing.size > 0);
    }
    return snapshot;
  }

  publishSnapshot(): void {
    if (this.closed) {
      return;
    }
    const snapshot = this.snapshot();
    const encoded = JSON.stringify(snapshot);
    if (encoded !== this.lastPublished) {
      this.lastPublished = encoded;
      this.options.publishChat(snapshot);
    }
  }

  async submit(
    command: Omit<SubmitChatMessageCommand, 'conversationId'>,
    sender: { username: string; clientId?: string; author?: ConversationMember; requestId?: string },
    assertAttached: () => void,
  ): Promise<string | undefined> {
    const { username, clientId, author, requestId } = sender;
    if (author && command.delivery !== 'nextTurn' && (author.kind !== 'agent' || command.delivery !== 'followUp')) {
      throw new Error('Directed posts must not start a run');
    }
    const id = requestId ?? randomUUID();
    if (requestId) {
      const existing = this.options.readBranch().find((entry) => entry.type === 'custom' && readChatPost(entry)?.submission.id === id);
      if (existing) {
        // A resumed relay must not announce a second guest reply.
        return author?.kind === 'agent' ? undefined : existing.id;
      }
    }
    const shared = !author && this.snapshot().participants.length > 1;
    const post: ChatPost = {
      submission: { id, username },
      author: author && { kind: author.kind, id: author.id, handle: author.handle, name: author.name },
      message: command.message,
      delivery: command.delivery,
      timestamp: Date.now(),
      images: await resolveImageInputs(command.images, MAX_CHAT_CONTENT_BYTES - Buffer.byteLength(command.message)),
      shared: shared || !!author || !!this.options.hasGuests?.(),
    };
    if (this.closed) {
      throw new Error('conversation surface is closed');
    }
    assertAttached();
    if (postBytes(post) > MAX_CHAT_CONTENT_BYTES) {
      throw new Error('Chat message is too large');
    }
    const { delivery, clientMessageId } = command;
    if (!author && delivery !== 'nextTurn' && this.options.streaming()) {
      const outcome = await this.queue(post, delivery, clientId, clientMessageId);
      if (outcome === 'aborted') {
        throw new Error('The run stopped before the chat message was queued');
      }
      if (outcome !== 'idle') {
        return;
      }
    }
    if (this.closed) {
      throw new Error('conversation surface is closed');
    }
    const archiveAfterReply = !!command.archiveAfterReplyRevision && command.archiveAfterReplyRevision === this.options.doneRevision?.();
    const entryId = this.post(post, delivery === 'nextTurn' && !this.kickoff, clientMessageId);
    if (author && delivery === 'nextTurn') {
      return entryId;
    }
    const now = Date.now();
    const kickoff = this.kickoff;
    const replaceRestored = kickoff?.kind === 'restored' && !kickoff.frozenBatch && !shared;
    if (delivery !== 'nextTurn' && (!kickoff || replaceRestored)) {
      this.kickoff = {
        kind: shared ? 'shared' : 'solo',
        starter: post,
        archiveAfterReply,
        held: false,
        startedAtMs: now,
        deadlineMs: shared ? contributionDeadline(now, contributionWords(post.message)) : now,
        pausedAtMs: this.typing.size ? now : undefined,
      };
      if (!shared && !this.typing.size && !this.options.busy()) {
        await this.commit(this.kickoff);
        return entryId;
      }
    } else if (kickoff && !kickoff.frozenBatch && (kickoff.kind === 'shared' || (kickoff.kind === 'restored' && shared))) {
      this.kickoff = { ...kickoff, deadlineMs: contributionDeadline(kickoff.pausedAtMs ?? now, contributionWords(post.message), kickoff.deadlineMs) };
    }
    this.publishSnapshot();
    this.schedule();
    return entryId;
  }

  sharedAtSubmission(submissionId: string): boolean | undefined {
    return this.postedInRun.get(submissionId)?.shared ?? this.running.get(submissionId)?.shared;
  }

  queuedDraft(submissionId: string): OwnedEntry | undefined {
    const entry = this.running.get(submissionId);
    return entry && { clientId: entry.clientId, text: entry.pending.message };
  }

  recall(submissionId: string, username: string): void {
    const entry = this.running.get(submissionId);
    if (!entry || entry.pending.username !== username || !this.options.recall(submissionId)) {
      throw new Error('Chat message is no longer recallable by this user');
    }
    this.running.delete(submissionId);
    this.refreshQueue();
  }

  setTyping(username: string, typing: boolean): void {
    if (this.closed) {
      throw new Error('conversation surface is closed');
    }
    if (typing) {
      this.typing.set(username, Date.now() + TYPING_TIMEOUT_MS);
    } else {
      this.typing.delete(username);
    }
    this.refreshTypingHold();
  }

  hold(held: boolean, username?: string): void {
    const kickoff = this.requireKickoff();
    this.kickoff = { ...kickoff, held, heldBy: held ? username : undefined };
    this.publishSnapshot();
    this.schedule();
  }

  async requestRunNow(assertAttached: () => void): Promise<void> {
    const starter = this.requireKickoff().starter;
    if (this.runNowAdmission) {
      throw new Error('A chat kickoff request is already waiting');
    }
    this.runNowAdmission = true;
    try {
      await this.options.admit(async () => {
        assertAttached();
        const kickoff = this.requireKickoff();
        if (kickoff.starter !== starter) {
          throw new Error('The chat kickoff changed before Run now was admitted');
        }
        await this.runNow(kickoff);
      });
    } finally {
      this.runNowAdmission = false;
    }
  }

  private async runNow(kickoff: Kickoff): Promise<void> {
    if (this.options.busy()) {
      throw new Error('Wait for the current run to finish');
    }
    this.typing.clear();
    clearTimeout(this.typingTimer);
    this.typingTimer = undefined;
    await this.commit({ ...kickoff, held: false, heldBy: undefined, pausedAtMs: undefined, deadlineMs: Date.now(), error: undefined });
  }

  refreshQueue(size = this.queueSize): void {
    const previous = this.queueSize;
    this.queueSize = size;
    if (size > previous) {
      this.options.rotationPending?.(true);
    } else if (size < previous) {
      this.clearPendingIfEmpty();
    }
    this.pending = this.options.nativeQueueIds().flatMap((id) => {
      const submission = this.running.get(id);
      if (!submission) {
        return [];
      }
      submission.queued = true;
      return [submission.pending];
    });
    this.publishSnapshot();
  }

  persistMessage(entryId: string, message: AgentMessage, submission: UserMessageSubmission): void {
    const posted = this.postedInRun.get(submission.id);
    if (posted) {
      this.postedInRun.delete(submission.id);
      this.removePost(posted);
      this.options.publishMessage(postedRow(posted, entryId));
      return;
    }
    const running = this.running.get(submission.id);
    this.running.delete(submission.id);
    this.options.publishMessage({ ...mapAgentMessage(message), entryId, submissionId: submission.id, username: submission.username }, running?.clientMessageId);
  }

  settle(): void {
    const queued = new Set(this.options.nativeQueueIds());
    for (const [id, submission] of this.running) {
      if (submission.queued && !queued.has(id)) {
        this.running.delete(id);
      }
    }
    const undelivered = this.postedInRun.size > 0;
    this.postedInRun.clear();
    if (undelivered && !this.kickoff) {
      this.restoreHeldStarter();
    }
    this.refreshQueue();
    this.schedule();
  }

  /** Direct prompts can take waiting context without taking over a chat kickoff. */
  contextForDirectPrompt(): ReadonlyArray<ChatPost> | undefined {
    if (this.kickoff || this.committing || !this.staged.length || this.options.busy()) {
      return undefined;
    }
    const available = this.staged.filter((post) => !this.postedInRun.has(post.submission.id));
    return available.length ? available : undefined;
  }

  registerStartingPosts(posts: ReadonlyArray<ChatPost>, directSender?: string, archiveAfterReply = false): void {
    if (this.closed) {
      return;
    }
    const users = new Set<string>(directSender ? [directSender] : []);
    for (const post of posts) {
      this.postedInRun.set(post.submission.id, post);
      if (!post.author) {
        users.add(post.submission.username);
      }
    }
    if (archiveAfterReply && posts.filter((post) => !post.author).length === 1) {
      this.options.rotationDispatch?.([...users], true);
    } else {
      this.options.rotationDispatch?.([...users]);
    }
  }

  resetBranch(): void {
    this.cancelTimer();
    const hadPosts = this.staged.some((post) => !post.author);
    this.staged = stagedChatPosts(this.options.readBranch());
    if (this.staged.some((post) => !post.author)) {
      this.options.rotationPending?.(true);
    } else if (hadPosts) {
      this.clearPendingIfEmpty();
    }
    this.restoreHeldStarter();
    this.publishSnapshot();
  }

  close(): void {
    this.closed = true;
    this.cancelTimer();
    clearTimeout(this.typingTimer);
    this.typingTimer = undefined;
  }

  private refreshTypingHold(): void {
    const now = Date.now();
    const kickoff = this.kickoff;
    if (kickoff && this.typing.size && kickoff.pausedAtMs === undefined) {
      this.kickoff = { ...kickoff, pausedAtMs: now };
    } else if (kickoff && !this.typing.size && kickoff.pausedAtMs !== undefined) {
      const duration = now - kickoff.pausedAtMs;
      this.kickoff = { ...kickoff, pausedAtMs: undefined, deadlineMs: kickoff.deadlineMs + duration, startedAtMs: kickoff.startedAtMs + duration };
    }
    clearTimeout(this.typingTimer);
    this.typingTimer = undefined;
    if (this.typing.size) {
      const expiresAt = Math.min(...this.typing.values());
      this.typingTimer = setTimeout(() => this.expireTyping(), Math.max(0, expiresAt - now));
      this.typingTimer.unref?.();
    }
    this.publishSnapshot();
    this.schedule();
  }

  private expireTyping(): void {
    for (const [username, expiresAt] of this.typing) {
      if (expiresAt <= Date.now()) {
        this.typing.delete(username);
      }
    }
    this.refreshTypingHold();
  }

  private async queue(post: ChatPost, delivery: ChatPendingMessage['delivery'], clientId: string | undefined, clientMessageId: string | undefined): Promise<RunningOutcome> {
    const { id, username } = post.submission;
    const images = mapAgentMessage(userMessageForPost(post)).content.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
    const pending: ChatPendingMessage = { submissionId: id, username, message: post.message, delivery, images: images.length ? images : undefined };
    const bytes = postBytes(post);
    const queuedBytes = this.pending.reduce((sum, current) => sum + (this.running.get(current.submissionId)?.bytes ?? 0), bytes);
    const wireBytes = this.pending.reduce((sum, current) => sum + Buffer.byteLength(JSON.stringify(current)), Buffer.byteLength(JSON.stringify(pending)));
    if (this.pending.length >= MAX_CHAT_QUEUED_POSTS || queuedBytes > MAX_CHAT_QUEUED_BYTES || wireBytes > MAX_CHAT_PENDING_BYTES) {
      throw new Error('Chat queue is full');
    }
    this.running.set(id, { pending, shared: post.shared, clientId, clientMessageId, bytes, queued: false });
    let outcome: RunningOutcome | undefined;
    try {
      outcome = await this.options.queue(post, delivery);
      if (outcome === 'queued' && !this.closed) {
        this.options.rotationDispatch?.([username]);
      }
      return outcome;
    } finally {
      if (outcome !== 'queued') {
        this.running.delete(id);
      }
      this.refreshQueue();
    }
  }

  private post(post: ChatPost, reserveStarter: boolean, clientMessageId?: string): string {
    const postLimit = MAX_CHAT_STAGED_POSTS - (reserveStarter ? 1 : 0);
    const byteLimit = MAX_CHAT_STAGED_BYTES - (reserveStarter ? MAX_CHAT_CONTENT_BYTES : 0);
    if (
      (!post.author && this.staged.filter((item) => !item.author).length >= postLimit) ||
      this.staged.reduce((bytes, item) => bytes + postBytes(item), postBytes(post)) > byteLimit
    ) {
      throw new Error('Next-run chat batch is full');
    }
    const entryId = this.options.savePost(post);
    this.staged = [...this.staged, post];
    if (!post.author) {
      this.options.rotationPending?.(true);
    }
    this.options.publishMessage(postedRow(post, entryId), clientMessageId);
    return entryId;
  }

  private removePost(post: ChatPost): void {
    this.staged = this.staged.filter((item) => item !== post);
    this.clearPendingIfEmpty();
  }

  private clearPendingIfEmpty(): void {
    if (!this.staged.some((post) => !post.author) && !this.queueSize) {
      this.options.rotationPending?.(false);
    }
  }

  private restoreHeldStarter(): void {
    const starter = this.staged.find((post) => post.delivery !== 'nextTurn' && !this.postedInRun.has(post.submission.id));
    this.kickoff = starter
      ? { kind: 'restored', starter, held: true, startedAtMs: starter.timestamp, deadlineMs: Date.now(), pausedAtMs: this.typing.size ? Date.now() : undefined }
      : undefined;
  }

  private requireKickoff(): Kickoff {
    if (!this.kickoff) {
      throw new Error('No chat kickoff is waiting');
    }
    return this.kickoff;
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  schedule(): void {
    this.cancelTimer();
    const kickoff = this.kickoff;
    if (this.closed || this.timerAdmission || !kickoff || kickoff.held || this.typing.size || kickoff.error || this.options.busy()) {
      return;
    }
    this.timer = setTimeout(
      () => {
        this.timerAdmission = true;
        void this.options
          .admit(async () => {
            if (!this.closed && this.kickoff === kickoff && !kickoff.held && !this.typing.size && !this.options.busy() && Date.now() >= kickoff.deadlineMs) {
              await this.commit(kickoff);
            }
          })
          .catch((error: unknown) => {
            if (!this.closed) {
              console.error('[ConversationChat] Could not start the chat batch:', error);
            }
          })
          .finally(() => {
            this.timerAdmission = false;
            this.schedule();
          });
      },
      Math.max(0, kickoff.deadlineMs - Date.now()),
    );
    this.timer.unref?.();
  }

  private async commit(kickoff: Kickoff): Promise<void> {
    this.cancelTimer();
    this.committing = true;
    this.kickoff = undefined;
    this.publishSnapshot();
    const batch = kickoff.frozenBatch ?? this.staged.filter((post) => !this.postedInRun.has(post.submission.id));
    try {
      const context = batch.filter((post) => post !== kickoff.starter).map(this.options.nextTurnMessage);
      const outcome = await this.options.start(kickoff.starter, context, () => this.registerStartingPosts(batch, undefined, kickoff.archiveAfterReply));
      if (this.closed) {
        return;
      }
      if (outcome === 'handled') {
        this.options.markHandled(kickoff.starter.submission.id);
        this.removePost(kickoff.starter);
      } else if (outcome !== 'started') {
        throw new Error('Chat kickoff did not start a fresh run');
      }
      this.restoreHeldStarter();
      this.publishSnapshot();
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.kickoff = { ...kickoff, frozenBatch: batch, error: (message || 'Chat kickoff failed').slice(0, 1024) };
        this.publishSnapshot();
      }
    } finally {
      this.committing = false;
    }
  }
}
