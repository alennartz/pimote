// Tests for VoiceCallStore — exercises the phase state machine through the
// injected seams (sendCommand / createPeerConnection / getUserMedia /
// openSignaling) without any real WebRTC or WebSockets.

import { describe, it, expect, vi } from 'vitest';
import { VoiceCallStore } from './voice-call.svelte.js';
import type { VoiceCallSeams, VoicePeerConnection, VoiceSignalingSocket } from './voice-call.svelte.js';
import type { CallBindResponse, PimoteResponse } from '@pimote/shared';

function fakePeer(): VoicePeerConnection & { closed: boolean; tracks: Array<unknown> } {
  const state = { closed: false, tracks: [] as Array<unknown> };
  return {
    ...state,
    close() {
      this.closed = true;
    },
    addTrack(track: unknown) {
      this.tracks.push(track);
    },
  };
}

function fakeSignaling(): VoiceSignalingSocket & { closed: boolean; sent: Array<unknown> } {
  let resolveOpen!: () => void;
  const opened = new Promise<void>((r) => {
    resolveOpen = r;
  });
  // Open immediately — mirrors the way WS onopen fires in a microtask.
  queueMicrotask(() => resolveOpen());
  const listeners: Array<(msg: unknown) => void> = [];
  const ws: any = {
    closed: false,
    sent: [] as Array<unknown>,
    opened,
    send(msg: unknown) {
      this.sent.push(msg);
    },
    close() {
      this.closed = true;
    },
    onMessage(l: (msg: unknown) => void) {
      listeners.push(l);
      return () => {
        const idx = listeners.indexOf(l);
        if (idx >= 0) {
          listeners.splice(idx, 1);
        }
      };
    },
  };
  return ws;
}

function bindResponseData(): Omit<CallBindResponse, 'type' | 'id'> {
  return {
    conversationId: 's-1',
    webrtcSignalUrl: 'wss://speechmux/signal',
  };
}

function okResponse<T>(data: T): PimoteResponse<T> {
  return { id: 'r', success: true, data };
}

function errResponse(error: string): PimoteResponse<never> {
  return { id: 'r', success: false, error };
}

function setupStore(overrides: Partial<VoiceCallSeams> = {}) {
  const peer = fakePeer();
  const sig = fakeSignaling();
  const seams: VoiceCallSeams = {
    sendCommand: vi.fn(async () => okResponse(bindResponseData())) as any,
    createPeerConnection: vi.fn(() => peer),
    getUserMedia: vi.fn(async () => ({ stream: { id: 'stream' }, tracks: [{ kind: 'audio' }] })),
    openSignaling: vi.fn(() => sig),
    ...overrides,
  };
  const store = new VoiceCallStore(seams);
  return { store, seams, peer, sig };
}

