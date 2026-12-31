import type {
  ExtensionUiResponseCommand,
  ExtensionUiResponseValue,
  MessageUpdateEvent,
  PimoteEvent,
  PimoteConversationEvent,
  PimoteUsage,
  SubagentBoardsEvent,
} from '../../shared/dist/index.js';
import type { EventSocket, ManagedSlot, ConversationObserver } from './conversation-manager.js';
import type { SubagentHostEvent } from './subagent-host.js';
import type { QuestionOutcome } from '@pimote/sdk';
import { transcriptEvent } from './transcript-event.js';
import { SharedQuestion } from './shared-question.js';

const LIVE_BATCH_DELAY_MS = 16;
const MAX_LIVE_BATCH_EVENTS = 128;

interface QueuedObserverEvent {
  slot?: ManagedSlot;
  observer?: ConversationObserver;
  event: PimoteEvent;
}

interface LiveEventBatch {
  timer: ReturnType<typeof setTimeout>;
  entries: Array<QueuedObserverEvent>;
}

const pendingBatches = new WeakMap<EventSocket, LiveEventBatch>();

function isStreamingConversationEvent(event: PimoteEvent): event is PimoteConversationEvent {
  return event.type === 'message_update' || event.type === 'tool_execution_update' || event.type === 'bash_execution_update' || event.type === 'presentation_update';
}

function isStreamingEvent(event: PimoteEvent): boolean {
  if (isStreamingConversationEvent(event)) {
    return true;
  }
  if (event.type === 'subagent_view_event') {
    return isStreamingConversationEvent(event.event);
  }
  return false;
}

function sameUsage(left: PimoteUsage | undefined, right: PimoteUsage | undefined): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.totalTokens === right.totalTokens &&
    left.cacheWrite1h === right.cacheWrite1h &&
    left.reasoning === right.reasoning &&
    left.cost.input === right.cost.input &&
    left.cost.output === right.cost.output &&
    left.cost.cacheRead === right.cost.cacheRead &&
    left.cost.cacheWrite === right.cost.cacheWrite &&
    left.cost.total === right.cost.total
  );
}

function canCoalesceMessageUpdate(previous: PimoteEvent, next: PimoteEvent): previous is MessageUpdateEvent {
  if (previous.type !== 'message_update' || next.type !== 'message_update') {
    return false;
  }
  if (previous.subtype !== 'delta' || next.subtype !== 'delta') {
    return false;
  }
  if (
    previous.conversationId !== next.conversationId ||
    previous.contentIndex !== next.contentIndex ||
    previous.content.type !== next.content.type ||
    previous.toolCallId !== next.toolCallId ||
    previous.toolName !== next.toolName
  ) {
    return false;
  }
  return next.usage === undefined || sameUsage(previous.usage, next.usage);
}

function coalesceBatchEvents(entries: ReadonlyArray<QueuedObserverEvent>): Array<PimoteEvent> {
  const events: Array<PimoteEvent> = [];
  for (const { event } of entries) {
    const lastIndex = events.length - 1;
    const previous = lastIndex >= 0 ? events[lastIndex] : undefined;
    if (previous && canCoalesceMessageUpdate(previous, event) && event.type === 'message_update') {
      const merged: MessageUpdateEvent = {
        ...previous,
        cursor: Math.max(previous.cursor, event.cursor),
        timestamp: event.timestamp,
        content: {
          ...previous.content,
          text: previous.content.text + event.content.text,
        },
      };
      events[lastIndex] = merged;
    } else {
      events.push(event);
    }
  }
  return events;
}

function flushLiveBatch(socket: EventSocket): void {
  const batch = pendingBatches.get(socket);
  if (!batch) {
    return;
  }
  clearTimeout(batch.timer);
  pendingBatches.delete(socket);
  if (socket.readyState !== 1) {
    return;
  }

  // An observer can detach during the 16ms window. Do not send its queued
  // transcript deltas after the detach has taken effect.
  const entries = batch.entries.filter(({ slot, observer }) => !slot || !observer || slot.observers.get(observer.clientId) === observer);
  if (entries.length === 0) {
    return;
  }

  const events = coalesceBatchEvents(entries);
  try {
    socket.send(JSON.stringify({ type: 'event_batch', events }));
    for (const { observer, event } of entries) {
      if (observer && 'cursor' in event && typeof event.cursor === 'number') {
        observer.cursor = Math.max(observer.cursor, event.cursor);
      }
    }
  } catch {
    // WebSocket send failed — leave cursors behind so reconnect replays.
  }
}

