// Concern B: Outbound speak streaming reducer.
//
// Translates the SDK's `message_update.assistantMessageEvent.toolcall_*`
// stream into speechmux WS frames (`token` + `end`) per `speak()` call.
//
// **Single emission path.** The reducer is the *only* code that ever
// produces speak `token` / `end` frames. The SDK's `tool_call` hook
// (which historically returned the full bulk text) does NOT emit
// anything; it only returns the tool-result. This eliminates the
// "double-emit" class of bugs by construction.
//
// Per-block FSM:
//   no entry  + ToolCallStart  → unknown | speak_streaming | not_speak
//                                (depending on partial.content[idx].name)
//   unknown   + ToolCallDelta  → promote (if name now resolved) and
//                                replay delta
//   speak_str + ToolCallDelta  → extractor.write(delta) → emit any
//                                newly-revealed token suffix
//   speak_str + ToolCallEnd    → diff against finalText → emit tail + end
//   no entry  + ToolCallEnd    → emit (token + end) using the
//                                authoritative final args (covers
//                                providers that don't stream tool args)
//   not_speak | speak_ended    → no-op
//
// **Reset trigger:** the SDK `message_start` event for `role==='assistant'`
// clears the entire blocks map. This is the bug fix for the leak that
// stranded the previous implementation: it watched the wrong event
// (`assistantMessageEvent.start`, which never fires inside
// `message_update`).
//
// **No closures.** Block fields are fully immutable — every transition
// produces a fresh block. The `TextExtractor` referenced by a
// `speak_streaming` block is the one piece of mutable state, and that
// mutation is encapsulated; the reducer only ever reads it via
// `extractor.currentText()`. The block reference is preserved across
// `toolcall_delta` events that don't change the block's `kind`, so the
// extractor's accumulated text persists correctly.

import type { Event, PartialAssistantMessage, PartialContentBlock, ToolCallEnded } from '../events.js';
import type { BlockState, MessageStreamState } from '../state.js';
import type { OutgoingFrame } from '../../speechmux-client.js';
import { TextExtractor } from '../text-extractor.js';

export interface StreamingResult {
  next: MessageStreamState;
  /** Frames produced by this step, in emission order. The lifecycle
   *  layer decides whether to forward to the wire or buffer. */
  frames: Array<OutgoingFrame>;
  /**
   * Speak toolCallIds whose `end` frame was emitted in this step (in
   * order). The dispatcher folds the *latest* into
   * `RuntimeState.lastEmittedSpeakId` so the walkback reducer has a
   * fallback target until rollback identifies the audible block.
   */
  endedSpeakIds: Array<string>;
}

const noFrames = (next: MessageStreamState): StreamingResult => ({
  next,
  frames: [],
  endedSpeakIds: [],
});

export function reduceStreaming(prev: MessageStreamState, event: Event): StreamingResult {
  switch (event.type) {
    case 'eb:activate':
      return noFrames({ blocks: new Map(), interrupted: false });

    case 'sdk:message_start':
      // A tool continuation can start before the user's steer is delivered.
      return noFrames({ ...prev, blocks: new Map() });

    case 'sdk:voice_input_delivered':
      return noFrames({ ...prev, interrupted: false });

    case 'sdk:custom_run':
      return noFrames(prev.interrupted === 'until_fresh_run' ? { ...prev, interrupted: false } : prev);

    case 'ws:incoming': {
      // Noise can fence unsolicited speech without producing a new utterance.
      // Only a new run, not another tool round of the old run, may resume it.
      const interrupted = event.frame.type === 'abort' && event.frame.reason === 'user_speaking' ? 'until_fresh_run' : 'until_input';
      return noFrames({ ...prev, interrupted, pendingFloorRelease: undefined });
    }

    case 'sdk:toolcall_start':
      if (prev.interrupted) {
        return noFrames(prev);
      }
      return noFrames(setBlock(prev, event.contentIndex, blockFromPartial(event.contentIndex, event.partial)));

    case 'sdk:toolcall_delta':
      if (prev.interrupted) {
        return noFrames(prev);
      }
      return reduceDelta(prev, event.contentIndex, event.delta, event.partial);

    case 'sdk:toolcall_end':
      if (prev.interrupted) {
        return noFrames(prev);
      }
      return reduceEnd(prev, event.contentIndex, event.toolCall);

    case 'sdk:agent_settled':
      if (!prev.pendingFloorRelease) {
        return noFrames(prev);
      }
      return {
        next: { ...prev, pendingFloorRelease: undefined },
        frames: [prev.pendingFloorRelease],
        endedSpeakIds: [],
      };

    case 'sdk:agent_end':
      if (prev.interrupted) {
        return noFrames(prev);
      }
      // Surface a harness-side error to speechmux.
      return event.error ? { next: { ...prev, pendingFloorRelease: undefined }, frames: [{ type: 'error', message: event.error }], endedSpeakIds: [] } : noFrames(prev);

    default:
      return noFrames(prev);
  }
}

