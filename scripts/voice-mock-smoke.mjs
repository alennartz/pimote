#!/usr/bin/env node
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { VoiceOrchestrator } from '../server/dist/voice-orchestrator.js';
import { bindResidentVoice } from '../server/dist/voice/index.js';

const bus = createEventBus();
const frames = [];
const corrections = [];
const inputs = [];
const ended = [];
const listeners = new Set();
const sockets = new Set();
const resident = {
  cwd: '/tmp',
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async prepare() {},
  setVoicePrompt(prompt) {
    this.prompt = prompt;
  },
  async submit(input) {
    inputs.push(input);
  },
  withdraw(id) {
    this.recalled = id;
  },
  async reconcile(changes) {
    corrections.push(...changes);
  },
};
const dispose = bindResidentVoice(bus, resident, async ({ wsUrl }) => {
  assert.equal(wsUrl, 'ws://mock/llm');
  const socket = {
    send(frame) {
      frames.push(frame);
    },
    onFrame(listener) {
      this.frame = listener;
      return () => {};
    },
    onDisconnect(listener) {
      this.disconnect = listener;
      return () => {};
    },
    close() {
      sockets.delete(socket);
    },
  };
  sockets.add(socket);
  return socket;
});
const orchestrator = new VoiceOrchestrator({
  config: { voice: { speechmuxLlmWsUrl: 'ws://mock/llm', speechmuxSignalUrl: 'wss://mock/signal' } },
  busResolver: { getEventBus: (id) => (id === 's-1' ? bus : null) },
  notifyClientCallEnded: (clientId, event) => ended.push({ clientId, ...event }),
});
const emit = (event) => {
  for (const listener of listeners) {
    listener(event);
  }
};
const deliver = ({ id, text }) => emit({ type: 'message_start', message: { role: 'user', content: text }, clientMessageId: id });
const speak = (text, timestamp) => {
  const message = { role: 'assistant', content: [{ type: 'text', text }], timestamp };
  emit({ type: 'message_start', message });
  emit({ type: 'message_end', message, entryId: String(timestamp) });
};
const args = { conversationId: 's-1', clientId: 'A', bindId: 'bind-A', force: false, username: 'sam' };
try {
  const data = await orchestrator.bindCall(args);
  assert.deepEqual(data, { conversationId: 's-1', webrtcSignalUrl: 'wss://mock/signal' });
  assert.equal(orchestrator.isCallActive('s-1'), true);
  assert.equal(sockets.size, 0);
  orchestrator.connected(args);
  await setImmediate();
  const [socket] = sockets;
  assert.match(resident.prompt, /voice call/);
  assert.equal(inputs[0].greeting, true);
  deliver(inputs[0]);
  speak('Hello there', 1);
  speak('How can I help?', 2);
  emit({ type: 'agent_settled', aborted: false });
  assert.deepEqual(
    frames.map((frame) => frame.type),
    ['token', 'end', 'token', 'end', 'floor_released'],
  );
  assert.notEqual(frames[0].speak_id, frames[2].speak_id);
  socket.frame({ type: 'abort', reason: 'barge_in', abort_id: 5 });
  assert.deepEqual(frames.at(-1), { type: 'abort_ack', abort_id: 5, ok: true });
  socket.frame({ type: 'rollback', heard_text: 'Hello', speak_id: frames[0].speak_id });
  socket.frame({ type: 'user', text: 'Wait' });
  await setImmediate();
  assert.deepEqual(
    corrections.map((edit) => edit.heard),
    ['Hello', ''],
  );
  assert.equal(inputs[1].username, 'sam');
  assert.equal(inputs[1].text, 'Wait');
  speak('Stale response', 3);
  deliver(inputs[1]);
  speak('New response', 4);
  assert.deepEqual(
    frames.flatMap((frame) => (frame.type === 'token' ? [frame.text] : [])),
    ['Hello there', 'How can I help?', 'New response'],
  );
  await assert.rejects(orchestrator.bindCall({ ...args, conversationId: 'unknown' }), { code: 'call_bind_failed_conversation_not_found' });
  await assert.rejects(orchestrator.bindCall({ ...args, clientId: 'B' }), { code: 'call_bind_failed_owned' });
  const replacement = { ...args, clientId: 'B', bindId: 'bind-B', force: true };
  await orchestrator.bindCall(replacement);
  orchestrator.connected(replacement);
  await setImmediate();
  socket.disconnect();
  assert.equal(sockets.size, 1);
  assert.equal(orchestrator.callHolder.get('s-1'), 'B');
  assert.deepEqual(ended, [{ clientId: 'A', type: 'call_ended', bindId: 'bind-A', conversationId: 's-1', reason: 'displaced' }]);
  await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });
  assert.equal(orchestrator.isCallActive('s-1'), false);
  assert.equal(resident.prompt, undefined);
  assert.equal(resident.recalled, inputs.at(-1).id);
  assert.equal(sockets.size, 0);
  assert.equal(listeners.size, 0);
  console.log('[mock] voice call passed');
} finally {
  await orchestrator.stop();
  dispose();
}
