// @pimote/voice — voice extension for pimote.
//
// This is the imperative shell around the pure FSM in `./fsm/`. It does
// three things:
//
//   1. Translates external stimuli (pi-coding-agent SDK hooks, EventBus
//      messages, speechmux WS frames) into typed `Event` values.
//   2. Calls `reduce(state, event)` and writes back the new state.
//   3. Interprets the emitted `Action` values into actual side effects:
//      session-owned voice submission/abort, WS open/close/send, EventBus emit.
//
// **Why the redesign.** The previous monolithic implementation conflated
// lifecycle, streaming, and walkback into a single record of orthogonal
// flags whose invariants drifted out of sync. The most visible symptom
// was per-content-block streaming state leaking across assistant
// messages because it was reset on the wrong event (a substring of
// `assistantMessageEvent` that never fires inside `message_update`). The
// FSM split + correct reset-on-message_start eliminates that bug class.

import type { ExtensionAPI, ExtensionFactory, BeforeAgentStartEvent, ContextEvent, TurnEndEvent } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { str } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import { toolObject } from '../tool-parameters.js';

import { callPrompt } from './call-prompt.js';
import { applyVoicePromptSection } from './prompt-section.js';
import { createDefaultSpeechmuxClientFactory } from './speechmux-client.js';
import type { SpeechmuxClient, SpeechmuxClientFactory } from './speechmux-client.js';
import type { VoiceSessionControl } from './utterance-queue.js';
import { VoiceUtteranceQueue } from './utterance-queue.js';
import { isVoiceActivateMessage, isVoiceDeactivateMessage, VOICE_CALL_STARTED_SENTINEL } from './state-machine.js';
import type { VoiceDeactivateMessage } from './state-machine.js';

import { isAbortedEmptyAssistant } from './walk-back.js';

import { initialState } from './fsm/state.js';
import type { BlockState, MessageStreamState, RuntimeState } from './fsm/state.js';
import type { Event as FsmEvent } from './fsm/events.js';
import type { Action as FsmAction } from './fsm/actions.js';
import { reduce } from './fsm/reducer.js';

// ---- Diagnostic helpers ---------------------------------------------------

/** Verbose per-delta / per-frame voice tracing is opt-in to avoid hot-path
 *  JSON.stringify + console.log overhead during streaming and dormant sessions. */
function isVoiceTraceEnabled(): boolean {
  return process.env.PIMOTE_VOICE_TRACE === '1';
}

/** Render a compact event description for tracing. Returns null when the
 *  event type is enough on its own (the dispatcher logs the bare type). */
function traceEvent(event: FsmEvent): string | null {
  switch (event.type) {
    case 'sdk:toolcall_start':
      return `sdk:toolcall_start(idx=${event.contentIndex}, partial.name=${partialName(event.partial, event.contentIndex)})`;
    case 'sdk:toolcall_delta':
      return `sdk:toolcall_delta(idx=${event.contentIndex}, deltaLen=${event.delta.length}, deltaPreview=${JSON.stringify(event.delta.slice(0, 40))})`;
    case 'sdk:toolcall_end': {
      const name = typeof event.toolCall.name === 'string' ? event.toolCall.name : null;
      const args: unknown = event.toolCall.arguments;
      const finalText = args && typeof args === 'object' && 'text' in args && typeof args.text === 'string' ? args.text : null;
      return `sdk:toolcall_end(idx=${event.contentIndex}, name=${name}, finalTextLen=${finalText === null ? 0 : finalText.length})`;
    }
    case 'ws:incoming':
      return `ws:incoming(${event.frame.type}${event.frame.type === 'user' ? `, textLen=${event.frame.text.length}` : ''})`;
    case 'sdk:message_start':
      return `sdk:message_start(role=${event.message.role})`;
    case 'sdk:context':
      return `sdk:context(messages=${event.messages.length})`;
    case 'eb:activate':
      return `eb:activate(${event.msg.sessionId})`;
    default:
      return null;
  }
}

function partialName(partial: { content?: unknown }, idx: number): string | null {
  const c: unknown = partial.content;
  if (!Array.isArray(c)) {
    return null;
  }
  const b: unknown = c[idx];
  if (!b || typeof b !== 'object' || !('name' in b)) {
    return null;
  }
  return typeof b.name === 'string' ? b.name : null;
}

interface BlockSummary {
  [blockIndex: number]: string;
}

