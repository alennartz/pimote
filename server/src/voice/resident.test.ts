import { setImmediate } from 'node:timers/promises';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { bindResidentVoice } from './index.js';
import type { ResidentEvent, VoiceInput, VoiceResident } from './resident.js';
import type { IncomingFrame, OutgoingFrame, SpeechmuxClient } from './speechmux-client.js';
import { VOICE_CALL_STARTED_SENTINEL } from './state-machine.js';

function call() {
  const bus = createEventBus();
  const events = new Set<(event: ResidentEvent) => void>();
  const incoming = new Set<(frame: IncomingFrame) => void>();
  const frames: Array<OutgoingFrame> = [];
  const inputs: Array<VoiceInput> = [];
  const socket: SpeechmuxClient = {
    send(frame) {
      frames.push(frame);
    },
    onFrame(listener) {
      incoming.add(listener);
      return () => incoming.delete(listener);
    },
    onDisconnect: () => () => {},
    close: vi.fn(),
  };
  const resident = {
    cwd: '/tmp',
    subscribe(listener) {
      events.add(listener);
      return () => events.delete(listener);
    },
    setVoicePrompt: vi.fn(),
    prepare: vi.fn(async () => {}),
    submit: vi.fn(async (input: VoiceInput) => {
      inputs.push(input);
    }),
    withdraw: vi.fn(),
    reconcile: vi.fn(async () => {}),
  } satisfies VoiceResident;
  const dispose = bindResidentVoice(bus, resident, async () => socket);
  const emit = (event: unknown) => {
    for (const listener of events) {
      listener(event as ResidentEvent);
    }
  };
  const final = (text: string, timestamp: number) => {
    const message = { role: 'assistant', content: [{ type: 'text', text }], timestamp };
    emit({ type: 'message_start', message });
    emit({ type: 'message_end', message, entryId: String(timestamp) });
  };
  return {
    resident,
    frames,
    inputs,
    events,
    socket,
    emit,
    final,
    dispose,
    deliver: ({ id, text }: VoiceInput) => emit({ type: 'message_start', message: { role: 'user', content: text }, clientMessageId: id }),
    frame(frame: IncomingFrame) {
      for (const listener of incoming) {
        listener(frame);
      }
    },
    async start(snapshot?: string | Promise<string>, connected?: SpeechmuxClient) {
      const queueSnapshot = snapshot === undefined ? undefined : Promise.resolve(snapshot);
      bus.emit('pimote:voice:activate', {
        type: 'pimote:voice:activate',
        conversationId: 'manager',
        speechmuxWsUrl: 'ws://test',
        username: 'Pat',
        queueSnapshot,
        socket: connected,
      });
      await setImmediate();
    },
    stop: () => bus.emit('pimote:voice:cancel-pending', undefined),
    leave: () => bus.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', conversationId: 'manager' }),
  };
}

