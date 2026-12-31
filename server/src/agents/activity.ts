import { AGENT_CONVERSATION_FEATURES } from '../../../shared/dist/index.js';
import type { ConversationInfo } from '../../../shared/dist/index.js';
import type { RotationFacts } from '../rotation-facts.js';
import type { WorkspaceLiveSession } from '../workspace-live-activity.js';
import { agentSessionId } from './id.js';
import type { AgentChat } from './runtime.js';

type ActivitySource = Pick<AgentChat, 'folder' | 'id' | 'isStreaming' | 'subscribe' | 'onClose'>;

interface LiveAgent<Chat extends ActivitySource> {
  workspacePath: string;
  chat: Chat;
  sessionState: WorkspaceLiveSession & { id: string };
  messageCount: number;
  observers: number;
  touched: number;
  unsubscribe(): void;
}

/** One activity subscription per loaded Agent, independent of connected observers. */
export class AgentActivity<Chat extends ActivitySource = AgentChat> {
  private readonly live = new Map<string, LiveAgent<Chat>>();

  constructor(
    private readonly facts?: RotationFacts,
    private readonly changed?: (id: string, folder: string) => void,
  ) {}

  get(id: string) {
    return this.live.get(id);
  }

  listLiveSessions() {
    return [...this.live.values()];
  }

  observe(id: string): () => void {
    const entry = this.live.get(id);
    if (!entry) {
      throw new Error('Agent is no longer loaded');
    }
    entry.observers++;
    return () => {
      entry.observers--;
      entry.touched = Date.now();
    };
  }

  idle(chat: Chat, timeout: number): boolean {
    const entry = this.live.get(chat.id);
    return !!entry && entry.chat === chat && !entry.observers && !chat.isStreaming && entry.sessionState.status === 'idle' && Date.now() - entry.touched > timeout;
  }

  track(chat: Chat, messageCount: number): void {
    const { id, folder } = chat;
    const current = this.live.get(id);
    if (current?.chat === chat) {
      current.touched = Date.now();
      return;
    }
    this.forget(id);
    const entry: LiveAgent<Chat> = {
      chat,
      workspacePath: folder,
      // The initial projection may contain only the newest page of this append-only chat.
      messageCount: Math.max(messageCount, this.facts?.agentSummary(id)?.messageCount ?? 0),
      observers: 0,
      touched: Date.now(),
      sessionState: { id, status: chat.isStreaming ? 'working' : 'idle', needsAttention: false },
      unsubscribe: () => {
        unsubscribe();
        offClose();
      },
    };
    this.live.set(id, entry);
    const unsubscribe = chat.subscribe((event) => {
      if (this.live.get(id) !== entry) {
        return;
      }
      const state = entry.sessionState;
      entry.touched = Date.now();
      if (event.type === 'message_end') {
        entry.messageCount++;
      } else if (event.type === 'agent_start' && state.status !== 'working') {
        state.status = 'working';
        state.needsAttention = false;
        this.publish(entry);
      } else if (event.type === 'agent_settled' && state.status !== 'idle') {
        state.status = 'idle';
        state.needsAttention = !event.aborted;
        this.publish(entry);
      }
    });
    const offClose = chat.onClose(() => {
      if (this.live.get(id) === entry) {
        this.forget(id);
      }
    });
    this.publish(entry);
  }

  forget(id: string): void {
    const entry = this.live.get(id);
    if (!entry) {
      return;
    }
    this.live.delete(id);
    entry.unsubscribe();
    entry.sessionState.status = 'idle';
    this.publish(entry);
  }

  private publish({ sessionState, workspacePath, messageCount }: LiveAgent<Chat>) {
    const phase = sessionState.status === 'working' ? 'working' : messageCount ? 'waiting' : 'draft';
    this.facts?.recordAgent(sessionState.id, workspacePath, phase, messageCount);
    this.changed?.(sessionState.id, workspacePath);
  }

  /** Listing a workspace must not start the Agent or claim its runtime. */
  info(folder: string, name: string, openUsers?: Array<string>): ConversationInfo {
    const id = agentSessionId(folder);
    const entry = this.live.get(id);
    const saved = this.facts?.agentSummary(id);
    const modified = this.facts?.get(id)?.since ?? Date.now();
    return {
      id,
      name,
      durable: true,
      features: AGENT_CONVERSATION_FEATURES,
      archived: false,
      created: new Date(saved?.created ?? modified).toISOString(),
      modified: new Date(modified).toISOString(),
      messageCount: entry?.messageCount ?? saved?.messageCount ?? 0,
      liveStatus: entry?.sessionState.status ?? null,
      openUsers,
    };
  }
}
