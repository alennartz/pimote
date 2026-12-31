import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach, onTestFinished } from 'vitest';
import type { CreateAgentSessionRuntimeFactory } from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from './config.js';
import type { PushNotificationService } from './push-notification.js';

const harness = vi.hoisted(() => {
  const sessions: Array<any> = [];
  const runtimes: Array<any> = [];
  const bindCalls: Array<any> = [];
  let sequence = 0;
  let nextSessionId: string | undefined;
  let nextBind: (() => Promise<void>) | undefined;
  let nextServiceGate: (() => Promise<void>) | undefined;
  let activeServiceCreations = 0;
  let activeStartupSteps = 0;
  let nextBindAction: ((bindings: any) => Promise<void>) | undefined;

  const makeSession = (sessionId: string, sessionManager: any): any => {
    const session: any = {
      sessionId,
      sessionFile: sessionManager.getSessionFile?.() ?? `/tmp/${sessionId}.jsonl`,
      isStreaming: false,
      messages: [],
      model: undefined,
      thinkingLevel: 'default',
      autoCompactionEnabled: true,
      getAvailableThinkingLevels: () => ['default'],
      sessionManager,
      subscribe: vi.fn(() => () => {}),
      setSteeringMode: vi.fn(),
      setFollowUpMode: vi.fn(),
      waitForIdle: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      bindExtensions: vi.fn(async (bindings: unknown) => {
        bindCalls.push({ session, bindings });
        activeStartupSteps++;
        harness.modelRuntime.ready = false;
        try {
          if (nextBind) {
            const gate = nextBind;
            nextBind = undefined;
            await gate();
          }
          if (nextBindAction) {
            const action = nextBindAction;
            nextBindAction = undefined;
            await action(bindings);
          }
        } finally {
          activeStartupSteps--;
          if (activeStartupSteps === 0) {
            harness.modelRuntime.ready = true;
          }
        }
      }),
      createReplacedSessionContext: () => ({ session }),
    };
    sessions.push(session);
    return session;
  };

  return {
    sessions,
    runtimes,
    bindCalls,
    /** Replaces the inert EventBus for the next Pi sessions when set. */
    busFactory: undefined as undefined | (() => any),
    makeSession,
    modelRuntime: { ready: true, getAvailable: vi.fn(async () => []) },
    modelRuntimeCreate: vi.fn(async () => ({ ready: true, getAvailable: vi.fn(async () => []) })),
    nextSessionId: (id?: string) => {
      nextSessionId = id;
    },
    gateNextBind: (gate: () => Promise<void>) => {
      nextBind = gate;
    },
    gateNextService: (gate: () => Promise<void>) => {
      nextServiceGate = gate;
    },
    activeServiceCreations: () => activeServiceCreations,
    runNextBindAction: (action: (bindings: any) => Promise<void>) => {
      nextBindAction = action;
    },
    clearPending: () => {
      nextBind = undefined;
      nextBindAction = undefined;
      nextServiceGate = undefined;
      activeServiceCreations = 0;
      activeStartupSteps = 0;
      harness.modelRuntime.ready = true;
    },
    createAgentSessionRuntime: vi.fn(async (factory: CreateAgentSessionRuntimeFactory, options: any) => {
      const created = await factory({ ...options, agentDir: '/agent', sessionStartEvent: { type: 'session_start', reason: 'startup' } });
      const runtime: any = {
        session: created.session,
        services: created.services,
        dispose: vi.fn(async () => {}),
        setBeforeSessionInvalidate: vi.fn((callback: () => void) => {
          runtime.beforeSessionInvalidate = callback;
        }),
        beforeSessionInvalidate: undefined,
        beforeReplacementAction: undefined,
        failNextSession: undefined,
        setRebindSession: vi.fn((callback: () => Promise<void>) => {
          runtime.rebind = callback;
        }),
        rebind: undefined,
        newSession: vi.fn(async (replacementOptions?: { withSession?: (ctx: unknown) => Promise<void> }) => {
          runtime.beforeSessionInvalidate?.();
          await runtime.beforeReplacementAction?.();
          if (runtime.failNextSession) {
            const failure = runtime.failNextSession;
            runtime.failNextSession = undefined;
            throw failure;
          }
          const id = nextSessionId ?? `conversation-${++sequence}`;
          nextSessionId = undefined;
          runtime.session = makeSession(id, options.sessionManager);
          await runtime.rebind?.();
          await replacementOptions?.withSession?.(runtime.session.createReplacedSessionContext());
          return { cancelled: false };
        }),
      };
      runtimes.push(runtime);
      return runtime;
    }),
    createAgentSessionServices: vi.fn(async (args: any) => {
      activeServiceCreations++;
      activeStartupSteps++;
      args.modelRuntime.ready = false;
      try {
        const gate = nextServiceGate;
        nextServiceGate = undefined;
        if (gate) {
          await gate();
        }
        return { ...args, diagnostics: [] };
      } finally {
        activeServiceCreations--;
        activeStartupSteps--;
        if (activeStartupSteps === 0) {
          args.modelRuntime.ready = true;
        }
      }
    }),
    createAgentSessionFromServices: vi.fn(async ({ services, sessionManager }: any) => {
      const session = makeSession(nextSessionId ?? `conversation-${++sequence}`, sessionManager);
      session.model = services.modelRuntime.ready ? { provider: 'genetec', id: 'gpt-5.6-luna', name: 'Luna' } : undefined;
      return { session };
    }),
  };
});

