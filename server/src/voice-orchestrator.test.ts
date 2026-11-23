import { describe, it, expect, vi } from 'vitest';
import { VoiceOrchestrator, CallBindError, type VoiceSessionBusResolver } from './voice-orchestrator.js';
import type { PimoteConfig } from './config.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
import type { EventBusController } from '@earendil-works/pi-coding-agent';

// --- Helpers ------------------------------------------------------------------

function fakeConfig(overrides: Partial<PimoteConfig> = {}): PimoteConfig {
  return {
    roots: ['/tmp'],
    managerRoot: '/tmp/manager-root',
    idleTimeout: 1000,
    bufferSize: 10,
    port: 3000,
    voice: { speechmuxLlmWsUrl: 'ws://speechmux/llm', speechmuxSignalUrl: 'wss://speechmux/signal' },
    ...overrides,
  } as PimoteConfig;
}

function fakeBus(): EventBusController & { emitted: { type: string; payload: unknown }[] } {
  const emitted: { type: string; payload: unknown }[] = [];
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  return {
    emitted,
    emit(type: string, payload: unknown) {
      emitted.push({ type, payload });
      for (const l of listeners.get(type) ?? []) l(payload);
    },
    on(type: string, handler: (payload: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
      return () => {
        const cur = listeners.get(type) ?? [];
        listeners.set(
          type,
          cur.filter((h) => h !== handler),
        );
      };
    },
    clear() {
      listeners.clear();
    },
  } as unknown as EventBusController & { emitted: { type: string; payload: unknown }[] };
}

function fakeSlot(id: string): ManagedSlot {
  return { sessionState: { id } } as unknown as ManagedSlot;
}

// --- Setup --------------------------------------------------------------------

function makeOrchestrator(options?: {
  slotLookup?: Map<string, ManagedSlot>;
  busLookup?: Map<string, ReturnType<typeof fakeBus>>;
  configOverrides?: Partial<PimoteConfig>;
  notifyCallEnded?: (sessionId: string) => void;
}) {
  const slots = options?.slotLookup ?? new Map<string, ManagedSlot>([['s-1', fakeSlot('s-1')]]);
  const buses = options?.busLookup ?? new Map([['s-1', fakeBus()]]);

  const resolver: VoiceSessionBusResolver = {
    getSlot: (id) => slots.get(id) ?? null,
    getEventBus: (id) => buses.get(id) ?? null,
  };

  const orchestrator = new VoiceOrchestrator({
    config: fakeConfig(options?.configOverrides),
    sessionManager: {} as PimoteSessionManager,
    busResolver: resolver,
    notifyCallEnded: options?.notifyCallEnded,
  });

  return { orchestrator, buses, slots };
}

// =============================================================================

describe('VoiceOrchestrator lifecycle', () => {
  it('stop() clears active-call state and is idempotent', async () => {
    const { orchestrator } = makeOrchestrator();
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    expect(orchestrator.isCallActive('s-1')).toBe(true);
    await orchestrator.stop();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
    expect(orchestrator.callHolder.size).toBe(0);
    await orchestrator.stop();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
  });
});

describe('VoiceOrchestrator.bindCall', () => {
  it('emits pimote:voice:activate on the session bus and returns signalling info', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    const res = await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    expect(res.sessionId).toBe('s-1');
    expect(res.webrtcSignalUrl).toBe('wss://speechmux/signal');
    // The pimote side no longer mints or proxies per-call auth tokens or
    // TURN creds — speechmux owns both now (DR-015 / DR-016).
    expect(res).not.toHaveProperty('callToken');
    expect(res).not.toHaveProperty('turn');

    const bus = buses.get('s-1')!;
    expect(bus.emitted).toEqual([
      {
        type: 'pimote:voice:activate',
        payload: {
          type: 'pimote:voice:activate',
          sessionId: 's-1',
          speechmuxWsUrl: 'ws://speechmux/llm',
        },
      },
    ]);
  });

  it('throws call_bind_failed_session_not_found for unknown session', async () => {
    const { orchestrator } = makeOrchestrator({ slotLookup: new Map() });
    await expect(orchestrator.bindCall({ sessionId: 'missing', clientId: 'c-1', force: false })).rejects.toMatchObject({
      name: 'CallBindError',
      code: 'call_bind_failed_session_not_found',
    });
  });

  it('throws call_bind_failed_owned when already bound and force=false', async () => {
    const { orchestrator } = makeOrchestrator();
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'first', force: false });
    await expect(orchestrator.bindCall({ sessionId: 's-1', clientId: 'second', force: false })).rejects.toBeInstanceOf(CallBindError);
  });

  it('missing speechmux URLs surfaces as call_bind_failed_internal (voice disabled)', async () => {
    const { orchestrator } = makeOrchestrator({
      configOverrides: { voice: {} as PimoteConfig['voice'] },
    });
    await expect(orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false })).rejects.toMatchObject({ code: 'call_bind_failed_internal' });
  });

  it('isCallActive reflects a successful bind', async () => {
    const { orchestrator } = makeOrchestrator();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    expect(orchestrator.isCallActive('s-1')).toBe(true);
  });
});

