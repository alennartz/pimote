import type { CompactionSummaryChunk, CompactionUpdate, ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk/unstable';
import type { ExternalHarnessEvent, ExternalTurnUsage } from '@pimote/sdk/pimote';

export interface TrackedCompaction {
  summary: string;
  status: string;
  error?: string;
  emitted: boolean;
}

function textFromBlocks(blocks: ReadonlyArray<ContentBlock>): string {
  return blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

export class CompactionTracker {
  private readonly entries = new Map<string, TrackedCompaction>();

  private getOrCreate(id: string): TrackedCompaction {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { summary: '', status: 'in_progress', emitted: false };
      this.entries.set(id, entry);
    }
    return entry;
  }

  onSummaryChunk(update: CompactionSummaryChunk): TrackedCompaction {
    const entry = this.getOrCreate(update.compactionId);
    if (update.content.type === 'text') {
      entry.summary += update.content.text;
    }
    return entry;
  }

  onUpdate(update: CompactionUpdate): TrackedCompaction {
    const entry = this.getOrCreate(update.compactionId);
    entry.status = update.status;
    if (update.summary === null) {
      entry.summary = '';
    } else if (Array.isArray(update.summary)) {
      entry.summary = textFromBlocks(update.summary);
    }
    if (update.error === null) {
      entry.error = undefined;
    } else if (typeof update.error === 'string') {
      entry.error = update.error;
    }
    return entry;
  }

  get(id: string): TrackedCompaction | undefined {
    return this.entries.get(id);
  }
}

function toTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readTurnUsage(usage: unknown): ExternalTurnUsage | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const input = 'inputTokens' in usage ? toTokenCount(usage.inputTokens) : undefined;
  const output = 'outputTokens' in usage ? toTokenCount(usage.outputTokens) : undefined;
  const total = 'totalTokens' in usage ? toTokenCount(usage.totalTokens) : undefined;
  if (input === undefined || output === undefined || total === undefined) {
    return undefined;
  }
  const tokens: ExternalTurnUsage = { input, output, total };
  const cacheRead = 'cachedReadTokens' in usage ? toTokenCount(usage.cachedReadTokens) : undefined;
  if (cacheRead !== undefined) {
    tokens.cacheRead = cacheRead;
  }
  const cacheWrite = 'cachedWriteTokens' in usage ? toTokenCount(usage.cachedWriteTokens) : undefined;
  if (cacheWrite !== undefined) {
    tokens.cacheWrite = cacheWrite;
  }
  const reasoning = 'thoughtTokens' in usage ? toTokenCount(usage.thoughtTokens) : undefined;
  if (reasoning !== undefined) {
    tokens.reasoning = reasoning;
  }
  return tokens;
}

export function mergeTurnUsage(previous: ExternalTurnUsage | undefined, next: ExternalTurnUsage): ExternalTurnUsage {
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

export function turnUsageEvent(usage: unknown): ExternalHarnessEvent | undefined {
  const tokens = readTurnUsage(usage);
  return tokens ? { type: 'turn_usage', tokens } : undefined;
}

export function liveEvents(update: SessionUpdate): Array<ExternalHarnessEvent> {
  if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content.type === 'text') {
    const events: Array<ExternalHarnessEvent> = [];
    if (typeof update.messageId === 'string' && update.messageId.trim()) {
      events.push({ type: 'fork_cursor', cursor: update.messageId });
    }
    events.push({ type: update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text', text: update.content.text });
    return events;
  }
  if (update.sessionUpdate === 'usage_update') {
    const { used, size } = update;
    return Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0 ? [{ type: 'context_usage', used, size }] : [];
  }
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    return [];
  }
  const diff = update.content?.flatMap((item) => (item.type === 'diff' ? [{ path: item.path, oldText: item.oldText ?? null, newText: item.newText }] : []));
  const text = update.content?.flatMap((item) => (item.type === 'content' && item.content.type === 'text' ? [item.content.text] : []));
  const event: Extract<ExternalHarnessEvent, { type: 'tool' }> = {
    type: 'tool',
    id: update.toolCallId,
    title: update.title || update.name || undefined,
    status: update.status ?? undefined,
    output: text?.length ? text.join('\n') : undefined,
    diff: diff?.length ? diff : undefined,
  };
  if (update.rawInput !== undefined && update.rawInput !== null) {
    event.input = update.rawInput;
  }
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    event.rawOutput = update.rawOutput;
  }
  return [event];
}
