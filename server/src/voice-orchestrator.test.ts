import { describe, it, expect, vi } from 'vitest';
import { VoiceOrchestrator, CallBindError } from './voice-orchestrator.js';
import type { VoiceConversationBusResolver } from './voice-orchestrator.js';
import type { PimoteConfig } from './config.js';
import type { EventBusController } from '@earendil-works/pi-coding-agent';

function fakeConfig(overrides: Partial<PimoteConfig> = {}): PimoteConfig {
  return {
    roots: ['/tmp'],
    managerRoot: '/tmp/manager-root',
    idleTimeout: 1000,
    bufferSize: 10,
    port: 3000,
    voice: { speechmuxLlmWsUrl: 'ws://speechmux/llm', speechmuxSignalUrl: 'wss://speechmux/signal' },
    ...overrides,
  };
}

function fakeBus(): EventBusController & { emitted: Array<{ type: string; payload: unknown }> } {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  return {
    emitted,
    emit(type: string, payload: unknown) {
      emitted.push({ type, payload });
      for (const l of listeners.get(type) ?? []) {
        l(payload);
      }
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
  };
}

function makeOrchestrator(options?: {
  busLookup?: Map<string, ReturnType<typeof fakeBus>>;
  configOverrides?: Partial<PimoteConfig>;
  notifyCallEnded?: (conversationId: string) => void;
  monitorQueue?: (username: string, signal: AbortSignal) => Promise<{ snapshot: string; release: () => void }>;
}) {
  const buses = options?.busLookup ?? new Map([['s-1', fakeBus()]]);

  const resolver: VoiceConversationBusResolver = {
    getEventBus: (id) => buses.get(id) ?? null,
  };

  const orchestrator = new VoiceOrchestrator({
    config: fakeConfig(options?.configOverrides),
    busResolver: resolver,
    notifyCallEnded: options?.notifyCallEnded,
    monitorQueue: options?.monitorQueue,
  });

  return { orchestrator, buses };
}

describe('VoiceOrchestrator lifecycle', () => {
  it('does not let a cancelled queue startup speak into a subsequent direct call', async () => {
    const start = Promise.withResolvers<{ snapshot: string; release: () => void }>();
    const release = vi.fn();
    const { orchestrator, buses } = makeOrchestrator({ monitorQueue: () => start.promise });
    const conversationId = 's-1';
    await orchestrator.bindCall({ conversationId, queue: true, clientId: 'first', bindId: 'one', force: false });
    orchestrator.connected({ conversationId, clientId: 'first', bindId: 'one' });
    await orchestrator.endCall({ conversationId, reason: 'server_ended' });
    await orchestrator.bindCall({ conversationId, clientId: 'second', bindId: 'two', force: false });
    start.resolve({ snapshot: 'first queue', release });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(orchestrator.connected({ conversationId, clientId: 'first', bindId: 'one' })).toBe(false);
    expect(orchestrator.callHolder.get(conversationId)).toBe('second');
    expect(buses.get(conversationId)?.emitted.filter((event) => event.type === 'pimote:voice:activate')).toHaveLength(1);
  });

  it('expires an abandoned reservation without starting voice or a queue watch', async () => {
    vi.useFakeTimers();
    try {
      const monitorQueue = vi.fn();
      const { orchestrator, buses } = makeOrchestrator({ monitorQueue });
      await orchestrator.bindCall({ conversationId: 's-1', clientId: 'phone', queue: true, force: false, bindId: 'lost' });
      await vi.runAllTimersAsync();
      expect(orchestrator.isCallActive('s-1')).toBe(false);
      expect(monitorQueue).not.toHaveBeenCalled();
      expect(buses.get('s-1')!.emitted).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('stop() clears active-call state and is idempotent', async () => {
    const { orchestrator } = makeOrchestrator();
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false });
    expect(orchestrator.isCallActive('s-1')).toBe(true);
    await orchestrator.stop();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
    expect(orchestrator.callHolder.size).toBe(0);
    await orchestrator.stop();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
  });
});

describe('VoiceOrchestrator.bindCall', () => {
  it('emits pimote:voice:activate on the conversation bus and returns signalling info', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    const res = await orchestrator.bindCall({ bindId: 'bind', conversationId: 's-1', clientId: 'c-1', force: false });
    expect(res.conversationId).toBe('s-1');
    expect(res.webrtcSignalUrl).toBe('wss://speechmux/signal');
    // The pimote side no longer mints or proxies per-call auth tokens or
    // TURN creds — speechmux owns both now (DR-015 / DR-016).
    expect(res).not.toHaveProperty('callToken');
    expect(res).not.toHaveProperty('turn');

    const bus = buses.get('s-1')!;
    expect(bus.emitted).toEqual([]);
    expect(orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' })).toBe(true);
    expect(bus.emitted).toEqual([
      {
        type: 'pimote:voice:activate',
        payload: {
          type: 'pimote:voice:activate',
          conversationId: 's-1',
          speechmuxWsUrl: 'ws://speechmux/llm',
          username: 'default',
        },
      },
    ]);
  });

  it('throws call_bind_failed_conversation_not_found for unknown conversation', async () => {
    const { orchestrator } = makeOrchestrator({ busLookup: new Map() });
    await expect(orchestrator.bindCall({ conversationId: 'missing', clientId: 'c-1', force: false })).rejects.toMatchObject({
      name: 'CallBindError',
      code: 'call_bind_failed_conversation_not_found',
    });
  });

  it('throws call_bind_failed_owned when already bound and force=false', async () => {
    const { orchestrator } = makeOrchestrator();
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'first', force: false });
    await expect(orchestrator.bindCall({ conversationId: 's-1', clientId: 'second', force: false })).rejects.toBeInstanceOf(CallBindError);
  });

  it('missing speechmux URLs surfaces as call_bind_failed_internal (voice disabled)', async () => {
    const { orchestrator } = makeOrchestrator({
      configOverrides: { voice: {} },
    });
    await expect(orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false })).rejects.toMatchObject({ code: 'call_bind_failed_internal' });
  });

  it('isCallActive reflects a successful bind', async () => {
    const { orchestrator } = makeOrchestrator();
    expect(orchestrator.isCallActive('s-1')).toBe(false);
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false });
    expect(orchestrator.isCallActive('s-1')).toBe(true);
  });
});

