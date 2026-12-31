import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentChat, AgentService } from './agents/runtime.js';
import { agentSessionId } from './agents/id.js';

const modelRuntimeCreate = vi.hoisted(() => vi.fn(async () => ({ getAvailable: vi.fn(async () => []) })));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => ({
  ...(await importOriginal()),
  ModelRuntime: { create: modelRuntimeCreate },
}));

import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { AgentSessionRuntime, EventBusController, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  createSessionState,
  createSettingsWatchExtension,
  makeDownloadSnapshot,
  PimoteSessionManager,
  routeSlotDownloadUpdate,
  setupSlotDownloadListener,
  singleFlight,
} from './session-manager.js';
import type { ManagedSlot, SessionState, SessionObserver } from './session-manager.js';
import type { PimoteConfig } from './config.js';
import { EventBuffer } from './event-buffer.js';
import { createSessionSurface, createSessionInteractionState } from './session-surface.js';
import type { PushNotificationService } from './push-notification.js';

function createMockPushService(): PushNotificationService {
  const service: PushNotificationService = Object.create(Object.prototype);
  return Object.assign(service, {
    notify: async () => {},
    initialize: async () => {},
    addSubscription: async () => {},
    removeSubscription: async () => {},
    getSubscriptions: () => [],
  });
}

function createTestConfig(overrides: Partial<PimoteConfig> = {}): PimoteConfig {
  return {
    roots: ['/tmp/test-root'],
    managerRoot: '/tmp/manager-root',
    idleTimeout: 300_000, // 5 minutes
    bufferSize: 100,
    port: 3000,
    ...overrides,
  };
}

/** Read the manager's private sessions map for direct fixture injection. */
function sessionsMap(manager: PimoteSessionManager): Map<string, ManagedSlot> {
  const sessions: unknown = Object.getOwnPropertyDescriptor(manager, 'sessions')?.value;
  if (!(sessions instanceof Map)) {
    throw new Error('PimoteSessionManager sessions map is not accessible');
  }
  return sessions;
}

/**
 * Insert a fake ManagedSlot directly into the manager's internal sessions Map.
 */
function injectSession(manager: PimoteSessionManager, slot: ManagedSlot): void {
  sessionsMap(manager).set(slot.sessionState.id, slot);
}

let fakeSlotSequence = 0;

/** Duck-typed fields for an AgentSession test double; a test only supplies the members it drives. */
interface AgentSessionFields {
  sessionId?: string;
  sessionName?: string;
  sessionFile?: string;
  isStreaming?: boolean;
  pendingMessageCount?: number;
  messages?: Array<unknown>;
  model?: { provider: string; id: string; name: string };
  thinkingLevel?: string;
  getAvailableThinkingLevels?: () => Array<string>;
  autoCompactionEnabled?: boolean;
  sessionManager?: { getBranch?: () => Array<unknown>; getCwd?: () => string };
  agent?: { waitForIdle?: () => Promise<void>; continue?: () => Promise<void> };
  subscribe?: (listener: (event: any) => void) => () => void;
}

/** AgentSession test double: a plain object exposing only the fixture fields, typed as AgentSession. */
function createAgentSessionMock(fields: AgentSessionFields = {}): AgentSession {
  const mock: AgentSession = Object.create(Object.prototype);
  return Object.assign(
    mock,
    {
      dispose: vi.fn(),
      bindExtensions: vi.fn(async () => {}),
      subscribe: vi.fn(() => vi.fn()),
      messages: [],
      sessionId: 'mock-session',
    },
    fields,
  );
}

/** ExtensionAPI double exposing only the fields a factory under test touches. */
function createPiStub(fields: { on: (event: string, handler: () => void) => () => void; events: EventBusController }): ExtensionAPI {
  const pi: ExtensionAPI = Object.create(Object.prototype);
  return Object.assign(pi, fields);
}

function createFakeSlot(
  overrides: Partial<{
    id: string;
    workspacePath: string;
    observers: Map<string, SessionObserver>;
    idleSince: number | null;
    status: 'idle' | 'working';
    needsAttention: boolean;
    unsubscribe: () => void;
    treeNavigationInProgress: boolean;
    session: AgentSessionFields;
  }> = {},
): ManagedSlot {
  const id = overrides.id ?? 'test-session-' + String(++fakeSlotSequence);
  const mockSession = createAgentSessionMock({ sessionId: id, ...overrides.session });

  const sessionState: SessionState = {
    id,
    eventBuffer: new EventBuffer(100),
    status: overrides.status ?? 'idle',
    needsAttention: overrides.needsAttention ?? false,
    idleSince: overrides.idleSince === undefined ? Date.now() : overrides.idleSince,
    unsubscribe: overrides.unsubscribe ?? vi.fn(),
    pendingUiResponses: new Map(),
    extensionsBound: false,
    sessionIdentity: mockSession,
    panelState: new Map(),
    downloads: [],
    panelListenerUnsubs: [],
    panelThrottleTimer: null,
    treeNavigationInProgress: overrides.treeNavigationInProgress ?? false,
    interaction: createSessionInteractionState(),
  };

  const runtime: AgentSessionRuntime = Object.assign(Object.create(Object.prototype), { session: mockSession });

  const slot: ManagedSlot = {
    runtime,
    workspacePath: overrides.workspacePath ?? '/home/user/project',
    eventBusRef: { current: null },
    observers: overrides.observers ?? new Map(),
    sessionState,
    get session() {
      return this.runtime.session;
    },
  };

  return slot;
}

