// Concern A: Lifecycle reducer.
//
// Responsible for:
// - Activate / deactivate of voice mode.
// - WS connection lifecycle (opened / failed / disconnected).
// - Buffering of outgoing speak frames during the `activating` window
//   and flushing them on `ws:opened`.
//
// Holds NO knowledge of the streaming / walkback machines. Those plug in
// through the top-level dispatcher.

import { VOICE_CALL_ENDED_SENTINEL, VOICE_CALL_STARTED_SENTINEL } from '../../state-machine.js';
import type { Action } from '../actions.js';
import type { Event } from '../events.js';
import type { LifecycleState, RuntimeState } from '../state.js';
import type { OutgoingFrame } from '../../speechmux-client.js';

function callIdentity({ conversationId, car }: { conversationId: string; car?: boolean }) {
  return car === true ? { conversationId, car } : { conversationId };
}

export interface LifecycleConfig {
  /** Interpreter model ref. Empty disables the override; the conversation keeps pi's default model. */
  defaultInterpreterModel: string;
}

export interface LifecycleResult {
  next: LifecycleState;
  /** Set to true when interpreter model application completed successfully. */
  interpreterAppliedNow: boolean;
  actions: Array<Action>;
}

/**
 * Pure transition function for the lifecycle slice.
 *
 * Emits the bulk of the side-effect actions: model setup, sentinel user
 * message, WS open/close, deactivate-request.
 *
 * Frame emission policy: whenever the streaming machine produces a
 * `send_frame` action, it goes via the top-level dispatcher into
 * `bufferOrPassFrame()` below — which either forwards it (Active) or
 * appends to `pendingFrames` (Activating). On `ws:opened` we flush in
 * order.
 */
