import { randomUUID } from 'node:crypto';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SubagentBoardEvent, SubagentTopologyEvent } from '@pimote/sdk/subagents';
import type {
  MessageEndEvent,
  PimoteCodemodeCall,
  PimoteConversationEvent,
  PimoteUsage,
  ConversationChatEvent,
  ConversationChatSnapshot,
  ConversationMeta,
} from '../../shared/dist/index.js';
import { limitToolExecutionResultImages, mapAgentMessage, mapAgentMessageUsage, mapCustomEntry, toolOutputText } from './message-mapper.js';
import type { CustomEntryVisibility } from './message-mapper.js';

export interface TreeNavigationStartEvent {
  type: 'tree_navigation_start';
  targetId: string;
  summarizing: boolean;
}
export interface TreeNavigationEndEvent {
  type: 'tree_navigation_end';
}

export type IncomingSdkEvent = AgentSessionEvent | TreeNavigationStartEvent | TreeNavigationEndEvent;

type ReplayStreamEvent = Extract<PimoteConversationEvent, { cursor: number }>;
type Unstamped<T> = T extends unknown ? Omit<T, 'conversationId' | 'cursor' | 'timestamp'> : never;

interface BufferEntry {
  cursor: number;
  event?: PimoteConversationEvent;
  byteLength?: number;
}

function sameUsage(left: PimoteUsage | undefined, right: PimoteUsage | undefined): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.totalTokens === right.totalTokens &&
    left.cacheWrite1h === right.cacheWrite1h &&
    left.reasoning === right.reasoning &&
    left.cost.input === right.cost.input &&
    left.cost.output === right.cost.output &&
    left.cost.cacheRead === right.cost.cacheRead &&
    left.cost.cacheWrite === right.cost.cacheWrite &&
    left.cost.total === right.cost.total
  );
}

const MAX_REPLAY_CURSOR_ADVANCE = 2 ** 40;
const MIN_CURSOR_HEADROOM = 2 ** 32;
const MAX_REPLAY_BYTES = 255 * 1024;

/**
 * Forward mapped events live and buffer non-streaming events for reconnect replay.
 * Streaming updates are live-only and are not stored in the replay buffer.
 */
export class EventBuffer {
  readonly replayId = randomUUID();
  private readonly buffer: Array<BufferEntry | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;
  private hasBufferedEvent = false;
  private _cursor: number;
  /** Cursors below this floor cannot be replayed after a conversation reset. */
  private replayFloor: number;
  private pendingPromptEcho: string | undefined;
  private metadataSentSinceTurnEnd = false;
  private latestChat?: ConversationChatEvent;
  private latestChatByteLength = 0;
  private lastEmittedUpdateUsage: PimoteUsage | undefined;

  constructor(
    private readonly capacity: number,
    /** TUI-parity filter for persisted custom entries; omit to keep them invisible. */
    private readonly isCustomEntryVisible?: CustomEntryVisibility,
    /** Initial cursor and replay floor. Cross-buffer uniqueness is not enforced. */
    private readonly baseCursor = 0,
    /** Entry ids of the conversation's context messages, attached to each final
     *  agent_end so clients can target messages that arrived by streaming. */
    private readonly getMessageEntryIds?: () => Array<string> | undefined,
    private readonly getConversationMeta?: () => ConversationMeta | undefined,
  ) {
    this.buffer = new Array<BufferEntry | undefined>(capacity);
    this._cursor = baseCursor;
    this.replayFloor = baseCursor;
  }

  get currentCursor(): number {
    return this._cursor;
  }

  /**
   * Stamp the next user message_start/message_end with `clientMessageId`.
   * Call it from pi's `started` preflight: pi prepares the run's messages
   * before it fires the callback and emits them right after, so the next user
   * message is the prompt's own. agent_settled drops an unused stamp.
   */
  expectPromptEcho(clientMessageId: string): void {
    this.pendingPromptEcho = clientMessageId;
  }

  /**
   * Invalidate replay positions held before a conversation reset without emitting an
   * artificial event. The cursor advances once so a client at the previous end
   * cannot be mistaken for caught up, and the new cursor becomes the first
   * valid replay position.
   */
  invalidateReplay(): void {
    this._cursor++;
    this.replayFloor = this._cursor;
  }

