import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import type { PushNotificationService } from './push-notification.js';
import type { PimoteConfig } from './config.js';
import type { SessionChangeRecorder } from './session-change-history/recorder.js';

const { modelRuntime, modelRuntimeCreate, runtimeArgs, serviceArgs, openedSessionManagers, gitBranchSpy, piExtensionFactories } = vi.hoisted(() => {
  const modelRuntime = { getAvailable: vi.fn(async () => []) };
  return {
    modelRuntime,
    modelRuntimeCreate: vi.fn(async () => modelRuntime),
    runtimeArgs: [] as Array<{ cwd: string; agentDir: string; sessionManager: { getCwd(): string } }>,
    serviceArgs: [] as Array<{ modelRuntime?: unknown; resourceLoaderOptions?: { extensionFactories?: Array<unknown> } }>,
    openedSessionManagers: [] as Array<{ getCwd(): string }>,
    gitBranchSpy: vi.fn<() => string | null>(() => 'main'),
    piExtensionFactories: {
      codemode: () => {},
      toolSearch: () => {},
      mcp: () => {},
    },
  };
});

vi.mock('./git-branch.js', () => ({
  getGitBranch: gitBranchSpy,
}));

vi.mock('@earendil-works/pi-coding-agent', async () => {
  const { Agent } = await import('@earendil-works/pi-agent-core');
  const agent = new Agent({
    streamFn: () => {
      throw new Error('Unexpected provider request');
    },
  });
  const fakeSession = {
    agent,
    sessionId: 'session-1',
    sessionFile: '/tmp/session.jsonl',
    isStreaming: false,
    messages: [],
    model: undefined,
    subscribe: vi.fn(() => () => {}),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(() => undefined),
    setSteeringMode: (mode: typeof agent.steeringMode) => {
      agent.steeringMode = mode;
    },
    setFollowUpMode: (mode: typeof agent.followUpMode) => {
      agent.followUpMode = mode;
    },
    bindExtensions: vi.fn(async () => undefined),
  };

  return {
    ModelRuntime: { create: modelRuntimeCreate },
    getAgentDir: vi.fn(() => '/agent-dir'),
    createCodemodeExtension: () => piExtensionFactories.codemode,
    createToolSearchExtension: () => piExtensionFactories.toolSearch,
    createMcpExtension: () => piExtensionFactories.mcp,
    createEventBus: vi.fn(() => ({
      on: vi.fn(() => () => {}),
      emit: vi.fn(() => undefined),
      clear: vi.fn(() => undefined),
    })),
    createAgentSessionServices: vi.fn(async (args: { cwd: string; agentDir: string; modelRuntime?: unknown; resourceLoaderOptions?: { extensionFactories?: Array<unknown> } }) => {
      serviceArgs.push(args);
      return {
        cwd: args.cwd,
        agentDir: args.agentDir,
        modelRuntime: args.modelRuntime,
        settingsManager: {},
        resourceLoader: {},
        diagnostics: [],
      };
    }),
    createAgentSessionFromServices: vi.fn(async ({ sessionManager }: { sessionManager: unknown }) => ({
      session: { ...fakeSession, sessionManager },
    })),
    createAgentSessionRuntime: vi.fn(async (factory: any, options: any) => {
      runtimeArgs.push({ cwd: options.cwd, agentDir: options.agentDir, sessionManager: options.sessionManager });
      const created = await factory({
        cwd: options.cwd,
        agentDir: options.agentDir,
        sessionManager: options.sessionManager,
        sessionStartEvent: { type: 'session_start', reason: 'startup' },
      });
      return {
        ...created,
        setRebindSession: vi.fn(),
        dispose: vi.fn(async () => undefined),
      };
    }),
    SessionManager: {
      open: vi.fn((sessionFilePath: string) => {
        expect(sessionFilePath).toBe('/tmp/session.jsonl');
        const manager = {
          getCwd: () => '/tmp/pi-repro-resume-cwd/demo',
          getSessionId: () => 'session-1',
          getSessionFile: () => '/tmp/session.jsonl',
          getEntries: () => [],
          getBranch: () => [],
        };
        openedSessionManagers.push(manager);
        return manager;
      }),
      create: vi.fn((workspacePath: string) => ({
        getCwd: () => workspacePath,
        getSessionId: () => 'session-1',
        getSessionFile: () => '/tmp/session.jsonl',
        getEntries: () => [],
        getBranch: () => [],
      })),
    },
  };
});

