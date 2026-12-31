// Concern C: Walkback / context rewrite reducer.
//
// Only rollback identifies what played. An abort can also arrive over a
// closing cue, after the caller has already heard the entire reply.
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
  /** Speak whose `end` frame was most recently emitted. */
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
      // `session_closed` is a conversation-level teardown signal, not a turn-level
      // barge-in. Deactivation handles conversation end; treating it as a barge-in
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
      const target = f.type === 'rollback' ? resolveTarget(f.speak_id, ctx) : ctx.currentStreamingSpeakId;

      const actions: Array<Action> = [{ kind: 'append_custom_entry', customType: VOICE_INTERRUPT_CUSTOM_TYPE, data }];

      if (target === null) {
        return { next: prev, actions };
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
