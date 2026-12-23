#!/usr/bin/env node
// Mock-speechmux smoke for pimote voice mode.
//
// Exercises the pimote-side voice pipeline end-to-end **without** a real
// speechmux binary or WebSocket:
//
//   1. Boot a VoiceOrchestrator with fake seams.
//   2. bindCall a fake session -> assert pimote:voice:activate on the bus.
//   3. Drive the pure extension-runtime reducers with synthetic speechmux
//      frames (user / rollback) and assert the produced VoiceAction[].
//   4. endCall -> assert pimote:voice:deactivate.
//
// The real-speechmux end-to-end run is unblocked by DR-015 (persistent
// LLM-harness listener) and DR-016 (session watchdog). This script is the
// runnable mock slice.

import { VoiceOrchestrator, CallBindError } from '../server/dist/voice-orchestrator.js';
import { initialState } from '../server/dist/voice/fsm/state.js';
import { reduce } from '../server/dist/voice/fsm/reducer.js';
import { VOICE_INTERRUPT_CUSTOM_TYPE } from '../shared/dist/index.js';

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    console.error(`  ✗ ${msg}`);
    failures++;
  }
}

function makeBus() {
  const emitted = [];
  const listeners = new Map();
  return {
    emitted,
    emit(type, payload) {
      emitted.push({ type, payload });
      for (const l of listeners.get(type) ?? []) {
        l(payload);
      }
    },
    on(type, handler) {
      const arr = listeners.get(type) ?? [];
      arr.push(handler);
      listeners.set(type, arr);
      return () => {};
    },
    clear() {
      listeners.clear();
    },
  };
}