describe('VoiceCallStore.startCall', () => {
  it('initial state is idle', () => {
    const { store } = setupStore();
    expect(store.state).toMatchObject({ phase: 'idle', conversationId: null, lastError: null });
  });

  it('happy path: idle → binding → connecting, sends call_bind, opens peer + signalling', async () => {
    const { store, seams, peer, sig } = setupStore();
    await store.startCall('s-1');

    expect(store.state.phase).toBe('connecting');
    expect(store.state.conversationId).toBe('s-1');
    expect(store.state.lastError).toBeNull();

    expect(seams.sendCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_bind', conversationId: 's-1' }));
    expect(seams.createPeerConnection).toHaveBeenCalledTimes(1);
    expect(seams.getUserMedia).toHaveBeenCalledTimes(1);
    expect(seams.openSignaling).toHaveBeenCalledWith('wss://speechmux/signal');
    expect(peer.tracks).toHaveLength(1);
    expect(sig.closed).toBe(false);
  });

  it('uses the bound conversation ID for events and controls when a direct call resolves to Manager', async () => {
    const { store, seams } = setupStore();
    await store.startCall('manager');
    expect(seams.sendCommand).toHaveBeenCalledExactlyOnceWith({ type: 'call_bind', id: expect.any(String), conversationId: 'manager' });
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    expect(store.state).toMatchObject({ phase: 'connected', conversationId: 's-1', queue: false });
    await store.abortAgent();
    expect(seams.sendCommand).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'call_abort', conversationId: 's-1' }));
    await store.endCall();
    expect(seams.sendCommand).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 's-1' }));
  });

  it('refuses to start a second call while one is in progress', async () => {
    const { store } = setupStore();
    await store.startCall('s-1');
    await expect(store.startCall('s-2')).rejects.toThrow('voice_call_already_in_progress');
  });

  it('server rejection returns store to idle and records error', async () => {
    const { store } = setupStore({ sendCommand: vi.fn(async () => errResponse('call_bind_failed_owned')) as any });
    await expect(store.startCall('s-1')).rejects.toThrow('call_bind_failed_owned');
    expect(store.state.phase).toBe('idle');
    expect(store.state.lastError).toBe('call_bind_failed_owned');
  });

  it('releases the server binding when microphone access fails', async () => {
    const { store, seams } = setupStore({
      getUserMedia: vi.fn(async () => {
        throw new Error('no-mic');
      }),
    });
    await expect(store.startCall('s-1')).rejects.toThrow('no-mic');
    expect(seams.sendCommand).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 's-1' }));
    expect(store.state.phase).toBe('idle');
    expect(store.state.lastError).toBe('no-mic');
  });

  it('signalling failure tears down peer and returns to idle', async () => {
    const peer = fakePeer();
    const { store } = setupStore({
      createPeerConnection: () => peer,
      openSignaling: () => {
        throw new Error('ws-fail');
      },
    });
    await expect(store.startCall('s-1')).rejects.toThrow('ws-fail');
    expect(peer.closed).toBe(true);
    expect(store.state.phase).toBe('idle');
  });
});