vi.mock('./git-branch.js', () => ({ getGitBranch: vi.fn(async () => null) }));
vi.mock('@earendil-works/pi-coding-agent', () => ({
  ModelRuntime: { create: harness.modelRuntimeCreate },
  getAgentDir: () => '/agent',
  createCodemodeExtension: () => () => {},
  createToolSearchExtension: () => () => {},
  createMcpExtension: () => () => {},
  createEventBus: () => harness.busFactory?.() ?? { on: vi.fn(() => () => {}), emit: vi.fn(), clear: vi.fn() },
  createAgentSessionServices: harness.createAgentSessionServices,
  createAgentSessionFromServices: harness.createAgentSessionFromServices,
  createAgentSessionRuntime: harness.createAgentSessionRuntime,
  SessionManager: {
    create: (cwd: string) => ({ getCwd: () => cwd, getBranch: () => [], getSessionFile: () => `/tmp/${cwd.replaceAll('/', '_')}.jsonl` }),
    open: (path: string) => ({ getCwd: () => '/project', getBranch: () => [], getSessionFile: () => path }),
  },
}));

import { registerProvider } from '@pimote/sdk/subagents';
import type { SubagentPresentationProvider } from '@pimote/sdk/subagents';
import { PimoteConversationManager } from './conversation-manager.js';
import { subagentViewErrorCode } from './subagent-host.js';

const config: PimoteConfig = { roots: ['/tmp'], managerRoot: '/tmp/manager', idleTimeout: 1000, bufferSize: 20, port: 0 };
const push = { notify: vi.fn(async () => {}) } as unknown as PushNotificationService;

beforeEach(() => {
  harness.sessions.length = 0;
  harness.runtimes.length = 0;
  harness.bindCalls.length = 0;
  harness.modelRuntimeCreate.mockClear();
  harness.createAgentSessionRuntime.mockClear();
  harness.nextSessionId();
  harness.modelRuntime.ready = true;
  harness.clearPending();
  harness.busFactory = undefined;
});

