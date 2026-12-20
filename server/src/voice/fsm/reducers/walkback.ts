// Concern C: Walkback / context rewrite reducer.
//
// When speechmux signals barge-in (abort or rollback), we mark walkback
// `pending` with the speak's `targetSpeakToolCallId`. The toolCallId
// comes from the wire frame's `speak_id` (echoed by speechmux from the
// chunk that was actively playing) when present; otherwise we fall back
// to the runtime-tracked `lastEmittedSpeakId`.
//
// On every `sdk:context` event we run `walkBack(...)`:
//   - idle → just strip trailing aborted-empty assistants.
//   - pending → strip + rewrite the targeted speak block to `heardText`,
//               remove later speech but preserve other work.
//
// The previous design captured the in-flight assistant message snapshot
// and used string-prefix accumulation across content blocks to identify
// what was heard. That broke whenever a turn had multiple speak()
// calls or whenever the snapshot was stale. The id-based design has no
// such ambiguity.

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Action } from '../actions.js';
import type { Event } from '../events.js';
import type { LifecycleState, RuntimeState, WalkbackState } from '../state.js';
import { VOICE_INTERRUPT_CUSTOM_TYPE } from '../../../../../shared/dist/index.js';
import type { VoiceInterruptEntryData } from '../../../../../shared/dist/index.js';
import { walkBack } from '../../walk-back.js';

export interface WalkbackResult {
  next: WalkbackState;
  actions: Array<Action>;
}

/** Context the walkback reducer needs beyond its own state. */
export interface WalkbackContext {
  /** Speak whose `end` frame was most recently emitted (back-compat fallback). */
  lastEmittedSpeakId: string | null;
  /** Speak currently mid-stream, if any — the likeliest interrupt target when
   *  the frame omits a speak_id, since it hasn't ended (so isn't lastEmitted). */
  currentStreamingSpeakId: string | null;
  lifecycleKind: LifecycleState['kind'];
  awaitingVoiceInput: boolean;
}

/** Resolve which speak() id to walk back to. Prefers what speechmux echoes;
 *  then the in-flight speak; then the last fully-emitted one. Returns null if
 *  none is available (skip the rewrite). */
function resolveTarget(frameSpeakId: string | undefined, ctx: WalkbackContext): string | null {
  return frameSpeakId ?? ctx.currentStreamingSpeakId ?? ctx.lastEmittedSpeakId;
}

export function reduceWalkback(prev: WalkbackState, event: Event, ctx: WalkbackContext): WalkbackResult {
  switch (event.type) {
    case 'ws:incoming': {
      const f = event.frame;
      if (f.type === 'user') {
        return { next: prev, actions: [] };
      }
      // `session_closed` is a session-level teardown signal, not a turn-level
      // barge-in. Deactivation handles session end; treating it as a barge-in
      // would record a spurious interrupt entry and walk the
      // last spoken turn back to empty text — truncating the assistant's final
      // utterance out of the persisted history that survives into text mode.
      // Ignore it here; the streaming reducer's `interrupted` latch already
      // stops further token emission.
      if (f.type === 'abort' && f.reason === 'session_closed') {
        return { next: prev, actions: [] };
      }
      // Only honour barge-in (abort/rollback) while a call is live. A frame
      // arriving when dormant (e.g. in flight during teardown, or from a
      // just-discarded client) must not rewrite an unrelated text-mode turn.
      if (ctx.lifecycleKind !== 'active' && ctx.lifecycleKind !== 'activating') {
        return { next: prev, actions: [] };
      }

      const heardText = f.type === 'rollback' ? f.heard_text : '';
      const data: VoiceInterruptEntryData = {
        heard_text: heardText,
        kind: f.type === 'rollback' ? 'rollback' : 'abort',
      };
      const target = resolveTarget((f as { speak_id?: string }).speak_id, ctx);

      const actions: Array<Action> = [{ kind: 'append_custom_entry', customType: VOICE_INTERRUPT_CUSTOM_TYPE, data }];

      if (target === null) {
        // No target available → can't rewrite. Just record the
        // interrupt entry; the next sdk:context will only strip
        // aborted-empty assistants.
        return { next: { kind: 'idle' }, actions };
      }

      return {
        next: { kind: 'pending', heardText, targetSpeakToolCallId: target },
        actions,
      };
    }

    case 'sdk:context': {
      // The old run can make more requests before it consumes the steer.
      // Save the one-shot rewrite for the request that includes the caller.
      if (ctx.awaitingVoiceInput && prev.kind === 'pending') {
        return { next: prev, actions: [] };
      }
      const rollback = prev.kind === 'pending' ? { heardText: prev.heardText, targetSpeakToolCallId: prev.targetSpeakToolCallId } : null;
      const rewritten: Array<AgentMessage> = walkBack({
        messages: event.messages,
        rollback,
      });
      if (rewritten === event.messages) {
        return {
          next: prev.kind === 'idle' ? prev : { kind: 'idle' },
          actions: [],
        };
      }
      return {
        next: { kind: 'idle' },
        actions: [{ kind: 'rewrite_context', messages: rewritten }],
      };
    }

    case 'ws:open_failed':
    case 'ws:disconnected':
    case 'eb:deactivate':
      return { next: { kind: 'idle' }, actions: [] };

    default:
      return { next: prev, actions: [] };
  }
}

export function applyWalkbackResult(prev: RuntimeState, r: WalkbackResult): RuntimeState {
  return { ...prev, walkback: r.next };
}
