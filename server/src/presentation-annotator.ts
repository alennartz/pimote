import type { AgentPath, SubagentJsonObject, SubagentJsonValue, SubagentPresentation, SubagentPresenters, SubagentToolExecution } from '@pimote/sdk/subagents';
import type { PimoteAgentMessage, PimoteMessageContent, PresentationPatchOp, PresentationUpdateEvent, StreamingMessage } from '../../shared/dist/index.js';
import type { IncomingSdkEvent } from './event-buffer.js';

/** Coalescing interval for live presentation updates of one tool call. */
export const PRESENTATION_UPDATE_INTERVAL_MS = 50;

export type PresentationUpdate = Omit<PresentationUpdateEvent, 'type' | 'conversationId' | 'timestamp'>;

export interface PresentationAnnotatorOptions {
  presenters: SubagentPresenters;
  /** Root-relative path of the conversation this surface renders. */
  ownerPath: AgentPath;
  /** Native id of the observed conversation. It changes when a runtime is replaced. */
  conversationId: () => string;
  /** Tool calls the native session executes now. */
  runningToolCallIds: () => ReadonlyArray<string>;
  /** True while the native session runs an agent loop. */
  isStreaming: () => boolean;
  /** Arguments of a call the native session holds, for calls first seen after they started. */
  toolCallArgs: (toolCallId: string) => SubagentJsonObject | undefined;
  emit: (update: PresentationUpdate, current: SubagentPresentation | null) => void;
  intervalMs?: number;
}

/**
 * Adds presenter output to native transcript data and streams presenter
 * changes for calls that are still in flight.
 *
 * It never inserts or removes a row or a block. Committed data is a pure
 * function of the saved entries; live state exists only for calls that have
 * not ended, and is dropped when each call ends.
 */
export interface PresentationAnnotator {
  /** Annotate committed rows. A call pairs with its result in the same list. */
  annotateMessages(messages: ReadonlyArray<PimoteAgentMessage>, allowLive?: boolean): Array<PimoteAgentMessage>;
  annotateStreaming(message: StreamingMessage): StreamingMessage;
  /** Annotate one final message as it commits. */
  commitMessage(message: PimoteAgentMessage): PimoteAgentMessage;
  /** Final card of the call a committed toolResult row answers, or `undefined` when no presenter covers it. */
  commitToolResult(message: PimoteAgentMessage): SubagentPresentation | null | undefined;
  /** True while a call can still change without a buffered event. */
  hasCallsInFlight(): boolean;
  /** Track in-flight calls from one native event. */
  observe(event: IncomingSdkEvent): void;
  /** Send every pending update now, so a snapshot taken next matches what observers hold. */
  flush(): void;
  close(): void;
}

type CallState = {
  readonly toolCallId: string;
  readonly toolName: string;
  args: SubagentJsonObject;
  argsComplete: boolean;
  execution: SubagentToolExecution;
  /** Last presentation sent. `null` after a send of no presentation; `undefined` before the first send. */
  sent: SubagentPresentation | null | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
};

type ToolCallBlock = Extract<PimoteMessageContent, { type: 'tool_call' }>;
type ToolResultBlock = Extract<PimoteMessageContent, { type: 'tool_result' }>;

const MAX_LOGGED_FAILURES = 256;

/** Arguments, details, and presentations reach Pimote as parsed JSON, so a shallow check identifies an object. */
function isObject(value: unknown): value is SubagentJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is SubagentJsonValue {
  return value === null || ['string', 'number', 'boolean', 'object'].includes(typeof value);
}

function jsonArgs(value: unknown): SubagentJsonObject {
  return isObject(value) ? value : {};
}

/** `null` and absent details mean the same thing once saved. */
function jsonDetails(value: unknown): SubagentJsonValue | undefined {
  return value === null || value === undefined || !isJsonValue(value) ? undefined : value;
}

function finished(isError: boolean, details: unknown, text: string): SubagentToolExecution {
  const value = jsonDetails(details);
  const state = isError ? 'error' : 'complete';
  return value === undefined ? { state, text } : { state, details: value, text };
}

function executionFromResult(block: ToolResultBlock): SubagentToolExecution {
  return finished(block.isError === true, block.data, typeof block.result === 'string' ? block.result : '');
}

function running(progress: unknown): SubagentToolExecution {
  const value = jsonDetails(progress);
  return value === undefined ? { state: 'running' } : { state: 'running', progress: value };
}

