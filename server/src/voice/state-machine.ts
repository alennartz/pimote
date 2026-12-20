// Voice extension activation state machine.
//
// Defined in docs/plans/voice-mode.md — "Voice extension" section under
// "Interfaces". The state machine is driven by EventBus messages from the
// server-side VoiceOrchestrator.

/**
 * Runtime state of the voice extension instance.
 *
 * Two states only: `dormant` (no call) and `active` (a call is bound). The
 * extension transitions to `active` the moment a `voice:activate` message
 * arrives, before the speechmux WS has finished opening, so the interpreter
 * LLM turn that produces the greeting can run in parallel with the WS
 * handshake ("pre-warm"). Speak tokens emitted while the WS is still
 * connecting are buffered in the wiring layer and flushed on open.
 *
 * Deactivation is synchronous (close WS, clear watermark and pending
 * buffer) so no transient `'deactivating'` state is needed.
 */
export type VoiceExtensionState = 'dormant' | 'active';

/** Session-scoped EventBus message that activates the voice extension. */
export interface VoiceActivateMessage {
  type: 'pimote:voice:activate';
  sessionId: string;
  speechmuxWsUrl: string;
  username?: string;
  car?: boolean;
}

/** Session-scoped EventBus message that deactivates the voice extension. */
export interface VoiceDeactivateMessage {
  type: 'pimote:voice:deactivate';
  sessionId: string;
  reason?: 'user_hangup';
}

/** Runtime guard: EventBus payloads cross the bus as untyped `unknown`. */
export function isVoiceActivateMessage(data: unknown): data is VoiceActivateMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'pimote:voice:activate' &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    'speechmuxWsUrl' in data &&
    typeof data.speechmuxWsUrl === 'string' &&
    (!('username' in data) || typeof data.username === 'string') &&
    (!('car' in data) || typeof data.car === 'boolean')
  );
}

/** Runtime guard: EventBus payloads cross the bus as untyped `unknown`. */
export function isVoiceDeactivateMessage(data: unknown): data is VoiceDeactivateMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'pimote:voice:deactivate' &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    (!('reason' in data) || data.reason === 'user_hangup')
  );
}

/** Sentinel user message appended on entry to the `active` state. */
export const VOICE_CALL_STARTED_SENTINEL = '<voice_call_started/>';

/**
 * Sentinel user message appended on exit from `active`/`activating` back to
 * `dormant`. Gives the agent an explicit in-history signal that the voice
 * call has ended, so subsequent turns (including future text-mode pickups
 * of the same session) don't keep mimicking prior `speak()` calls.
 */
export const VOICE_CALL_ENDED_SENTINEL = '<voice_call_ended/>';
