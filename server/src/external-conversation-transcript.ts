import { randomUUID } from 'node:crypto';
import type { ExternalHarnessEvent } from '@pimote/sdk/pimote';
import type { PimoteAgentMessage, PimoteMessageContent, PimoteConversationEvent, PimoteTokenTotals, StreamingMessage } from '../../shared/dist/index.js';

type Unstamped<T> = T extends unknown ? Omit<T, 'conversationId' | 'cursor' | 'timestamp'> : never;
export type ExternalConversationEvent = Unstamped<Extract<PimoteConversationEvent, { cursor: number }>>;

type ToolEvent = Extract<ExternalHarnessEvent, { type: 'tool' }>;
type TextBlock = Extract<ExternalHarnessEvent, { type: 'text' | 'thinking' }>;
type ForkCursorEvent = Extract<ExternalHarnessEvent, { type: 'fork_cursor' }>;
type ToolCallBlock = Extract<PimoteMessageContent, { type: 'tool_call' }>;
type FileDiff = NonNullable<ToolEvent['diff']>[number];
export type TurnResult = { type: 'completed' | 'cancelled' } | { type: 'failed' | 'interrupted'; message: string };

const MAX_TOOL_PAYLOAD_CHARS = 16 * 1024;
const MAX_TOOL_FIELD_CHARS = 8 * 1024;
const MAX_TOOL_DEPTH = 8;

type JsonValue = null | boolean | number | string | Array<JsonValue> | JsonObject;
type JsonObject = { [key: string]: JsonValue };

interface ToolCall {
  id: string;
  name: string;
  callBlock: ToolCallBlock;
  inputJson?: string;
  diff: Map<string, FileDiff>;
  output: string;
  rawOutput?: JsonValue;
  finished: boolean;
}

function clipText(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function sanitizeJsonValue(value: unknown, depth: number, seen: Set<object>): JsonValue | undefined {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'string') {
    return clipText(value, MAX_TOOL_FIELD_CHARS);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  if (depth >= MAX_TOOL_DEPTH) {
    return '[Truncated]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item): JsonValue => {
        const sanitized = sanitizeJsonValue(item, depth + 1, seen);
        return sanitized === undefined ? null : sanitized;
      });
    }
    const copy: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      const sanitized = sanitizeJsonValue(item, depth + 1, seen);
      if (sanitized !== undefined) {
        copy[key] = sanitized;
      }
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function boundToolPayload(value: unknown): { value: JsonValue; json: string } | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    if (!value) {
      return undefined;
    }
    const clipped = clipText(value, MAX_TOOL_PAYLOAD_CHARS);
    return { value: clipped, json: JSON.stringify(clipped) };
  }
  const sanitized = sanitizeJsonValue(value, 0, new Set());
  if (sanitized === undefined) {
    return undefined;
  }
  const json = JSON.stringify(sanitized);
  if (json === undefined) {
    return undefined;
  }
  if (json.length <= MAX_TOOL_PAYLOAD_CHARS) {
    return { value: sanitized, json };
  }
  const clipped = clipText(json, MAX_TOOL_PAYLOAD_CHARS);
  return { value: clipped, json: JSON.stringify(clipped) };
}

function formatRawOutput(value: JsonValue): string | undefined {
  if (value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value || undefined;
  }
  return JSON.stringify(value, null, 2);
}

function assistantMessage(content: PimoteAgentMessage['content'] = []): PimoteAgentMessage {
  return { role: 'assistant', entryId: randomUUID(), content };
}

export function interruptedMessage(message: string): PimoteAgentMessage {
  return { ...assistantMessage(), aborted: true, errorMessage: message };
}

function formatDiff({ path, oldText, newText }: FileDiff): string {
  const before = oldText?.split('\n') ?? [];
  const after = newText.split('\n');
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) {
    start++;
  }
  while (start < beforeEnd && start < afterEnd && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return [
    `--- ${oldText === null ? '/dev/null' : path}`,
    `+++ ${path}`,
    ...before.slice(start, beforeEnd).map((line) => `- ${line}`),
    ...after.slice(start, afterEnd).map((line) => `+ ${line}`),
  ].join('\n');
}

export class ExternalTurnTranscript {
  private readonly rows: Array<PimoteAgentMessage> = [];
  private readonly tools = new Map<string, ToolCall>();
  private readonly cursors = new Map<string, string>();
  private blocks: Array<TextBlock> = [];
  private pendingForkCursor?: string;

  constructor(
    private readonly publish: (event: ExternalConversationEvent) => void,
    private readonly acceptsForkCursor = false,
  ) {}

  get messages(): ReadonlyArray<PimoteAgentMessage> {
    return this.rows;
  }

  get forkCursors(): ReadonlyMap<string, string> {
    return this.cursors;
  }

  get streamingMessage(): StreamingMessage | undefined {
    const lastIndex = this.blocks.length - 1;
    return lastIndex < 0 ? undefined : { role: 'assistant', content: this.blocks.map((block, index) => (index === lastIndex ? { ...block, streaming: true } : block)) };
  }

  get runningToolCallIds(): Array<string> {
    return Array.from(this.tools.values())
      .filter((tool) => !tool.finished)
      .map((tool) => tool.id);
  }

