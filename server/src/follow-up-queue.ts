import type { AbortResponseData, ChatPendingMessage, ConversationChatSnapshot } from '../../shared/dist/index.js';
import { MAX_CHAT_PENDING_BYTES, MAX_CHAT_QUEUED_BYTES, MAX_CHAT_QUEUED_POSTS } from './conversation-prompt-admission.js';

export interface FollowUp<T> {
  display: ChatPendingMessage;
  /** Conversation messages do not belong to a client and never become a user's draft. */
  clientId?: string;
  bytes: number;
  input: T;
}

export class FollowUpQueue<T> {
  private readonly waiting: Array<FollowUp<T>> = [];
  private readonly recovered = new Map<string, AbortResponseData>();

  get hasWaiting(): boolean {
    return this.waiting.length > 0;
  }

  snapshot(): ConversationChatSnapshot {
    const pending = this.waiting.map(({ display }) => display);
    return { pending, participants: [...new Set(pending.map(({ username }) => username))].sort() };
  }

  add(entry: FollowUp<T>): void {
    const addedWireBytes = Buffer.byteLength(JSON.stringify(entry.display));
    const wireBytes = this.waiting.reduce((sum, { display }) => sum + Buffer.byteLength(JSON.stringify(display)), addedWireBytes);
    const bytes = this.waiting.reduce((sum, pending) => sum + pending.bytes, entry.bytes);
    if (this.waiting.length >= MAX_CHAT_QUEUED_POSTS || bytes > MAX_CHAT_QUEUED_BYTES || wireBytes > MAX_CHAT_PENDING_BYTES) {
      throw new Error('Chat queue is full');
    }
    this.waiting.push(entry);
  }

  take(): FollowUp<T> | undefined {
    return this.waiting.shift();
  }

  recall(submissionId: string, username: string): void {
    const index = this.waiting.findIndex(({ display, clientId }) => clientId !== undefined && display.submissionId === submissionId && display.username === username);
    if (index === -1) {
      throw new Error('Chat message is no longer recallable by this user');
    }
    this.waiting.splice(index, 1);
  }

  recoverWaiting(first?: FollowUp<T>): void {
    const waiting = this.waiting.splice(0);
    if (first) {
      waiting.unshift(first);
    }
    for (const { clientId, display } of waiting) {
      if (clientId === undefined) {
        continue;
      }
      const draft = this.recovered.get(clientId) ?? { steering: [], followUp: [] };
      if (display.message) {
        draft.followUp.push(display.message);
      }
      if (display.images?.length) {
        draft.images ??= [];
        draft.images.push(...display.images);
      }
      this.recovered.set(clientId, draft);
    }
  }

  deliverDraft(clientId: string, deliver: (draft: AbortResponseData) => boolean): void {
    const draft = this.recovered.get(clientId);
    if (draft && deliver(draft)) {
      this.recovered.delete(clientId);
    }
  }

  takeDraft(clientId: string): AbortResponseData {
    const draft = this.recovered.get(clientId);
    this.recovered.delete(clientId);
    return draft ?? { steering: [], followUp: [] };
  }
}