describe('session replay after buffer recreation', () => {
  it('rejects cursors from another buffer for the same session', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const session = createAgentSessionMock({ sessionId: 'recreated-session' });
      const eventBus: EventBusController = { on: () => () => {}, emit: () => {}, clear: () => {} };
      const createState = () => createSessionState(session, eventBus, createTestConfig(), { sendEvent: () => {}, notify: async () => {} }, { slot: null }, '/home/user/project');
      const publish = (state: SessionState) => state.eventBuffer.onEvent({ type: 'agent_start' }, session.sessionId, () => {});

      const first = createState();
      const recreated = createState();
      publish(first);
      publish(recreated);
      const previousCursor = first.eventBuffer.currentCursor;
      expect(recreated.eventBuffer.replayFor(previousCursor, first.eventBuffer.replayId)).toBeNull();
      expect(recreated.eventBuffer.replayFor(previousCursor, undefined)).toBeNull();

      const currentCursor = recreated.eventBuffer.currentCursor;
      publish(recreated);
      expect(recreated.eventBuffer.replayFor(currentCursor, recreated.eventBuffer.replayId)?.map((event) => event.type)).toEqual(['agent_start']);
    } finally {
      now.mockRestore();
    }
  });
});

describe('session settings fan-out', () => {
  it('reports model and thinking-level changes from any source to every observer', () => {
    // A real-ish EventBus: the watcher extension and the slot share it.
    const handlers = new Map<string, Array<(data: unknown) => void>>();
    const eventBus: EventBusController = {
      on: vi.fn((channel: string, fn: (data: unknown) => void) => {
        handlers.set(channel, [...(handlers.get(channel) ?? []), fn]);
        return vi.fn();
      }),
      emit: vi.fn((channel: string, data: unknown) => {
        for (const fn of handlers.get(channel) ?? []) {
          fn(data);
        }
      }),
      clear: vi.fn(),
    };
    const session = createAgentSessionMock({
      sessionId: 'settings-test',
      isStreaming: false,
      messages: [],
      model: { provider: 'p', id: 'm2', name: 'Model 2' },
      thinkingLevel: 'high',
      getAvailableThinkingLevels: () => ['low', 'high'],
      autoCompactionEnabled: true,
      sessionManager: { getBranch: () => [], getCwd: () => '/project' },
      subscribe: vi.fn(() => vi.fn()),
    });
    const sendEvent = vi.fn();
    const slotRef = { slot: createFakeSlot({ id: 'settings-test' }) };
    const state = createSessionState(session, eventBus, createTestConfig(), { sendEvent, notify: vi.fn(async () => {}) }, slotRef, '/home/user/project');
    slotRef.slot.sessionSurface = createSessionSurface({ sessionId: session.sessionId, session, kind: 'root', eventBuffer: state.eventBuffer, interaction: state.interaction });
    slotRef.slot.sessionSurface.subscribe(sendEvent);
    void slotRef.slot.sessionSurface.initialize();

    const piHandlers = new Map<string, () => void>();
    void createSettingsWatchExtension()(
      createPiStub({
        on: (event: string, fn: () => void) => {
          piHandlers.set(event, fn);
          return () => piHandlers.delete(event);
        },
        events: eventBus,
      }),
    );
    piHandlers.get('model_select')!();
    session.thinkingLevel = 'low';
    piHandlers.get('thinking_level_select')!();

    const settings = {
      type: 'session_settings_changed',
      sessionId: 'settings-test',
      model: { provider: 'p', id: 'm2', name: 'Model 2' },
      thinkingLevel: 'high',
      availableThinkingLevels: ['low', 'high'],
      autoCompactionEnabled: true,
    };
    const changes = sendEvent.mock.calls.map(([event]) => event).filter((event) => event.type === 'session_settings_changed');
    expect(changes).toContainEqual(settings);
    expect(changes).toContainEqual({ ...settings, thinkingLevel: 'low' });
  });
});

interface MockTestEventBus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
  clear(): void;
}

