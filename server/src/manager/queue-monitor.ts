import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { humanInput, queueNotice, voiceGreeting } from '../agents/posts.js';
import type { AgentChat } from '../agents/runtime.js';
import { previewQueueRow } from '../rotation-subscriptions.js';
import type { RotationSubscriptions } from '../rotation-subscriptions.js';
import type { ManagerToolContext } from './types.js';

interface Options {
  conversationId: string;
  subscriptions: RotationSubscriptions;
  getChat: () => AgentChat | undefined;
  tools: (username: string) => ManagerToolContext;
}

/** One per live Manager, shared by call admission and the resident's tools. */
export class QueueMonitor {
  private readonly requester = new AsyncLocalStorage<{ username?: string }>();
  private chat?: AgentChat;

  constructor(private readonly options: Options) {}

  getSessionId() {
    return this.options.conversationId;
  }
  getSessionName() {
    return 'Manager';
  }
  get subscriptions() {
    return this.options.subscriptions;
  }
  get owner() {
    return this.subscriptions.owner(this);
  }

  // Inspect the inputs actually placed in this run, not queued submissions, transcript text or the most recent observer.
  async invoke<T>(api: ToolExecutionApi, context: Context, execute: () => Promise<T>) {
    if (api.conversationId !== ROOT_CONVERSATION_ID) {
      return this.requester.exit(execute);
    }
    const user = await api.commit(async (tx) => {
      const { run } = await tx.doc(LiveDoc, api.conversationId);
      const authors = new Set<string>();
      let requested = false;
      for (const id of run?.inputs ?? []) {
        const input = await tx.submission(id);
        const entry = input?.entry && (await tx.entry(input.entry));
        if (!entry) {
          return;
        }
        if (queueNotice.is(entry)) {
          continue;
        }
        if (voiceGreeting.is(entry)) {
          authors.add(entry.data.username);
          continue;
        }
        if (!humanInput.is(entry) || entry.data.author?.kind !== 'human') {
          return;
        }
        requested = true;
        authors.add(entry.data.author.id);
      }
      return requested && authors.size === 1 ? [...authors][0] : undefined;
    }, context);
    return this.requester.run({ username: user }, execute);
  }

  username = () => {
    const username = this.requester.getStore()?.username;
    if (!username || (this.owner && this.owner !== username)) {
      throw new Error('Expected an unambiguous request from the work queue owner.');
    }
    return username;
  };

  delivery = () => (this.owner ? this.subscriptions.delivery(this, this.username()) : undefined);

  context(manager: ManagerToolContext): ManagerToolContext {
    const conversations = () => (this.owner && this.requester.getStore() ? this.options.tools(this.username()).conversations : manager.conversations);
    const delivery = this.delivery;
    return {
      ...manager,
      conversations: {
        ...manager.conversations,
        openConversation: (path, message, harnessId) => conversations().openConversation(path, message, harnessId),
        resumeConversation: (id) => conversations().resumeConversation(id),
      },
      queue: manager.queue && {
        ...manager.queue,
        requester: this.username,
        monitoring: () => !!this.owner,
        get peers() {
          return delivery()?.peers;
        },
      },
    };
  }

  private follow(username: string, transient: boolean, signal?: AbortSignal) {
    const chat = this.options.getChat();
    if (!username.trim() || !chat || chat.id !== this.getSessionId() || (this.chat && chat !== this.chat)) {
      throw new Error('Expected a live Manager direct chat and a user.');
    }
    if (!this.chat) {
      this.chat = chat;
      chat.onClose(() => {
        if (this.chat !== chat) {
          return;
        }
        this.chat = undefined;
        this.subscriptions.unsubscribe(this);
      });
    }
    return this.subscriptions.monitor(
      this,
      username,
      {
        receiveConversationMessage: (sender, body, cancellation) => chat.submitNotice(`${body}\n\nSource: ${JSON.stringify(sender)}`, cancellation),
      },
      transient,
      signal,
    );
  }

  async subscribe(signal?: AbortSignal) {
    return (await this.follow(this.username(), false, signal)).snapshot;
  }

  async start(username: string, signal?: AbortSignal) {
    const { snapshot, release } = await this.follow(username, true, signal);
    try {
      return { snapshot: JSON.stringify({ ...snapshot, rows: snapshot.rows.map(previewQueueRow) }), release };
    } catch (error) {
      release();
      throw error;
    }
  }
}