export function reduceLifecycle(prev: LifecycleState, event: Event, ctx: { interpreterApplied: boolean; config: LifecycleConfig }): LifecycleResult {
  switch (event.type) {
    case 'interpreter_model_applied':
      // The shell emits this only after pi.setModel returns true. Keep the
      // runtime success bit even if teardown completed while setModel awaited.
      return { next: prev, interpreterAppliedNow: true, actions: [] };

    case 'eb:activate': {
      if (prev.kind !== 'dormant') {
        // Re-activation while already active or activating is a no-op
        // — the orchestrator's bind path is supposed to be the single
        // owner. We log loudly in the shell; here we just stay put.
        return { next: prev, interpreterAppliedNow: false, actions: [] };
      }
      // Start opening the speechmux WS first so the shell can connect
      // concurrently with interpreter model switching (avoiding serializing
      // network connect behind model resolution). Outbound speak frames are
      // buffered during `activating` and flushed on `ws:opened`.
      const actions: Array<Action> = [{ kind: 'open_ws', url: event.msg.speechmuxWsUrl }];
      if (!ctx.interpreterApplied && ctx.config.defaultInterpreterModel) {
        actions.push({
          kind: 'set_interpreter_model',
          modelSlug: ctx.config.defaultInterpreterModel,
        });
      }
      // Only the greeting requires a fresh run: pi applies the voice prompt
      // and speak declaration at run start, not on a steer.
      actions.push({ kind: 'start_voice_run', text: VOICE_CALL_STARTED_SENTINEL });
      return {
        next: {
          kind: 'activating',
          ...callIdentity(event.msg),
          wsUrl: event.msg.speechmuxWsUrl,
          pendingFrames: [],
        },
        interpreterAppliedNow: false,
        actions,
      };
    }

    case 'eb:deactivate': {
      if (prev.kind === 'dormant') {
        return { next: prev, interpreterAppliedNow: false, actions: [] };
      }
      // Inject an explicit end-of-call sentinel into the conversation so
      // the agent has an in-history signal that voice mode is over —
      // mirrors the `<voice_call_started/>` sentinel on activate. Without
      // it, a conversation resumed in text mode after a call sees a wall of
      // prior `speak()` calls and tends to mimic one more before the
      // tool-side guard rejects it.
      //
      // Crucially this is a *silent* injection: unlike the start sentinel
      // (which deliberately triggers the greeting turn), the end sentinel
      // must NOT trigger a turn — the call is over, the LLM has nothing
      // to do right now, and a triggered turn would just provoke one more
      // speak() attempt that we then have to reject.
      // Idempotent: close_ws is a no-op if no client is open.
      return {
        next: { kind: 'dormant' },
        interpreterAppliedNow: false,
        actions: [{ kind: 'inject_silent_user_message', customType: 'voice_call_ended', text: VOICE_CALL_ENDED_SENTINEL }, { kind: 'close_ws' }],
      };
    }

    case 'ws:incoming': {
      // onFrame drains already-received frames before ws:opened can flush the greeting.
      // An abort must discard that backlog and bypass it on the connected socket.
      const next = prev.kind === 'activating' ? { ...prev, pendingFrames: [] } : prev;
      const actions: Array<Action> = [];
      if (prev.kind !== 'dormant' && event.frame.type === 'abort') {
        actions.push({ kind: 'send_frame', frame: { type: 'abort_ack', abort_id: event.frame.abort_id, ok: true } });
      }
      return { next, interpreterAppliedNow: false, actions };
    }

    case 'ws:opened': {
      if (prev.kind !== 'activating') {
        // Stray opened event (e.g. after a deactivate-then-open race).
        // Close the new connection if we somehow have one.
        return { next: prev, interpreterAppliedNow: false, actions: [] };
      }
      const actions: Array<Action> = [];
      // Flush buffered speak frames in arrival order. Done here, not
      // in the streaming reducer, so frame ordering is preserved across
      // the activating→active boundary.
      for (const frame of prev.pendingFrames) {
        actions.push({ kind: 'send_frame', frame });
      }
      return {
        next: { kind: 'active', ...callIdentity(prev) },
        interpreterAppliedNow: false,
        actions,
      };
    }

    case 'ws:open_failed': {
      if (prev.kind !== 'activating') {
        return { next: prev, interpreterAppliedNow: false, actions: [] };
      }
      // Drop any buffered frames; the shell will rebuild from scratch
      // on the next activate. Carry the conversationId on the action from the
      // pre-transition state — after this we're dormant.
      return {
        next: { kind: 'dormant' },
        interpreterAppliedNow: false,
        actions: [{ kind: 'emit_deactivate_request', conversationId: prev.conversationId }],
      };
    }

    case 'ws:disconnected': {
      if (prev.kind === 'dormant') {
        return { next: prev, interpreterAppliedNow: false, actions: [] };
      }
      // prev is activating|active here — both carry conversationId.
      return {
        next: { kind: 'dormant' },
        interpreterAppliedNow: false,
        actions: [{ kind: 'emit_deactivate_request', conversationId: prev.conversationId }],
      };
    }

    default:
      return { next: prev, interpreterAppliedNow: false, actions: [] };
  }
}

/**
 * Apply a `send_frame` action against the lifecycle state. Returns
 * either the same action (to be executed by the shell) or a state
 * mutation that buffers the frame for later flush.
 *
 * Splitting this out keeps the streaming reducer agnostic of the
 * lifecycle phase — it always emits `send_frame`; this function decides
 * whether to forward or buffer.
 */
interface FrameBufferResult {
  next: LifecycleState;
  actions: Array<Action>;
}

export function bufferOrPassFrame(prev: LifecycleState, frame: OutgoingFrame): FrameBufferResult {
  switch (prev.kind) {
    case 'dormant':
      // Frame produced while no call is bound — drop. Streaming reducer
      // is supposed to no-op while dormant; if we land here it's a
      // diagnostic the shell will log.
      return { next: prev, actions: [] };
    case 'activating':
      return {
        next: { ...prev, pendingFrames: [...prev.pendingFrames, frame] },
        actions: [],
      };
    case 'active':
      return { next: prev, actions: [{ kind: 'send_frame', frame }] };
  }
}

/**
 * Top-level merge helper used by the dispatcher to splice the lifecycle
 * sub-state back into the runtime record. Kept here so the dispatcher
 * stays mechanical.
 */
export function applyLifecycleResult(prev: RuntimeState, r: LifecycleResult): RuntimeState {
  return {
    ...prev,
    lifecycle: r.next,
    interpreterApplied: prev.interpreterApplied || r.interpreterAppliedNow,
  };
}