describe('session panel EventBus boundary', () => {
  function createPanelEventBus(): MockTestEventBus {
    const handlers = new Map<string, Set<(data: unknown) => void>>();
    return {
      on(channel, handler) {
        let set = handlers.get(channel);
        if (!set) {
          set = new Set();
          handlers.set(channel, set);
        }
        set.add(handler);
        return () => set.delete(handler);
      },
      emit(channel, data) {
        for (const handler of handlers.get(channel) ?? []) {
          handler(data);
        }
      },
      clear: () => handlers.clear(),
    };
  }

  function createPanelSession(): any {
    return {
      sessionId: 'panel-test',
      isStreaming: false,
      messages: [],
      sessionManager: { getBranch: () => [] },
      subscribe: vi.fn(() => vi.fn()),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not schedule a timer for malformed bus data, then processes a valid update', () => {
    const eventBus = createPanelEventBus();
    const sendEvent = vi.fn();
    const state = createSessionState(createPanelSession(), eventBus, createTestConfig(), { sendEvent, notify: vi.fn(async () => {}) }, { slot: null }, '/home/user/project');

    eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: [null] });
    expect(state.panelThrottleTimer).toBeNull();
    vi.advanceTimersByTime(200);
    expect(sendEvent).not.toHaveBeenCalled();

    eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: [{ id: 'valid', header: { title: 'Valid' } }] });
    expect(state.panelThrottleTimer).not.toBeNull();
    vi.advanceTimersByTime(200);

    expect(sendEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'panel_update',
      sessionId: 'panel-test',
      cards: [{ id: 'agents:valid', header: { title: 'Valid' } }],
    });
  });

  it('keeps a pending valid timer when a malformed update arrives', () => {
    const eventBus = createPanelEventBus();
    const sendEvent = vi.fn();
    const state = createSessionState(createPanelSession(), eventBus, createTestConfig(), { sendEvent, notify: vi.fn(async () => {}) }, { slot: null }, '/home/user/project');

    eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: [{ id: 'valid', header: { title: 'Valid' } }] });
    const pendingTimer = state.panelThrottleTimer;
    expect(pendingTimer).not.toBeNull();

    eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: null });
    expect(state.panelThrottleTimer).toBe(pendingTimer);

    vi.advanceTimersByTime(200);
    expect(sendEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'panel_update',
      sessionId: 'panel-test',
      cards: [{ id: 'agents:valid', header: { title: 'Valid' } }],
    });
  });

  it('contains send failures and leaves the throttle usable for the next update', () => {
    const eventBus = createPanelEventBus();
    const sendEvent = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('send failed');
      })
      .mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const state = createSessionState(createPanelSession(), eventBus, createTestConfig(), { sendEvent, notify: vi.fn(async () => {}) }, { slot: null }, '/home/user/project');

      eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: [{ id: 'first', header: { title: 'First' } }] });
      vi.advanceTimersByTime(200);
      expect(state.panelThrottleTimer).toBeNull();

      eventBus.emit('pimote:panels', { type: 'cards', namespace: 'agents', cards: [{ id: 'second', header: { title: 'Second' } }] });
      vi.advanceTimersByTime(200);

      expect(sendEvent).toHaveBeenCalledTimes(2);
      expect(errorLog).toHaveBeenCalledWith('[SessionManager] Panel update error:', expect.any(Error));
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe('session lifecycle idle boundary', () => {
  it('keeps the session working at agent_end and enters idle only at agent_settled', () => {
    let listener: ((event: any) => void) | undefined;
    const session = {
      sessionId: 'settle-test',
      sessionName: 'Settle test',
      isStreaming: false,
      pendingMessageCount: 1,
      agent: { waitForIdle: vi.fn(async () => {}), continue: vi.fn(async () => {}) },
      messages: [],
      sessionManager: { getBranch: () => [] },
      subscribe: vi.fn((fn: (event: any) => void) => {
        listener = fn;
        return vi.fn();
      }),
    } as any;
    const eventBus = { on: vi.fn(() => vi.fn()) } as any;
    const onStatusChange = vi.fn();
    const onSessionIdle = vi.fn();
    const invalidateIdle = vi.fn();
    const sendEvent = vi.fn();
    const slotRef = { slot: null as ManagedSlot | null };

    const state = createSessionState(
      session,
      eventBus,
      createTestConfig(),
      {
        onStatusChange,
        onSessionIdle,
        invalidateIdle,
        sendEvent,
        notify: vi.fn(async () => {}),
      },
      slotRef,
      '/home/user/project',
    );
    slotRef.slot = createFakeSlot({ id: 'settle-test' });
    expect(invalidateIdle).not.toHaveBeenCalled();

    listener!({ type: 'agent_start' });
    expect(invalidateIdle).toHaveBeenCalledExactlyOnceWith('settle-test');
    expect(state.status).toBe('working');
    expect(state.idleSince).toBeNull();

    listener!({
      type: 'agent_end',
      willRetry: false,
      messages: [{ role: 'assistant', content: [], stopReason: 'aborted' }],
    });
    expect(state.status).toBe('working');
    expect(state.idleSince).toBeNull();
    expect(state.needsAttention).toBe(false);
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(session.agent.waitForIdle).not.toHaveBeenCalled();
    expect(session.agent.continue).not.toHaveBeenCalled();

    listener!({ type: 'agent_settled' });
    expect(state.status).toBe('idle');
    expect(state.idleSince).toEqual(expect.any(Number));
    expect(state.needsAttention).toBe(true);
    expect(onSessionIdle).toHaveBeenCalledOnce();
    expect(onSessionIdle).toHaveBeenCalledWith('settle-test', slotRef.slot);
    expect(onStatusChange).toHaveBeenCalledTimes(2);

    listener!({ type: 'agent_start' });
    expect(invalidateIdle).toHaveBeenCalledTimes(2);
  });

  it('retires a previous completion when rebinding to work already in progress', async () => {
    const invalidateIdle = vi.fn();
    const manager = await PimoteSessionManager.create(createTestConfig(), Object.assign(createMockPushService(), { invalidateIdle }));
    const slot = createFakeSlot({ id: 'running', session: { isStreaming: true, sessionManager: { getCwd: () => '/project' } } });
    slot.eventBusRef.current = { on: () => () => {}, emit: () => {}, clear: () => {} };
    manager.rebuildSessionState(slot);
    expect(invalidateIdle).toHaveBeenCalledExactlyOnceWith('running');
    await manager.dispose();
  });

  it('does not fire the completion push when the settled run was aborted', () => {
    let listener: ((event: any) => void) | undefined;
    const session = {
      sessionId: 'settle-abort-test',
      sessionName: 'Settle abort test',
      isStreaming: false,
      pendingMessageCount: 0,
      agent: { waitForIdle: vi.fn(async () => {}), continue: vi.fn(async () => {}) },
      messages: [],
      subscribe: vi.fn((fn: (event: any) => void) => {
        listener = fn;
        return vi.fn();
      }),
    } as any;
    const eventBus = { on: vi.fn(() => vi.fn()) } as any;
    const onStatusChange = vi.fn();
    const onSessionIdle = vi.fn();
    const slotRef = { slot: null as ManagedSlot | null };

    const state = createSessionState(
      session,
      eventBus,
      createTestConfig(),
      {
        onStatusChange,
        onSessionIdle,
        sendEvent: vi.fn(),
        notify: vi.fn(async () => {}),
      },
      slotRef,
      '/home/user/project',
    );
    slotRef.slot = createFakeSlot({ id: 'settle-abort-test' });

    listener!({ type: 'agent_start' });
    listener!({ type: 'agent_settled', aborted: true });
    // The user aborted the run: idle state advances (reap clock runs) but
    // no completion push fires — whoever aborted it is already engaged.
    expect(state.status).toBe('idle');
    expect(state.idleSince).toEqual(expect.any(Number));
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onStatusChange).toHaveBeenCalledTimes(2);
  });

  it('notifies sidebar listeners immediately when session info changes', () => {
    let listener: ((event: any) => void) | undefined;
    const session = {
      sessionId: 'name-change-test',
      sessionName: 'New name',
      isStreaming: true,
      messages: [],
      subscribe: vi.fn((fn: (event: any) => void) => {
        listener = fn;
        return vi.fn();
      }),
    } as any;
    const onStatusChange = vi.fn();

    createSessionState(
      session,
      { on: vi.fn(() => vi.fn()) } as any,
      createTestConfig(),
      {
        onStatusChange,
        sendEvent: vi.fn(),
        notify: vi.fn(async () => {}),
      },
      { slot: createFakeSlot({ id: 'name-change-test' }) },
      '/home/user/project',
    );

    listener!({ type: 'session_info_changed', name: 'New name' });

    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith('name-change-test', '/home/user/project');
  });

  it('does not emit a second idle transition for duplicate settle events', () => {
    let listener: ((event: any) => void) | undefined;
    const session = {
      sessionId: 'settle-test',
      sessionName: 'Settle test',
      isStreaming: true,
      messages: [],
      subscribe: vi.fn((fn: (event: any) => void) => {
        listener = fn;
        return vi.fn();
      }),
    } as any;
    const onSessionIdle = vi.fn();
    const state = createSessionState(
      session,
      { on: vi.fn(() => vi.fn()) } as any,
      createTestConfig(),
      {
        onSessionIdle,
        sendEvent: vi.fn(),
        notify: vi.fn(async () => {}),
      },
      { slot: createFakeSlot({ id: 'settle-test' }) },
      '/home/user/project',
    );

    listener!({ type: 'agent_settled' });
    const firstIdleSince = state.idleSince;
    listener!({ type: 'agent_settled' });

    expect(onSessionIdle).toHaveBeenCalledOnce();
    expect(state.idleSince).toBe(firstIdleSince);
  });
});