  /** Advance a snapshot cursor for clients that reject older cursor values. */
  ensureReplayCursorAtLeast(cursor: number): boolean {
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      Math.max(cursor, this._cursor) > Number.MAX_SAFE_INTEGER - MIN_CURSOR_HEADROOM ||
      cursor - this._cursor > MAX_REPLAY_CURSOR_ADVANCE
    ) {
      return false;
    }
    if (cursor > this._cursor) {
      this._cursor = cursor;
      this.replayFloor = cursor;
    }
    return true;
  }

  /**
   * Map and forward an SDK or tree-navigation event. Buffer non-streaming events.
   */
  onEvent(
    sdkEvent: IncomingSdkEvent,
    conversationId: string,
    sendLive: (event: PimoteConversationEvent) => void,
    getLastMessage?: (event: IncomingSdkEvent) => AgentMessage | undefined,
    /** Adds presentation data to a mapped event before it is sent and buffered. */
    annotate?: (event: PimoteConversationEvent) => PimoteConversationEvent,
  ): void {
    const cursor = sdkEvent.type === 'bash_execution_update' ? this._cursor : ++this._cursor;

    const mapped = this.mapEvent(sdkEvent, conversationId, cursor, getLastMessage);
    if (!mapped) {
      return;
    }
    const pimoteEvent = annotate ? annotate(mapped) : mapped;
    sendLive(pimoteEvent);
    this.bufferIfReplayable(pimoteEvent);
  }

  publish(conversationId: string, event: Unstamped<ReplayStreamEvent>, sendLive: (event: PimoteConversationEvent) => void): void {
    const stamped: PimoteConversationEvent = { ...event, conversationId, cursor: ++this._cursor, timestamp: new Date().toISOString() };
    this.bufferIfReplayable(stamped);
    sendLive(stamped);
  }

  /** A missed codemode update needs the surface's latest rows, not a replay of its large details. */
  publishCodemodeCall(conversationId: string, parentToolCallId: string, call: PimoteCodemodeCall, sendLive: (event: PimoteConversationEvent) => void): void {
    this.invalidateReplay();
    sendLive({ type: 'codemode_call_update', conversationId, cursor: this._cursor, timestamp: new Date().toISOString(), parentToolCallId, call });
  }

  publishConversationChat(conversationId: string, chat: ConversationChatSnapshot, sendLive: (event: ConversationChatEvent) => void): void {
    const event: ConversationChatEvent = { type: 'conversation_chat', conversationId, cursor: ++this._cursor, timestamp: new Date().toISOString(), chat };
    this.latestChat = event;
    this.latestChatByteLength = 0;
    this.pushBufferEntry({ cursor: event.cursor });
    sendLive(event);
  }

  publishChatMessage(conversationId: string, message: MessageEndEvent['message'], clientMessageId: string | undefined, sendLive: (event: MessageEndEvent) => void): void {
    const event: MessageEndEvent = { type: 'message_end', conversationId, cursor: ++this._cursor, timestamp: new Date().toISOString(), message, clientMessageId };
    this.pushToBuffer(event);
    sendLive(event);
  }

  publishConversationMeta(conversationId: string, sendLive: (event: PimoteConversationEvent) => void): void {
    const meta = this.getConversationMeta?.();
    if (!meta) {
      return;
    }
    const event: PimoteConversationEvent = { type: 'conversation_meta_updated', conversationId, cursor: ++this._cursor, timestamp: new Date().toISOString(), meta };
    this.pushToBuffer(event);
    sendLive(event);
  }

  /** Child topology and individual posts share the root's bounded replay stream. */
  appendSubagentEvent(
    event: SubagentTopologyEvent | Extract<SubagentBoardEvent, { kind: 'post' }>,
    conversationId: string,
    sendLive: (event: PimoteConversationEvent) => void,
  ): void {
    const base = { conversationId, cursor: ++this._cursor, timestamp: new Date().toISOString() };
    const mapped: PimoteConversationEvent = event.kind === 'post' ? { ...base, type: 'subagent_board_post', post: event.post } : { ...event, ...base, type: 'subagent_event' };
    this.pushToBuffer(mapped);
    sendLive(mapped);
  }

  /** Replay a client cursor only when it names this buffer. */
  replayFor(fromCursor: number, replayId: string | undefined, project?: (event: PimoteConversationEvent) => PimoteConversationEvent): Array<PimoteConversationEvent> | null {
    if (replayId !== this.replayId || !Number.isSafeInteger(fromCursor)) {
      return null;
    }
    return this.replay(fromCursor, project);
  }

  /**
   * Replay a cursor known to belong to this buffer.
   * Returns null if fromCursor is too old (full resync needed).
   * Returns empty array if client is caught up.
   */
  replay(fromCursor: number, project?: (event: PimoteConversationEvent) => PimoteConversationEvent): Array<PimoteConversationEvent> | null {
    if (fromCursor < this.baseCursor || fromCursor < this.replayFloor || fromCursor > this._cursor) {
      return null;
    }
    if (fromCursor === this._cursor) {
      return [];
    }

    if (this.count === 0) {
      return this.hasBufferedEvent ? null : [];
    }

    const oldestEntry = this.buffer[this.head];
    if (!oldestEntry) {
      return null;
    }

    if (fromCursor < oldestEntry.cursor - 1) {
      return null;
    }

    const events: Array<PimoteConversationEvent> = [];
    let bytes = 0;
    let idx = this.head;
    for (let i = 0; i < this.count; i++) {
      const entry = this.buffer[idx];
      if (entry && entry.cursor > fromCursor) {
        if (entry.event) {
          // A legacy observer needs the complete ID zip, omitted on windowed-only turns.
          if (!project && this.getMessageEntryIds && entry.event.type === 'agent_end' && !entry.event.willRetry && !entry.event.messageEntryIds) {
            return null;
          }
          const event = project ? project(entry.event) : entry.event;
          if (event === entry.event) {
            entry.byteLength ??= Buffer.byteLength(JSON.stringify(event)) + 1;
            bytes += entry.byteLength;
          } else {
            bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
          }
          if (bytes > MAX_REPLAY_BYTES) {
            return null;
          }
          events.push(event);
        } else if (this.latestChat && entry.cursor === this.latestChat.cursor) {
          if (this.latestChatByteLength === 0) {
            this.latestChatByteLength = Buffer.byteLength(JSON.stringify(this.latestChat)) + 1;
          }
          bytes += this.latestChatByteLength;
          if (bytes > MAX_REPLAY_BYTES) {
            return null;
          }
          events.push(this.latestChat);
        }
      }
      idx = (idx + 1) % this.capacity;
    }

    return events;
  }

  private isEmptyMessage(message: AgentMessage | undefined): boolean {
    return !message || !('content' in message) || !message.content || (Array.isArray(message.content) && message.content.length === 0);
  }

  private mapEvent(
    sdkEvent: IncomingSdkEvent,
    conversationId: string,
    cursor: number,
    getLastMessage?: (event: IncomingSdkEvent) => AgentMessage | undefined,
  ): PimoteConversationEvent | null {
    const base = { conversationId, cursor, timestamp: new Date().toISOString() };

    switch (sdkEvent.type) {
      case 'agent_start':
        this.metadataSentSinceTurnEnd = false;
        this.lastEmittedUpdateUsage = undefined;
        return { ...base, type: 'agent_start' };

      case 'agent_end': {
        if (sdkEvent.willRetry) {
          return { ...base, type: 'agent_end', willRetry: true };
        }
        const result = { ...base, type: 'agent_end' } as Extract<PimoteConversationEvent, { type: 'agent_end' }>;
        if (this.getMessageEntryIds) {
          result.messageEntryIds = this.getMessageEntryIds();
        }
        return result;
      }

      case 'turn_start':
        return { ...base, type: 'turn_start' };

      case 'turn_end': {
        const meta = this.getConversationMeta?.();
        this.metadataSentSinceTurnEnd = meta !== undefined;
        const result = { ...base, type: 'turn_end' } as Extract<PimoteConversationEvent, { type: 'turn_end' }>;
        if (meta) {
          result.meta = meta;
        }
        return result;
      }

      case 'message_start': {
        this.lastEmittedUpdateUsage = undefined;
        const usage = sdkEvent.message.role === 'assistant' ? mapAgentMessageUsage(sdkEvent.message) : undefined;
        const custom = sdkEvent.message.role === 'custom' ? sdkEvent.message : undefined;
        const result = {
          ...base,
          type: 'message_start',
          role: sdkEvent.message.role,
        } as Extract<PimoteConversationEvent, { type: 'message_start' }>;
        if (usage) {
          result.usage = usage;
        }
        if (custom) {
          result.customType = custom.customType;
          if (custom.display !== undefined) {
            result.display = custom.display;
          }
        }
        if (sdkEvent.message.role === 'user' && this.pendingPromptEcho !== undefined) {
          result.clientMessageId = this.pendingPromptEcho;
        }
        return result;
      }

      case 'message_update': {
        const ame = sdkEvent.assistantMessageEvent;
        const contentIndex = 'contentIndex' in ame ? ame.contentIndex : 0;

        let contentType: 'text' | 'thinking' | 'tool_call' = 'text';
        if (ame.type.startsWith('thinking_')) {
          contentType = 'thinking';
        } else if (ame.type.startsWith('toolcall_')) {
          contentType = 'tool_call';
        }

        let subtype: 'start' | 'delta' | 'end' = 'delta';
        if (ame.type.endsWith('_start')) {
          subtype = 'start';
        } else if (ame.type.endsWith('_end')) {
          subtype = 'end';
        }

        const delta = 'delta' in ame ? ame.delta : '';
        const usage = mapAgentMessageUsage(sdkEvent.message) ?? ('partial' in ame ? mapAgentMessageUsage(ame.partial) : undefined);

        const result: PimoteConversationEvent & { type: 'message_update' } = {
          ...base,
          type: 'message_update',
          contentIndex,
          subtype,
          content: {
            type: contentType,
            text: delta,
          },
        };
        if (usage && !sameUsage(usage, this.lastEmittedUpdateUsage)) {
          result.usage = usage;
          this.lastEmittedUpdateUsage = usage;
        }

        if (contentType === 'tool_call' && subtype === 'start' && 'partial' in ame) {
          const block = ame.partial.content[contentIndex];
          if (block && block.type === 'toolCall') {
            result.toolCallId = block.id;
            result.toolName = block.name;
            if (typeof block.arguments === 'object' && block.arguments !== null) {
              result.content.text = JSON.stringify(block.arguments);
            }
          }
        }

        return result;
      }

      case 'message_end': {
        this.lastEmittedUpdateUsage = undefined;
        // Some providers (e.g. OpenAI) send message_end with empty content — the actual
        // message is only available in session.messages. Use getLastMessage() fallback.
        let message: AgentMessage | undefined = sdkEvent.message;
        if (this.isEmptyMessage(message) && getLastMessage) {
          const fallback = getLastMessage(sdkEvent);
          // The SDK can emit an empty terminal event while the completed
          // message is only available from session.messages. A stale tail from
          // another role is not that message and must not cross this boundary.
          if (fallback?.role === message.role) {
            message = fallback;
          }
        }
        let clientMessageId: string | undefined;
        if (sdkEvent.message.role === 'user' && this.pendingPromptEcho !== undefined) {
          clientMessageId = this.pendingPromptEcho;
          this.pendingPromptEcho = undefined;
        }
        const result = {
          ...base,
          type: 'message_end',
          message: message ? mapAgentMessage(message) : { role: 'assistant', content: [] },
        } as Extract<PimoteConversationEvent, { type: 'message_end' }>;
        if (clientMessageId !== undefined) {
          result.clientMessageId = clientMessageId;
        }
        return result;
      }

      case 'tool_execution_start':
        return {
          ...base,
          type: 'tool_execution_start',
          toolName: sdkEvent.toolName,
          toolCallId: sdkEvent.toolCallId,
          args: sdkEvent.args,
        };

      case 'tool_execution_update': {
        const partial: unknown = sdkEvent.partialResult;
        const update = { ...base, type: 'tool_execution_update' as const, toolCallId: sdkEvent.toolCallId };
        if (typeof partial === 'string') {
          return { ...update, content: partial };
        }
        // Native Bash publishes the current output buffer, not a delta.
        return { ...update, content: toolOutputText(partial).slice(-64 * 1024), replace: true };
      }

      case 'tool_execution_end': {
        const result = {
          ...base,
          type: 'tool_execution_end',
          toolCallId: sdkEvent.toolCallId,
          result: limitToolExecutionResultImages(sdkEvent.result),
          isError: sdkEvent.isError || undefined,
        } as Extract<PimoteConversationEvent, { type: 'tool_execution_end' }>;
        if (sdkEvent.durationMs !== undefined) {
          result.durationMs = sdkEvent.durationMs;
        }
        return result;
      }

      case 'compaction_start':
        return {
          ...base,
          type: 'auto_compaction_start',
          reason: sdkEvent.reason,
        };

      case 'compaction_end': {
        const meta = this.getConversationMeta?.();
        const result = {
          ...base,
          type: 'auto_compaction_end',
          result: sdkEvent.result,
          aborted: sdkEvent.aborted,
          willRetry: sdkEvent.willRetry,
        } as Extract<PimoteConversationEvent, { type: 'auto_compaction_end' }>;
        if (sdkEvent.errorMessage) {
          result.errorMessage = sdkEvent.errorMessage;
        }
        if (meta) {
          result.meta = meta;
        }
        return result;
      }

      case 'auto_retry_start':
        return {
          ...base,
          type: 'auto_retry_start',
          attempt: sdkEvent.attempt,
          maxAttempts: sdkEvent.maxAttempts,
          delayMs: sdkEvent.delayMs,
          errorMessage: sdkEvent.errorMessage,
        };

      case 'auto_retry_end': {
        const result = {
          ...base,
          type: 'auto_retry_end',
          success: sdkEvent.success,
          attempt: sdkEvent.attempt,
        } as Extract<PimoteConversationEvent, { type: 'auto_retry_end' }>;
        if (sdkEvent.finalError) {
          result.finalError = sdkEvent.finalError;
        }
        return result;
      }

      case 'tree_navigation_start':
        return {
          ...base,
          type: 'tree_navigation_start',
          targetId: sdkEvent.targetId,
          summarizing: sdkEvent.summarizing,
        };

      case 'tree_navigation_end':
        return { ...base, type: 'tree_navigation_end' };

      // `agent_settled` is the authoritative idle boundary (fired after the
      // terminal `agent_end` and after awaited `agent_end` listeners settle,
      // and only when no retry/compaction/queued-continuation is pending). It
      // drives the idle UI transition + completion notification.
      case 'agent_settled': {
        this.pendingPromptEcho = undefined;
        this.lastEmittedUpdateUsage = undefined;
        const meta = sdkEvent.aborted || !this.metadataSentSinceTurnEnd ? this.getConversationMeta?.() : undefined;
        this.metadataSentSinceTurnEnd = false;
        const result = { ...base, type: 'agent_settled' } as Extract<PimoteConversationEvent, { type: 'agent_settled' }>;
        if (sdkEvent.aborted) {
          result.aborted = true;
        }
        if (meta) {
          result.meta = meta;
        }
        return result;
      }

      case 'entry_appended':
        if (sdkEvent.entry.type !== 'custom' || !this.isCustomEntryVisible?.(sdkEvent.entry.customType)) {
          return null;
        }
        return { ...base, type: 'custom_entry', message: mapCustomEntry(sdkEvent.entry) };

      case 'queue_update':
        return { ...base, type: 'queue_update', steering: [...sdkEvent.steering], followUp: [...sdkEvent.followUp] };

      case 'message_persisted':
      case 'queued_user_message_taken':
      case 'session_info_changed':
      case 'thinking_level_changed':
      case 'summarization_retry_scheduled':
      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished':
        return null;

      case 'bash_execution_update': {
        const result: Extract<PimoteConversationEvent, { type: 'bash_execution_update' }> = {
          conversationId,
          timestamp: base.timestamp,
          type: 'bash_execution_update',
          delta: sdkEvent.delta,
        };
        if (sdkEvent.id !== undefined) {
          result.id = sdkEvent.id;
        }
        return result;
      }

      default: {
        const _exhaustive: never = sdkEvent;
        void _exhaustive;
        return null;
      }
    }
  }

  private bufferIfReplayable(event: PimoteConversationEvent): void {
    switch (event.type) {
      case 'message_update':
      case 'tool_execution_update':
      case 'bash_execution_update':
      case 'presentation_update':
        break;

      default:
        this.pushToBuffer(event);
        break;
    }
  }

  private pushToBuffer(event: PimoteConversationEvent): void {
    if (!('cursor' in event)) {
      return;
    }
    this.pushBufferEntry({ cursor: event.cursor, event });
  }

  private pushBufferEntry(entry: BufferEntry): void {
    this.hasBufferedEvent = true;
    this.buffer[this.tail] = entry;
    this.tail = (this.tail + 1) % this.capacity;

    if (this.count < this.capacity) {
      this.count++;
    } else {
      this.head = (this.head + 1) % this.capacity;
    }
  }
}