import { PimoteSessionManager } from './session-manager.js';
import { inlineVisualExtension } from './inline-visual.js';

function createMockPushService(): PushNotificationService {
  return {
    notify: async () => {},
    initialize: async () => {},
    addSubscription: async () => {},
    removeSubscription: async () => {},
    getSubscriptions: () => [],
  } as unknown as PushNotificationService;
}

function createTestConfig(overrides: Partial<PimoteConfig> = {}): PimoteConfig {
  return {
    roots: ['/tmp/test-root'],
    managerRoot: '/tmp/manager-root',
    idleTimeout: 300_000,
    bufferSize: 100,
    port: 3000,
    ...overrides,
  };
}

describe('PimoteSessionManager.openSession', () => {
  it('keeps confirmed Git scope alongside a detached root branch', async () => {
    gitBranchSpy.mockReturnValueOnce(null);
    const recorder = {
      getGitScope: vi.fn(async () => 'detached'),
      ensureBaseline: vi.fn(async () => {}),
      ensureChildBaseline: vi.fn(async () => {}),
      capture: vi.fn(async () => {}),
    } as unknown as SessionChangeRecorder;
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService(), { changeHistoryRecorder: recorder });
    try {
      const sessionId = await manager.openSession('/home/user/project');
      expect(manager.getLastKnownGitBranch(sessionId)).toBeNull();
      expect(manager.getLastKnownGitScope(sessionId)).toBe('detached');
      await expect(manager.getSession(sessionId)!.sessionSurface!.getMeta()).resolves.toMatchObject({ gitBranch: null, gitScope: 'detached' });
    } finally {
      await manager.dispose();
    }
  });

  it('keeps recorded hub members accessible when current scope discovery is unavailable', async () => {
    gitBranchSpy.mockReturnValueOnce(null);
    const recorder = {
      getGitScope: vi.fn(async () => 'unavailable'),
      listHistories: vi.fn(async () => [{ id: 'root', kind: 'root', checkouts: [{ id: 'member', label: 'member' }] }]),
      ensureBaseline: vi.fn(async () => {}),
      ensureChildBaseline: vi.fn(async () => {}),
      capture: vi.fn(async () => {}),
    } as unknown as SessionChangeRecorder;
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService(), { changeHistoryRecorder: recorder });
    try {
      const sessionId = await manager.openSession('/home/user/project');
      expect(manager.getLastKnownGitScope(sessionId)).toBe('hub');
      await expect(manager.getSession(sessionId)!.sessionSurface!.getMeta()).resolves.toMatchObject({ gitBranch: null, gitScope: 'hub' });
    } finally {
      await manager.dispose();
    }
  });

  it('preserves Pi queue delivery modes in a managed slot', async () => {
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    try {
      const sessionId = await manager.openSession('/home/user/project');
      const agent = manager.getSession(sessionId)?.session.agent;
      expect(agent?.steeringMode).toBe('one-at-a-time');
      expect(agent?.followUpMode).toBe('one-at-a-time');
    } finally {
      await manager.dispose();
    }
  });

  it('registers Pi discovery extensions for every runtime', async () => {
    runtimeArgs.length = 0;
    serviceArgs.length = 0;

    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    await manager.openSession('/home/user/project');

    expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories).toEqual([
      inlineVisualExtension,
      piExtensionFactories.codemode,
      piExtensionFactories.toolSearch,
      piExtensionFactories.mcp,
      expect.any(Function),
      expect.any(Function),
    ]);
  });

  it('uses the reopened session cwd instead of the requested workspace path when opening a session file', async () => {
    runtimeArgs.length = 0;
    serviceArgs.length = 0;
    openedSessionManagers.length = 0;
    modelRuntimeCreate.mockClear();
    gitBranchSpy.mockClear();

    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService());
    const sessionId = await manager.openSession('/home/user/project', '/tmp/session.jsonl');
    const slot = manager.getSession(sessionId);

    expect(modelRuntimeCreate).toHaveBeenCalledOnce();
    expect(openedSessionManagers).toHaveLength(1);
    expect(runtimeArgs).toHaveLength(1);
    expect(runtimeArgs[0]?.cwd).toBe('/tmp/pi-repro-resume-cwd/demo');
    expect(slot?.workspacePath).toBe('/tmp/pi-repro-resume-cwd/demo');
    expect(gitBranchSpy).toHaveBeenCalledWith('/tmp/pi-repro-resume-cwd/demo');
    expect(slot?.sessionState.downloads).toEqual([]);
    expect(serviceArgs[0]?.modelRuntime).toBe(modelRuntime);
  });

  it('assembles manager sessions with the exclusive extension', async () => {
    const root = await mkdtemp(join(tmpdir(), 'manager-assembly-'));
    runtimeArgs.length = 0;
    serviceArgs.length = 0;
    try {
      const managerExtensionFactory = (() => undefined) as any;
      const askManagerFactory = () => undefined;
      const manager = await PimoteSessionManager.create(createTestConfig({ managerRoot: root }), createMockPushService(), { managerExtensionFactory, askManagerFactory });
      const sessionId = await manager.openSession(root);
      expect(vi.mocked(PiSessionManager.create).mock.calls[0]?.[0]).toBe(root);
      expect(manager.getSession(sessionId)?.workspacePath).toBe(root);
      // `?? []` keeps the assertion non-vacuous: vitest's toContain passes on undefined.
      expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories ?? []).toContain(managerExtensionFactory);
      expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories).not.toContain(askManagerFactory);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps manager sessions in ordinary persisted slots across viewer loss and reconnect', async () => {
    const root = await mkdtemp(join(tmpdir(), 'manager-reconnect-'));
    runtimeArgs.length = 0;
    try {
      const manager = await PimoteSessionManager.create(createTestConfig({ managerRoot: root }), createMockPushService());
      const sessionId = await manager.openSession(root);
      const slot = manager.getSession(sessionId)!;
      expect(slot.workspacePath).toBe(root);
      expect(slot.session.sessionFile).toBe('/tmp/session.jsonl');
      // The public slot keeps observers separate from session lifetime.
      slot.observers.set('viewer-1', { ws: { send: vi.fn(), readyState: 1 }, clientId: 'viewer-1', cursor: 0, onSessionReset: null });
      slot.observers.clear();
      expect(manager.getAllSessions()).toContain(slot);
      expect(await manager.openSession(root, slot.session.sessionFile)).toBe(sessionId);
      expect(manager.getSession(sessionId)).toBe(slot);
      expect(runtimeArgs).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not inject manager tools into ordinary workspace sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'manager-exclusive-'));
    serviceArgs.length = 0;
    try {
      const askManagerFactory = () => undefined;
      const managerExtensionFactory = (() => undefined) as any;
      const manager = await PimoteSessionManager.create(createTestConfig({ managerRoot: root }), createMockPushService(), { managerExtensionFactory, askManagerFactory });
      await manager.openSession(tmpdir());
      expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories ?? []).not.toContain(managerExtensionFactory);
      expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories).toContain(askManagerFactory);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('threads the dedicated download extension factory alongside static hosting into every runtime', async () => {
    runtimeArgs.length = 0;
    serviceArgs.length = 0;
    const staticHostFactory = (() => undefined) as any;
    const fileDownloadFactory = (() => undefined) as any;
    const manager = await PimoteSessionManager.create(createTestConfig(), createMockPushService(), { staticHostFactory, fileDownloadFactory });

    await manager.openSession('/home/user/project');
    await manager.openSession('/home/user/second-project');

    expect(serviceArgs).toHaveLength(2);
    expect(serviceArgs.map((args) => args.modelRuntime)).toEqual([modelRuntime, modelRuntime]);
    expect(serviceArgs[0]?.resourceLoaderOptions?.extensionFactories).toEqual([
      inlineVisualExtension,
      staticHostFactory,
      fileDownloadFactory,
      piExtensionFactories.codemode,
      piExtensionFactories.toolSearch,
      piExtensionFactories.mcp,
      expect.any(Function),
      expect.any(Function),
    ]);
    expect(serviceArgs[1]?.resourceLoaderOptions?.extensionFactories).toEqual([
      inlineVisualExtension,
      staticHostFactory,
      fileDownloadFactory,
      piExtensionFactories.codemode,
      piExtensionFactories.toolSearch,
      piExtensionFactories.mcp,
      expect.any(Function),
      expect.any(Function),
    ]);
  });
});