describe('PimoteSessionManager — idle reaper', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the pinned Agent through observers and pending memory work, then unloads without losing its identity', async ({ onTestFinished }) => {
    const folder = await mkdtemp(join(tmpdir(), 'pimote-session-agent-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    await writeFile(join(folder, 'SOUL.md'), 'Agent');
    const alias = join(folder, 'alias');
    await symlink(folder, alias);
    const id = agentSessionId(folder);
    const usage = { models: {}, tools: {} };
    const canUnload = vi.fn(async () => false);
    const closing = new Set<() => void>();
    const chat: AgentChat = Object.assign(Object.create(Object.prototype), {
      folder,
      id,
      usage,
      isStreaming: false,
      model: { provider: 'test', modelId: 'test' },
      historyPage: async () => ({ entries: [] }),
      totalUsage: async () => usage,
      subscribe: () => () => {},
      onClose: (callback: () => void) => {
        closing.add(callback);
        return () => closing.delete(callback);
      },
      canUnload,
    });
    const agents: AgentService = Object.assign(Object.create(Object.prototype), {
      open: async () => chat,
      unload: async () => {
        for (const close of closing) {
          close();
        }
      },
      close: async () => {},
    });
    const manager = await PimoteSessionManager.create({ ...createTestConfig(), managerRoot: folder }, createMockPushService(), { agents, agentFolders: async () => [folder] });
    onTestFinished(() => manager.dispose());
    await rm(join(folder, 'SOUL.md'));
    await expect(manager.openSession(alias)).rejects.toThrow(/SOUL.md is missing/);
    await writeFile(join(folder, 'SOUL.md'), 'Agent');
    await expect(manager.openSession(alias)).resolves.toBe(id);
    await expect(manager.openSession(folder, join(folder, 'old.jsonl'))).rejects.toThrow(/pinned conversation/);
    const detach = manager.agentActivity.observe(id);
    manager.startIdleCheck(90_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(canUnload).not.toHaveBeenCalled();
    detach();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(canUnload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(canUnload).toHaveBeenCalled();
    expect(manager.getAgent(id)).toBe(chat);
    canUnload.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(manager.getAgent(id)).toBeUndefined();
    await expect(manager.resolveAgentFolder(id)).resolves.toBe(folder);
    await expect(manager.openSession(folder)).resolves.toBe(id);
  });

  const changes = ['observer', 'working', 'navigation', 'bash', 'dispatch', 'chat', 'fresh', 'call', 'scheduled', 'extension', 'replacement', 'eligible'];

  it.each(changes)('rechecks queued reap: %s', async (change) => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'queued', idleSince: Date.now() - 400_000 });
    injectSession(manager, slot);
    const close = vi.spyOn(manager, 'closeSession').mockResolvedValue(undefined);
    let release!: () => void;
    const blocker = manager.withSessionOperation(
      'queued',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Promise.resolve();
    let activeCall = false;
    let scheduled = false;
    manager.startIdleCheck(
      300_000,
      () => activeCall,
      (id) => scheduled && id === 'queued',
    );
    await vi.advanceTimersByTimeAsync(60_000);
    scheduled = change === 'scheduled';
    if (change === 'observer') {
      slot.observers.set('client', {} as SessionObserver);
    }
    if (change === 'working') {
      slot.sessionState.idleSince = null;
    }
    if (change === 'navigation') {
      slot.sessionState.treeNavigationInProgress = true;
    }
    if (change === 'bash') {
      Object.assign(slot.session, { isBashRunning: true });
    }
    if (change === 'dispatch') {
      slot.sessionSurface = { isBashDispatching: true } as SessionSurface;
    }
    if (change === 'chat') {
      slot.sessionSurface = { hasUncommittedChat: true } as SessionSurface;
    }
    if (change === 'fresh') {
      slot.sessionState.idleSince = Date.now();
    }
    if (change === 'call') {
      activeCall = true;
    }
    if (change === 'extension') {
      slot.eventBusRef.current = createMockEventBus() as any;
      installResponder(slot.eventBusRef.current as any, true);
    }
    if (change === 'replacement') {
      injectSession(manager, createFakeSlot({ id: 'queued', idleSince: Date.now() - 400_000 }));
    }
    release();
    await blocker;
    await manager.withSessionOperation('queued', async () => {});
    expect(close).toHaveBeenCalledTimes(change === 'eligible' ? 1 : 0);
    manager.stopIdleCheck();
  });

  it('does NOT reap a working (streaming) session, no matter how stale', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    // A streaming session has idleSince === null. Even with no client and an arbitrarily
    // long-running turn, it must never be reaped — the agent is actively working.
    const workingSlot = createFakeSlot({
      id: 'working-1',
      observers: new Map(),
      status: 'working',
      idleSince: null,
    });

    injectSession(manager, workingSlot);

    manager.startIdleCheck(300_000);

    // Burn through several check intervals to make sure it stays alive.
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  it('does NOT reap sessions within idle timeout', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const freshSlot = createFakeSlot({
      id: 'fresh-1',
      observers: new Map(),
      idleSince: now - 60_000, // 1 minute ago (within 5-minute timeout)
    });

    injectSession(manager, freshSlot);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  it('protects attached observers when the active-call check returns false', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const ghostSlot = createFakeSlot({
      id: 'ghost-1',
      observers: new Map([['dead-client', { ws: { readyState: 1, send: vi.fn() }, clientId: 'dead-client', cursor: 0, onSessionReset: null }]]),
      idleSince: now - 400_000,
    });

    injectSession(manager, ghostSlot);

    manager.startIdleCheck(300_000, () => false);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  // Background-activity poll (DR-054)

  function createMockEventBus(): MockTestEventBus {
    const handlers = new Map<string, Set<(data: unknown) => void>>();
    return {
      on(channel, handler) {
        let set = handlers.get(channel);
        if (!set) {
          set = new Set();
          handlers.set(channel, set);
        }
        set.add(handler);
        return () => set.delete(handler);
      },
      emit(channel, data) {
        const set = handlers.get(channel);
        if (set) {
          for (const handler of set) {
            handler(data);
          }
        }
      },
    };
  }

  /** Raw responder on the mock bus, matching the SDK protocol without importing it. */
  function installResponder(bus: ReturnType<typeof createMockEventBus>, active: boolean): void {
    bus.on('pimote:activity:request', () => {
      bus.emit('pimote:activity:response', { active });
    });
  }

  it('does NOT reap when an extension answers the activity poll with active work', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const bus = createMockEventBus();
    installResponder(bus, true);
    const busySlot = createFakeSlot({
      id: 'busy-agents-1',
      observers: new Map(),
      idleSince: Date.now() - 400_000, // stale, but background agents are running
    });
    busySlot.eventBusRef.current = bus as any;

    injectSession(manager, busySlot);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  it('reaps when an extension answers the activity poll with no active work', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const bus = createMockEventBus();
    installResponder(bus, false);
    const settledSlot = createFakeSlot({
      id: 'settled-agents-1',
      observers: new Map(),
      idleSince: Date.now() - 400_000,
    });
    settledSlot.eventBusRef.current = bus as any;

    injectSession(manager, settledSlot);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).toHaveBeenCalledWith('settled-agents-1');

    manager.stopIdleCheck();
  });

  it('reaps when a bus is present but no extension answers the poll (fail-open)', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const silentSlot = createFakeSlot({
      id: 'silent-agents-1',
      observers: new Map(),
      idleSince: Date.now() - 400_000,
    });
    silentSlot.eventBusRef.current = createMockEventBus() as any;

    injectSession(manager, silentSlot);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).toHaveBeenCalledWith('silent-agents-1');

    manager.stopIdleCheck();
  });

  it('protects active voice calls in empty observer maps', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    // Session with null connection and old activity
    const nullClientSlot = createFakeSlot({
      id: 'null-client-1',
      observers: new Map(),
      idleSince: now - 400_000,
    });

    injectSession(manager, nullClientSlot);

    const isCallActive = vi.fn(() => true);
    manager.startIdleCheck(300_000, isCallActive);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(isCallActive).toHaveBeenCalledWith('null-client-1');
    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  it('reaps stale sessions after tree navigation completes', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const navigatingSlot = createFakeSlot({
      id: 'navigating-2',
      observers: new Map(),
      idleSince: now - 400_000,
      treeNavigationInProgress: true,
    });

    injectSession(manager, navigatingSlot);

    manager.startIdleCheck(300_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closeSessionSpy).not.toHaveBeenCalled();

    navigatingSlot.sessionState.treeNavigationInProgress = false;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).toHaveBeenCalledWith('navigating-2');

    manager.stopIdleCheck();
  });

  it('reaps multiple stale sessions in one check', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const stale1 = createFakeSlot({
      id: 'stale-a',
      observers: new Map(),
      idleSince: now - 400_000,
    });
    const stale2 = createFakeSlot({
      id: 'stale-b',
      observers: new Map(),
      idleSince: now - 500_000,
    });
    const fresh = createFakeSlot({
      id: 'fresh-a',
      observers: new Map(),
      idleSince: now - 100_000, // within timeout
    });

    injectSession(manager, stale1);
    injectSession(manager, stale2);
    injectSession(manager, fresh);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).toHaveBeenCalledWith('stale-a');
    expect(closeSessionSpy).toHaveBeenCalledWith('stale-b');
    expect(closeSessionSpy).not.toHaveBeenCalledWith('fresh-a');

    manager.stopIdleCheck();
  });

  it('protects an attached observer without a connection callback', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    // Observer presence alone protects the session.
    const slot = createFakeSlot({
      id: 'no-callback-1',
      observers: new Map([['some-client', { ws: { readyState: 1, send: vi.fn() }, clientId: 'some-client', cursor: 0, onSessionReset: null }]]),
      idleSince: now - 400_000,
    });

    injectSession(manager, slot);

    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(closeSessionSpy).not.toHaveBeenCalled();

    manager.stopIdleCheck();
  });

  it('stopIdleCheck prevents further reaping', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const slot = createFakeSlot({
      id: 'stop-test-1',
      observers: new Map(),
      idleSince: now - 400_000,
    });

    injectSession(manager, slot);

    manager.startIdleCheck(300_000);
    manager.stopIdleCheck();

    await vi.advanceTimersByTimeAsync(120_000); // well past the check interval

    expect(closeSessionSpy).not.toHaveBeenCalled();
  });

  it('restarts idle check cleanly when called multiple times', async () => {
    const config = createTestConfig();
    const manager = await PimoteSessionManager.create(config, createMockPushService());
    const closeSessionSpy = vi.spyOn(manager, 'closeSession');

    const now = Date.now();
    const slot = createFakeSlot({
      id: 'restart-1',
      observers: new Map(),
      idleSince: now - 400_000,
    });

    injectSession(manager, slot);

    // Start, then start again (should clear old interval)
    manager.startIdleCheck(300_000);
    manager.startIdleCheck(300_000);

    await vi.advanceTimersByTimeAsync(60_000);

    // Should only be called once per check, not twice (no duplicate intervals)
    expect(closeSessionSpy).toHaveBeenCalledTimes(1);
    expect(closeSessionSpy).toHaveBeenCalledWith('restart-1');

    manager.stopIdleCheck();
  });
});