describe('manager-owned extension startup', () => {
  it('retains targeted drafts until the observer accepts delivery', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const wire: Array<unknown> = [];
    const delivered: Array<unknown> = [];
    let accepting = false;
    await manager.attachObserver(id, {
      clientId: 'tab',
      ws: { readyState: 1, send: (data) => wire.push(JSON.parse(data)) },
      cursor: 0,
      onConversationReset: null,
      deliver: (event) => {
        if (!accepting) {
          return false;
        }
        delivered.push(event);
        return true;
      },
    });
    slot.conversationState.interaction.queueOwnership.holdDrafts('tab', { steering: ['draft'], followUp: [] });

    slot.conversationSurface!.restoreQueuedDrafts('tab');
    expect(wire).toEqual([]);
    expect(delivered).toEqual([]);

    accepting = true;
    slot.conversationSurface!.restoreQueuedDrafts('tab');
    slot.conversationSurface!.restoreQueuedDrafts('tab');
    expect(delivered).toEqual([{ type: 'queued_drafts_restored', conversationId: id, steering: ['draft'], followUp: [] }]);
    expect(wire).toEqual([]);
    await manager.dispose();
  });

  it('serializes shared model-runtime startup across concurrent conversation opens', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.gateNextService(async () => gate);
    const manager = await PimoteConversationManager.create(config, push);
    const first = manager.openConversation('/project', '/tmp/first.jsonl');
    await vi.waitFor(() => expect(harness.activeServiceCreations()).toBe(1));

    const second = manager.openConversation('/project', '/tmp/second.jsonl');
    await Promise.resolve();
    expect(harness.activeServiceCreations()).toBe(1);

    release();
    const [firstId, secondId] = await Promise.all([first, second]);
    expect(manager.getSlot(firstId)?.session.model?.provider).toBe('genetec');
    expect(manager.getSlot(secondId)?.session.model?.provider).toBe('genetec');
    await manager.dispose();
  });

  it('keeps shared model-runtime startup serialized through extension binding', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.gateNextBind(async () => gate);
    const manager = await PimoteConversationManager.create(config, push);
    const first = manager.openConversation('/project', '/tmp/first-bind.jsonl');
    await vi.waitFor(() => expect(harness.bindCalls).toHaveLength(1));

    const second = manager.openConversation('/project', '/tmp/second-bind.jsonl');
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.activeServiceCreations()).toBe(0);
    } finally {
      release();
    }
    const [firstId, secondId] = await Promise.all([first, second]);

    expect(manager.getSlot(firstId)?.session.model?.provider).toBe('genetec');
    expect(manager.getSlot(secondId)?.session.model?.provider).toBe('genetec');
    await manager.dispose();
  });

  it('coalesces persisted concurrent opens while startup is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.gateNextBind(async () => gate);
    const manager = await PimoteConversationManager.create(config, push);
    const first = manager.openConversation('/project', '/tmp/concurrent.jsonl');
    await Promise.resolve();
    const second = manager.openConversation('/project', '/tmp/concurrent.jsonl');
    await vi.waitFor(() => expect(manager.getAllConversations()).toHaveLength(1));
    expect(harness.bindCalls).toHaveLength(1);
    release();
    const ids = await Promise.all([first, second]);
    expect(ids[1]).toBe(ids[0]);
    expect(harness.createAgentSessionRuntime).toHaveBeenCalledOnce();
  });

  it('rebinds a replacement before the command action and keeps no-observer slots live', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const firstSession = slot.session;
    const actions = harness.bindCalls[0].bindings.commandContextActions;

    harness.nextSessionId('replacement');
    let withSessionSawBound = false;
    await actions.newSession({
      withSession: async () => {
        withSessionSawBound = slot.conversationState.extensionsBound && slot.conversationState.sessionIdentity === slot.session;
      },
    });

    const replacement = slot.session;
    expect(replacement).not.toBe(firstSession);
    expect(withSessionSawBound).toBe(true);
    expect(manager.getSlot('replacement')).toBe(slot);
    expect(slot.conversationState.extensionsBound).toBe(true);
    expect(slot.conversationState.sessionIdentity).toBe(replacement);
    expect(harness.bindCalls.map((entry) => entry.session)).toEqual([firstSession, replacement]);
  });

  it('retires pending questions and downloads for the original conversation on replacement and close', async () => {
    harness.busFactory = inMemoryBus;
    const notifications = { notify: vi.fn(async () => {}), resolveInteraction: vi.fn(), retainDownloads: vi.fn() };
    const manager = await PimoteConversationManager.create(config, notifications as unknown as PushNotificationService);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const { uiContext, commandContextActions } = harness.bindCalls[0].bindings;
    const answer = uiContext.editor('Edit');
    const [requestId] = slot.conversationState.pendingUiResponses.keys();
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, requestId, reason: 'interaction' }));

    const old = { id: 'old', filename: 'old.txt', sizeBytes: 1, href: '/d/old' };
    const item = { id: 'new', filename: 'new.txt', sizeBytes: 2, href: '/d/new' };
    const update = { type: 'download_update', conversationId: id, downloads: [old, item] };
    slot.eventBusRef.current!.emit('pimote:downloads', { ...update, cause: 'offered', offeredDownloadId: item.id });
    expect(notifications.retainDownloads).toHaveBeenLastCalledWith(id, new Set([old.id, item.id]));
    slot.eventBusRef.current!.emit('pimote:downloads', { ...update, cause: 'consumed', downloads: [item] });
    expect(notifications.retainDownloads).toHaveBeenLastCalledWith(id, new Set([item.id]));

    harness.nextSessionId('replacement');
    await commandContextActions.newSession();
    await expect(answer).resolves.toBeUndefined();
    expect(notifications.resolveInteraction).toHaveBeenCalledWith(id, requestId);
    expect(notifications.retainDownloads).toHaveBeenLastCalledWith(id, new Set());

    const replacement = { ...update, conversationId: 'replacement' };
    slot.eventBusRef.current!.emit('pimote:downloads', { ...replacement, cause: 'restored' });
    slot.eventBusRef.current!.emit('pimote:downloads', { ...replacement, cause: 'revoked', downloads: [old] });
    expect(notifications.retainDownloads).toHaveBeenLastCalledWith('replacement', new Set([old.id]));
    await manager.dispose();
    expect(notifications.retainDownloads).toHaveBeenLastCalledWith('replacement', new Set());
  });

  it('binds same-ID replacement by AgentSession identity', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const firstSession = slot.session;
    const actions = harness.bindCalls[0].bindings.commandContextActions;

    harness.nextSessionId(id);
    await actions.newSession();

    expect(slot.session).not.toBe(firstSession);
    expect(manager.getSlot(id)).toBe(slot);
    expect(harness.bindCalls).toHaveLength(2);
  });

  it('rejects a concurrent guarded runtime replacement before a second factory starts', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    await manager.openConversation('/project');
    const actions = harness.bindCalls[0].bindings.commandContextActions;
    const runtime = harness.runtimes[0];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.gateNextBind(async () => gate);

    const first = actions.newSession();
    await vi.waitFor(() => expect(harness.bindCalls).toHaveLength(2));
    const second = actions.newSession();

    await expect(second).rejects.toThrow('conversation_reset_in_progress');
    expect(runtime.newSession).toHaveBeenCalledOnce();
    release();
    await first;
    await manager.dispose();
  });

  it('rejects a nested reset from the pre-apply runtime phase', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    await manager.openConversation('/project');
    const actions = harness.bindCalls[0].bindings.commandContextActions;
    const runtime = harness.runtimes[0];
    runtime.beforeReplacementAction = async () => {
      await expect(actions.newSession()).rejects.toThrow('conversation_reset_in_progress');
    };

    await actions.newSession();

    expect(runtime.newSession).toHaveBeenCalledOnce();
    await manager.dispose();
  });

  it('rejects a direct root-runtime nested reset before apply', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const runtime = harness.runtimes[0];
    runtime.beforeReplacementAction = async () => {
      await expect(slot.runtime.newSession()).rejects.toThrow('conversation_reset_in_progress');
    };

    await slot.runtime.newSession();

    expect(runtime.newSession).toHaveBeenCalledOnce();
    await manager.dispose();
  });

  it('closes the slot when replacement setup fails before the rebind callback', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const runtime = harness.runtimes[0];
    const failure = new Error('replacement setup failed');
    runtime.failNextSession = failure;

    await expect(harness.bindCalls[0].bindings.commandContextActions.newSession()).rejects.toBe(failure);
    expect(runtime.dispose).toHaveBeenCalledOnce();
    expect(manager.getSlot(id)).toBeNull();
  });

  it('allows one nested extension reset and rejects a same-context sibling', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    await manager.openConversation('/project');
    const actions = harness.bindCalls[0].bindings.commandContextActions;
    const runtime = harness.runtimes[0];

    harness.runNextBindAction(async (bindings: any) => {
      const first = bindings.commandContextActions.newSession();
      const second = bindings.commandContextActions.newSession();
      await expect(second).rejects.toThrow('conversation_reset_in_progress');
      await first;
    });

    await actions.newSession();

    expect(runtime.newSession).toHaveBeenCalledTimes(2);
    expect(harness.bindCalls).toHaveLength(3);
    await manager.dispose();
  });

  it('invalidates same-session navigation replay without rebuilding or rebinding', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const state = slot.conversationState;
    const actions = harness.bindCalls[0].bindings.commandContextActions;
    const navigateTree = vi.fn(async () => ({ cancelled: false }));
    (slot.session as any).navigateTree = navigateTree;
    const invalidateReplay = vi.spyOn(state.eventBuffer, 'invalidateReplay');
    const rebuildConversationState = vi.spyOn(manager, 'rebuildConversationState');

    await actions.navigateTree('entry-1');

    expect(navigateTree).toHaveBeenCalledWith('entry-1', undefined);
    expect(invalidateReplay).toHaveBeenCalled();
    expect(rebuildConversationState).not.toHaveBeenCalled();
    expect(slot.conversationState).toBe(state);
    expect(harness.bindCalls).toHaveLength(1);
  });

  it('does not invalidate replay for cancelled same-session navigation', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    const actions = harness.bindCalls[0].bindings.commandContextActions;
    const navigateTree = vi.fn(async () => ({ cancelled: true }));
    (slot.session as any).navigateTree = navigateTree;
    const invalidateReplay = vi.spyOn(slot.conversationState.eventBuffer, 'invalidateReplay');
    const rebuildConversationState = vi.spyOn(manager, 'rebuildConversationState');

    await actions.navigateTree('entry-cancel');

    expect(navigateTree).toHaveBeenCalledWith('entry-cancel', undefined);
    expect(invalidateReplay).not.toHaveBeenCalled();
    expect(rebuildConversationState).not.toHaveBeenCalled();
    expect(harness.bindCalls).toHaveLength(1);
  });

  it('cleans up the replacing slot when collision disposal fails before rekey', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const firstId = await manager.openConversation('/first');
    const secondId = await manager.openConversation('/second');
    const firstSlot = manager.getSlot(firstId)!;
    const occupant = manager.getSlot(secondId)!;
    const failure = new Error('occupant dispose failed');
    occupant.runtime.dispose = vi.fn(async () => {
      throw failure;
    });

    const firstActions = harness.bindCalls.find((entry) => entry.session === firstSlot.session)!.bindings.commandContextActions;
    harness.nextSessionId(secondId);
    await expect(firstActions.newSession()).rejects.toBe(failure);
    expect(manager.getAllConversations()).toHaveLength(0);
  });

  it('uses a dynamic slot predicate for voice UI rejection across replacement IDs', async () => {
    const seenIds: Array<string> = [];
    const manager = await PimoteConversationManager.create(config, push, {
      isVoiceModeActive: (slot) => {
        seenIds.push(slot.conversationState.id);
        return true;
      },
    });
    const id = await manager.openConversation('/project');
    const slot = manager.getSlot(id)!;
    await expect(harness.bindCalls[0].bindings.uiContext.select('Pick', ['one'])).rejects.toThrow();

    const actions = harness.bindCalls[0].bindings.commandContextActions;
    harness.nextSessionId('voice-replacement');
    await actions.newSession();
    await expect(harness.bindCalls[1].bindings.uiContext.select('Pick', ['one'])).rejects.toThrow();

    expect(seenIds).toEqual([id, 'voice-replacement']);
    expect(slot.conversationState.id).toBe('voice-replacement');
  });

  it('disposes a published slot when startup binding fails', async () => {
    const manager = await PimoteConversationManager.create(config, push);
    const failure = new Error('bind failed');
    harness.gateNextBind(async () => {
      throw failure;
    });

    await expect(manager.openConversation('/project')).rejects.toBe(failure);
    expect(manager.getAllConversations()).toHaveLength(0);
    expect(harness.runtimes[0].dispose).toHaveBeenCalledOnce();
  });
});

