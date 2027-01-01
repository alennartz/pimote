import { codemodeArgsPreview, readCodemodeCallSummaries } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, PimoteCodemodeCall, PimoteCodemodeExecution, PimoteSubagentPresentation } from '../../shared/dist/index.js';
import type { IncomingSdkEvent } from './event-buffer.js';
import { limitToolExecutionResultImages } from './message-mapper.js';

const MAX_RECENT_EXECUTIONS = 16;
const MAX_RETAINED_DETAIL_BYTES = 16 * 1024 * 1024;

interface CallRecord {
  row: PimoteCodemodeCall;
  bytes: number;
}

interface Execution {
  readonly toolCallId: string;
  readonly entryId: string | undefined;
  readonly calls: Map<string, CallRecord>;
  running: boolean;
}

type NativeToolEvent = Extract<IncomingSdkEvent, { type: 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' }>;
type Details = NonNullable<PimoteCodemodeCall['details']>;
type Output = Omit<Details, 'args' | 'presentation'>;

function toolOutput(result: unknown): Output {
  if (typeof result === 'string') {
    return { result };
  }
  const bounded = limitToolExecutionResultImages(result);
  if (typeof bounded !== 'object' || bounded === null) {
    return {};
  }
  const text: Array<string> = [];
  const images: NonNullable<Output['images']> = [];
  if ('content' in bounded && Array.isArray(bounded.content)) {
    const blocks: ReadonlyArray<unknown> = bounded.content;
    for (const block of blocks) {
      if (typeof block !== 'object' || block === null || !('type' in block)) {
        continue;
      }
      if (block.type === 'text' && 'text' in block && typeof block.text === 'string') {
        text.push(block.text);
      } else if (block.type === 'image' && 'url' in block && typeof block.url === 'string' && 'mimeType' in block && typeof block.mimeType === 'string') {
        images.push({ url: block.url, mimeType: block.mimeType });
      }
    }
  }
  const structured = 'structuredContent' in bounded ? bounded.structuredContent : undefined;
  const data = structured ?? ('details' in bounded ? bounded.details : undefined);
  const output: Output = {};
  if (text.length > 0) {
    output.result = text.join('\n');
  }
  if (data !== undefined) {
    output.data = data;
  }
  if (images.length > 0) {
    output.images = images;
  }
  return output;
}

function resultCallSummaries(result: unknown): Array<PimoteCodemodeCall> {
  return typeof result === 'object' && result !== null && 'details' in result ? readCodemodeCallSummaries(result.details) : [];
}

function isModelCall(parentId: string, call: PimoteCodemodeCall): boolean {
  return (call.name === 'models.classify' || call.name === 'models.generateImages') && call.id.startsWith(`${parentId}/${call.name}/`);
}

function isPendingNamespaceCall(parentId: string, call: PimoteCodemodeCall): boolean {
  return call.id.startsWith(`${parentId}/pending/`);
}

/** Live call details belong to a conversation surface, not its transcript. */
export class CodemodeCalls {
  private readonly executions = new Map<string, Execution>();
  private readonly retainedDetails = new Set<CallRecord>();
  private detailBytes = 0;

  constructor(
    private readonly findEntryId: (toolCallId: string) => string | undefined,
    private readonly isRunningCodemode: (toolCallId: string) => boolean,
    private readonly publish: (parentToolCallId: string, row: PimoteCodemodeCall) => void,
  ) {}

  /** Return true when the native tool event is represented by a codemode row instead. */
  capture(event: IncomingSdkEvent): boolean {
    switch (event.type) {
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        return this.captureTool(event);
      case 'agent_end':
        for (const execution of this.executions.values()) {
          if (execution.running) {
            this.complete(execution);
          }
        }
        return false;
      default:
        return false;
    }
  }

  applyPresentation(toolCallId: string, presentation: PimoteSubagentPresentation | null): boolean {
    for (const execution of this.executions.values()) {
      const row = execution.calls.get(toolCallId)?.row;
      if (!row) {
        continue;
      }
      if (row.details) {
        const { presentation: _previous, ...details } = row.details;
        this.replace(execution, { ...row, details: presentation ? { ...details, presentation } : details });
      }
      return true;
    }
    return false;
  }

  runningSnapshot(): Array<PimoteCodemodeExecution> {
    return [...this.executions.values()].flatMap(({ toolCallId, running, calls }) =>
      running && calls.size ? [{ toolCallId, calls: [...calls.values()].map(({ row: { details: _details, ...preview } }) => preview) }] : [],
    );
  }

  snapshot(messages: ReadonlyArray<PimoteAgentMessage>): Array<PimoteCodemodeExecution> {
    if (this.executions.size === 0) {
      return [];
    }
    const owners = new Map<string, string | undefined>();
    for (const message of messages) {
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'tool_call' && block.toolName === 'codemode' && block.toolCallId && this.executions.has(block.toolCallId)) {
            owners.set(block.toolCallId, message.entryId);
          }
        }
      }
    }
    return [...this.executions.values()].flatMap(({ toolCallId, entryId, calls }) =>
      calls.size > 0 && owners.has(toolCallId) && (entryId === undefined || owners.get(toolCallId) === entryId)
        ? [{ toolCallId, calls: [...calls.values()].map(({ row }) => row) }]
        : [],
    );
  }

  /** A branch change can only keep details with a verified transcript owner. */
  forgetUnanchored(): void {
    for (const execution of this.executions.values()) {
      if (execution.entryId === undefined) {
        this.dropExecution(execution);
      }
    }
  }

  private captureTool(event: NativeToolEvent): boolean {
    if (event.parentToolCallId !== undefined) {
      const parent = this.findExecution(event.parentToolCallId);
      if (!parent) {
        return false;
      }
      if (parent.running) {
        this.captureChild(parent, event);
      }
      return true;
    }
    if (event.toolName !== 'codemode') {
      return false;
    }
    if (event.type === 'tool_execution_start') {
      this.begin(event.toolCallId);
    } else {
      const execution = this.findExecution(event.toolCallId);
      if (execution?.running) {
        const summaries = resultCallSummaries(event.type === 'tool_execution_update' ? event.partialResult : event.result);
        for (const call of summaries) {
          this.captureSummary(execution, call);
        }
        if (event.type === 'tool_execution_end') {
          this.complete(execution, summaries);
        }
      }
    }
    return event.type === 'tool_execution_update';
  }

  private findExecution(toolCallId: string): Execution | undefined {
    return this.executions.get(toolCallId) ?? (this.isRunningCodemode(toolCallId) ? this.begin(toolCallId) : undefined);
  }

  private begin(toolCallId: string): Execution {
    const previous = this.executions.get(toolCallId);
    if (previous) {
      this.dropExecution(previous);
    }
    const execution: Execution = { toolCallId, entryId: this.findEntryId(toolCallId), calls: new Map(), running: true };
    this.executions.set(toolCallId, execution);
    return execution;
  }

  private captureSummary(execution: Execution, call: PimoteCodemodeCall): void {
    const previous = execution.calls.get(call.id)?.row;
    if (isPendingNamespaceCall(execution.toolCallId, call)) {
      if (!previous || (previous.status === 'running' && call.status !== 'running')) {
        const row = previous ? { ...previous, status: call.status, durationMs: call.durationMs ?? previous.durationMs } : call;
        this.replace(execution, row);
      }
    } else if (isModelCall(execution.toolCallId, call) && (!previous || previous.status !== call.status || previous.durationMs !== call.durationMs)) {
      this.replace(execution, call);
    }
  }

  private captureChild(execution: Execution, event: NativeToolEvent): void {
    const previous = execution.calls.get(event.toolCallId)?.row;
    if (previous && previous.status !== 'running') {
      return;
    }
    const row: PimoteCodemodeCall = {
      id: event.toolCallId,
      name: event.toolName,
      argsPreview: previous?.argsPreview ?? ('args' in event ? codemodeArgsPreview(event.toolName, event.args) : ''),
      status: event.type === 'tool_execution_end' ? (event.isError ? 'error' : 'ok') : 'running',
    };
    if (event.type === 'tool_execution_end' && event.durationMs !== undefined) {
      row.durationMs = event.durationMs;
    }
    const args: unknown = 'args' in event ? event.args : previous?.details?.args;
    const output = event.type === 'tool_execution_start' ? {} : toolOutput(event.type === 'tool_execution_update' ? event.partialResult : event.result);
    row.details = { args, ...output };
    if (previous?.details?.presentation) {
      row.details.presentation = previous.details.presentation;
    }
    this.replace(execution, row);
  }

  private complete(execution: Execution, summaries: ReadonlyArray<PimoteCodemodeCall> = []): void {
    execution.running = false;
    const saved = new Map(summaries.map((summary) => [summary.id, summary]));
    for (const { row } of execution.calls.values()) {
      const summary = saved.get(row.id);
      if (row.status === 'running' || summary?.status === 'cancelled' || (!row.argsPreview && summary?.argsPreview)) {
        const status = row.status === 'running' ? 'cancelled' : (summary?.status ?? row.status);
        this.replace(execution, { ...row, status, argsPreview: row.argsPreview || (summary?.argsPreview ?? '') });
      }
    }
    const completed = [...this.executions.values()].filter((value) => !value.running);
    for (const old of completed.slice(0, -MAX_RECENT_EXECUTIONS)) {
      this.dropExecution(old);
    }
  }

  private replace(execution: Execution, row: PimoteCodemodeCall): void {
    const previous = execution.calls.get(row.id);
    if (previous) {
      this.releaseDetails(previous);
    }
    const bytes = row.details ? Buffer.byteLength(JSON.stringify(row.details)) : 0;
    const record = { row, bytes };
    execution.calls.set(row.id, record);
    if (bytes > 0) {
      this.retainedDetails.add(record);
      this.detailBytes += bytes;
      for (const old of this.retainedDetails) {
        if (this.detailBytes <= MAX_RETAINED_DETAIL_BYTES) {
          break;
        }
        const { details: _released, ...summary } = old.row;
        old.row = summary;
        this.releaseDetails(old);
      }
    }
    this.publish(execution.toolCallId, row);
  }

  private releaseDetails(record: CallRecord): void {
    if (this.retainedDetails.delete(record)) {
      this.detailBytes -= record.bytes;
    }
  }

  private dropExecution(execution: Execution): void {
    this.executions.delete(execution.toolCallId);
    for (const record of execution.calls.values()) {
      this.releaseDetails(record);
    }
  }
}
