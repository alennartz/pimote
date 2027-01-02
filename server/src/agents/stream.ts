import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import type { AssistantMessage, AssistantMessageEvent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { Conversation, ConversationView, ConversationWatch, Cursor, EntryId, EntryRecord, InboxState, LiveState, UsageState } from '@earendil-works/pi-durable';
import type { ConversationMember } from '../../../shared/dist/index.js';
import { conversationPost, humanInput, queueNotice, voiceGreeting } from './posts.js';
import { requestDone } from './request-done.js';

type ChatEvent = AgentSessionEvent & { clientMessageId?: string; entryId?: string };
type Listener = (event: ChatEvent) => void;
type Message = (UserMessage & { author?: ConversationMember; requestId?: string }) | AssistantMessage | ToolResultMessage;

const failureKind = 'pimote.runFailure';

function failureMessage(reason: string) {
  switch (reason) {
    case 'no_model':
      return 'The Agent model is unavailable. Check its configuration and provider access.';
    case 'interrupted':
      return 'The Agent was interrupted before it could finish. Please try again.';
    case 'model_error':
      return 'The Agent could not complete the model request or context compaction. Please try again.';
    case 'turn_limit':
      return 'The Agent reached its turn limit without answering.';
    default:
      return 'The Agent stopped without an answer. Please try again.';
  }
}

async function recordFailure(thread: Conversation, view: ConversationView): Promise<boolean> {
  const failure = live(view).runFailure;
  if (!failure || failure.reason === 'aborted' || failure.reason === 'reset') {
    return false;
  }
  // The watch window covers the terminal commit; a provider may already have appended its own error.
  const recorded = view.entries.some((entry) => {
    const message = entry.model?.[0];
    if (message?.role === 'assistant' && message.stopReason === 'error' && entry.byTaskId === failure.taskId) {
      return true;
    }
    const data = entry.data;
    return entry.kind === failureKind && data && typeof data === 'object' && 'taskId' in data && data.taskId === failure.taskId;
  });
  if (recorded) {
    return false;
  }
  const submission = await thread.submit(
    {
      type: 'write',
      requestId: `${failureKind}:${failure.taskId}`,
      entry: { kind: failureKind, data: { taskId: failure.taskId, reason: failure.reason, timestamp: Date.now() } },
    },
    ctx,
  );
  const status = await submission.status(ctx);
  return status.type === 'write' && status.status === 'done' && status.entry > (view.entries.at(-1)?.id ?? 0);
}

export async function watchAgent(thread: Conversation) {
  const watch = await thread.watch(ctx);
  if (!(await recordFailure(thread, watch.value))) {
    return watch;
  }
  await watch.stop();
  return thread.watch(ctx);
}

export function visibleMessage(entry: EntryRecord): Message | undefined {
  if (conversationPost.is(entry)) {
    const { text, timestamp, author, requestId } = entry.data;
    return { role: 'user', content: text, timestamp, author, requestId };
  }
  if (entry.kind === failureKind) {
    const data = entry.data;
    if (!data || typeof data !== 'object' || !('reason' in data) || typeof data.reason !== 'string' || !('timestamp' in data) || typeof data.timestamp !== 'number') {
      return;
    }
    return {
      role: 'assistant',
      api: 'pimote',
      provider: 'pimote',
      model: 'Agent',
      timestamp: data.timestamp,
      content: [],
      stopReason: 'error',
      errorMessage: failureMessage(data.reason),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  }
  const message = entry.model?.[0];
  if (humanInput.is(entry) && message?.role === 'user') {
    const { author, text, requestId } = entry.data;
    return { ...message, author, requestId, content: text ?? message.content };
  }
  if (entry.kind === 'pi.assistant' && message?.role === 'assistant') {
    return message;
  }
  if (entry.kind === 'pi.tool-result' && message?.role === 'toolResult') {
    return message;
  }
  return undefined;
}

export function replyText(message: Message) {
  if (message.role === 'assistant' && (message.stopReason === 'stop' || message.stopReason === 'length')) {
    const text = contentText(message.content);
    return text.trim() ? text : undefined;
  }
  return undefined;
}

function live(view: ConversationView): LiveState {
  return view.docs['pi.live'] ?? {};
}

export function validEntryId(id: number): id is EntryId {
  return Number.isSafeInteger(id) && id > 0;
}

function inbox(view: ConversationView) {
  const state: Partial<InboxState> = view.docs['pi.inbox'] ?? {};
  const items = state.items ?? [];
  const queue = { steering: new Array<string>(), followUp: new Array<string>() };
  for (const item of items) {
    if (item.mode !== 'write' && typeof item.content === 'string' && item.entry?.kind !== voiceGreeting.kind && item.entry?.kind !== queueNotice.kind) {
      const data = item.entry?.data;
      const text = data && typeof data === 'object' && 'text' in data && typeof data.text === 'string' ? data.text : item.content;
      queue[item.mode === 'steer' ? 'steering' : 'followUp'].push(text);
    }
  }
  return queue;
}

export class AgentStream {
  private view: ConversationView;
  private reply?: string;
  private readonly listeners = new Set<Listener>();
  private readonly voiceListeners = new Set<Listener>();

  constructor(
    private readonly thread: Conversation,
    private readonly watch: ConversationWatch,
  ) {
    this.view = watch.value;
    for (let i = this.view.entries.length - 1; i >= 0; i--) {
      const message = visibleMessage(this.view.entries[i]);
      if (message) {
        this.reply = replyText(message);
        break;
      }
    }
    watch.start(async (call) => {
      if (call.kind === 'value') {
        await this.advance(call.value);
      }
    });
  }

  get requestDone() {
    return !this.isStreaming && !live(this.view).runFailure && requestDone(this.view.entries);
  }

  latestReply() {
    return this.isStreaming || live(this.view).runFailure ? undefined : this.reply;
  }

  get isStreaming() {
    return !!live(this.view).run;
  }
  get streamingMessage(): AssistantMessage | undefined {
    return live(this.view).generation?.message;
  }
  get queue() {
    return inbox(this.view);
  }
  get runningToolCallIds() {
    return (live(this.view).tools ?? []).filter((tool) => tool.status !== 'done').map((tool) => tool.callId);
  }
  get usage(): UsageState {
    const usage: Partial<UsageState> = this.view.docs['pi.usage'] ?? {};
    return { models: usage.models ?? {}, tools: usage.tools ?? {} };
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeVoice(listener: Listener) {
    this.voiceListeners.add(listener);
    return () => {
      this.voiceListeners.delete(listener);
    };
  }

  async close() {
    this.listeners.clear();
    this.voiceListeners.clear();
    await this.watch.stop();
  }

  private emit(event: ChatEvent, voiceOnly = false) {
    if (!voiceOnly) {
      this.notify(this.listeners, event);
    }
    this.notify(this.voiceListeners, event);
  }

  private notify(listeners: Set<Listener>, event: ChatEvent) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('[Agent] Stream listener failed:', error);
      }
    }
  }

  private async *entries(maxEntryId: EntryId, minEntryId?: EntryId, order: 'ascending' | 'descending' = 'ascending', limit = 100) {
    let cursor: Cursor | undefined;
    do {
      const page = await this.thread.entries({ order, minEntryId, maxEntryId }, limit, cursor, ctx);
      yield* page.items;
      cursor = page.next;
    } while (cursor !== undefined);
  }

  async historyPage(before?: string, limit = 50, after?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new RangeError('Agent page size must be between 1 and 1000');
    }
    const entries: Array<{ id: string; message: Message }> = [];
    // Capture the boundary before yielding so subscribers can buffer later commits without duplicates.
    const latest = this.view.entries.at(-1)?.id;
    const anchor = (value: string) => {
      const id = Number(/^agent-entry-(0|[1-9]\d*)$/.exec(value)?.[1]);
      if (!Number.isSafeInteger(id) || id > (latest ?? 0) + 1) {
        throw new Error('Invalid Agent history cursor');
      }
      return id;
    };
    const minEntryId = after === undefined ? undefined : anchor(after) + 1;
    const maxEntryId = before === undefined ? latest : anchor(before) - 1;
    if (!maxEntryId || !validEntryId(maxEntryId) || (minEntryId !== undefined && (!validEntryId(minEntryId) || minEntryId > maxEntryId))) {
      return { entries };
    }
    const forward = minEntryId !== undefined;
    for await (const entry of this.entries(maxEntryId, minEntryId, forward ? 'ascending' : 'descending', limit + 1)) {
      const message = visibleMessage(entry);
      if (message) {
        entries.push({ id: `agent-entry-${entry.id}`, message });
      }
      if (entries.length > limit) {
        break;
      }
    }
    const more = entries.length > limit;
    if (more) {
      entries.pop();
    }
    if (!forward) {
      entries.reverse();
    }
    return {
      entries,
      before: (forward ? minEntryId > 1 : more) ? entries[0]?.id : undefined,
      after: (forward ? more : maxEntryId !== latest) ? entries.at(-1)?.id : undefined,
    };
  }

  private async advance(next: ConversationView) {
    const previous = this.view;
    // Deliver the display-only write in the same batch, before declaring the run settled.
    if (live(next).runFailure?.taskId !== live(previous).runFailure?.taskId && (await recordFailure(this.thread, next))) {
      return;
    }
    const last = previous.entries.at(-1)?.id;
    const entries: Array<EntryRecord> = [];
    // A stalled watch can fold more commits than fit in its window.
    if (next.before !== undefined && (last === undefined || next.before > last)) {
      for await (const entry of this.entries(next.before, last)) {
        if (entry.id !== last) {
          entries.push(entry);
        }
      }
    }
    for (const entry of next.entries) {
      if (last === undefined || entry.id > last) {
        entries.push(entry);
      }
    }
    this.view = next;
    const before = live(previous);
    const after = live(next);
    const started = !before.run && (after.run || entries.some((entry) => humanInput.is(entry) || voiceGreeting.is(entry) || entry.kind === 'pi.assistant'));
    if (started) {
      this.reply = undefined;
      this.emit({ type: 'agent_start' });
      this.emit({ type: 'turn_start' });
    }
    if (previous.docs['pi.inbox'] !== next.docs['pi.inbox']) {
      this.emit({ type: 'queue_update', ...this.queue });
    }
    let partial = before.generation?.message;
    const messages: Array<Message> = [];
    for (const entry of entries) {
      if (voiceGreeting.is(entry)) {
        const message = entry.model?.[0];
        if (message?.role === 'user') {
          this.emit({ type: 'message_start', message, clientMessageId: entry.data.requestId, entryId: `agent-entry-${entry.id}` }, true);
        }
        continue;
      }
      const message = visibleMessage(entry);
      if (!message) {
        continue;
      }
      this.reply = replyText(message);
      messages.push(message);
      const entryId = `agent-entry-${entry.id}`;
      const clientMessageId = message.role === 'user' ? message.requestId : undefined;
      if (message.role === 'assistant') {
        this.progress(message, partial, entryId);
        partial = undefined;
      } else {
        if (message.role === 'toolResult') {
          this.emit({
            type: 'tool_execution_end',
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            result: message,
            isError: message.isError,
            durationMs: message.durationMs,
          });
        }
        if (!conversationPost.is(entry)) {
          this.emit({ type: 'message_start', message, clientMessageId, entryId });
        }
      }
      this.emit({ type: 'message_end', message, clientMessageId, entryId });
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'toolCall' && message.stopReason === 'toolUse') {
            this.emit({ type: 'tool_execution_start', toolCallId: block.id, toolName: block.name, args: block.arguments });
          }
        }
      }
    }
    const current = after.generation?.message;
    if (current && current !== partial) {
      this.progress(current, partial);
    }
    for (const tool of after.tools ?? []) {
      if (tool.output !== undefined && tool.output !== before.tools?.find((prior) => prior.callId === tool.callId)?.output) {
        this.emit({ type: 'tool_execution_update', toolCallId: tool.callId, toolName: tool.name, args: {}, partialResult: { content: [{ type: 'text', text: tool.output }] } });
      }
    }
    if ((before.run || started) && !after.run) {
      const lastEntry = next.entries.at(-1);
      const message = messages.at(-1) ?? (lastEntry && visibleMessage(lastEntry));
      if (message) {
        this.emit({ type: 'turn_end', message, toolResults: [] });
      }
      this.emit({ type: 'agent_end', messages, willRetry: false });
      this.emit({ type: 'agent_settled', aborted: after.runFailure?.reason === 'aborted' });
    }
  }

  voiceProgress(event: AssistantMessageEvent) {
    if (event.type === 'start') {
      this.notify(this.voiceListeners, { type: 'message_start', message: event.partial });
    } else if (event.type === 'text_delta' || event.type === 'text_end') {
      this.notify(this.voiceListeners, { type: 'message_update', message: event.partial, assistantMessageEvent: event });
    }
  }

  // Only the UI needs synthesized deltas. The committed message_end still gives
  // speech its final text and the entry ID for correcting interrupted playback.
  private progress(message: AssistantMessage, previous?: AssistantMessage, entryId?: string) {
    if (!previous) {
      this.notify(this.listeners, { type: 'message_start', message, entryId });
    }
    const update = (assistantMessageEvent: AssistantMessageEvent) => this.notify(this.listeners, { type: 'message_update', message, assistantMessageEvent });
    for (const [contentIndex, block] of message.content.entries()) {
      const prior = previous?.content[contentIndex];
      const base = { contentIndex, partial: message };
      if (block.type === 'toolCall') {
        if (!prior) {
          update({ type: 'toolcall_start', ...base });
        }
      } else {
        const text = block.type === 'text' ? block.text : block.thinking;
        const old = prior?.type === 'text' ? prior.text : prior?.type === 'thinking' ? prior.thinking : '';
        if (!prior) {
          update({ type: block.type === 'text' ? 'text_start' : 'thinking_start', ...base });
        }
        const delta = text.slice(old.length);
        if (delta) {
          update({ type: block.type === 'text' ? 'text_delta' : 'thinking_delta', ...base, delta });
        }
      }
    }
  }
}