async function main() {
  console.log('[mock] pimote voice-mode smoke');

  // --- 1. orchestrator boot ------------------------------------------------
  console.log('\n[mock] 1. orchestrator lifecycle');
  const bus = makeBus();
  const slot = { sessionState: { id: 's-1' } };

  const displaceCalls = [];

  /** @type {VoiceOrchestrator} */
  const orchestrator = new VoiceOrchestrator({
    config: {
      roots: ['/tmp'],
      idleTimeout: 1000,
      bufferSize: 10,
      port: 3000,
      voice: { speechmuxLlmWsUrl: 'ws://mock/llm', speechmuxSignalUrl: 'wss://mock/signal' },
    },
    sessionManager: {},
    busResolver: {
      getSlot: (id) => (id === 's-1' ? slot : null),
      getEventBus: (id) => (id === 's-1' ? bus : null),
    },
    notifyClientCallEnded: (clientId, event) => displaceCalls.push({ clientId, ...event }),
  });

  // --- 2. bindCall ---------------------------------------------------------
  console.log('\n[mock] 2. bindCall -> activate emitted');
  const data = await orchestrator.bindCall({
    sessionId: 's-1',
    clientId: 'c-1',
    force: false,
  });
  assert(data.webrtcSignalUrl === 'wss://mock/signal', 'bindCall returned the signal URL');
  assert(!('callToken' in data), 'bindCall no longer returns a per-call auth token (speechmux owns auth via Cloudflare Access)');
  assert(!('turn' in data), 'bindCall no longer returns TURN creds (speechmux mints per-session TURN in /signal session response)');
  assert(bus.emitted.length === 1, 'bus received exactly one event');
  assert(bus.emitted[0].type === 'pimote:voice:activate', 'event type is pimote:voice:activate');
  assert(!('callToken' in bus.emitted[0].payload), 'activate payload no longer carries a callToken');
  assert(bus.emitted[0].payload.speechmuxWsUrl === 'ws://mock/llm', 'activate payload carries the LLM-WS URL');
  assert(orchestrator.isCallActive('s-1') === true, 'isCallActive true after bindCall');
  console.log('  [mock] bindCall emitted pimote:voice:activate on bus');

  // --- 3. extension-runtime reducers --------------------------------------
  console.log('\n[mock] 3. extension-runtime frame handling');
  let state = initialState();
  function step(event) {
    const result = reduce(state, event, { config: { defaultInterpreterModel: '' } });
    state = result.next;
    return result.actions;
  }

  const activation = step({ type: 'eb:activate', msg: bus.emitted[0].payload });
  assert(state.lifecycle.kind === 'activating', 'call is activating');
  assert(activation.some((a) => a.kind === 'open_ws'), 'opens speechmux');
  assert(!activation.some((a) => a.kind === 'set_interpreter_model'), 'a direct call keeps the session model');
  assert(activation.some((a) => a.kind === 'start_voice_run' && a.text === '<voice_call_started/>'), 'starts a fresh greeting run');
  step({ type: 'ws:opened' });
  assert(state.lifecycle.kind === 'active', 'call is active after speechmux opens');

  const speech = (id) => step({ type: 'sdk:toolcall_end', contentIndex: 0, toolCall: { name: 'speak', id, arguments: { text: 'hi there' } } });
  speech('greeting');
  const interrupt = step({ type: 'ws:incoming', frame: { type: 'rollback', heard_text: 'hi th', speak_id: 'greeting' } });
  assert(interrupt.length === 1 && interrupt[0].customType === VOICE_INTERRUPT_CUSTOM_TYPE, 'rollback only records the interruption');
  assert(state.walkback.heardText === 'hi th', 'rollback keeps the heard prefix');
  const input = step({ type: 'ws:incoming', frame: { type: 'user', text: 'hello pimote' } });
  assert(input.some((a) => a.kind === 'send_user_message' && a.text === 'hello pimote'), 'user frame submits speech');
  step({ type: 'sdk:message_start', message: { role: 'assistant' } });
  assert(speech('stale').length === 0, 'old response stays silent');
  step({ type: 'sdk:voice_input_delivered' });
  step({ type: 'sdk:message_start', message: { role: 'assistant' } });
  assert(speech('reply').some((a) => a.frame?.type === 'token'), 'speech resumes after delivery');

  // --- 3b. UI-bridge gating predicate -------------------------------------
  console.log('\n[mock] 3b. UI-bridge gating predicate');
  // Mirrors the predicate ws-handler.ts passes to createExtensionUIBridge:
  //   isVoiceModeActive: () => voiceOrchestrator.isCallActive(sessionId)
  // Gating lives in extension-ui-bridge.ts (unit-tested there); this smoke
  // verifies the predicate's booleans reflect orchestrator state correctly
  // across the call lifecycle.
  const isVoiceModeActive = () => orchestrator.isCallActive('s-1');
  assert(isVoiceModeActive() === true, 'predicate true while call is active');
  const isOtherVoiceModeActive = () => orchestrator.isCallActive('s-other');
  assert(isOtherVoiceModeActive() === false, 'predicate false for sessions without a call');

  // --- 4. endCall ----------------------------------------------------------
  console.log('\n[mock] 4. endCall -> deactivate emitted');
  await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
  assert(orchestrator.isCallActive('s-1') === false, 'isCallActive false after endCall');
  assert(bus.emitted.filter((e) => e.type === 'pimote:voice:deactivate').length === 1, 'single deactivate emitted');
  assert(isVoiceModeActive() === false, 'predicate flips false after call ends — UI bridge re-enabled');

  // Idempotency: repeated endCall is a no-op.
  await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
  assert(bus.emitted.filter((e) => e.type === 'pimote:voice:deactivate').length === 1, 'repeated endCall is idempotent (no extra deactivate)');
  // endCall on unbound session is a no-op and does not throw.
  await orchestrator.endCall({ sessionId: 's-none', reason: 'user_hangup' });

  // --- 5. bindCall error paths --------------------------------------------
  console.log('\n[mock] 5. bindCall error paths');
  let caught;
  try {
    await orchestrator.bindCall({
      sessionId: 's-unknown',
      clientId: 'c-x',
      force: false,
    });
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CallBindError, 'unknown session throws CallBindError');
  assert(caught?.code === 'call_bind_failed_session_not_found', 'unknown session code = call_bind_failed_session_not_found');

  // Prime a new call to test call_bind_failed_owned.
  await orchestrator.bindCall({
    sessionId: 's-1',
    clientId: 'c-A',
    force: false,
  });
  caught = undefined;
  try {
    await orchestrator.bindCall({
      sessionId: 's-1',
      clientId: 'c-B',
      force: false,
    });
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CallBindError, 'owned session without force throws');
  assert(caught?.code === 'call_bind_failed_owned', 'owned session without force code = call_bind_failed_owned');

  // --- 6. Displacement path (force: true) ---------------------------------
  console.log('\n[mock] 6. displacement with force:true');
  const busCountBefore = bus.emitted.length;
  await orchestrator.bindCall({
    sessionId: 's-1',
    clientId: 'c-B',
    force: true,
  });
  assert(displaceCalls.length === 1 && displaceCalls[0].clientId === 'c-A' && displaceCalls[0].reason === 'displaced', 'displacement notifies the old holder');
  assert(orchestrator.callHolder.get('s-1') === 'c-B', 'the new client holds the call');
  const newEvents = bus.emitted.slice(busCountBefore);
  assert(
    newEvents.some((e) => e.type === 'pimote:voice:deactivate'),
    'displacement emits deactivate for the old owner',
  );
  assert(
    newEvents.some((e) => e.type === 'pimote:voice:activate' && e.payload.sessionId === 's-1'),
    'displacement emits activate for the new owner',
  );
  assert(orchestrator.isCallActive('s-1') === true, 'displacement leaves exactly one active call');

  // Clean up: end the displacing call.
  await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
  assert(orchestrator.isCallActive('s-1') === false, 'post-displacement call ends cleanly');

  const deact = step({ type: 'eb:deactivate', msg: bus.emitted.at(-1).payload });
  assert(state.lifecycle.kind === 'dormant', 'call is dormant after deactivation');
  assert(deact.some((a) => a.kind === 'close_ws'), 'closes speechmux on deactivation');

  await orchestrator.stop();

  console.log('');
  if (failures === 0) {
    console.log('[mock] all assertions passed');
    process.exit(0);
  } else {
    console.error(`[mock] ${failures} assertion(s) failed`);
    process.exit(1);
  }
}

try {
  await main();
} catch (/** @type {unknown} */ error) {
  console.error('[mock] unexpected failure:', error);
  process.exit(1);
}