function blockSummary(blocks: MessageStreamState['blocks']): BlockSummary {
  const out: BlockSummary = {};
  for (const [k, v] of blocks.entries()) {
    out[k] = blockKind(v);
  }
  return out;
}

function blockKind(b: BlockState): string {
  if (b.kind === 'speak_streaming') {
    return `speak_streaming(emitted=${b.emittedLength})`;
  }
  return b.kind;
}

// ---- Interpreter model resolution -----------------------------------------

/** A model ref resolved through pi's reference parser (`resolveCliModel`). */
export interface ResolvedInterpreterModel {
  model: Parameters<ExtensionAPI['setModel']>[0];
  /** Thinking level parsed from a `:level` ref suffix, when present. */
  thinkingLevel?: Parameters<ExtensionAPI['setThinkingLevel']>[0];
}

// ---- Re-exports kept for back-compat with callers/tests -------------------

export { walkBack, isAbortedEmptyAssistant } from './walk-back.js';
export type { WalkBackInput, ContentBlock, SpeakToolUseBlock, OtherBlock } from './walk-back.js';
export type { VoiceExtensionState, VoiceActivateMessage, VoiceDeactivateMessage } from './state-machine.js';
export { VOICE_CALL_STARTED_SENTINEL } from './state-machine.js';
export { VOICE_CALL_ENDED_PROMPT, VOICE_PROMPT_SECTION } from './prompt-section.js';
export type { SpeechmuxClient, SpeechmuxClientFactory, IncomingFrame, OutgoingFrame, SpeechmuxClientFactoryOptions } from './speechmux-client.js';
export { createDefaultSpeechmuxClientFactory } from './speechmux-client.js';

// ---- Public factory -------------------------------------------------------

export interface CreateVoiceExtensionOptions {
  /** Private interpreter calls only. Start returns the initial work queue for the greeting.
   * Stop releases the subscription and session, even if activation failed before start. */
  interpreter?: { start: () => string | Promise<string>; stop: () => void };
  /** Interpreter model ref. Empty leaves the session model to pi. */
  defaultInterpreterModel: string;
  /** Resolve a full model ref — provider, id, `:level` suffix — via pi's reference parser. */
  resolveModelRef: (ref: string) => Promise<ResolvedInterpreterModel | undefined>;
  /** Session-owned operations, bound before extensions receive session_start. */
  getSession: () => VoiceSessionControl;
  /** Optional client factory override — tests inject a fake. */
  speechmuxClientFactory?: SpeechmuxClientFactory;
}