describe('work queue calls', () => {
  it('binds Manager in one command and interrupts only the call, without touching queued drafts', async () => {
    const { store, seams } = setupStore();
    const send = vi.mocked(seams.sendCommand);

    await store.startQueueCall();
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    await store.abortAgent();
    expect(store.state).toMatchObject({ phase: 'connected', queue: true, conversationId: 's-1' });
    await store.endCall();

    expect(send.mock.calls.map(([command]) => command)).toEqual([
      { type: 'call_bind', id: expect.any(String), queue: true },
      { type: 'call_abort', id: expect.any(String), conversationId: 's-1' },
      { type: 'call_end', id: expect.any(String), conversationId: 's-1', bindId: send.mock.calls[0][0].id },
    ]);
  });

  it('does not let a late bind after disconnect displace a subsequent direct call', async () => {
    const { store, seams } = setupStore();
    const bind = Promise.withResolvers<PimoteResponse>();
    vi.mocked(seams.sendCommand).mockReturnValueOnce(bind.promise);

    const starting = store.startQueueCall();
    await expect(store.startCall('s-1')).rejects.toThrow('voice_call_already_in_progress');
    store.disconnect();
    await store.startCall('s-1');
    bind.resolve(okResponse({ ...bindResponseData(), conversationId: 'home~manager' }));
    await starting;

    expect(store.state).toMatchObject({ phase: 'connecting', conversationId: 's-1', queue: false });
    expect(seams.getUserMedia).toHaveBeenCalledOnce();
    expect(seams.sendCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end' }));
  });

  it.each([true, false])('releases only a successful late bind on hangup (accepted: %s)', async (accepted) => {
    const { store, seams } = setupStore();
    const bind = Promise.withResolvers<PimoteResponse>();
    const send = vi.mocked(seams.sendCommand);
    send.mockReturnValueOnce(bind.promise);
    const starting = store.startQueueCall();
    const ending = store.endCall();
    expect(store.state.phase).toBe('ending');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end' }));

    bind.resolve(accepted ? okResponse(bindResponseData()) : errResponse('call_bind_failed_owned'));
    await Promise.all([starting, ending]);
    expect(store.state.phase).toBe('idle');
    expect(seams.getUserMedia).not.toHaveBeenCalled();
    expect(send.mock.calls.filter(([command]) => command.type === 'call_end')).toHaveLength(accepted ? 1 : 0);
  });

  it('honors mute during setup and releases the microphone on disconnect', async () => {
    const peer = { ...fakePeer(), setMicrophoneEnabled: vi.fn() };
    const track = { stop: vi.fn() };
    const { store } = setupStore({ createPeerConnection: () => peer, getUserMedia: async () => ({ stream: {}, tracks: [track] }) });

    const starting = store.startQueueCall();
    store.toggleMute();
    await starting;
    expect(peer.setMicrophoneEnabled).toHaveBeenCalledWith(false);
    store.disconnect();
    expect(track.stop).toHaveBeenCalled();
    expect(store.state.phase).toBe('idle');
  });
});

describe('RTC activation', () => {
  it('signals only the bound media peer once, even if the peer reconnects', async () => {
    const { store, seams } = setupStore();
    const send = vi.mocked(seams.sendCommand);
    await store.startQueueCall();
    expect(send).toHaveBeenCalledOnce();
    const bindId = send.mock.calls[0][0].id;
    await Promise.all([store.mediaConnected(), store.mediaConnected()]);
    expect(send.mock.calls.slice(1)).toEqual([[{ type: 'call_connected', id: expect.any(String), conversationId: 's-1', bindId }]]);
    expect(store.state.phase).toBe('connected');
  });

  it('releases the call if activation fails', async () => {
    const { store, seams, peer } = setupStore();
    const send = vi.mocked(seams.sendCommand);
    await store.startCall('s-1');
    send.mockResolvedValueOnce(errResponse('failed'));
    await store.mediaConnected();
    expect(peer.closed).toBe(true);
    expect(store.state).toMatchObject({ phase: 'idle', lastError: 'failed' });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 's-1', bindId: send.mock.calls[0][0].id }));
  });

  it('ignores failed activation of a replaced call to the same conversation', async () => {
    const { store, seams } = setupStore();
    const activation = Promise.withResolvers<PimoteResponse>();
    const send = vi.mocked(seams.sendCommand);
    await store.startCall('s-1');
    send.mockReturnValueOnce(activation.promise);
    const connecting = store.mediaConnected();
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', reason: 'displaced' });
    await store.startCall('s-1');
    await store.mediaConnected();
    activation.resolve(errResponse('failed'));
    await connecting;
    expect(store.state).toMatchObject({ phase: 'connected', lastError: null });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end' }));
  });
});

describe('VoiceCallStore.startCall races (#2)', () => {
  it('abandons the call when call_ended arrives during getUserMedia (no zombie + mic released)', async () => {
    let resolveGum!: (v: { stream: unknown; tracks: Array<unknown> }) => void;
    const gum = new Promise<{ stream: unknown; tracks: Array<unknown> }>((r) => {
      resolveGum = r;
    });
    const track = { kind: 'audio', stop: vi.fn() };
    const { store, seams } = setupStore({
      getUserMedia: vi.fn(() => gum),
    });

    const p = store.startCall('s-1');
    await vi.waitFor(() => expect(seams.getUserMedia).toHaveBeenCalled());

    // Displacement tears the call down while the mic prompt is open.
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', reason: 'displaced' } as any);
    expect(store.state.phase).toBe('idle');

    // Mic finally resolves — startCall must abandon, not resurrect a zombie.
    resolveGum({ stream: {}, tracks: [track] });
    await p;

    expect(seams.openSignaling).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(store.state.phase).toBe('idle');
    expect(store.state.conversationId).toBeNull();
  });

  it('does not regress phase or wipe startedAt when call_ready arrives during getUserMedia', async () => {
    let resolveGum!: (v: { stream: unknown; tracks: Array<unknown> }) => void;
    const gum = new Promise<{ stream: unknown; tracks: Array<unknown> }>((r) => {
      resolveGum = r;
    });
    const { store, seams } = setupStore({
      getUserMedia: vi.fn(() => gum),
      now: () => 12_345,
    });

    const p = store.startCall('s-1');
    await vi.waitFor(() => expect(seams.getUserMedia).toHaveBeenCalled());

    // Server reports ready mid-prompt → connected, startedAt stamped.
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' } as any);
    expect(store.state.phase).toBe('connected');
    expect(store.state.startedAt).toBe(12_345);

    resolveGum({ stream: {}, tracks: [{ kind: 'audio' }] });
    await p;

    // startCall's tail must not undo the connected/startedAt the event set.
    expect(store.state.phase).toBe('connected');
    expect(store.state.startedAt).toBe(12_345);
  });
});

