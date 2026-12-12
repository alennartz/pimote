import type { PimoteAgentMessage, PimoteMessageContent, PimoteSubagentPresentation, PresentationPatchOp, PresentationUpdateEvent, StreamingMessage } from '@pimote/shared';
import { isObject } from './wire-guards.js';

type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject;
interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** The transcript a presentation update can land in. */
export interface PresentationTarget {
  messages: Array<PimoteAgentMessage>;
  streamingMessage: StreamingMessage | null;
}

const presentationStates: ReadonlySet<unknown> = new Set(['active', 'complete', 'error', 'aborted']);

/** Copy a wire value into plain JSON. Returns undefined for anything JSON cannot hold. */
function parseJson(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const items: Array<JsonValue> = [];
    for (const item of value as ReadonlyArray<unknown>) {
      const parsed = parseJson(item);
      if (parsed === undefined) {
        return undefined;
      }
      items.push(parsed);
    }
    return items;
  }
  if (typeof value === 'object') {
    const entries: Array<[string, JsonValue]> = [];
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) {
        continue;
      }
      const parsed = parseJson(item);
      if (parsed === undefined) {
        return undefined;
      }
      entries.push([key, parsed]);
    }
    return Object.fromEntries(entries);
  }
  return undefined;
}

function isJsonArray(value: JsonValue): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function isJsonObject(value: JsonValue | PimoteSubagentPresentation | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPresentation(value: JsonValue | undefined): value is PimoteSubagentPresentation {
  return (
    isObject(value) &&
    'kind' in value &&
    typeof value.kind === 'string' &&
    'state' in value &&
    presentationStates.has(value.state) &&
    'path' in value &&
    Array.isArray(value.path) &&
    value.path.every((part) => typeof part === 'string') &&
    'data' in value &&
    isObject(value.data) &&
    'operation' in value.data &&
    typeof value.data.operation === 'string'
  );
}

type LeafWrite = (current: JsonValue | undefined) => JsonValue | undefined;

/** Write one leaf through a copied path. Returns undefined when the path does not resolve. */
function writePath(root: JsonValue, path: ReadonlyArray<string | number>, write: LeafWrite): JsonValue | undefined {
  const [key, ...rest] = path;
  if (isJsonArray(root)) {
    if (typeof key !== 'number' || !Number.isInteger(key) || key < 0) {
      return undefined;
    }
    const last = rest.length === 0;
    if (key > root.length || (!last && key === root.length)) {
      return undefined;
    }
    const child = root[key];
    const written = last ? write(child) : child === undefined ? undefined : writePath(child, rest, write);
    if (written === undefined) {
      return undefined;
    }
    const next = [...root];
    next[key] = written;
    return next;
  }
  if (isJsonObject(root) && typeof key === 'string') {
    const child = Object.hasOwn(root, key) ? root[key] : undefined;
    const written = rest.length === 0 ? write(child) : child === undefined ? undefined : writePath(child, rest, write);
    return written === undefined ? undefined : { ...root, [key]: written };
  }
  return undefined;
}

function applyOp(presentation: JsonValue, op: PresentationPatchOp): JsonValue | undefined {
  if (op.path.length === 0) {
    return undefined;
  }
  if (op.op === 'set') {
    const value = parseJson(op.value);
    return value === undefined ? undefined : writePath(presentation, op.path, () => value);
  }
  return writePath(presentation, op.path, (current) => (typeof current === 'string' ? current + op.text : undefined));
}

/**
 * The block's next presentation after one update, or `undefined` to render it
 * natively. Returns `null` when the update does not apply to `current`.
 */
export function nextPresentation(
  current: PimoteSubagentPresentation | undefined,
  update: Pick<PresentationUpdateEvent, 'presentation' | 'ops'>,
): PimoteSubagentPresentation | undefined | null {
  if (update.presentation === undefined && update.ops === undefined) {
    return undefined;
  }
  const base = update.presentation ?? current;
  if (base === undefined) {
    return null;
  }
  if (update.ops === undefined || update.ops.length === 0) {
    return base;
  }
  // writePath copies only along each touched path (structural sharing), so we
  // do not need to deep-clone the entire presentation via parseJson(base).
  let value: JsonValue | undefined = isJsonObject(base) ? base : undefined;
  for (const op of update.ops) {
    if (value === undefined) {
      return null;
    }
    value = applyOp(value, op);
  }
  return isPresentation(value) ? value : null;
}

function toolCallIndex(content: ReadonlyArray<PimoteMessageContent>, toolCallId: string): number {
  return content.findIndex((block) => block.type === 'tool_call' && block.toolCallId === toolCallId);
}

function withPresentation(block: PimoteMessageContent, presentation: PimoteSubagentPresentation | undefined): PimoteMessageContent {
  if (block.type !== 'tool_call') {
    return block;
  }
  const { presentation: _previous, ...rest } = block;
  return presentation === undefined ? rest : { ...rest, presentation };
}

/** Find the latest committed occurrence. Providers can reuse IDs in later turns. */
function locateToolCall(messages: ReadonlyArray<PimoteAgentMessage>, toolCallId: string): { messageIndex: number; contentIndex: number } | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message.role === 'assistant') {
      const contentIndex = toolCallIndex(message.content, toolCallId);
      if (contentIndex >= 0) {
        return { messageIndex, contentIndex };
      }
    }
  }
  return undefined;
}

/**
 * Apply one `presentation_update` to the tool call it names: the streaming
 * message first, then committed rows. Writes a replacement block back into
 * `target`. Returns false when the call is unknown or the update does not apply.
 */
export function applyPresentationUpdate(target: PresentationTarget, event: Pick<PresentationUpdateEvent, 'toolCallId' | 'presentation' | 'ops'>): boolean {
  const streaming = target.streamingMessage;
  const streamingIndex = streaming ? toolCallIndex(streaming.content, event.toolCallId) : -1;
  if (streaming && streamingIndex >= 0) {
    const block = streaming.content[streamingIndex];
    const presentation = nextPresentation(block.type === 'tool_call' ? block.presentation : undefined, event);
    if (presentation === null) {
      return false;
    }
    streaming.content[streamingIndex] = withPresentation(block, presentation);
    return true;
  }
  const location = locateToolCall(target.messages, event.toolCallId);
  if (!location) {
    return false;
  }
  const message = target.messages[location.messageIndex];
  const block = message.content[location.contentIndex];
  const presentation = nextPresentation(block.type === 'tool_call' ? block.presentation : undefined, event);
  if (presentation === null) {
    return false;
  }
  message.content[location.contentIndex] = withPresentation(block, presentation);
  return true;
}
