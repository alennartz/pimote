import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SubagentTopologyEvent as ProviderTopologyEvent } from '@pimote/sdk/subagents';
import type { PimoteSessionEvent, SessionMeta, SubagentTopologyEvent } from '../../shared/dist/index.js';
import { limitToolExecutionResultImages, mapAgentMessage, mapAgentMessageUsage, mapCustomEntry } from './message-mapper.js';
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

interface BufferEntry {
  cursor: number;
  event: PimoteSessionEvent;
}

const SUPPORTED_TOPOLOGY_KINDS = new Set<ProviderTopologyEvent['kind']>(['node_added', 'node_updated', 'node_removed', 'runtime_replaced']);

function isSupportedTopologyKind(kind: unknown): kind is ProviderTopologyEvent['kind'] {
  return typeof kind === 'string' && [...SUPPORTED_TOPOLOGY_KINDS].some((supportedKind) => supportedKind === kind);
}

/**
 * Forward mapped events live and buffer non-streaming events for reconnect replay.
 * Streaming updates are live-only and are not stored in the replay buffer.
 */
export class EventBuffer {
  private readonly buffer: Array<BufferEntry | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;
  private hasBufferedEvent = false;
  private _cursor: number;
  /** Cursors below this floor cannot be replayed after a session reset. */
  private replayFloor: number;
  private pendingPromptEcho: string | undefined;
  private metadataSentSinceTurnEnd = false;