describe('singleFlight', () => {
  it('coalesces concurrent calls with the same key into one run', async () => {
    const map = new Map<string, Promise<string>>();
    let runs = 0;
    let resolveFn!: (v: string) => void;
    const run = () => {
      runs++;
      return new Promise<string>((r) => {
        resolveFn = r;
      });
    };
    const p1 = singleFlight(map, 'k', run);
    const p2 = singleFlight(map, 'k', run);
    expect(runs).toBe(1); // second caller shares the in-flight promise
    resolveFn('done');
    expect(await p1).toBe('done');
    expect(await p2).toBe('done');
    // entry cleared after settle — a later call re-runs
    const p3 = singleFlight(map, 'k', run);
    expect(runs).toBe(2);
    resolveFn('again');
    expect(await p3).toBe('again');
  });

  it('runs independently for distinct keys', async () => {
    const map = new Map<string, Promise<string>>();
    let runs = 0;
    const run = (v: string) => () => {
      runs++;
      return Promise.resolve(v);
    };
    const [a, b] = await Promise.all([singleFlight(map, 'a', run('A')), singleFlight(map, 'b', run('B'))]);
    expect([a, b]).toEqual(['A', 'B']);
    expect(runs).toBe(2);
  });
});

describe('PimoteSessionManager — download delivery seam', () => {
  const older = { id: 'opaque-old', filename: 'old.txt', sizeBytes: 1, href: '/d/opaque-old' };
  const offered = { id: 'opaque-new', filename: 'report.pdf', sizeBytes: 42, href: '/d/opaque-new' };

  it('subscribes the session state to the dedicated EventBus channel and routes its update', async () => {
    const on = vi.fn();
    const unsubscribe = vi.fn();
    const state = { downloads: [] as Array<typeof offered> };
    const send = vi.fn();
    const notify = vi.fn(async () => undefined);
    setupSlotDownloadListener(
      {
        on: ((type: 'pimote:downloads', listener: (update: unknown) => void | Promise<void>) => {
          on(type, listener);
          return unsubscribe;
        }) as any,
      },
      { sessionId: 'session-1', workspacePath: '/workspace/project', state, send, notify },
    );

    expect(on).toHaveBeenCalledWith('pimote:downloads', expect.any(Function));
    const listener = on.mock.calls[0]?.[1] as (update: unknown) => void | Promise<void>;
    await listener({ type: 'download_update', sessionId: 'session-1', cause: 'offered', offeredDownloadId: offered.id, downloads: [offered] });

    expect(state.downloads).toEqual([offered]);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'download_update', cause: 'offered' }));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('rejects sparse download snapshots before changing state or notifying', async () => {
    const on = vi.fn();
    const state = { downloads: [] as Array<typeof offered> };
    const send = vi.fn();
    const notify = vi.fn(async () => undefined);
    setupSlotDownloadListener(
      {
        on: (type: 'pimote:downloads', listener: (update: unknown) => void | Promise<void>) => {
          on(type, listener);
          return () => {};
        },
      },
      { sessionId: 'session-1', workspacePath: '/workspace/project', state, send, notify },
    );

    const listener = on.mock.calls[0]?.[1] as (update: unknown) => void | Promise<void>;
    const downloads: Array<typeof offered> = new Array(1);
    await listener({ type: 'download_update', sessionId: 'session-1', cause: 'restored', downloads });

    expect(state.downloads).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('builds a silent restored snapshot for recovery and viewed-session handoff', () => {
    expect(makeDownloadSnapshot('session-1', [older])).toEqual({
      type: 'download_update',
      sessionId: 'session-1',
      cause: 'restored',
      downloads: [older],
    });
  });

  it('replaces state, routes an offered full snapshot to the sole owner, and sends presentation-only push metadata', async () => {
    const state = { downloads: [] as Array<typeof offered> };
    const send = vi.fn();
    const notify = vi.fn(async () => undefined);
    const update = {
      type: 'download_update' as const,
      sessionId: 'session-1',
      cause: 'offered' as const,
      offeredDownloadId: offered.id,
      downloads: [older, offered],
    };

    await routeSlotDownloadUpdate(update, {
      sessionId: 'session-1',
      workspacePath: '/workspace/project',
      sessionName: 'Report work',
      state,
      send,
      notify,
    });

    expect(state.downloads).toEqual([older, offered]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(update);
    expect(notify).toHaveBeenCalledWith({
      workspaceName: 'project',
      workspacePath: '/workspace/project',
      sessionId: 'session-1',
      sessionName: 'Report work',
      reason: 'download',
      download: { downloadId: 'opaque-new', filename: 'report.pdf', sizeBytes: 42 },
    });
    expect(notify.mock.calls[0]?.[0]?.download).not.toHaveProperty('href');
  });

  it('routes silent snapshots without a duplicate push notification', async () => {
    const state = { downloads: [] as Array<typeof offered> };
    const send = vi.fn();
    const notify = vi.fn(async () => undefined);
    const update = { type: 'download_update' as const, sessionId: 'session-1', cause: 'consumed' as const, downloads: [older] };

    await routeSlotDownloadUpdate(update, {
      sessionId: 'session-1',
      workspacePath: '/workspace/project',
      state,
      send,
      notify,
    });

    expect(state.downloads).toEqual([older]);
    expect(send).toHaveBeenCalledWith(update);
    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores an event for a different session instead of mutating or notifying the owner', async () => {
    const state = { downloads: [] as Array<typeof offered> };
    const send = vi.fn();
    const notify = vi.fn(async () => undefined);

    await routeSlotDownloadUpdate(
      {
        type: 'download_update',
        sessionId: 'other-session',
        cause: 'offered',
        offeredDownloadId: offered.id,
        downloads: [offered],
      },
      { sessionId: 'session-1', workspacePath: '/workspace/project', state, send, notify },
    );

    expect(state.downloads).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('starts rebuilt session state without registrations from the prior session identity', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'old-session' });
    slot.sessionState.downloads = [offered];
    slot.eventBusRef.current = { on: vi.fn(() => () => {}), emit: vi.fn() } as any;
    (slot.runtime.session as any).sessionManager = { getCwd: () => '/home/user/replaced-project' };

    manager.rebuildSessionState(slot);

    expect(slot.sessionState.id).toBe('old-session');
    expect(slot.sessionState.downloads).toEqual([]);
  });
});

describe('PimoteSessionManager — openSession reuse (#5)', () => {
  it('returns the already-open session id without building a second runtime', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'sess-x' });
    (slot.runtime.session as any).sessionFile = '/sessions/x.json';
    injectSession(manager, slot);
    // If the short-circuit failed, doOpenSession would try to build a real pi
    // runtime against a non-existent file and throw/hang.
    const id = await manager.openSession('/workspace', '/sessions/x.json');
    expect(id).toBe('sess-x');
  });
});