function reduceDelta(prev: MessageStreamState, idx: number, delta: string, partial: PartialAssistantMessage): StreamingResult {
  let entry = prev.blocks.get(idx) ?? blockFromPartial(idx, partial);
  if (entry.kind === 'unknown') {
    entry = promoteUnknown(entry, idx, partial);
  }

  if (entry.kind !== 'speak_streaming') {
    return noFrames(setBlock(prev, idx, entry));
  }
  // Mutating the extractor here is internal to the extractor object;
  // the reducer treats the extractor reference as opaque.
  entry.extractor.write(delta);

  const text = entry.extractor.currentText();
  if (text.length <= entry.emittedLength) {
    // No growth — keep the existing block reference (the extractor
    // identity is preserved). We still must rewrite the map if the
    // block was synthesized/promoted above; setBlock handles that.
    return noFrames(setBlock(prev, idx, entry));
  }
  const fragment = text.slice(entry.emittedLength);
  const advanced: BlockState = {
    kind: 'speak_streaming',
    toolCallId: entry.toolCallId,
    extractor: entry.extractor,
    emittedLength: text.length,
  };
  return {
    next: setBlock(prev, idx, advanced),
    frames: [tokenFrame(fragment, entry.toolCallId)],
    endedSpeakIds: [],
  };
}

function reduceEnd(prev: MessageStreamState, idx: number, tc: ToolCallEnded): StreamingResult {
  const finalText = readFinalText(tc);
  const toolName = typeof tc.name === 'string' ? tc.name : null;
  const toolCallId = typeof tc.id === 'string' ? tc.id : null;
  const entry = prev.blocks.get(idx);

  if (entry?.kind === 'not_speak' || entry?.kind === 'speak_ended') {
    return noFrames(prev);
  }
  // Some providers only identify the tool (or send any arguments) at end.
  const streaming = entry?.kind === 'speak_streaming' ? entry : undefined;
  if (!streaming && (toolName !== 'speak' || !finalText)) {
    return noFrames(setBlock(prev, idx, { kind: 'not_speak' }));
  }

  const resolvedId = streaming?.toolCallId ?? toolCallId;
  const next = setBlock(prev, idx, { kind: 'speak_ended', toolCallId: resolvedId });
  const emitted = streaming?.emittedLength ?? 0;
  if (!emitted && !finalText) {
    return noFrames(next);
  }
  const frames: Array<OutgoingFrame> = [];
  if (finalText.length > emitted) {
    frames.push(tokenFrame(finalText.slice(emitted), resolvedId));
  }
  frames.push(endFrame(resolvedId));
  // An intermediate end closes the block, not the whole reply.
  return {
    next: { ...next, pendingFloorRelease: resolvedId === null ? { type: 'floor_released' } : { type: 'floor_released', speak_id: resolvedId } },
    frames,
    endedSpeakIds: resolvedId === null ? [] : [resolvedId],
  };
}

/** Construct an outgoing `token` frame, attaching speak_id when known. */
function tokenFrame(text: string, toolCallId: string | null): OutgoingFrame {
  return toolCallId === null ? { type: 'token', text } : { type: 'token', text, speak_id: toolCallId };
}

/** Construct an outgoing `end` frame, attaching speak_id when known. */
function endFrame(toolCallId: string | null): OutgoingFrame {
  return toolCallId === null ? { type: 'end' } : { type: 'end', speak_id: toolCallId };
}

function setBlock(state: MessageStreamState, idx: number, block: BlockState): MessageStreamState {
  // Cheap aliasing check: if the block reference is identical and
  // already present at this index, skip the Map allocation. Lets
  // toolcall_delta steps that don't change anything stay zero-alloc.
  if (state.blocks.get(idx) === block) {
    return state;
  }
  const blocks = new Map(state.blocks);
  blocks.set(idx, block);
  return { ...state, blocks };
}

/** Toolcall id of the speak() block currently mid-stream (if any). The most
 *  likely walkback target when speechmux's frame omits a speak_id: an in-flight
 *  speak hasn't emitted its `end`, so it isn't in `lastEmittedSpeakId` yet. */
export function currentStreamingSpeakId(message: MessageStreamState): string | null {
  for (const block of message.blocks.values()) {
    if (block.kind === 'speak_streaming' && block.toolCallId) {
      return block.toolCallId;
    }
  }
  return null;
}

function partialBlock(partial: PartialAssistantMessage, idx: number): PartialContentBlock | undefined {
  const c: unknown = partial?.content;
  if (!Array.isArray(c)) {
    return undefined;
  }
  const b: unknown = c[idx];
  if (b && typeof b === 'object') {
    return b;
  }
  return undefined;
}

function readFinalText(tc: ToolCallEnded): string {
  const a = tc.arguments;
  if (a && typeof a === 'object') {
    const t = (a as { text?: unknown }).text;
    if (typeof t === 'string') {
      return t;
    }
  }
  return '';
}

/** Build the initial block state from the partial carried on
 *  toolcall_start (or the first delta, when start is missing). */
function blockFromPartial(idx: number, partial: PartialAssistantMessage): BlockState {
  const pb = partialBlock(partial, idx);
  const name = pb?.name;
  const id = typeof pb?.id === 'string' ? pb.id : null;
  if (typeof name !== 'string') {
    return { kind: 'unknown' };
  }
  if (name === 'speak') {
    return makeSpeakStreaming(id);
  }
  return { kind: 'not_speak' };
}

/** Late name resolution for an `unknown` block. */
function promoteUnknown(block: BlockState, idx: number, partial: PartialAssistantMessage): BlockState {
  if (block.kind !== 'unknown') {
    return block;
  }
  const pb = partialBlock(partial, idx);
  const name = pb?.name;
  const id = typeof pb?.id === 'string' ? pb.id : null;
  if (typeof name !== 'string') {
    return block;
  }
  if (name === 'speak') {
    return makeSpeakStreaming(id);
  }
  return { kind: 'not_speak' };
}

function makeSpeakStreaming(toolCallId: string | null): BlockState {
  return {
    kind: 'speak_streaming',
    toolCallId,
    extractor: new TextExtractor(),
    emittedLength: 0,
  };
}
