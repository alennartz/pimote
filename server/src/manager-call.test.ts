import { once } from 'node:events';
import { createAssistantMessageEventStream, fauxAssistantMessage as reply, fauxText, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { setup } from '../test-utils/queue-monitor.js';
import { buildVoiceOrchestrator } from './voice-orchestrator-boot.js';
import type { OutgoingFrame } from './voice/speechmux-client.js';

it('streams a queue call in Manager’s shared chat, remembers what was heard and resumes over text', async () => {
  const { config, chat, manager, resident, start, alice, bob } = await setup();
  const speechmux = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(speechmux, 'listening');
  const address = speechmux.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing Speechmux address');
  }
  const boot = buildVoiceOrchestrator({
    config: { ...config, voice: { speechmuxSignalUrl: 'https://signal.test', speechmuxLlmWsUrl: `ws://127.0.0.1:${address.port}` } },
    clientRegistry: new Map(),
    conversationManager: manager,
    monitorQueue: start,
  })!;
  onTestFinished(async () => {
    await boot.shutdown();
    for (const client of speechmux.clients) {
      client.terminate();
    }
    speechmux.close();
  });
  const requests: Array<TranscriptContext> = [];
  const frames: Array<OutgoingFrame> = [];
  const connected = Promise.withResolvers<WebSocket>();
  speechmux.on('connection', (peer) => {
    peer.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
    connected.resolve(peer);
  });
  const spoken = () => frames.map((frame) => (frame.type === 'token' ? frame.text : '')).join('');
  const floor = (count: number) => vi.waitFor(() => expect(frames.filter((f) => f.type === 'floor_released')).toHaveLength(count), { timeout: 5000 });
  const continueAnswer = Promise.withResolvers<void>();
  onTestFinished(() => {
    continueAnswer.resolve();
  });
  const greeting = createAssistantMessageEventStream();
  const started = Promise.withResolvers<void>();
  vi.spyOn(resident.provider, 'streamSimple').mockImplementationOnce((_model, context) => {
    requests.push(context);
    started.resolve();
    return greeting;
  });
  resident.setResponses([
    (context) => {
      requests.push(context);
      return reply([fauxText('Checking.'), fauxToolCall('pimote_peek_conversation', {})], { stopReason: 'toolUse' });
    },
    async (context) => {
      requests.push(context);
      await continueAnswer.promise;
      return reply('Your item is ready.');
    },
    (context) => {
      requests.push(context);
      return reply('Back at the desk.');
    },
  ]);
  const conversationId = chat.id;
  await boot.orchestrator.bindCall({ conversationId, clientId: 'phone', username: 'Alice', force: false, queue: true, bindId: 'start' });
  await connected.promise;
  expect(requests).toHaveLength(0);
  expect(boot.orchestrator.connected({ conversationId, clientId: 'phone', bindId: 'start' })).toBe(true);
  const peer = await connected.promise;
  await started.promise;
  const message = reply('Ready. Two things to cover.');
  greeting.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
  const partial = { ...message, content: [fauxText('')], stopReason: 'pending' as const };
  greeting.push({ type: 'text_start', contentIndex: 0, partial });
  try {
    for (const delta of ['Ready.', ' Two', ' things']) {
      partial.content[0].text += delta;
      greeting.push({ type: 'text_delta', contentIndex: 0, delta, partial });
    }
    await vi.waitFor(() => expect(spoken()).toBe('Ready. Two things'));
    expect(frames.flatMap((frame) => (frame.type === 'token' ? [frame.text] : []))).toEqual(['Ready.', ' Two', ' things']);
  } finally {
    greeting.push({ type: 'done', reason: 'stop', message });
    greeting.end(message);
  }
  await floor(1);
  expect(spoken()).toBe('Ready. Two things to cover.');
  expect(JSON.stringify(requests[0])).toContain(alice.session.sessionId);
  expect(JSON.stringify(requests[0])).not.toContain(bob.session.sessionId);
  expect(getCurrentSystemPrompt(requests[0].messages)).toContain('<work_queue>');
  const block = frames.find((frame) => frame.type === 'token');
  expect(block?.speak_id).toBeTruthy();
  peer.send(JSON.stringify({ type: 'abort', abort_id: 1, reason: 'barge_in' }));
  await vi.waitFor(() => expect(frames).toContainEqual({ type: 'abort_ack', abort_id: 1, ok: true }));
  peer.send(JSON.stringify({ type: 'rollback', speak_id: block?.speak_id, heard_text: 'Ready.' }));
  peer.send(JSON.stringify({ type: 'user', text: 'What is first?' }));
  try {
    await vi.waitFor(() => expect(spoken()).toMatch(/Checking\.$/), { timeout: 5000 });
    expect(JSON.stringify(requests[1].messages)).not.toContain('Two things to cover.');
  } finally {
    continueAnswer.resolve();
  }
  await floor(2);
  expect(spoken()).toBe('Ready. Two things to cover.Checking.Your item is ready.');
  expect(requests[2].messages).toContainEqual(expect.objectContaining({ role: 'toolResult', isError: false }));
  await boot.orchestrator.endCall({ conversationId, reason: 'user_hangup' });
  await chat.submit('Continue in text.');
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  const prompt = getCurrentSystemPrompt(requests[3].messages);
  expect(prompt).not.toContain('<work_queue>');
  expect(prompt).not.toContain('on a voice call');
  const transcript = await chat.recentConversation();
  expect(transcript).toContainEqual(expect.objectContaining({ author: 'alice', message: 'What is first?' }));
  expect(transcript).toContainEqual(expect.objectContaining({ message: 'Ready. Two things to cover.' }));
}, 20_000);