describe('VoiceOrchestrator.endCall', () => {
  it('emits pimote:voice:deactivate and clears active-call state', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });

    const bus = buses.get('s-1')!;
    expect(bus.emitted.map((e) => e.type)).toEqual(['pimote:voice:activate', 'pimote:voice:deactivate']);
    expect(orchestrator.isCallActive('s-1')).toBe(false);
  });

  it('is idempotent — a second endCall for the same session is a no-op', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
    await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
    const bus = buses.get('s-1')!;
    expect(bus.emitted.filter((e) => e.type === 'pimote:voice:deactivate')).toHaveLength(1);
  });

  it('endCall for an unbound session does not emit and does not throw', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.endCall({ sessionId: 's-1', reason: 'server_ended' });
    const bus = buses.get('s-1')!;
    expect(bus.emitted).toEqual([]);
  });
});

describe('VoiceOrchestrator extension self-deactivation (H4)', () => {
  it('a deactivate emitted by the extension clears state and notifies the owner', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator, buses } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    expect(orchestrator.isCallActive('s-1')).toBe(true);

    // Simulate the voice extension self-deactivating (speechmux WS dropped).
    const bus = buses.get('s-1')!;
    bus.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', sessionId: 's-1' });

    expect(orchestrator.isCallActive('s-1')).toBe(false);
    expect(notifyCallEnded).toHaveBeenCalledWith('s-1');
    expect(orchestrator.callHolder.has('s-1')).toBe(false);
  });

  it('our own endCall does not trigger notifyCallEnded (no feedback loop)', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
    expect(notifyCallEnded).not.toHaveBeenCalled();
  });

  it('a deactivate after the call already ended is ignored', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator, buses } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    await orchestrator.endCall({ sessionId: 's-1', reason: 'user_hangup' });
    // A late/duplicate deactivate must not re-notify.
    buses.get('s-1')!.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', sessionId: 's-1' });
    expect(notifyCallEnded).not.toHaveBeenCalled();
  });

  it('reads updated voice URLs from configSupplier for new calls without disrupting active calls', async () => {
    let liveConfig = fakeConfig({
      voice: { speechmuxSignalUrl: 'wss://old/signal', speechmuxLlmWsUrl: 'ws://old/llm' },
    });
    const slots = new Map<string, ManagedSlot>([
      ['s-1', fakeSlot('s-1')],
      ['s-2', fakeSlot('s-2')],
    ]);
    const buses = new Map<string, ReturnType<typeof fakeBus>>([
      ['s-1', fakeBus()],
      ['s-2', fakeBus()],
    ]);
    const orchestrator = new VoiceOrchestrator({
      config: liveConfig,
      configSupplier: () => liveConfig,
      sessionManager: {} as unknown as PimoteSessionManager,
      busResolver: {
        getSlot: (id) => slots.get(id) ?? null,
        getEventBus: (id) => buses.get(id) ?? null,
      },
    });

    const first = await orchestrator.bindCall({ sessionId: 's-1', clientId: 'c-1', force: false });
    expect(first.webrtcSignalUrl).toBe('wss://old/signal');

    liveConfig = fakeConfig({
      voice: { speechmuxSignalUrl: 'wss://new/signal', speechmuxLlmWsUrl: 'ws://new/llm' },
    });

    const second = await orchestrator.bindCall({ sessionId: 's-2', clientId: 'c-2', force: false });
    expect(second.webrtcSignalUrl).toBe('wss://new/signal');
    expect(orchestrator.isCallActive('s-1')).toBe(true);
    expect(orchestrator.isCallActive('s-2')).toBe(true);
  });
});