/** Flush any pending streaming batch and send a pre-serialized non-streaming event. */
export function sendRawEvent(socket: EventSocket, serialized: string): boolean {
  if (socket.readyState !== 1) {
    return false;
  }
  flushLiveBatch(socket);
  try {
    socket.send(serialized);
    return true;
  } catch {
    return false;
  }
}

/** Batch one event for an observer socket, including an owned child view. */
export function sendBatchedEvent(socket: EventSocket, event: PimoteEvent): boolean {
  if (socket.readyState !== 1) {
    return false;
  }
  if (isStreamingEvent(event)) {
    queueLiveEventEntry(socket, { event });
    return true;
  }
  flushLiveBatch(socket);
  try {
    socket.send(JSON.stringify(event));
    return true;
  } catch {
    return false;
  }
}

function queueLiveEventEntry(socket: EventSocket, entry: QueuedObserverEvent): void {
  let batch = pendingBatches.get(socket);
  if (!batch) {
    batch = { entries: [], timer: setTimeout(() => flushLiveBatch(socket), LIVE_BATCH_DELAY_MS) };
    pendingBatches.set(socket, batch);
  }
  batch.entries.push(entry);
  if (batch.entries.length >= MAX_LIVE_BATCH_EVENTS) {
    flushLiveBatch(socket);
  }
}

function deliverObserverEvent(slot: ManagedSlot, observer: ConversationObserver, event: PimoteEvent, serialized?: string, bypassGate = false): boolean {
  if (slot.observers.get(observer.clientId) !== observer || observer.ws.readyState !== 1) {
    return false;
  }
  if (observer.deliver && !bypassGate) {
    return observer.deliver(event);
  }
  if (observer.windowed && event.type === 'presentation_update' && event.final) {
    return true;
  }
  if (isStreamingEvent(event)) {
    queueLiveEventEntry(observer.ws, { slot, observer, event });
    return true;
  }

  flushLiveBatch(observer.ws);
  try {
    const payload = observer.windowed && slot.conversationSurface ? transcriptEvent(event, slot.conversationSurface.history) : event;
    observer.ws.send(payload === event && serialized !== undefined ? serialized : JSON.stringify(payload));
    if ('cursor' in event && typeof event.cursor === 'number') {
      observer.cursor = event.cursor;
    }
    return true;
  } catch {
    return false;
  }
}

/** An empty directory clears boards when a provider disappears. */
export function makeSubagentBoardsEvent(slot: ManagedSlot): SubagentBoardsEvent {
  return { type: 'subagent_boards', conversationId: slot.conversationState.id, boards: slot.subagentHost?.boards?.list() ?? [] };
}

/** Directories are replaced on reconnect. Individual posts and topology changes replay in order. */
export function publishSubagentEvent(slot: ManagedSlot, event: SubagentHostEvent): void {
  if (event.kind === 'changed') {
    sendSlotEvent(slot, makeSubagentBoardsEvent(slot));
  } else {
    slot.conversationState.eventBuffer.appendSubagentEvent(event, slot.conversationState.id, (mapped) => sendSlotEvent(slot, mapped));
  }
}

/** Send one event to an attached observer. */
export function sendObserverEvent(slot: ManagedSlot, observer: ConversationObserver, event: PimoteEvent, bypassGate = false): boolean {
  return deliverObserverEvent(slot, observer, event, undefined, bypassGate);
}

/** Send one conversation event to every live observer. */
export function sendSlotEvent(slot: ManagedSlot, event: PimoteEvent, options?: { exceptClientId?: string }): void {
  if (slot.observers.size === 0) {
    return;
  }
  const exceptClientId = options?.exceptClientId;
  if (exceptClientId !== undefined && slot.observers.size === 1 && slot.observers.has(exceptClientId)) {
    return;
  }
  let serialized: string | undefined;
  for (const observer of slot.observers.values()) {
    if (observer.clientId !== exceptClientId) {
      if (!observer.windowed && !isStreamingEvent(event)) {
        serialized ??= JSON.stringify(event);
      }
      deliverObserverEvent(slot, observer, event, serialized);
    }
  }
}

export function connectedSlotUsers(slot: ManagedSlot): ReadonlyArray<string> {
  return [...slot.observers.values()].flatMap((observer) => (observer.ws.readyState === 1 && observer.username ? [observer.username] : []));
}