  constructor(
    private readonly capacity: number,
    /** TUI-parity filter for persisted custom entries; omit to keep them invisible. */
    private readonly isCustomEntryVisible?: CustomEntryVisibility,
    /** First cursor minus one. A session id can outlive its buffer (idle
     *  reap, server restart, voice reopen), so production buffers start above
     *  any cursor an earlier buffer for the same session handed out. */
    private readonly baseCursor = 0,
    /** Entry ids of the session's context messages, attached to each final
     *  agent_end so clients can target messages that arrived by streaming. */
    private readonly getMessageEntryIds?: () => Array<string>,
    private readonly getSessionMeta?: () => SessionMeta | undefined,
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
   * Invalidate replay positions held before a session reset without emitting an
   * artificial event. The cursor advances once so a client at the previous end
   * cannot be mistaken for caught up, and the new cursor becomes the first
   * valid replay position.
   */
  invalidateReplay(): void {
    this._cursor++;
    this.replayFloor = this._cursor;
  }

  /**
   * Map and forward an SDK or tree-navigation event. Buffer non-streaming events.
   */
  onEvent(
    sdkEvent: IncomingSdkEvent,
    sessionId: string,
    sendLive: (event: PimoteSessionEvent) => void,
    getLastMessage?: (event: IncomingSdkEvent) => AgentMessage | undefined,
  ): void {
    const cursor = sdkEvent.type === 'bash_execution_update' ? this._cursor : ++this._cursor;

    const pimoteEvent = this.mapEvent(sdkEvent, sessionId, cursor, getLastMessage);
    if (!pimoteEvent) {
      return;
    }
    sendLive(pimoteEvent);
    this.bufferIfReplayable(pimoteEvent);
  }

  /** Append an already projected event to this surface's cursor stream. */
  appendProjectedEvent(projectedEvent: PimoteSessionEvent, sessionId: string, sendLive: (event: PimoteSessionEvent) => void): number {
    const cursor = ++this._cursor;
    const event = { ...projectedEvent, sessionId, cursor, timestamp: projectedEvent.timestamp ?? new Date().toISOString() };
    sendLive(event);
    this.bufferIfReplayable(event);
    return cursor;
  }

  /** Append one topology event to this surface's replay stream. */
  appendTopologyEvent(semanticEvent: ProviderTopologyEvent, sessionId: string, sendLive: (event: PimoteSessionEvent) => void): number {
    if (!isSupportedTopologyKind(semanticEvent.kind)) {
      return this._cursor;
    }
    const cursor = ++this._cursor;
    const topologyEvent: SubagentTopologyEvent = {
      sessionId,
      cursor,
      timestamp: new Date().toISOString(),
      type: 'subagent_event',
      eventId: semanticEvent.eventId,
      path: semanticEvent.path,
      relatedPiEvents: semanticEvent.relatedPiEvents,
      kind: semanticEvent.kind,
      data: semanticEvent.data,
      providerCursor: semanticEvent.cursor,
    };
    this.pushToBuffer(topologyEvent);
    sendLive(topologyEvent);
    return cursor;
  }

  /**
   * Replay buffered events from a given cursor position.
   * Returns null if fromCursor is too old (full resync needed).
   * Returns empty array if client is caught up.
   */
  replay(fromCursor: number): Array<PimoteSessionEvent> | null {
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

    const events: Array<PimoteSessionEvent> = [];
    let idx = this.head;
    for (let i = 0; i < this.count; i++) {
      const entry = this.buffer[idx];
      if (entry && entry.cursor > fromCursor) {
        events.push(entry.event);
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
    sessionId: string,
    cursor: number,
    getLastMessage?: (event: IncomingSdkEvent) => AgentMessage | undefined,
  ): PimoteSessionEvent | null {
    const base = { sessionId, cursor, timestamp: new Date().toISOString() };

    switch (sdkEvent.type) {
      case 'agent_start':
        this.metadataSentSinceTurnEnd = false;
        return { ...base, type: 'agent_start' };

      case 'agent_end': {
        if (sdkEvent.willRetry) {
          return { ...base, type: 'agent_end', willRetry: true };
        }
        const result = { ...base, type: 'agent_end' } as Extract<PimoteSessionEvent, { type: 'agent_end' }>;
        if (this.getMessageEntryIds) {
          result.messageEntryIds = this.getMessageEntryIds();
        }
        return result;
      }

      case 'turn_start':
        return { ...base, type: 'turn_start' };

      case 'turn_end': {
        const meta = this.getSessionMeta?.();
        this.metadataSentSinceTurnEnd = meta !== undefined;
        const result = { ...base, type: 'turn_end' } as Extract<PimoteSessionEvent, { type: 'turn_end' }>;
        if (meta) {
          result.meta = meta;
        }
        return result;
      }

      case 'message_start': {
        const usage = sdkEvent.message.role === 'assistant' ? mapAgentMessageUsage(sdkEvent.message) : undefined;
        const custom = sdkEvent.message.role === 'custom' ? sdkEvent.message : undefined;
        const result = {
          ...base,
          type: 'message_start',
          role: sdkEvent.message.role,
        } as Extract<PimoteSessionEvent, { type: 'message_start' }>;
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

        const result: PimoteSessionEvent & { type: 'message_update' } = {
          ...base,
          type: 'message_update',
          contentIndex,
          subtype,
          content: {
            type: contentType,
            text: delta,
          },
        };
        if (usage) {
          result.usage = usage;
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
        } as Extract<PimoteSessionEvent, { type: 'message_end' }>;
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

      case 'tool_execution_update':
        return {
          ...base,
          type: 'tool_execution_update',
          toolCallId: sdkEvent.toolCallId,
          content: typeof sdkEvent.partialResult === 'string' ? sdkEvent.partialResult : '',
        };

      case 'tool_execution_end': {
        const result = {
          ...base,
          type: 'tool_execution_end',
          toolCallId: sdkEvent.toolCallId,
          result: limitToolExecutionResultImages(sdkEvent.result),
          isError: sdkEvent.isError || undefined,
        } as Extract<PimoteSessionEvent, { type: 'tool_execution_end' }>;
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
        const meta = this.getSessionMeta?.();
        const result = {
          ...base,
          type: 'auto_compaction_end',
          result: sdkEvent.result,
          aborted: sdkEvent.aborted,
          willRetry: sdkEvent.willRetry,
        } as Extract<PimoteSessionEvent, { type: 'auto_compaction_end' }>;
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
        } as Extract<PimoteSessionEvent, { type: 'auto_retry_end' }>;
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
        const meta = sdkEvent.aborted || !this.metadataSentSinceTurnEnd ? this.getSessionMeta?.() : undefined;
        this.metadataSentSinceTurnEnd = false;
        const result = { ...base, type: 'agent_settled' } as Extract<PimoteSessionEvent, { type: 'agent_settled' }>;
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

      case 'session_info_changed':
      case 'thinking_level_changed':
      case 'summarization_retry_scheduled':
      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished':
        return null;

      case 'bash_execution_update': {
        const result: Extract<PimoteSessionEvent, { type: 'bash_execution_update' }> = {
          sessionId,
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

  private bufferIfReplayable(event: PimoteSessionEvent): void {
    switch (event.type) {
      case 'message_update':
      case 'tool_execution_update':
      case 'bash_execution_update':
      case 'subagent_content_delta':
        break;

      default:
        this.pushToBuffer(event);
        break;
    }
  }

  private pushToBuffer(event: PimoteSessionEvent): void {
    if (!('cursor' in event)) {
      return;
    }
    this.hasBufferedEvent = true;
    this.buffer[this.tail] = { cursor: event.cursor, event };
    this.tail = (this.tail + 1) % this.capacity;

    if (this.count < this.capacity) {
      this.count++;
    } else {
      this.head = (this.head + 1) % this.capacity;
    }
  }
}
