import type { SDKAssistantMessageError, SDKMessage, SDKPartialAssistantMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalHarnessEvent, ExternalHarnessOpenOptions, ExternalTurnOutcome, ExternalTurnUsage } from '@pimote/sdk/pimote';

type ToolEvent = Extract<ExternalHarnessEvent, { type: 'tool' }>;
type Tool = { name: string; elapsed?: number; finished: boolean };

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function usageEvent({ usage, total_cost_usd }: SDKResultMessage): Extract<ExternalHarnessEvent, { type: 'turn_usage' }> | undefined {
  if (!usage) {
    return;
  }
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } = usage;
  if (!count(input) || !count(output)) {
    return;
  }
  const tokens: ExternalTurnUsage = { input, output, total: input + output };
  if (count(read)) {
    tokens.cacheRead = read;
  }
  if (count(write)) {
    tokens.cacheWrite = write;
  }
  tokens.total += (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  if (!count(tokens.total)) {
    return;
  }
  return Number.isFinite(total_cost_usd) && total_cost_usd >= 0 ? { type: 'turn_usage', tokens, lifetimeCostUsd: total_cost_usd } : { type: 'turn_usage', tokens };
}

function mergeUsage(previous: ExternalTurnUsage | undefined, next: ExternalTurnUsage): ExternalTurnUsage {
  if (!previous) {
    return next;
  }
  const merged: ExternalTurnUsage = {
    input: previous.input + next.input,
    output: previous.output + next.output,
    total: previous.total + next.total,
  };
  if (previous.cacheRead !== undefined || next.cacheRead !== undefined) {
    merged.cacheRead = (previous.cacheRead ?? 0) + (next.cacheRead ?? 0);
  }
  if (previous.cacheWrite !== undefined || next.cacheWrite !== undefined) {
    merged.cacheWrite = (previous.cacheWrite ?? 0) + (next.cacheWrite ?? 0);
  }
  if (previous.reasoning !== undefined || next.reasoning !== undefined) {
    merged.reasoning = (previous.reasoning ?? 0) + (next.reasoning ?? 0);
  }
  return merged;
}

function outcome(result: SDKResultMessage, error?: SDKAssistantMessageError, stopReason?: string): ExternalTurnOutcome {
  const reason = result.terminal_reason;
  const stop = result.stop_reason ?? stopReason;
  if (reason === 'aborted_streaming' || reason === 'aborted_tools') {
    return 'cancelled';
  }
  if (stop === 'refusal') {
    return { failure: 'refused' };
  }
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded' || reason === 'prompt_too_long' || error === 'max_output_tokens') {
    return { failure: 'token_limit' };
  }
  if (
    result.subtype === 'error_max_turns' ||
    result.subtype === 'error_max_budget_usd' ||
    error === 'rate_limit' ||
    (result.subtype === 'success' && result.api_error_status === 429)
  ) {
    return { failure: 'request_limit' };
  }
  switch (reason) {
    case 'max_turns':
    case 'budget_exhausted':
    case 'blocking_limit':
    case 'five_hour_line_reached':
      return { failure: 'request_limit' };
    case 'api_error':
    case 'model_error':
    case 'image_error':
    case 'malformed_tool_use_exhausted':
    case 'structured_output_retry_exhausted':
    case 'turn_setup_failed':
    case 'tool_deferred_unavailable':
    case 'rapid_refill_breaker':
      return 'failed';
    default:
      return result.subtype !== 'success' || result.is_error || error ? 'failed' : 'completed';
  }
}

function title(name: string): string {
  if (['Read', 'Edit', 'Write', 'Glob', 'Grep', 'AskUserQuestion', 'ToolSearch', 'Bash'].includes(name)) {
    return name;
  }
  if (name.startsWith('mcp__')) {
    return /^mcp__pimote__(pimote_[a-z_]{1,64})$/.exec(name)?.[1] ?? 'MCP tool';
  }
  return 'Tool';
}