  emit(event: TextBlock | ToolEvent | ForkCursorEvent): void {
    if (event.type === 'fork_cursor') {
      const cursor = event.cursor.trim();
      if (cursor) {
        this.pendingForkCursor = cursor;
      }
      return;
    }
    if (event.type === 'tool') {
      this.renderTool(event);
      return;
    }
    const { type, text } = event;
    if (!text) {
      return;
    }
    const last = this.blocks.at(-1);
    const nextIndex = this.blocks.length;
    const contentIndex = last?.type === type ? nextIndex - 1 : nextIndex;
    if (last?.type === type) {
      this.blocks[contentIndex] = { type, text: last.text + text };
    } else {
      this.blocks.push({ type, text });
      if (last) {
        this.publish({ type: 'message_update', contentIndex: nextIndex - 1, subtype: 'end', content: { type: last.type, text: '' } });
      } else {
        this.publish({ type: 'message_start', role: 'assistant' });
      }
      this.publish({ type: 'message_update', contentIndex, subtype: 'start', content: { type, text: '' } });
    }
    this.publish({ type: 'message_update', contentIndex, subtype: 'delta', content: { type, text } });
  }

  markSteerPosition(): number {
    this.flushBlocks();
    return this.rows.length;
  }

  insertSteer(position: number, message: PimoteAgentMessage, clientMessageId?: string) {
    const needsResync = position < this.rows.length || this.blocks.length > 0;
    this.rows.splice(position, 0, message);
    this.publish({ type: 'message_start', role: message.role, clientMessageId });
    this.publish({ type: 'message_end', message, clientMessageId });
    return { needsResync };
  }

  finish(result: TurnResult, tokenUsage?: PimoteTokenTotals): void {
    this.flushBlocks(result.type === 'completed' ? tokenUsage : undefined);
    for (const tool of this.tools.values()) {
      if (!tool.finished) {
        this.finishTool(tool, 'Tool did not report completion.');
      }
    }
    if (result.type === 'failed') {
      this.append({ ...assistantMessage(), errorMessage: result.message });
    } else if (result.type === 'interrupted') {
      this.append(interruptedMessage(result.message));
    } else if (result.type === 'cancelled') {
      this.append({ ...assistantMessage(), aborted: true });
    }
  }

  private append(message: PimoteAgentMessage, started = false): void {
    this.rows.push(message);
    if (!started) {
      this.publish({ type: 'message_start', role: message.role });
    }
    this.publish({ type: 'message_end', message });
  }

  private flushBlocks(tokenUsage?: PimoteTokenTotals): void {
    if (!this.blocks.length) {
      return;
    }
    const message = assistantMessage(this.blocks);
    if (tokenUsage && this.blocks.some((block) => block.type === 'text')) {
      message.turnTokenUsage = tokenUsage;
    }
    if (this.pendingForkCursor && message.entryId) {
      this.cursors.set(message.entryId, this.pendingForkCursor);
      if (this.acceptsForkCursor) {
        message.canFork = true;
      }
    }
    this.pendingForkCursor = undefined;
    this.blocks = [];
    this.append(message, true);
  }

  private renderTool(event: ToolEvent): void {
    const input = boundToolPayload(event.input);
    const rawOutput = boundToolPayload(event.rawOutput);
    let tool = this.tools.get(event.id);
    if (tool === undefined) {
      this.flushBlocks();
      const id = randomUUID();
      const name = event.title || 'Tool';
      const callBlock: ToolCallBlock = { type: 'tool_call', toolCallId: id, toolName: name };
      if (input) {
        callBlock.args = input.value;
      }
      tool = { id, name, callBlock, inputJson: input?.json, diff: new Map(), output: '', rawOutput: undefined, finished: false };
      this.tools.set(event.id, tool);
      this.append(assistantMessage([callBlock]));
      this.publish({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: input?.value });
    }
    if (tool.finished) {
      return;
    }
    if (input && input.json !== tool.inputJson) {
      tool.inputJson = input.json;
      tool.callBlock.args = input.value;
      this.publish({ type: 'tool_execution_start', toolCallId: tool.id, toolName: tool.name, args: input.value });
    }
    for (const diff of event.diff ?? []) {
      tool.diff.set(diff.path, diff);
    }
    const outputDelta = event.output?.startsWith(tool.output) ? event.output.slice(tool.output.length) : '';
    tool.output = event.output ?? tool.output;
    if (rawOutput !== undefined) {
      tool.rawOutput = rawOutput.value;
    }
    if (event.status === 'completed' || event.status === 'failed') {
      this.flushBlocks();
      this.finishTool(tool, event.status === 'failed' ? 'Tool failed.' : undefined);
    } else {
      const diff = event.diff?.length ? `${event.diff.map(formatDiff).join('\n\n')}\n` : '';
      if (outputDelta || diff) {
        this.publish({ type: 'tool_execution_update', toolCallId: tool.id, content: outputDelta + diff });
      }
    }
  }

  private finishTool(tool: ToolCall, error?: string): void {
    tool.finished = true;
    const displayParts = [tool.output, ...Array.from(tool.diff.values(), formatDiff)].filter(Boolean);
    if (!displayParts.length && tool.rawOutput !== undefined) {
      const rawText = formatRawOutput(tool.rawOutput);
      if (rawText) {
        displayParts.push(rawText);
      }
    }
    const result = [error, ...displayParts].filter(Boolean).join('\n\n') || undefined;
    const isError = error !== undefined;
    this.publish({ type: 'tool_execution_end', toolCallId: tool.id, result, isError });
    this.append({
      role: 'toolResult',
      entryId: randomUUID(),
      content: [{ type: 'tool_result', toolCallId: tool.id, toolName: tool.name, result, isError }],
    });
  }
}