export interface PendingQuestionOptions {
  choices: ReadonlyArray<string>;
  captureOutcome: (outcome: QuestionOutcome) => void;
}

/** Create a pending promise for a UI dialog response. Stores the request event for replay on reconnect. */
export function waitForSlotUiResponse(
  slot: ManagedSlot,
  requestId: string,
  requestEvent: PimoteEvent,
  questionOptions?: PendingQuestionOptions,
): Promise<ExtensionUiResponseValue> {
  const question =
    requestEvent.type === 'extension_ui_request' && questionOptions
      ? new SharedQuestion(
          questionOptions.choices,
          () => connectedSlotUsers(slot),
          (question) => {
            slot.conversationState.rotationInputChanged?.();
            for (const observer of slot.observers.values()) {
              sendObserverEvent(slot, observer, { ...requestEvent, question: question.snapshot(observer.username) });
            }
          },
          (value, answeredBy, outcome) => {
            if (outcome) {
              questionOptions.captureOutcome(outcome);
            }
            dismissSlotUi(slot, requestId, value, { answeredBy });
          },
        )
      : undefined;
  return new Promise<ExtensionUiResponseValue>((resolve) => {
    slot.conversationState.pendingUiResponses.set(requestId, {
      event: requestEvent,
      question,
      resolve(value) {
        question?.close();
        resolve(value);
      },
    });
    slot.conversationState.rotationInputChanged?.();
  });
}

export function dismissSlotUi(
  slot: ManagedSlot,
  requestId: string,
  value: ExtensionUiResponseValue,
  { exceptClientId, answeredBy }: { exceptClientId?: string; answeredBy?: ReadonlyArray<string> } = {},
): void {
  const pending = slot.conversationState.pendingUiResponses.get(requestId);
  if (!pending) {
    return;
  }
  slot.conversationState.pendingUiResponses.delete(requestId);
  pending.resolve(value);
  sendSlotEvent(slot, { type: 'extension_ui_resolved', conversationId: slot.conversationState.id, requestId }, { exceptClientId });
  if (answeredBy?.length) {
    slot.conversationState.rotationDispatch?.(answeredBy);
  }
  slot.conversationState.rotationInputChanged?.();
}

export function respondToSlotUi(slot: ManagedSlot, command: ExtensionUiResponseCommand, clientId: string, attachedUsername?: string): 'answered' | undefined {
  const { requestId, cancelled, confirmed, value } = command;
  const pending = slot.conversationState.pendingUiResponses.get(requestId);
  if (!pending) {
    return;
  }
  if (attachedUsername === undefined) {
    throw new Error('Open the conversation before responding to this question');
  }
  if (pending.question) {
    return pending.question.respond(command, attachedUsername);
  }
  const confirm = pending.event.type === 'extension_ui_request' && pending.event.method === 'confirm';
  if (cancelled) {
    dismissSlotUi(slot, requestId, confirm ? false : undefined, { exceptClientId: clientId });
    return;
  }
  if (confirm ? typeof confirmed !== 'boolean' : typeof value !== 'string') {
    throw new Error('Invalid dialog response');
  }
  dismissSlotUi(slot, requestId, confirm ? confirmed : value, { exceptClientId: clientId, answeredBy: [attachedUsername] });
  return 'answered';
}

/** Resolve all pending UI responses with undefined. Used on abort, conversation close, or conversation reset. */
export function resolveAllSlotPendingUi(slot: ManagedSlot): void {
  const requestIds = [...slot.conversationState.pendingUiResponses.keys()];
  for (const [, pending] of slot.conversationState.pendingUiResponses) {
    pending.resolve(undefined);
  }
  slot.conversationState.pendingUiResponses.clear();
  if (requestIds.length) {
    slot.conversationState.rotationInputChanged?.();
  }
  for (const requestId of requestIds) {
    sendSlotEvent(slot, { type: 'extension_ui_resolved', conversationId: slot.conversationState.id, requestId });
  }
}

/** Re-send all pending UI request events to the current client. Called on reconnect to recover lost dialogs. */
export function replaySlotPendingUiRequests(slot: ManagedSlot, send: (event: PimoteEvent) => void, username?: string): void {
  for (const { event, question } of slot.conversationState.pendingUiResponses.values()) {
    send(question && event.type === 'extension_ui_request' ? { ...event, question: question.snapshot(username) } : event);
  }
}
