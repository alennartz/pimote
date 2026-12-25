import { randomUUID } from 'node:crypto';
import type { ExternalHarnessEvent } from '@pimote/sdk/pimote';
import type { PimoteAgentMessage, PimoteSessionEvent, PimoteTokenTotals, StreamingMessage } from '../../shared/dist/index.js';

type Unstamped<T> = T extends unknown ? Omit<T, 'sessionId' | 'cursor' | 'timestamp'> : never;
export type ExternalSessionEvent = Unstamped<Extract<PimoteSessionEvent, { cursor: number }>>;

type ToolEvent = Extract<ExternalHarnessEvent, { type: 'tool' }>;
type TextBlock = Extract<ExternalHarnessEvent, { type: 'text' | 'thinking' }>;
type ForkCursorEvent = Extract<ExternalHarnessEvent, { type: 'fork_cursor' }>;
type FileDiff = NonNullable<ToolEvent['diff']>[number];
export type TurnResult = { type: 'completed' | 'cancelled' } | { type: 'failed' | 'interrupted'; message: string };

interface ToolCall {
  id: string;
  name: string;
  diff: Map<string, FileDiff>;
  output: string;
  finished: boolean;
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
    private readonly publish: (event: ExternalSessionEvent) => void,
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

  appendUserMessage(message: PimoteAgentMessage, clientMessageId?: string): void {
    this.flushBlocks();
    this.rows.push(message);
    this.publish({ type: 'message_start', role: message.role, clientMessageId });
    this.publish({ type: 'message_end', message, clientMessageId });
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
    let tool = this.tools.get(event.id);
    if (tool === undefined) {
      this.flushBlocks();
      const id = randomUUID();
      const name = event.title || 'Tool';
      tool = { id, name, diff: new Map(), output: '', finished: false };
      this.tools.set(event.id, tool);
      this.append(assistantMessage([{ type: 'tool_call', toolCallId: id, toolName: name }]));
      this.publish({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: undefined });
    }
    if (tool.finished) {
      return;
    }
    for (const diff of event.diff ?? []) {
      tool.diff.set(diff.path, diff);
    }
    const outputDelta = event.output?.startsWith(tool.output) ? event.output.slice(tool.output.length) : '';
    tool.output = event.output ?? tool.output;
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
    const result = [error, tool.output, ...Array.from(tool.diff.values(), formatDiff)].filter(Boolean).join('\n\n') || undefined;
    const isError = error !== undefined;
    this.publish({ type: 'tool_execution_end', toolCallId: tool.id, result, isError });
    this.append({
      role: 'toolResult',
      entryId: randomUUID(),
      content: [{ type: 'tool_result', toolCallId: tool.id, toolName: tool.name, result, isError }],
    });
  }
}