function inMemoryBus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    on(channel: string, handler: (data: unknown) => void) {
      const set = handlers.get(channel) ?? new Set();
      handlers.set(channel, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    emit(channel: string, data: unknown) {
      for (const handler of Array.from(handlers.get(channel) ?? [])) {
        handler(data);
      }
    },
    clear: () => handlers.clear(),
  };
}

function topologyProvider({ cwd, held = false, ready = true }: { cwd?: string; held?: boolean; ready?: boolean } = {}): SubagentPresentationProvider {
  const node = {
    path: ['worker'],
    incarnation: 'worker-incarnation',
    conversationId: 'worker-session',
    state: 'idle' as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    cwd,
    held,
  };
  return {
    snapshot: () => ({ sequence: 0, ready, nodes: [node] }),
    subscribe: () => () => undefined,
    presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
    acquire: async () => {
      throw new Error('not leased in this test');
    },
    teardown: async (ref) => ({ path: ref.path, removed: false }),
    stop: async () => undefined,
    setHold: async () => undefined,
    resurrect: async () => ({ path: [] }),
  };
}

describe('subagent provider discovery', () => {
  async function withChild(workspacePath: string, provider: SubagentPresentationProvider) {
    const bus = inMemoryBus();
    harness.busFactory = () => bus;
    const manager = await PimoteConversationManager.create(config, push);
    onTestFinished(() => manager.dispose());
    const id = await manager.openConversation(workspacePath);
    const unregister = registerProvider(bus, provider);
    await vi.waitFor(() => expect(manager.getSlot(id)?.subagentHost?.snapshot().nodes).toHaveLength(1));
    return { manager, id, unregister };
  }

  it('shares Apps in ordinary and Manager trees, and gates Manager tools by the root rather than the child cwd', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pimote-child-scope-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const managerRoot = join(root, 'manager');
    const ordinaryRoot = join(root, 'ordinary');
    await Promise.all([mkdir(managerRoot), mkdir(ordinaryRoot)]);
    harness.busFactory = inMemoryBus;
    const appsFactory = vi.fn();
    const managerChildExtensionFactory = vi.fn();
    const manager = await PimoteConversationManager.create({ ...config, roots: [root], managerRoot }, push, {
      appsFactory,
      managerExtensionFactory: vi.fn(),
      managerChildExtensionFactory,
    });
    onTestFinished(() => manager.dispose());
    for (const [rootCwd, childCwd] of [
      [managerRoot, ordinaryRoot],
      [ordinaryRoot, managerRoot],
    ]) {
      const id = await manager.openConversation(rootCwd);
      const setChildExtensionFactory: NonNullable<SubagentPresentationProvider['setChildExtensionFactory']> = (factory) => {
        const extensions = factory({ cwd: childCwd, path: ['worker'] });
        expect(extensions).toContain(appsFactory);
        expect(extensions.includes(managerChildExtensionFactory)).toBe(rootCwd === managerRoot);
      };
      const hook = vi.fn(setChildExtensionFactory);
      const unregister = registerProvider(manager.getSlot(id)!.eventBusRef.current!, { ...topologyProvider(), setChildExtensionFactory: hook });
      expect(hook).toHaveBeenCalledOnce();
      unregister();
    }
  });

  it('keeps a task occupied by an idle held child of another workspace until its provider goes away', async () => {
    const { manager, id, unregister } = await withChild('/primary', topologyProvider({ cwd: '/tasks/job/api/src', held: true }));
    const paths = ['/tasks/job', '/tasks/job/api', '/tasks/job/app', '/tasks/jo'];
    await expect(manager.closeIdleConversationsAt(paths)).resolves.toEqual(['/tasks/job', '/tasks/job/api']);
    expect(manager.getSlot(id)).not.toBeNull();

    unregister();
    await vi.waitFor(() => expect(manager.getSlot(id)?.subagentHost).toBeUndefined());
    await expect(manager.closeIdleConversationsAt(paths)).resolves.toEqual([]);
  });

  it('closes an idle root and its own subtree through the root lifecycle', async () => {
    const { manager, id } = await withChild('/tasks/job', topologyProvider({ cwd: '/tasks/job/api' }));
    await expect(manager.closeIdleConversationsAt(['/tasks/job'])).resolves.toEqual([]);
    expect(manager.getSlot(id)).toBeNull();
  });

  it('does not treat absence of a child as final while a provider is restoring its topology', async () => {
    const { manager } = await withChild('/primary', topologyProvider({ cwd: '/other', ready: false }));
    await expect(manager.closeIdleConversationsAt(['/tasks/job'])).resolves.toEqual(['/tasks/job']);
  });

  it('shuts the host down when discovery reports that the provider went away', async () => {
    let bus: ReturnType<typeof inMemoryBus> | undefined;
    harness.busFactory = () => (bus = inMemoryBus());
    const manager = await PimoteConversationManager.create(config, push);
    const slot = manager.getSlot(await manager.openConversation('/project'))!;
    const unregister = registerProvider(bus!, topologyProvider());
    await vi.waitFor(() => expect(slot.subagentHost?.snapshot().nodes).toHaveLength(1));
    const host = slot.subagentHost!;

    unregister();

    await vi.waitFor(() => expect(slot.subagentHost).toBeUndefined());
    const open = host.openView({ clientId: 'tab', deliver: () => true }, ['worker']);
    await expect(open.catch(subagentViewErrorCode)).resolves.toBe('subagent_view_retry');
    await manager.dispose();
  });
});