function record(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

// Only the named built-in's structured result describes what was actually applied.
// Tool arguments are proposals; tool_result.content is model-facing, not display text.
function toolSummary(name: string, result: unknown): Pick<ToolEvent, 'output' | 'diff'> {
  if (!record(result)) {
    return {};
  }
  if (name === 'Read' && 'file' in result && record(result.file) && 'numLines' in result.file && count(result.file.numLines)) {
    return { output: `Lines read: ${result.file.numLines}` };
  }
  if ((name === 'Grep' || name === 'Glob') && 'numFiles' in result && count(result.numFiles)) {
    return { output: `Matching files: ${result.numFiles}` };
  }
  if (name !== 'Write' && name !== 'Edit') {
    return {};
  }
  if ('staged' in result && result.staged) {
    return { output: 'Awaiting review.' };
  }
  if (!('filePath' in result) || typeof result.filePath !== 'string') {
    return {};
  }
  const path = result.filePath;
  const originalFile = 'originalFile' in result ? result.originalFile : undefined;
  if (name === 'Edit' && 'oldString' in result && 'newString' in result) {
    const { oldString, newString } = result;
    if (typeof oldString === 'string' && typeof newString === 'string') {
      return { diff: [{ path, oldText: originalFile === null && !oldString ? null : oldString, newText: newString }] };
    }
  }
  if (name === 'Write' && 'type' in result && 'content' in result && typeof result.content === 'string') {
    const content = result.content;
    if (result.type === 'create') {
      return { diff: [{ path, oldText: null, newText: content }] };
    }
    if (result.type === 'update' && typeof originalFile === 'string') {
      return { diff: [{ path, oldText: originalFile, newText: content }] };
    }
  }
  return {};
}

export class ClaudeTurn {
  private readonly tools = new Map<string, Tool>();
  private readonly assistantFrames = new Set<string>();
  private readonly streamed = new Map<number, string>();
  private readonly streamedThinking = new Map<number, string>();
  private messageId?: string;
  private reply = '';
  private error?: SDKAssistantMessageError;
  private stopReason?: string;
  private usage?: ExternalTurnUsage;
  private lifetimeCostUsd?: number;
  private localOutput = '';
  private compactFailedFlag = false;

  constructor(private readonly emit: ExternalHarnessOpenOptions['emit']) {}

  get localCommandOutput(): string | undefined {
    return this.localOutput || undefined;
  }

  get compactFailed(): boolean {
    return this.compactFailedFlag;
  }

  receive(message: SDKMessage): void {
    if (('parent_tool_use_id' in message && message.parent_tool_use_id) || ('agent_id' in message && message.agent_id) || ('isReplay' in message && message.isReplay)) {
      return;
    }
    switch (message.type) {
      case 'stream_event':
        this.stream(message.event);
        break;
      case 'assistant': {
        if (this.assistantFrames.has(message.uuid)) {
          return;
        }
        this.assistantFrames.add(message.uuid);
        this.error = message.error;
        if (message.message.stop_reason) {
          this.stopReason = message.message.stop_reason;
        }
        if (message.error) {
          return;
        }
        let hasVisibleContent = false;
        for (const block of message.message.content) {
          if (block.type === 'thinking' && typeof block.thinking === 'string') {
            this.completeThinking(message.message.id, block.thinking);
            hasVisibleContent = true;
          }
          if (block.type === 'text') {
            this.completeText(message.message.id, block.text);
            hasVisibleContent = true;
          }
        }
        if (hasVisibleContent && typeof message.uuid === 'string' && message.uuid.trim()) {
          this.emit({ type: 'fork_cursor', cursor: message.uuid });
        }
        for (const block of message.message.content) {
          if (block.type === 'tool_use') {
            this.startTool(block.id, block.name);
          }
        }
        break;
      }
      case 'tool_progress':
        this.startTool(message.tool_use_id, message.tool_name, Math.floor(message.elapsed_time_seconds));
        break;
      case 'user': {
        if (message.message.role !== 'user') {
          return;
        }
        const { content } = message.message;
        if (typeof content === 'string') {
          return;
        }
        const results = content.filter((block) => block.type === 'tool_result');
        for (const block of results) {
          const id = block.tool_use_id;
          const tool = this.tools.get(id);
          if (!tool || tool.finished) {
            continue;
          }
          tool.finished = true;
          const summary = !block.is_error && results.length === 1 ? toolSummary(tool.name, message.tool_use_result) : {};
          this.emit({ type: 'tool', id, status: block.is_error ? 'failed' : 'completed', ...summary });
        }
        break;
      }
      case 'system':
        if (message.subtype === 'model_refusal_no_fallback') {
          this.stopReason = 'refusal';
        } else if (message.subtype === 'compact_boundary') {
          this.emit({ type: 'compacted' });
        } else if (message.subtype === 'local_command_output' && typeof message.content === 'string') {
          this.localOutput = this.localOutput ? `${this.localOutput}\n${message.content}` : message.content;
        } else if (message.subtype === 'status' && message.compact_result === 'failed') {
          this.compactFailedFlag = true;
        }
        break;
      default:
        return;
    }
  }

  finish(result: SDKResultMessage, hasPendingSteer = false): ExternalTurnOutcome | undefined {
    const status = outcome(result, this.error, this.stopReason);
    if (status === 'completed' && result.subtype === 'success' && result.result.startsWith(this.reply)) {
      this.text(result.result.slice(this.reply.length));
    }
    this.recordUsage(result);
    // A priority steer interrupts the current streaming or tool round before the CLI continues with the new input.
    const interruptedForSteer = status === 'cancelled' && result.subtype === 'success' && !result.is_error;
    if (hasPendingSteer && (status === 'completed' || interruptedForSteer)) {
      this.messageId = undefined;
      this.streamed.clear();
      this.streamedThinking.clear();
      this.reply = '';
      this.error = undefined;
      this.stopReason = undefined;
      return;
    }
    if (this.usage) {
      this.emit(
        this.lifetimeCostUsd !== undefined ? { type: 'turn_usage', tokens: this.usage, lifetimeCostUsd: this.lifetimeCostUsd } : { type: 'turn_usage', tokens: this.usage },
      );
    }
    return status;
  }

  private recordUsage(result: SDKResultMessage): void {
    const usage = usageEvent(result);
    if (!usage) {
      return;
    }
    this.usage = mergeUsage(this.usage, usage.tokens);
    if (usage.lifetimeCostUsd !== undefined) {
      this.lifetimeCostUsd = usage.lifetimeCostUsd;
    }
  }

  private stream(event: SDKPartialAssistantMessage['event']): void {
    switch (event.type) {
      case 'message_start':
        this.messageId = event.message.id;
        this.streamed.clear();
        this.streamedThinking.clear();
        this.reply = '';
        this.stopReason = undefined;
        break;
      case 'content_block_start': {
        const block = event.content_block;
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          this.streamThinking(event.index, block.thinking);
        }
        if (block.type === 'text') {
          this.streamText(event.index, block.text);
        }
        if (block.type === 'tool_use') {
          this.startTool(block.id, block.name);
        }
        break;
      }
      case 'content_block_delta':
        if (event.delta.type === 'thinking_delta') {
          this.streamThinking(event.index, event.delta.thinking);
        }
        if (event.delta.type === 'text_delta') {
          this.streamText(event.index, event.delta.text);
        }
        break;
      case 'message_delta':
        if (event.delta.stop_reason) {
          this.stopReason = event.delta.stop_reason;
        }
        break;
      case 'content_block_stop':
      case 'message_stop':
        return;
    }
  }

  private streamThinking(index: number, text: string): void {
    this.streamedThinking.set(index, (this.streamedThinking.get(index) ?? '') + text);
    this.thinking(text);
  }

  private completeThinking(id: string, text: string): void {
    const pending = this.streamedThinking.entries().next().value;
    if (pending && (!this.messageId || this.messageId === id)) {
      const [index, prefix] = pending;
      if (text.startsWith(prefix) || prefix.startsWith(text)) {
        this.streamedThinking.delete(index);
        this.thinking(text.slice(prefix.length));
        return;
      }
    }
    this.thinking(text);
  }

  private thinking(text: string): void {
    if (!text) {
      return;
    }
    this.emit({ type: 'thinking', text });
  }

  private streamText(index: number, text: string): void {
    this.streamed.set(index, (this.streamed.get(index) ?? '') + text);
    this.text(text);
  }

  private completeText(id: string, text: string): void {
    // Assistant frames have no block index. Pair text in order, not at
    // content_block_stop: the CLI can deliver the complete block before it.
    const pending = this.streamed.entries().next().value;
    if (pending && (!this.messageId || this.messageId === id)) {
      const [index, prefix] = pending;
      if (text.startsWith(prefix) || prefix.startsWith(text)) {
        this.streamed.delete(index);
        this.text(text.slice(prefix.length));
        return;
      }
    }
    this.text(text);
  }

  private text(text: string): void {
    if (!text) {
      return;
    }
    this.reply += text;
    this.emit({ type: 'text', text });
  }

  private startTool(id: string, name: string, elapsed?: number): void {
    const existing = this.tools.get(id);
    if (existing && (existing.finished || elapsed === undefined || existing.elapsed === elapsed)) {
      return;
    }
    const tool = existing ?? { name, finished: false };
    tool.elapsed = elapsed;
    this.tools.set(id, tool);
    const progress = elapsed !== undefined && elapsed >= 0 && Number.isFinite(elapsed) ? { output: `Elapsed: ${elapsed}s` } : {};
    this.emit({ type: 'tool', id, title: title(tool.name), status: 'in_progress', ...progress });
  }
}