describe('VoiceCallStore.handleServerEvent', () => {
  it('call_ready for a different conversation is ignored', async () => {
    const { store } = setupStore();
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-other' });
    expect(store.state.phase).toBe('connecting');
  });

  it('ignores a delayed call_ended from a previous binding to the same conversation', async () => {
    const { store, seams } = setupStore();
    const send = vi.mocked(seams.sendCommand);
    await store.startCall('s-1');
    const oldBind = send.mock.calls[0][0].id;
    await store.endCall();
    await store.startCall('s-1');
    const currentBind = send.mock.lastCall![0].id;
    await store.mediaConnected();

    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', bindId: oldBind, reason: 'displaced' });
    expect(store.state.phase).toBe('connected');
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', bindId: currentBind, reason: 'displaced' });
    expect(store.state).toMatchObject({ phase: 'idle', lastError: 'call_displaced' });
  });

  it('honors displacement of the pending queue bind before learning the canonical conversation ID', async () => {
    const { store, seams } = setupStore();
    const response = Promise.withResolvers<PimoteResponse>();
    const send = vi.mocked(seams.sendCommand).mockReturnValueOnce(response.promise);
    const starting = store.startQueueCall();

    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', bindId: send.mock.calls[0][0].id, reason: 'displaced' });
    response.resolve(okResponse(bindResponseData()));
    await starting;
    expect(store.state).toMatchObject({ phase: 'idle', lastError: 'call_displaced' });
    expect(seams.getUserMedia).not.toHaveBeenCalled();
  });

  it('call_ended returns store to idle and tears down the peer', async () => {
    const { store, peer, sig } = setupStore();
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', reason: 'user_hangup' });
    expect(store.state.phase).toBe('idle');
    expect(store.state.conversationId).toBeNull();
    expect(peer.closed).toBe(true);
    expect(sig.closed).toBe(true);
  });

  it('call_ended with reason=error records lastError', async () => {
    const { store } = setupStore();
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', reason: 'error' });
    expect(store.state.lastError).toBe('call_ended_error');
  });

  it('call_status ringing nudges binding → connecting', async () => {
    const { store } = setupStore({
      // Stall the bind so we can observe a ringing event in binding phase.
      sendCommand: vi.fn(async () => new Promise(() => {})) as any,
    });
    const startPromise = store.startCall('s-1').catch(() => {});
    // Micro-tick to let phase flip to 'binding'.
    await Promise.resolve();
    expect(store.state.phase).toBe('binding');
    store.handleServerEvent({ type: 'call_status', conversationId: 's-1', status: 'ringing' });
    expect(store.state.phase).toBe('connecting');
    void startPromise;
  });

  it('connects on call_ready and stays connected after a late binding status', async () => {
    const { store } = setupStore();
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    expect(store.state.phase).toBe('connected');

    store.handleServerEvent({ type: 'call_status', conversationId: 's-1', status: 'binding' });
    expect(store.state.phase).toBe('connected');
  });
});

