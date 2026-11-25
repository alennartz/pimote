// Events the voice FSM consumes.
//
// Every external stimulus (EventBus, WS lifecycle, WS frames, SDK hooks)
// is normalized into one of these typed events before reaching the
// reducer. The shell in `index.ts` is the only place where ad-hoc input
// translation lives.

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { IncomingFrame } from '../speechmux-client.js';
import type { VoiceActivateMessage, VoiceDeactivateMessage } from '../state-machine.js';

/**
 * Snapshot of the partial assistant message at the moment of a
 * toolcall_* event. We only need the `content[i].name` / `id` for
 * disambiguation, but typing it open-ended keeps the shell simple.
 */
// These are intentionally loose structural snapshots (not SDK imports) so the
// pure FSM stays decoupled from pi-ai types. The shell passes the real
// AssistantMessage / ToolCall values in — they satisfy these shapes — and the
// reducers only ever read the named fields below.
export interface PartialContentBlock {
  name?: unknown;
  id?: unknown;
}
export interface PartialAssistantMessage {
  content?: Array<PartialContentBlock> | unknown;
}

export interface ToolCallEnded {
  id?: unknown;
  name?: unknown;
  arguments?: { text?: unknown } | unknown;
}

export type Event =
  // ---- EventBus ----
  | { type: 'eb:activate'; msg: VoiceActivateMessage }
  | { type: 'eb:deactivate'; msg: VoiceDeactivateMessage }

  // ---- Interpreter model setup ----
  | { type: 'interpreter_model_applied' }

  // ---- WS lifecycle ----
  | { type: 'ws:opened' }
  | { type: 'ws:open_failed'; error: unknown }
  | { type: 'ws:disconnected' }

  // ---- WS frames from speechmux ----
  | { type: 'ws:incoming'; frame: IncomingFrame }

  // ---- SDK message lifecycle ----
  // We only need `message_start` to reset per-message streaming state.
  // The previous design also captured every `message_update` for use as
  // a walkback substrate — that's gone; walkback now operates directly
  // on the messages array passed to `sdk:context`.
  | { type: 'sdk:message_start'; message: AgentMessage }

  // ---- SDK assistantMessageEvent (only the toolcall_* subset matters) ----
  | { type: 'sdk:toolcall_start'; contentIndex: number; partial: PartialAssistantMessage }
  | { type: 'sdk:toolcall_delta'; contentIndex: number; delta: string; partial: PartialAssistantMessage }
  | { type: 'sdk:toolcall_end'; contentIndex: number; toolCall: ToolCallEnded }

  // ---- SDK turn / agent lifecycle ----
  // Routed through the FSM (rather than sent directly from the shell) so the
  // floor-release / error frames go through the same activating-phase buffer
  // as token/end frames. `lastSpeakToolCallId` is null when the turn spoke but
  // the speak result carried no id; the shell only dispatches turn_end when a
  // speak result existed. (M2)
  | { type: 'sdk:turn_end'; lastSpeakToolCallId: string | null }
  | { type: 'sdk:agent_end'; error: string | null }

  // ---- SDK context rewrite hook ----
  | { type: 'sdk:context'; messages: Array<AgentMessage> };