/** Text of a native tool result, joined the way the transcript mapper joins it. */
function resultText(result: unknown): string {
  if (!isObject(result) || !Array.isArray(result.content)) {
    return '';
  }
  const texts: Array<string> = [];
  for (const block of result.content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.join('\n');
}

function textContent(message: PimoteAgentMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
}

function diffInto(previous: unknown, next: unknown, path: Array<string | number>, ops: Array<PresentationPatchOp>): void {
  if (previous === next) {
    return;
  }
  if (typeof previous === 'string' && typeof next === 'string' && previous.length > 0 && next.startsWith(previous)) {
    ops.push({ op: 'append', path: [...path], text: next.slice(previous.length) });
    return;
  }
  if (isObject(previous) && isObject(next)) {
    const kept = Object.keys(previous).every((key) => previous[key] === undefined || next[key] !== undefined);
    if (kept) {
      for (const key of Object.keys(next)) {
        if (next[key] !== undefined) {
          path.push(key);
          diffInto(previous[key], next[key], path, ops);
          path.pop();
        }
      }
      return;
    }
  }
  if (Array.isArray(previous) && Array.isArray(next) && next.length >= previous.length) {
    for (let index = 0; index < next.length; index++) {
      path.push(index);
      if (index < previous.length) {
        diffInto(previous[index], next[index], path, ops);
      } else {
        ops.push({ op: 'set', path: [...path], value: next[index] });
      }
      path.pop();
    }
    return;
  }
  ops.push({ op: 'set', path: [...path], value: next });
}

function withPresentation(block: ToolCallBlock, presentation: SubagentPresentation | undefined): PimoteMessageContent {
  if (presentation === undefined) {
    if (block.presentation === undefined) {
      return block;
    }
    const { presentation: _removed, ...native } = block;
    return native;
  }
  return { ...block, presentation };
}

/** Patch from what observers hold to the next value, or `undefined` when only a full value fits. */
export function diffPresentation(previous: SubagentPresentation, next: SubagentPresentation): Array<PresentationPatchOp> | undefined {
  const ops: Array<PresentationPatchOp> = [];
  diffInto(previous, next, [], ops);
  // Observers can address the same child with different conversation IDs and paths.
  // Send the typed card when an edit could introduce an address; a patch's
  // untyped replacement value doesn't carry its operation discriminant.
  const addresses = ['await', 'completion', 'delegation', 'resurrect', 'teardown'].includes(next.data.operation);
  const replace = ops.some((op) => {
    if (op.path.length === 0) {
      return true;
    }
    if (!addresses || op.path[0] !== 'data') {
      return false;
    }
    const key = op.path.at(-1);
    return key === 'conversationId' || key === 'cwd' || (op.op === 'set' && typeof op.value === 'object');
  });
  return replace ? undefined : ops;
}

export function createPresentationAnnotator(options: PresentationAnnotatorOptions): PresentationAnnotator {
  const { presenters } = options;
  const interval = options.intervalMs ?? PRESENTATION_UPDATE_INTERVAL_MS;
  const toolNames = new Set(presenters.toolNames);
  const customTypes = new Set(presenters.customTypes);
  const calls = new Map<string, CallState>();
  const loggedFailures = new Set<string>();
  let closed = false;

  const logFailure = (key: string, error: unknown): void => {
    if (loggedFailures.has(key)) {
      return;
    }
    if (loggedFailures.size >= MAX_LOGGED_FAILURES) {
      loggedFailures.clear();
    }
    loggedFailures.add(key);
    console.error(`[PresentationAnnotator] presenter failed for ${key}:`, error);
  };

  const presentCall = (toolCallId: string, toolName: string, args: SubagentJsonObject, argsComplete: boolean, execution: SubagentToolExecution) => {
    try {
      return presenters.presentToolCall({ ownerPath: options.ownerPath, toolName, toolCallId, args, argsComplete, execution });
    } catch (error) {
      logFailure(toolCallId, error);
      return undefined;
    }
  };

  const presentState = (state: CallState) => presentCall(state.toolCallId, state.toolName, state.args, state.argsComplete, state.execution);

  const presentRow = (message: PimoteAgentMessage): ReadonlyArray<SubagentPresentation> | undefined => {
    if (message.role !== 'custom' || message.customType === undefined || !customTypes.has(message.customType)) {
      return undefined;
    }
    const input = { ownerPath: options.ownerPath, customType: message.customType, content: textContent(message) };
    const details = jsonDetails(message.details);
    try {
      return presenters.presentMessage(details === undefined ? input : { ...input, details });
    } catch (error) {
      logFailure(`${message.customType}:${message.entryId ?? ''}`, error);
      return undefined;
    }
  };

  const isCovered = (block: PimoteMessageContent): block is ToolCallBlock =>
    block.type === 'tool_call' && typeof block.toolCallId === 'string' && typeof block.toolName === 'string' && toolNames.has(block.toolName);

  const cancel = (state: CallState): void => {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  };

  const drop = (toolCallId: string): void => {
    const state = calls.get(toolCallId);
    if (state) {
      cancel(state);
      calls.delete(toolCallId);
    }
  };

  const send = (state: CallState, final?: boolean): void => {
    cancel(state);
    if (closed) {
      return;
    }
    const next = presentState(state) ?? null;
    const previous = state.sent;
    state.sent = next;
    if (next === null) {
      if (previous) {
        options.emit({ toolCallId: state.toolCallId, final }, null);
      }
      return;
    }
    const ops = previous ? diffPresentation(previous, next) : undefined;
    if (ops === undefined) {
      options.emit({ toolCallId: state.toolCallId, presentation: next, final }, next);
    } else if (ops.length > 0) {
      options.emit({ toolCallId: state.toolCallId, ops, final }, next);
    }
  };

  const schedule = (state: CallState): void => {
    if (state.timer !== undefined || closed) {
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = undefined;
      send(state);
    }, interval);
  };

  const ensure = (toolCallId: string, toolName: string, args: unknown): CallState | undefined => {
    const existing = calls.get(toolCallId);
    if (existing) {
      return existing;
    }
    if (!toolNames.has(toolName) || closed) {
      return undefined;
    }
    const state: CallState = {
      toolCallId,
      toolName,
      args: jsonArgs(args ?? options.toolCallArgs(toolCallId)),
      argsComplete: false,
      execution: { state: 'pending' },
      sent: undefined,
      timer: undefined,
    };
    calls.set(toolCallId, state);
    return state;
  };

  const annotateMessages = (messages: ReadonlyArray<PimoteAgentMessage>, allowLive = true): Array<PimoteAgentMessage> => {
    // Tool-call IDs can repeat across assistant messages. Pair results within
    // the assistant turn that issued them, never by ID across the transcript.
    const results = new Map<ToolCallBlock, ToolResultBlock>();
    const unanswered = new Map<string, ToolCallBlock>();
    let lastAssistant: PimoteAgentMessage | undefined;
    for (const message of messages) {
      if (message.role === 'assistant') {
        lastAssistant = message;
        unanswered.clear();
      }
      for (const block of message.content) {
        if (block.type === 'tool_call' && typeof block.toolCallId === 'string') {
          unanswered.set(block.toolCallId, block);
        } else if (block.type === 'tool_result' && typeof block.toolCallId === 'string') {
          const call = unanswered.get(block.toolCallId);
          if (call) {
            results.set(call, block);
            unanswered.delete(block.toolCallId);
          }
        }
      }
    }
    const runningIds = new Set(options.runningToolCallIds());
    const streaming = allowLive && options.isStreaming();
    const runningProgress = (toolCallId: string): SubagentToolExecution => {
      try {
        return running(presenters.runningToolProgress({ conversationId: options.conversationId(), toolCallId }));
      } catch (error) {
        logFailure(toolCallId, error);
        return { state: 'running' };
      }
    };
    return messages.map((message) => {
      if (message.role === 'custom') {
        const presentations = presentRow(message);
        return presentations === undefined ? message : { ...message, presentations };
      }
      if (message.role !== 'assistant' || !message.content.some(isCovered)) {
        return message;
      }
      const content = message.content.map((block) => {
        if (!isCovered(block) || block.toolCallId === undefined || block.toolName === undefined) {
          return block;
        }
        const result = results.get(block);
        const inFlight = streaming && message === lastAssistant && !message.aborted && message.errorMessage === undefined;
        let execution: SubagentToolExecution;
        if (result) {
          execution = executionFromResult(result);
        } else if (!inFlight) {
          execution = { state: 'aborted' };
        } else {
          execution = calls.get(block.toolCallId)?.execution ?? (runningIds.has(block.toolCallId) ? runningProgress(block.toolCallId) : { state: 'pending' });
        }
        return withPresentation(block, presentCall(block.toolCallId, block.toolName, jsonArgs(block.args), true, execution));
      });
      return { ...message, content };
    });
  };

  const annotateStreaming = (message: StreamingMessage): StreamingMessage => {
    if (message.role === 'custom') {
      const presentations = presentRow({ ...message });
      return presentations === undefined ? message : { ...message, presentations };
    }
    if (!message.content.some(isCovered)) {
      return message;
    }
    const content = message.content.map((block) => {
      if (!isCovered(block) || block.toolCallId === undefined || block.toolName === undefined) {
        return block;
      }
      const state = calls.get(block.toolCallId);
      return withPresentation(block, state ? presentState(state) : presentCall(block.toolCallId, block.toolName, jsonArgs(block.args), false, { state: 'pending' }));
    });
    return { ...message, content };
  };

  const commitMessage = (message: PimoteAgentMessage): PimoteAgentMessage => {
    if (message.role === 'custom') {
      const presentations = presentRow(message);
      return presentations === undefined ? message : { ...message, presentations };
    }
    if (message.role !== 'assistant' || !message.content.some(isCovered)) {
      return message;
    }
    const ended = message.aborted === true || message.errorMessage !== undefined;
    const content = message.content.map((block) => {
      if (!isCovered(block) || block.toolCallId === undefined || block.toolName === undefined) {
        return block;
      }
      const state = ensure(block.toolCallId, block.toolName, block.args);
      if (!state) {
        return block;
      }
      cancel(state);
      state.args = jsonArgs(block.args);
      state.argsComplete = true;
      if (ended) {
        state.execution = { state: 'aborted' };
      }
      const presentation = presentState(state);
      state.sent = presentation ?? null;
      if (ended) {
        drop(block.toolCallId);
      }
      return withPresentation(block, presentation);
    });
    return { ...message, content };
  };

  const commitToolResult = (message: PimoteAgentMessage): SubagentPresentation | null | undefined => {
    const block = message.content.find((candidate): candidate is ToolResultBlock => candidate.type === 'tool_result');
    if (message.role !== 'toolResult' || !block || typeof block.toolCallId !== 'string') {
      return undefined;
    }
    const state = calls.get(block.toolCallId);
    drop(block.toolCallId);
    const toolName = state?.toolName ?? block.toolName;
    if (closed || typeof toolName !== 'string' || !toolNames.has(toolName)) {
      return undefined;
    }
    const args = options.toolCallArgs(block.toolCallId) ?? state?.args;
    if (args === undefined) {
      return undefined;
    }
    return presentCall(block.toolCallId, toolName, args, true, executionFromResult(block)) ?? null;
  };

  const observe = (event: IncomingSdkEvent): void => {
    if (closed) {
      return;
    }
    switch (event.type) {
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update.type !== 'toolcall_start' && update.type !== 'toolcall_delta' && update.type !== 'toolcall_end') {
          return;
        }
        const block = update.partial.content[update.contentIndex];
        if (!block || block.type !== 'toolCall') {
          return;
        }
        const state = ensure(block.id, block.name, block.arguments);
        if (!state) {
          return;
        }
        state.args = jsonArgs(update.type === 'toolcall_end' ? update.toolCall.arguments : block.arguments);
        state.argsComplete = update.type === 'toolcall_end';
        schedule(state);
        return;
      }
      case 'tool_execution_start': {
        const state = ensure(event.toolCallId, event.toolName, event.args);
        if (state) {
          state.args = jsonArgs(event.args);
          state.argsComplete = true;
          state.execution = { state: 'running' };
          schedule(state);
        }
        return;
      }
      case 'tool_execution_update': {
        const state = ensure(event.toolCallId, event.toolName, event.args);
        if (state) {
          state.argsComplete = true;
          state.execution = running(isObject(event.partialResult) ? event.partialResult.details : undefined);
          schedule(state);
        }
        return;
      }
      case 'tool_execution_end': {
        const state = ensure(event.toolCallId, event.toolName, undefined);
        if (state) {
          state.argsComplete = true;
          state.execution = finished(event.isError === true, isObject(event.result) ? event.result.details : undefined, resultText(event.result));
          send(state, true);
        }
        return;
      }
      case 'agent_settled':
        for (const toolCallId of Array.from(calls.keys())) {
          drop(toolCallId);
        }
        return;
      default:
        return;
    }
  };

  return {
    annotateMessages,
    annotateStreaming,
    commitMessage,
    commitToolResult,
    hasCallsInFlight: () => calls.size > 0,
    observe,
    flush() {
      for (const state of Array.from(calls.values())) {
        if (state.timer !== undefined) {
          send(state);
        }
      }
    },
    close() {
      closed = true;
      for (const state of calls.values()) {
        cancel(state);
      }
      calls.clear();
    },
  };
}