describe('resident call binding', () => {
  it('greets once after settlement, queues early speech in order and withdraws only undelivered inputs on hangup', async () => {
    const h = call();
    const settled = Promise.withResolvers<void>();
    h.resident.prepare.mockReturnValueOnce(settled.promise);
    await h.start('First item: release');
    h.final('Pre-call work', 1);
    h.frame({ type: 'user', text: 'First' });
    h.frame({ type: 'user', text: 'Second' });
    expect(h.frames).toEqual([]);
    expect(h.inputs).toEqual([]);
    expect(h.resident.setVoicePrompt).not.toHaveBeenCalled();
    settled.resolve();
    await setImmediate();
    expect(h.inputs.map(({ text }) => text)).toEqual([expect.stringContaining(VOICE_CALL_STARTED_SENTINEL), 'First', 'Second']);
    expect(h.inputs[0].text).toContain('First item: release');
    expect(h.inputs.map(({ username }) => username)).toEqual(['Pat', 'Pat', 'Pat']);
    expect(new Set(h.inputs.map(({ id }) => id)).size).toBe(3);
    h.deliver(h.inputs[0]);
    h.deliver(h.inputs[1]);
    h.leave();
    expect(h.resident.withdraw).toHaveBeenCalledExactlyOnceWith(h.inputs[2].id);
    expect(h.resident.setVoicePrompt).toHaveBeenLastCalledWith(undefined);
    expect(h.events.size).toBe(0);
    expect(h.socket.close).toHaveBeenCalledOnce();
    h.dispose();
  });

  it('admits speech buffered before media connection only after preparing the greeting', async () => {
    const h = call();
    const ready = Promise.withResolvers<void>();
    h.resident.prepare.mockReturnValueOnce(ready.promise);
    await h.start(undefined, {
      ...h.socket,
      onFrame(listener) {
        listener({ type: 'user', text: 'Hello' });
        return () => {};
      },
    });
    expect(h.inputs).toEqual([]);
    ready.resolve();
    await setImmediate();
    expect(h.inputs.map((input) => input.text)).toEqual([VOICE_CALL_STARTED_SENTINEL, 'Hello']);
    h.dispose();
  });

  it('accepts early speech while queue focus is loading, but submits it only after the greeting', async () => {
    const h = call();
    const focus = Promise.withResolvers<string>();
    await h.start(focus.promise);
    expect(h.resident.prepare).not.toHaveBeenCalled();
    h.frame({ type: 'user', text: 'Where are we?' });
    await setImmediate();
    expect(h.inputs).toEqual([]);
    focus.resolve('Focus: launch');
    await setImmediate();
    expect(h.inputs.map((input) => input.text)).toEqual([expect.stringContaining('Focus: launch'), 'Where are we?']);
    h.dispose();
  });

  it('releases the socket without forwarding early speech if queue activation fails', async () => {
    const h = call();
    const focus = Promise.withResolvers<string>();
    await h.start(focus.promise);
    h.frame({ type: 'user', text: 'Who is next?' });
    focus.reject(new Error('queue unavailable'));
    await setImmediate();
    expect(h.resident.prepare).not.toHaveBeenCalled();
    await setImmediate();
    expect(h.inputs).toEqual([]);
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.events.size).toBe(0);
    h.dispose();
  });

  it('fences an interrupted producer immediately, repairs its final entry and stays muted through a tool round until delivery', async () => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    const message = { role: 'assistant', timestamp: 8, content: [{ type: 'text', text: 'One moment' }] };
    h.emit({ type: 'message_start', message });
    h.emit({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'One mo' } });
    const token = h.frames[0];
    if (token.type !== 'token') {
      throw new Error('Expected live speech');
    }
    h.frame({ type: 'abort', reason: 'barge_in', abort_id: 5 });
    expect(h.frames).toEqual([token, { type: 'abort_ack', abort_id: 5, ok: true }]);
    h.frame({ type: 'rollback', speak_id: token.speak_id, heard_text: 'One' });
    h.frame({ type: 'user', text: 'Wait' });
    h.emit({ type: 'message_end', entryId: 'actual-entry', message });
    await setImmediate();
    expect(h.resident.reconcile).toHaveBeenCalledWith([expect.objectContaining({ entryId: 'actual-entry', contentIndex: 0, heard: 'One' })]);
    h.final('Stale tool round', 9);
    expect(h.frames).toHaveLength(2);
    h.deliver(h.inputs[1]);
    h.final('New reply', 10);
    expect(h.frames.filter((frame) => frame.type === 'token').map(({ text }) => text)).toEqual(['One mo', 'New reply']);
    h.dispose();
  });

  it('acknowledges cooperative closure and releases the binding before another caller can send speech', async () => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    const sent = vi.spyOn(h.socket, 'send');
    h.frame({ type: 'abort', reason: 'session_closed', abort_id: 9 });
    h.frame({ type: 'user', text: 'Another caller' });
    await setImmediate();
    expect(sent).toHaveBeenCalledExactlyOnceWith({ type: 'abort_ack', abort_id: 9, ok: true });
    expect(sent).toHaveBeenCalledBefore(vi.mocked(h.socket.close));
    expect(h.resident.setVoicePrompt).toHaveBeenLastCalledWith(undefined);
    expect(h.events.size).toBe(0);
    expect(h.inputs).toHaveLength(1);
    h.dispose();
  });

  it.each([true, false])('removes unheard answers completed while waiting for rollback (with block ID: %s)', async (identified) => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    h.final('One moment', 7);
    const token = h.frames.find((frame) => frame.type === 'token');
    h.frame({ type: 'abort', reason: 'barge_in', abort_id: 10 });
    h.final('Answer during cancellation', 8);
    h.emit({ type: 'agent_settled', aborted: false });
    h.frame({ type: 'rollback', speak_id: identified ? token?.speak_id : '', heard_text: 'One' });
    expect(h.resident.reconcile).toHaveBeenCalledWith([
      { entryId: '7', timestamp: 7, contentIndex: 0, heard: 'One' },
      { entryId: '8', timestamp: 8, contentIndex: 0, heard: '' },
    ]);
    expect(h.frames.map((frame) => frame.type)).toEqual(['token', 'end', 'abort_ack']);
    h.dispose();
  });

  it('preserves a burst of tiny deltas while a socket write drains', async () => {
    const h = call();
    const blocked = Promise.withResolvers<void>();
    vi.spyOn(h.socket, 'send').mockReturnValueOnce(blocked.promise);
    await h.start();
    h.deliver(h.inputs[0]);
    h.final('Checking.', 1);
    const message = { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'A'.repeat(1024) }] };
    h.emit({ type: 'message_start', message });
    for (let i = 0; i < 1024; i++) {
      h.emit({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'A' } });
    }
    h.emit({ type: 'message_end', message, entryId: 'two' });
    blocked.resolve();
    await setImmediate();
    expect(h.frames.map((frame) => (frame.type === 'token' ? frame.text : '')).join('')).toBe('A'.repeat(1024));
    expect(h.socket.close).not.toHaveBeenCalled();
    h.dispose();
  });

  it.each(['frames', 'bytes'])('ends an overloaded call when undrained %s exceed the backlog budget', async (limit) => {
    const h = call();
    const blocked = Promise.withResolvers<void>();
    const send = vi.spyOn(h.socket, 'send').mockReturnValueOnce(blocked.promise);
    await h.start();
    h.deliver(h.inputs[0]);
    h.final('Blocked', 0);
    if (limit === 'frames') {
      for (let i = 1; i <= 4096; i++) {
        h.final('Next', i);
      }
    } else {
      h.final('X'.repeat(2 * 1024 * 1024), 1);
    }
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.events.size).toBe(0);
    expect(h.resident.setVoicePrompt).toHaveBeenLastCalledWith(undefined);
    blocked.resolve();
    await setImmediate();
    expect(send).toHaveBeenCalledOnce();
    h.dispose();
  });

  it('releases a silent notice, and only a fresh run can resume speech after noise with no transcript', async () => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    h.emit({ type: 'agent_settled', aborted: false });
    h.emit({ type: 'agent_start' });
    h.emit({ type: 'agent_settled', aborted: false });
    expect(h.frames).toEqual([{ type: 'floor_released' }, { type: 'floor_released' }]);
    h.emit({ type: 'agent_start' });
    h.frame({ type: 'abort', reason: 'user_speaking', abort_id: 11 });
    h.emit({ type: 'agent_start' });
    h.final('Not yet', 7);
    h.emit({ type: 'agent_settled', aborted: false });
    h.emit({ type: 'agent_start' });
    h.final('New notice', 8);
    expect(h.frames.filter((frame) => frame.type === 'token').map(({ text }) => text)).toEqual(['New notice']);
    h.dispose();
  });

  it('abandons queued frames and acknowledges immediately even when a prior socket write is blocked', async () => {
    const h = call();
    const blocked = Promise.withResolvers<void>();
    const send = h.socket.send;
    vi.spyOn(h.socket, 'send').mockImplementationOnce((frame) => {
      void send(frame);
      return blocked.promise;
    });
    await h.start();
    h.deliver(h.inputs[0]);
    h.final('In flight', 7);
    h.final('Queued', 8);
    h.emit({ type: 'agent_settled', aborted: false });
    h.frame({ type: 'abort', reason: 'barge_in', abort_id: 11 });
    expect(h.frames).toEqual([expect.objectContaining({ type: 'token', text: 'In flight' }), { type: 'abort_ack', abort_id: 11, ok: true }]);
    blocked.resolve();
    await setImmediate();
    expect(h.frames).toHaveLength(2);
    h.dispose();
  });

  it('closes a block at the next content index, and empty hearing removes the entire interrupted answer', async () => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    const message = {
      role: 'assistant',
      timestamp: 3,
      content: [
        { type: 'text', text: 'First' },
        { type: 'text', text: 'Second' },
      ],
    };
    h.emit({ type: 'message_start', message });
    for (const [contentIndex, delta] of ['Fi', 'Sec'].entries()) {
      h.emit({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', contentIndex, delta, partial: message } });
    }
    h.emit({ type: 'message_end', message, entryId: 'entry' });
    expect(h.frames.map((frame) => (frame.type === 'token' ? frame.text : frame.type))).toEqual(['Fi', 'rst', 'end', 'Sec', 'ond', 'end']);
    const token = h.frames.filter((frame) => frame.type === 'token').at(-1);
    h.frame({ type: 'rollback', speak_id: token?.speak_id, heard_text: '' });
    expect(h.resident.reconcile).toHaveBeenCalledWith([0, 1].map((contentIndex) => ({ entryId: 'entry', timestamp: 3, contentIndex, heard: '' })));
    h.dispose();
  });

  it('never starts the greeting or replaces the prompt if a late setup completes after transfer', async () => {
    const h = call();
    const late = Promise.withResolvers<void>();
    h.resident.prepare.mockReturnValueOnce(late.promise);
    await h.start('old focus');
    h.leave();
    await h.start('new focus');
    late.resolve();
    await setImmediate();
    expect(h.inputs.map((input) => input.text)).toEqual([expect.stringContaining('new focus')]);
    expect(h.resident.setVoicePrompt).toHaveBeenCalledTimes(2);
    h.dispose();
  });

  it('cancels only the waiting inputs on stop and releases the floor for a silent new reply', async () => {
    const h = call();
    await h.start();
    h.deliver(h.inputs[0]);
    h.frame({ type: 'user', text: 'Discard me' });
    await setImmediate();
    h.stop();
    expect(h.resident.withdraw).toHaveBeenCalledExactlyOnceWith(h.inputs[1].id);
    h.frame({ type: 'user', text: 'Go again' });
    await setImmediate();
    h.deliver(h.inputs[2]);
    h.emit({ type: 'agent_settled', aborted: false });
    expect(h.frames).toEqual([{ type: 'floor_released' }]);
    h.dispose();
    expect(h.socket.close).toHaveBeenCalledOnce();
  });
});
