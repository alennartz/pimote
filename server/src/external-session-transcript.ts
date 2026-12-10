import { randomUUID } from 'node:crypto';
import type { ExternalHarnessEvent } from '@pimote/sdk/pimote';
import type { PimoteAgentMessage, PimoteSessionEvent, StreamingMessage } from '../../shared/dist/index.js';

type Unstamped<T> = T extends unknown ? Omit<T, 'sessionId' | 'cursor' | 'timestamp'> : never;
export type ExternalSessionEvent = Unstamped<Extract<PimoteSessionEvent, { cursor: number }>>;

type ToolEvent = Extract<ExternalHarnessEvent, { type: 'tool' }>;
type FileDiff = NonNullable<ToolEvent['diff']>[number];
export type TurnResult = { type: 'completed' | 'cancelled' } | { type: 'failed' | 'interrupted'; message: string };

interface ToolCall {
  id: string;
  name: string;
  diff: Map<string, FileDiff>;
  output: string;
  finished: boolean;
}

function assistantMessage(text?: string): PimoteAgentMessage {
  return { role: 'assistant', entryId: randomUUID(), content: text ? [{ type: 'text', text }] : [] };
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
  private text: string | undefined;

  constructor(private readonly publish: (event: ExternalSessionEvent) => void) {}

  get messages(): ReadonlyArray<PimoteAgentMessage> {
    return this.rows;
  }

  get streamingMessage(): StreamingMessage | undefined {
    return this.text === undefined ? undefined : { role: 'assistant', content: [{ type: 'text', text: this.text, streaming: true }] };
  }

  get runningToolCallIds(): Array<string> {
    return Array.from(this.tools.values())
      .filter((tool) => !tool.finished)
      .map((tool) => tool.id);
  }

  emit(event: Exclude<ExternalHarnessEvent, { type: 'models_changed' }>): void {
    if (event.type === 'tool') {
      this.renderTool(event);
      return;
    }
    if (!event.text) {
      return;
    }
    const start = this.text === undefined;
    this.text = (this.text ?? '') + event.text;
    if (start) {
      this.publish({ type: 'message_start', role: 'assistant' });
      this.publish({ type: 'message_update', contentIndex: 0, subtype: 'start', content: { type: 'text', text: '' } });
    }
    this.publish({ type: 'message_update', contentIndex: 0, subtype: 'delta', content: { type: 'text', text: event.text } });
  }

  finish(result: TurnResult): void {
    this.flushText();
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

  private flushText(): void {
    if (this.text === undefined) {
      return;
    }
    const message = assistantMessage(this.text);
    this.text = undefined;
    this.append(message, true);
  }

  private renderTool(event: ToolEvent): void {
    let tool = this.tools.get(event.id);
    if (tool === undefined) {
      this.flushText();
      const id = randomUUID();
      const name = event.title || 'Tool';
      tool = { id, name, diff: new Map(), output: '', finished: false };
      this.tools.set(event.id, tool);
      this.append({ ...assistantMessage(), content: [{ type: 'tool_call', toolCallId: id, toolName: name }] });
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
      this.flushText();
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