export function createVoiceExtension(opts: CreateVoiceExtensionOptions): ExtensionFactory {
  const clientFactory = opts.speechmuxClientFactory ?? createDefaultSpeechmuxClientFactory();

  return (pi: ExtensionAPI) => {
    // ---- Per-extension-instance state (per pimote session) ---------------
    let state: RuntimeState = initialState();
    let queueSnapshot: Promise<string | undefined> | undefined;
    const failInterpreterCall = () => {
      if (opts.interpreter && state.lifecycle.kind !== 'dormant') {
        pi.events.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', sessionId: state.lifecycle.sessionId });
      }
    };
    async function startQueue(generation: number) {
      try {
        return await opts.interpreter?.start();
      } catch (error) {
        if (generation === callGeneration) {
          console.warn('[voice] interpreter subscription failed', error);
          failInterpreterCall();
        }
        return undefined;
      }
    }
    const utterances = new VoiceUtteranceQueue(
      opts.getSession,
      (error) => {
        console.warn('[voice] user message submission failed', error);
        failInterpreterCall();
      },
      () => void dispatch({ type: 'sdk:voice_input_delivered' }),
      () => {
        if (opts.interpreter) {
          queueSnapshot = startQueue(callGeneration);
        }
      },
    );
    // Invalidates an activation's remaining actions when teardown overtakes
    // async model setup. Client generation below protects WS callbacks too.
    let callGeneration = 0;
    let speechmuxClient: SpeechmuxClient | null = null;
    // Monotonic generation tag for the speechmux client. Bumped on every
    // open_ws and close_ws so a discarded client's late callbacks (frame /
    // disconnect) and an in-flight connect that the call already abandoned
    // can detect they are stale and no-op. See voice lifecycle review (H1/H2).
    let clientGeneration = 0;
    // Detaches the current client's onFrame/onDisconnect listeners. Captured
    // on open so we can unsubscribe when discarding the client.
    let detachClientListeners: (() => void) | null = null;

    /** Keep the model-facing speak declaration scoped to the call lifecycle. */
    const setSpeakToolActive = (active: boolean): void => {
      const current = pi.getActiveTools();
      const next = active ? [...new Set([...current, 'speak'])] : current.filter((name) => name !== 'speak');
      if (next.length === current.length && next.every((name, index) => name === current[index])) {
        return;
      }
      pi.setActiveTools(next);
    };

    // ---- Reducer driver --------------------------------------------------
    // Synchronous core: reduce + write back state + trace. Returns the actions
    // to execute. Split out from `dispatch` so the `context` hook can run a
    // reduction and read the resulting rewrite synchronously — pi's context
    // hook must return the rewritten messages inline, and `dispatch` is async. (M5)
    const reduceAndApply = (event: FsmEvent): Array<FsmAction> => {
      const lifecycleBefore = state.lifecycle.kind;
      const { next, actions } = reduce(state, event, {
        config: { defaultInterpreterModel: opts.interpreter ? opts.defaultInterpreterModel : '' },
      });
      state = next;
      const wasDormant = lifecycleBefore === 'dormant';
      const isDormant = state.lifecycle.kind === 'dormant';
      if (wasDormant !== isDormant) {
        callGeneration++;
        if (event.type === 'eb:activate') {
          utterances.beginCall(event.msg.username ?? 'default');
          setSpeakToolActive(true);
        } else {
          queueSnapshot = undefined;
          utterances.endCall();
          setSpeakToolActive(false);
          try {
            opts.interpreter?.stop();
          } catch (error) {
            console.warn('[voice] interpreter cleanup failed', error);
          }
        }
      }
      const lifecycleChanged = lifecycleBefore !== state.lifecycle.kind;
      const isLifecycleOrError =
        lifecycleChanged ||
        event.type === 'eb:activate' ||
        event.type === 'eb:deactivate' ||
        event.type === 'ws:opened' ||
        event.type === 'ws:open_failed' ||
        event.type === 'ws:disconnected' ||
        (event.type === 'sdk:agent_end' && event.error !== null);
      const verboseTrace = isVoiceTraceEnabled();
      if (isLifecycleOrError || verboseTrace) {
        const evtTrace = traceEvent(event);
        if (isLifecycleOrError || evtTrace || actions.length > 0) {
          console.log(
            '[voice_trace] dispatch',
            JSON.stringify({
              event: evtTrace ?? event.type,
              lifecycle: `${lifecycleBefore}→${state.lifecycle.kind}`,
              actions: actions.map((a) => a.kind),
              blocks: blockSummary(state.message.blocks),
            }),
          );
        }
      }
      return actions;
    };

    const dispatch = async (event: FsmEvent): Promise<void> => {
      const actions = reduceAndApply(event);
      const generation = callGeneration;
      for (const action of actions) {
        if (generation !== callGeneration) {
          return;
        }
        if (action.kind === 'open_ws') {
          // Run speechmux WS connect concurrently with interpreter model setup
          // and greeting submission so call start doesn't serialize network
          // connect behind model switching. `open_ws` guards staleness via
          // `clientGeneration` and routes completion back through `ws:opened`
          // / `ws:open_failed`.
          void execute(action).catch((error: unknown) => {
            console.warn('[voice] action failed', action.kind, error);
          });
          continue;
        }
        try {
          await execute(action);
        } catch (error) {
          console.warn('[voice] action failed', action.kind, error);
        }
      }
    };

    const execute = async (action: FsmAction): Promise<void> => {
      switch (action.kind) {
        case 'set_interpreter_model': {
          // Resolution goes through pi's reference parser (exact id first,
          // then a trailing `:level`), so this side never re-implements
          // ref syntax.
          const generation = callGeneration;
          let resolved: ResolvedInterpreterModel | undefined;
          try {
            resolved = await opts.resolveModelRef(action.modelSlug);
          } catch (error) {
            console.warn(`[voice] set_interpreter_model: resolution failed for ${action.modelSlug}`, error);
            return;
          }
          if (generation !== callGeneration) {
            return;
          }
          if (!resolved) {
            console.warn(`[voice] set_interpreter_model: no model ${action.modelSlug}`);
            return;
          }
          const applied = await pi.setModel(resolved.model);
          if (generation !== callGeneration) {
            return;
          }
          if (!applied) {
            console.warn(`[voice] set_interpreter_model: pi.setModel returned false for ${action.modelSlug}`);
            return;
          }
          if (resolved.thinkingLevel) {
            pi.setThinkingLevel(resolved.thinkingLevel);
          }
          await dispatch({ type: 'interpreter_model_applied' });
          return;
        }

        case 'start_voice_run':
          utterances.greet(action.text);
          return;

        case 'send_user_message':
          utterances.submit(action.text);
          return;

        case 'inject_silent_user_message': {
          // sendMessage() with a `custom` role + triggerTurn:false appends
          // an entry that converts to a `role:"user"` message for the LLM
          // (see core/messages.ts convertToLlm) but does not start a turn
          // now. Exactly what we want for the end-of-call sentinel.
          pi.sendMessage(
            {
              customType: action.customType,
              content: action.text,
              display: true,
            },
            { triggerTurn: false },
          );
          return;
        }

        case 'open_ws': {
          // Invalidate any prior client: bump the generation so its in-flight
          // callbacks no-op, detach its listeners, and close it.
          clientGeneration++;
          detachClientListeners?.();
          detachClientListeners = null;
          try {
            speechmuxClient?.close();
          } catch {
            /* ignore */
          }
          speechmuxClient = null;

          const gen = clientGeneration;
          try {
            const client = await clientFactory({ wsUrl: action.url });
            // If the call ended (or another open started) while we were
            // connecting, this client is stale — close it and bail. (H2)
            if (gen !== clientGeneration) {
              try {
                client.close();
              } catch {
                /* ignore */
              }
              return;
            }
            speechmuxClient = client;
            const offFrame = client.onFrame((frame) => {
              if (gen !== clientGeneration) {
                return;
              }
              void dispatch({ type: 'ws:incoming', frame });
            });
            const offDisconnect = client.onDisconnect(() => {
              if (gen !== clientGeneration) {
                return;
              }
              void dispatch({ type: 'ws:disconnected' });
            });
            detachClientListeners = () => {
              offFrame();
              offDisconnect();
            };
            await dispatch({ type: 'ws:opened' });
          } catch (error) {
            // A stale open's failure is irrelevant — the FSM has moved on.
            if (gen !== clientGeneration) {
              return;
            }
            console.warn('[voice] speechmux open failed', error);
            await dispatch({ type: 'ws:open_failed', error });
          }
          return;
        }

        case 'close_ws': {
          // Bump the generation so a client still mid-connect (and any late
          // close/frame callbacks from the current one) is invalidated and
          // auto-cleaned. (H1/H2)
          clientGeneration++;
          detachClientListeners?.();
          detachClientListeners = null;
          try {
            speechmuxClient?.close();
          } catch {
            /* idempotent */
          }
          speechmuxClient = null;
          return;
        }

        case 'send_frame': {
          if (!speechmuxClient) {
            console.warn('[voice] send_frame with no client — dropping', action.frame.type);
            return;
          }
          if (action.frame.type === 'error' || isVoiceTraceEnabled()) {
            const preview = action.frame.type === 'token' ? action.frame.text.slice(0, 60) : action.frame.type === 'error' ? action.frame.message.slice(0, 60) : null;
            console.log('[voice_trace] send_frame', JSON.stringify({ type: action.frame.type, preview }));
          }
          try {
            speechmuxClient.send(action.frame);
          } catch (error) {
            console.warn('[voice] speechmux send failed', action.frame.type, error);
          }
          return;
        }

        case 'append_custom_entry': {
          utterances.interruptPlayback();
          pi.appendEntry(action.customType, action.data);
          return;
        }

        case 'emit_deactivate_request': {
          // Speechmux failures carry the sessionId here because the reducer
          // has already gone dormant by the time we emit the request.
          const msg: VoiceDeactivateMessage = {
            type: 'pimote:voice:deactivate',
            sessionId: action.sessionId,
          };
          if (action.reason) {
            msg.reason = action.reason;
          }
          pi.events.emit('pimote:voice:deactivate', msg);
          return;
        }

        case 'rewrite_context':
          // The context listener consumes this action synchronously.
          return;
      }
    };

    // ---- EventBus listeners ---------------------------------------------
    // Bus payloads are untyped; guard before dispatching so a malformed
    // event is dropped (with a warning) instead of flowing into the FSM.
    pi.events.on('pimote:voice:activate', (data) => {
      if (!isVoiceActivateMessage(data)) {
        console.warn('[voice] ignoring malformed voice activate event', data);
        return;
      }
      void dispatch({ type: 'eb:activate', msg: data });
    });
    pi.events.on('pimote:voice:deactivate', (data) => {
      if (!isVoiceDeactivateMessage(data)) {
        console.warn('[voice] ignoring malformed voice deactivate event', data);
        return;
      }
      void dispatch({ type: 'eb:deactivate', msg: data });
    });
    // Explicit server abort cancels voice-owned pending work without ending
    // the call. Barge-in does not use this event: it retains the next utterance.
    pi.events.on('pimote:voice:cancel-pending', () => utterances.beforeAbort());

    // ---- speak() tool ---------------------------------------------------
    //
    // The streaming reducer is the sole emitter of speak `token`/`end`
    // frames. The `execute` here only returns the synthetic success
    // result so the agent loop progresses.
    pi.registerTool({
      name: 'speak',
      label: 'Speak',
      description:
        'Returns {spoken}, indicating active or activating call-state acceptance, not confirmed playback. Audio comes from top-level assistant streaming rather than execution. Without a call, returns spoken: false with an error.',
      promptSnippet: 'Deliver spoken replies while a voice call is in progress.',
      exposure: 'model-only',
      defaultActive: false,
      parameters: toolObject({
        text: str({ description: 'The text to speak to the user.' }),
      }),
      outputSchema: Type.Object({ spoken: Type.Boolean() }),
      execute: async () => {
        if (state.lifecycle.kind === 'active' || state.lifecycle.kind === 'activating') {
          return { content: [{ type: 'text', text: 'ok' }], details: undefined, structuredContent: { spoken: true } };
        }
        return {
          content: [
            {
              type: 'text',
              text: 'No active voice call. Reply in text until another call starts.',
            },
          ],
          details: undefined,
          structuredContent: { spoken: false },
          isError: true,
        };
      },
    });

    // ---- SDK hooks ------------------------------------------------------

    // Runtime replacement first aborts the outgoing session, then emits
    // shutdown. Cancel before that abort can release a pending utterance.
    pi.on('session_before_switch', () => utterances.cancelPending());
    pi.on('session_before_fork', (event) => {
      if (!('preserveSource' in event && event.preserveSource)) {
        utterances.cancelPending();
      }
    });
    pi.on('session_before_tree', () => utterances.cancelPending());
    pi.on('session_shutdown', async () => {
      setSpeakToolActive(false);
      utterances.cancelPending();
      if (state.lifecycle.kind !== 'dormant') {
        await dispatch({ type: 'eb:deactivate', msg: { type: 'pimote:voice:deactivate', sessionId: state.lifecycle.sessionId } });
      }
    });

    pi.on('session_start', () => {
      // A resumed transcript can still carry an old speak declaration. Voice
      // owns that declaration, so restore the dormant loadout before a new
      // call bind adds it again.
      setSpeakToolActive(false);
    });

    pi.on('before_agent_start', (event: BeforeAgentStartEvent, ctx) => {
      // Carry the call prompt as a named prompt section (pi 0.87+).
      // pi diffs the desired sections against the transcript-replayed ones and
      // persists a SystemMessage delta, so voice-mode prompt state survives
      // resume and branch navigation. Dormant replaces the section with an
      // explicit end state because prompt mutations are append-only for cache
      // preservation.
      const { lifecycle } = state;
      const prompt = callPrompt({ car: lifecycle.kind !== 'dormant' && !!lifecycle.car, cwd: ctx.cwd, interpreter: !!opts.interpreter });
      applyVoicePromptSection(event.systemPromptOptions.sections, lifecycle.kind, prompt);
    });

    if (opts.interpreter) {
      // Project the snapshot next to this call's greeting, never into stored
      // history. A resumed interpreter should see only the new queue.
      pi.on('context', async ({ messages }) => {
        const pending = queueSnapshot;
        const snapshot = await pending;
        if (!snapshot || pending !== queueSnapshot) {
          return;
        }
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i];
          if (message.role !== 'user') {
            continue;
          }
          const { content } = message;
          const greeting =
            typeof content === 'string' ? content === VOICE_CALL_STARTED_SENTINEL : content.some((block) => block.type === 'text' && block.text === VOICE_CALL_STARTED_SENTINEL);
          if (greeting) {
            const projected = messages.slice();
            projected.splice(i + 1, 0, { role: 'user', content: snapshot, timestamp: message.timestamp });
            return { messages: projected };
          }
        }
        return undefined;
      });
      pi.on('agent_before_settle', (event) => {
        if (event.outcome === 'error') {
          failInterpreterCall();
        }
      });
    }

    // The `tool_call` hook is intentionally NOT registered. The streaming
    // reducer is the sole emitter of speak frames; bulk-emission via
    // tool_call was the source of the double-emit class of bugs.

    pi.on('message_start', (event) => {
      // Only assistant messages during a live call need streaming state reset.
      if (state.lifecycle.kind === 'dormant' || event.message.role !== 'assistant') {
        return;
      }
      void dispatch({ type: 'sdk:message_start', message: event.message });
    });

    pi.on('message_update', (event) => {
      // Walkback no longer needs a captured snapshot — it operates on
      // the messages array passed to `sdk:context` directly.
      if (state.lifecycle.kind === 'dormant') {
        return;
      }

      // event.assistantMessageEvent is the real pi-ai AssistantMessageEvent
      // union; narrowing on `type` gives typed contentIndex/delta/partial/toolCall.
      const ame = event.assistantMessageEvent;
      switch (ame.type) {
        case 'toolcall_start':
          void dispatch({ type: 'sdk:toolcall_start', contentIndex: ame.contentIndex, partial: ame.partial });
          return;
        case 'toolcall_delta':
          void dispatch({ type: 'sdk:toolcall_delta', contentIndex: ame.contentIndex, delta: ame.delta, partial: ame.partial });
          return;
        case 'toolcall_end':
          void dispatch({ type: 'sdk:toolcall_end', contentIndex: ame.contentIndex, toolCall: ame.toolCall });
          return;
        default:
          // start / text_* / thinking_* / done / error — not relevant to outbound streaming.
          return;
      }
    });

    pi.on('turn_end', (event: TurnEndEvent) => {
      if (state.lifecycle.kind === 'dormant') {
        return;
      }
      // Route through the FSM so the floor_released frame is buffered when the
      // greeting turn ends before the WS handshake completes, instead of being
      // dropped. Only dispatch when the turn actually spoke. (M2)
      let lastSpeakResult: TurnEndEvent['toolResults'][number] | undefined;
      for (let i = event.toolResults.length - 1; i >= 0; i--) {
        if (event.toolResults[i].toolName === 'speak') {
          lastSpeakResult = event.toolResults[i];
          break;
        }
      }
      if (!lastSpeakResult) {
        return;
      }
      void dispatch({
        type: 'sdk:turn_end',
        lastSpeakToolCallId: typeof lastSpeakResult.toolCallId === 'string' ? lastSpeakResult.toolCallId : null,
      });
    });

    pi.on('agent_end', () => {
      if (state.lifecycle.kind === 'dormant') {
        return;
      }
      // Route through the FSM (same buffering rationale as turn_end). (M2)
      // The extension agent_end event carries only { messages } — no error
      // field — so there is never error text to forward here (a failed turn's
      // error surfaces via the assistant message instead).
      void dispatch({ type: 'sdk:agent_end', error: null });
    });

    pi.on('context', (event: ContextEvent) => {
      // Fast path: when no rollback is pending and no trailing aborted-empty
      // assistant exists, leave context untouched without entering the reducer
      // or cloning the messages array.
      if (!isVoiceTraceEnabled() && state.walkback.kind === 'idle') {
        const lastMessage = event.messages.at(-1);
        if (!lastMessage || !isAbortedEmptyAssistant(lastMessage)) {
          return undefined;
        }
      }
      // The walkback reducer runs walkBack and emits `rewrite_context` only
      // when the messages array actually changed. Drive the reduction
      // synchronously and read the rewrite straight off the returned actions. (M5)
      const actions = reduceAndApply({ type: 'sdk:context', messages: event.messages });
      let rewritten: Array<AgentMessage> | undefined;
      for (const action of actions) {
        if (action.kind === 'rewrite_context') {
          rewritten = action.messages;
        } else {
          // Any other side effects still run on the normal async path.
          void execute(action);
        }
      }
      return rewritten ? { messages: rewritten } : undefined;
    });
  };
}
