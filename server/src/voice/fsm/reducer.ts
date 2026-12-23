import { reduceLifecycle, applyLifecycleResult, bufferOrPassFrame } from './reducers/lifecycle.js';
import type { LifecycleConfig } from './reducers/lifecycle.js';
import { reduceStreaming, currentStreamingSpeakId } from './reducers/streaming.js';
import { reduceWalkback, applyWalkbackResult } from './reducers/walkback.js';
import type { Action } from './actions.js';
import type { Event } from './events.js';
import type { RuntimeState } from './state.js';

export interface Reducers {
  config: LifecycleConfig;
}

export interface ReduceResult {
  next: RuntimeState;
  actions: Array<Action>;
}

export function reduce(prev: RuntimeState, event: Event, reducers: Reducers): ReduceResult {
  let state = prev;
  const actions: Array<Action> = [];

  const life = reduceLifecycle(state.lifecycle, event, {
    interpreterApplied: state.interpreterApplied,
    config: reducers.config,
  });
  state = applyLifecycleResult(state, life);
  actions.push(...life.actions);

  // Only meaningful when activating or active. Dormant means we can't
  // emit frames anywhere, so skip the work and any accidental frames.
  if (state.lifecycle.kind !== 'dormant') {
    const stream = reduceStreaming(state.message, event);
    state = { ...state, message: stream.next };
    for (const frame of stream.frames) {
      const routed = bufferOrPassFrame(state.lifecycle, frame);
      state = { ...state, lifecycle: routed.next };
      actions.push(...routed.actions);
    }
    // Fold the latest ended speak id into runtime so walkback has a
    // fallback target if speechmux's rollback/abort doesn't echo a
    // speak_id (e.g. older speechmux build).
    if (stream.endedSpeakIds.length > 0) {
      state = {
        ...state,
        lastEmittedSpeakId: stream.endedSpeakIds.at(-1) ?? state.lastEmittedSpeakId,
      };
    }
  }

  // Pass:
  //  - lifecycle kind, so abort/rollback frames arriving when no call is active
  //    are dropped (e.g. in flight during teardown) — a stray abort would
  //    otherwise rewrite a text-mode turn.
  //  - the in-flight speak id, so an interrupt targeting a still-streaming
  //    speak resolves correctly when the frame omits a speak_id. (gap 2)
  // `state.message` is post-streaming here, so its blocks still hold the
  // in-flight speak (ws:incoming doesn't clear them).
  const wb = reduceWalkback(state.walkback, event, {
    lastEmittedSpeakId: state.lastEmittedSpeakId,
    currentStreamingSpeakId: currentStreamingSpeakId(state.message),
    lifecycleKind: state.lifecycle.kind,
    awaitingVoiceInput: state.message.interrupted,
  });
  state = applyWalkbackResult(state, wb);
  actions.push(...wb.actions);

  // Clear lastEmittedSpeakId on full deactivation so a subsequent call
  // doesn't carry it over.
  if (event.type === 'eb:deactivate') {
    state = { ...state, lastEmittedSpeakId: null };
  }

  // Cross-cutting: incoming `user` frame → prompt or steer
  if (event.type === 'ws:incoming' && event.frame.type === 'user') {
    if (state.lifecycle.kind === 'active') {
      if (state.lifecycle.car && isHangup(event.frame.text)) {
        actions.push({ kind: 'emit_deactivate_request', sessionId: state.lifecycle.sessionId, reason: 'user_hangup' });
      } else {
        actions.push({ kind: 'send_user_message', text: event.frame.text });
      }
    }
    // If lifecycle isn't active, drop. The shell will log this — it
    // means a user frame arrived after we tore down (or before we
    // wired the WS), both of which are bugs upstream.
  }

  return { next: state, actions };
}

function isHangup(text: string): boolean {
  return /^(?:pimote(?:[,.]\s*|\s+))?(?:hang\s+up|end\s+(?:the\s+)?call)[.!?]*$/i.test(text.trim());
}