describe('VoiceCallStore.endCall', () => {
  it('sends call_end, tears down, returns to idle', async () => {
    const { store, seams, peer } = setupStore();
    await store.startCall('s-1');
    await store.endCall();
    expect(store.state.phase).toBe('idle');
    expect(peer.closed).toBe(true);
    expect(seams.sendCommand).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 's-1' }));
  });

  it('idempotent — endCall from idle is a no-op', async () => {
    const { store, seams } = setupStore();
    await store.endCall();
    expect(store.state.phase).toBe('idle');
    expect(seams.sendCommand).not.toHaveBeenCalled();
  });

  it('tears down locally even when the server call_end command fails', async () => {
    const { store, peer, sig } = setupStore({
      sendCommand: vi.fn(async (cmd: any) => {
        if (cmd.type === 'call_bind') {
          return okResponse(bindResponseData());
        }
        throw new Error('ws-down');
      }) as any,
    });
    await store.startCall('s-1');
    await store.endCall();
    expect(store.state.phase).toBe('idle');
    expect(peer.closed).toBe(true);
    expect(sig.closed).toBe(true);
  });
});

describe('VoiceCallStore.startedAt', () => {
  it('startedAt is null while binding/connecting', async () => {
    const { store } = setupStore({ now: () => 5000 });
    await store.startCall('s-1');
    expect(store.state.phase).toBe('connecting');
    expect(store.state.startedAt).toBeNull();
  });

  it('startedAt is set on the first transition into connected', async () => {
    const { store } = setupStore({ now: () => 5000 });
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    expect(store.state.phase).toBe('connected');
    expect(store.state.startedAt).toBe(5000);
  });

  it('startedAt is not reset by a second call_ready event for the same conversation', async () => {
    let t = 1000;
    const { store } = setupStore({ now: () => (t += 1000) });
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    const first = store.state.startedAt;
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    expect(store.state.startedAt).toBe(first);
  });

  it('startedAt is cleared when call_ended returns the store to idle', async () => {
    const { store } = setupStore({ now: () => 5000 });
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    expect(store.state.startedAt).toBe(5000);
    store.handleServerEvent({ type: 'call_ended', conversationId: 's-1', reason: 'user_hangup' });
    expect(store.state.startedAt).toBeNull();
  });

  it('startedAt is cleared when endCall returns the store to idle', async () => {
    const { store } = setupStore({ now: () => 5000 });
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    await store.endCall();
    expect(store.state.startedAt).toBeNull();
  });
});

describe('VoiceCallStore.abortAgent', () => {
  it('reports a rejected holder command without aborting the conversation or disconnecting', async () => {
    const { store, seams } = setupStore();
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    const send = vi.mocked(seams.sendCommand).mockClear().mockResolvedValueOnce(errResponse('not_owner'));

    await store.abortAgent();

    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'call_abort', id: expect.any(String), conversationId: 's-1' });
    expect(store.state).toMatchObject({ phase: 'connected', lastError: 'call_abort_failed' });
  });

  it('is a no-op when idle', async () => {
    const sendCommand = vi.fn(async () => okResponse({}));
    const { store } = setupStore({ sendCommand });
    await store.abortAgent();
    expect(sendCommand).not.toHaveBeenCalled();
    expect(store.state.phase).toBe('idle');
  });

  it('swallows sendCommand errors and stays connected', async () => {
    const sendCommand = vi.fn(async (cmd: any) => {
      if (cmd.type === 'call_bind') {
        return okResponse(bindResponseData());
      }
      throw new Error('ws-down');
    });
    const { store } = setupStore({ sendCommand: sendCommand as any });
    await store.startCall('s-1');
    store.handleServerEvent({ type: 'call_ready', conversationId: 's-1' });
    await expect(store.abortAgent()).resolves.toBeUndefined();
    expect(store.state.phase).toBe('connected');
  });
});

describe('VoiceCallStore.toggleMute', () => {
  it('toggles mic muted while a call is active', async () => {
    const { store } = setupStore();
    await store.startCall('s-1');
    expect(store.state.micMuted).toBe(false);
    store.toggleMute();
    expect(store.state.micMuted).toBe(true);
    store.toggleMute();
    expect(store.state.micMuted).toBe(false);
  });

  it('is a no-op when idle', () => {
    const { store } = setupStore();
    store.toggleMute();
    expect(store.state.micMuted).toBe(false);
  });
});