describe('VoiceOrchestrator.endCall', () => {
  it('emits pimote:voice:deactivate and clears active-call state', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false, bindId: 'bind' });
    orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' });
    await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });

    const bus = buses.get('s-1')!;
    expect(bus.emitted.map((e) => e.type)).toEqual(['pimote:voice:activate', 'pimote:voice:deactivate']);
    expect(orchestrator.isCallActive('s-1')).toBe(false);
  });

  it('is idempotent — a second endCall for the same conversation is a no-op', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false, bindId: 'bind' });
    orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' });
    await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });
    await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });
    const bus = buses.get('s-1')!;
    expect(bus.emitted.filter((e) => e.type === 'pimote:voice:deactivate')).toHaveLength(1);
  });

  it('endCall for an unbound conversation does not emit and does not throw', async () => {
    const { orchestrator, buses } = makeOrchestrator();
    await orchestrator.endCall({ conversationId: 's-1', reason: 'server_ended' });
    const bus = buses.get('s-1')!;
    expect(bus.emitted).toEqual([]);
  });
});

describe('VoiceOrchestrator extension self-deactivation (H4)', () => {
  it('a deactivate emitted by the extension clears state and notifies the owner', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator, buses } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false, bindId: 'bind' });
    orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' });
    expect(orchestrator.isCallActive('s-1')).toBe(true);

    // Simulate the voice extension self-deactivating (speechmux WS dropped).
    const bus = buses.get('s-1')!;
    bus.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', conversationId: 's-1' });

    expect(orchestrator.isCallActive('s-1')).toBe(false);
    expect(notifyCallEnded).toHaveBeenCalledWith('s-1');
    expect(orchestrator.callHolder.has('s-1')).toBe(false);
  });

  it('our own endCall does not trigger notifyCallEnded (no feedback loop)', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false, bindId: 'bind' });
    orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' });
    await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });
    expect(notifyCallEnded).not.toHaveBeenCalled();
  });

  it('a deactivate after the call already ended is ignored', async () => {
    const notifyCallEnded = vi.fn();
    const { orchestrator, buses } = makeOrchestrator({ notifyCallEnded });
    await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false, bindId: 'bind' });
    orchestrator.connected({ conversationId: 's-1', clientId: 'c-1', bindId: 'bind' });
    await orchestrator.endCall({ conversationId: 's-1', reason: 'user_hangup' });
    // A late/duplicate deactivate must not re-notify.
    buses.get('s-1')!.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', conversationId: 's-1' });
    expect(notifyCallEnded).not.toHaveBeenCalled();
  });

  it('reads updated voice URLs from configSupplier for new calls without disrupting active calls', async () => {
    let liveConfig = fakeConfig({
      voice: { speechmuxSignalUrl: 'wss://old/signal', speechmuxLlmWsUrl: 'ws://old/llm' },
    });
    const buses = new Map<string, ReturnType<typeof fakeBus>>([
      ['s-1', fakeBus()],
      ['s-2', fakeBus()],
    ]);
    const orchestrator = new VoiceOrchestrator({
      config: liveConfig,
      configSupplier: () => liveConfig,
      busResolver: {
        getEventBus: (id) => buses.get(id) ?? null,
      },
    });

    const first = await orchestrator.bindCall({ conversationId: 's-1', clientId: 'c-1', force: false });
    expect(first.webrtcSignalUrl).toBe('wss://old/signal');

    liveConfig = fakeConfig({
      voice: { speechmuxSignalUrl: 'wss://new/signal', speechmuxLlmWsUrl: 'ws://new/llm' },
    });

    const second = await orchestrator.bindCall({ conversationId: 's-2', clientId: 'c-2', force: false });
    expect(second.webrtcSignalUrl).toBe('wss://new/signal');
    expect(orchestrator.isCallActive('s-1')).toBe(true);
    expect(orchestrator.isCallActive('s-2')).toBe(true);
  });
});