describe('PimoteSessionManager — closeIdleSessionsAt', () => {
  function mockEventBus(): MockTestEventBus {
    const handlers = new Map<string, Array<(data: unknown) => void>>();
    return {
      on: (channel, handler) => {
        handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
        return () =>
          handlers.set(
            channel,
            (handlers.get(channel) ?? []).filter((h) => h !== handler),
          );
      },
      emit: (channel, data) => {
        for (const handler of handlers.get(channel) ?? []) {
          handler(data);
        }
      },
    };
  }

  it('closes an idle observerless slot in the requested subtree and reports no busy paths', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'idle', workspacePath: '/work/hub/api', idleSince: Date.now() });
    injectSession(manager, slot);
    const close = vi.spyOn(manager, 'closeSession').mockResolvedValue(undefined);

    await expect(manager.closeIdleSessionsAt(['/work/hub'])).resolves.toEqual([]);
    expect(close).toHaveBeenCalledWith('idle');
  });

  it.each(['observer', 'working', 'navigation', 'bash', 'dispatch', 'call', 'extension'])('keeps a %s slot hosted and reports its path', async (busy) => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'held', workspacePath: '/work/hub/api', idleSince: Date.now() });
    injectSession(manager, slot);
    if (busy === 'observer') {
      slot.observers.set('client', {} as SessionObserver);
    }
    if (busy === 'working') {
      slot.sessionState.idleSince = null;
    }
    if (busy === 'navigation') {
      slot.sessionState.treeNavigationInProgress = true;
    }
    if (busy === 'bash') {
      Object.assign(slot.session, { isBashRunning: true });
    }
    if (busy === 'dispatch') {
      slot.sessionSurface = { isBashDispatching: true } as SessionSurface;
    }
    if (busy === 'call') {
      let activeCall = false;
      manager.startIdleCheck(300_000, () => activeCall);
      manager.stopIdleCheck();
      activeCall = true;
    }
    if (busy === 'extension') {
      slot.eventBusRef.current = mockEventBus() as any;
      // answerActivity-style responder: asserts live work inline during the ask.
      slot.eventBusRef.current.on('pimote:activity:request', () => {
        slot.eventBusRef.current!.emit('pimote:activity:response', { active: true });
      });
    }
    const close = vi.spyOn(manager, 'closeSession').mockResolvedValue(undefined);

    await expect(manager.closeIdleSessionsAt(['/work/hub'])).resolves.toEqual(['/work/hub']);
    expect(close).not.toHaveBeenCalled();
  });

  it('ignores slots outside the requested subtree', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'elsewhere', workspacePath: '/work/other', idleSince: Date.now() });
    injectSession(manager, slot);
    const close = vi.spyOn(manager, 'closeSession').mockResolvedValue(undefined);

    await expect(manager.closeIdleSessionsAt(['/work/hub'])).resolves.toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it('reports the requested paths that still host slots, not the slot workspaces', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    injectSession(manager, createFakeSlot({ id: 'deep', workspacePath: '/work/hub/api/src', idleSince: null }));
    injectSession(manager, createFakeSlot({ id: 'fresh', workspacePath: '/work/hub/other', idleSince: Date.now() }));

    await expect(manager.closeIdleSessionsAt(['/work/hub'])).resolves.toEqual(['/work/hub']);
  });

  it('counts a slot whose close fails as still hosted instead of rejecting', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'sticky', workspacePath: '/work/hub/api', idleSince: Date.now() });
    injectSession(manager, slot);
    vi.spyOn(manager, 'closeSession').mockRejectedValue(new Error('dispose failed'));

    await expect(manager.closeIdleSessionsAt(['/work/hub'])).resolves.toEqual(['/work/hub']);
  });

  it('counts a slot replaced mid-operation as still hosted (fail closed)', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const slot = createFakeSlot({ id: 'raced', workspacePath: '/work/hub/api', idleSince: Date.now() });
    injectSession(manager, slot);
    const close = vi.spyOn(manager, 'closeSession').mockResolvedValue(undefined);

    const pending = manager.closeIdleSessionsAt(['/work/hub']);
    injectSession(manager, createFakeSlot({ id: 'raced', workspacePath: '/work/hub/api', idleSince: Date.now() }));
    await expect(pending).resolves.toEqual(['/work/hub']);
    expect(close).not.toHaveBeenCalled();
  });
});

describe('PimoteSessionManager — runtime teardown', () => {
  it('reports teardown before it closes any session', async () => {
    // The resume extension reads this while pi records the shutdown abort, so
    // the flag must already be true when the first slot goes down.
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    injectSession(manager, createFakeSlot({ id: 'live' }));
    const seenDuringClose: Array<boolean> = [];
    vi.spyOn(manager, 'closeSession').mockImplementation(async () => {
      seenDuringClose.push(manager.isRuntimeTeardown());
    });

    expect(manager.isRuntimeTeardown()).toBe(false);
    await manager.dispose();

    expect(seenDuringClose).toEqual([true]);
  });
});
