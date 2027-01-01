import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { ExternalConversations } from './external-conversations.js';
import { VoiceOrchestrator } from './voice-orchestrator.js';
import type { AgentChat } from './agents/runtime.js';
import { AgentActivity } from './agents/activity.js';
import { ConversationDirectoryStore } from './conversations/directory.js';
import { Conversations } from './conversations/router.js';
import { agentConversationId } from './agents/id.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { mapTreeNodes, serializeTreeResponse, takeOverClientSlot, WsHandler } from './ws-handler.js';
import type {
  ClientRegistry,
  WsWorkspaceRegistry,
  WsRepoIndex,
  WsServerDependencies,
  WsConversationManager,
  WsConversationMetadataStore,
  WsConversationRecords,
} from './ws-handler.js';
import { PimoteConversationManager, createCommandContextActions, sendSlotEvent, resolveAllSlotPendingUi, waitForSlotUiResponse } from './conversation-manager.js';
import { findExternalPiProcesses } from './takeover.js';
import { publishSubagentEvent, sendObserverEvent } from './conversation-slot.js';
import type { ManagedSlot, SlotState, ConversationObserver } from './conversation-manager.js';
import { WorkspaceListing } from './workspace-listing.js';
import type { WorkspaceListingService } from './workspace-listing.js';
import type { PimoteConfig } from './config.js';
import { PushNotificationService } from './push-notification.js';
import { EventBuffer } from './event-buffer.js';
import { createExtensionUIBridge } from './extension-ui-bridge.js';
import type { IncomingSdkEvent } from './event-buffer.js';
import { createConversationSurface, createConversationInteractionState, createConversationCapabilities } from './conversation-surface.js';
import { UserProfiles } from './user-profiles.js';
import { createSubagentHost, SubagentViewError } from './subagent-host.js';
import type { BorrowedAgentSession, SubagentBoard, SubagentBoardEvent, SubagentBoardPost, SubagentPresentationProvider } from '@pimote/sdk/subagents';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import type { EventBusController, NextTurnUserMessage, PromptOptions } from '@earendil-works/pi-coding-agent';
import type {
  ConversationDirectory,
  DownloadItem,
  ExtensionUiResponseCommand,
  WorkspaceInfo,
  PimoteCommand,
  PimoteEvent,
  PimoteResponse,
  PimoteConversationEvent,
  PimoteTreeNode,
  TaskRequest,
  TaskResult,
  TaskWorkspace,
} from '../../shared/dist/index.js';

vi.mock(import('./takeover.js'), { spy: true });

type TestConversationTreeNode = Parameters<typeof mapTreeNodes>[0][number];

describe('extension command context actions', () => {
  it('delegates waitForIdle to the SDK settle-aware primitive', async () => {
    let resolveIdle: (() => void) | undefined;
    const waitForIdle = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveIdle = resolve;
        }),
    );
    const slot = createMockSlot();
    mockConversationFixture(slot).waitForIdle = waitForIdle;
    const actions = createCommandContextActions(slot, createMockConversationManager());

    let resolved = false;
    const waiting = actions.waitForIdle().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(waitForIdle).toHaveBeenCalledOnce();
    expect(resolved).toBe(false);

    resolveIdle!();
    await waiting;
    expect(resolved).toBe(true);
  });
});

// Mock factories

class MockEventBuffer extends EventBuffer {
  private readonly replayResult: Array<PimoteConversationEvent> | null | undefined;
  readonly invalidateReplay = vi.fn();

  constructor(replayResult?: Array<PimoteConversationEvent> | null) {
    super(32);
    this.replayResult = replayResult;
  }

  override get currentCursor(): number {
    const events = this.replayResult;
    return events && events.length > 0 ? Math.max(...events.map((event) => event.cursor)) : 0;
  }

  override onEvent(): void {}

  override expectPromptEcho(): void {}

  override replay(fromCursor: number): Array<PimoteConversationEvent> | null {
    if (this.replayResult === null) {
      return null;
    }
    if (this.replayResult === undefined) {
      return [];
    }
    return this.replayResult.filter((event) => event.cursor > fromCursor);
  }
}

function createMockEventBuffer(opts?: { replayResult?: Array<PimoteConversationEvent> | null }): EventBuffer {
  return new MockEventBuffer(opts?.replayResult);
}

type ConversationContract = ManagedSlot['session'];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type MockConversationFixture = Mutable<
  Omit<Partial<Pick<ConversationContract, keyof ConversationContract>>, 'model' | 'sessionManager' | 'modelRuntime' | 'resourceLoader' | 'state'>
> & {
  model?: ConversationContract['model'] | null;
  sessionManager?: Partial<ConversationContract['sessionManager']>;
  modelRuntime?: Pick<ConversationContract['modelRuntime'], 'getAvailable'> & Partial<Pick<ConversationContract['modelRuntime'], 'getAvailableSnapshot' | 'refresh'>>;
  resourceLoader?: Pick<ConversationContract['resourceLoader'], 'getSkills'>;
  state?: Partial<ConversationContract['state']>;
};

interface MockConversationManagerFixture {
  openConversation: WsConversationManager['openConversation'];
  rebuildSlotState: WsConversationManager['rebuildSlotState'];
  getLastKnownGitBranch: WsConversationManager['getLastKnownGitBranch'];
  getLoginOrchestrator: () => Partial<ReturnType<WsConversationManager['getLoginOrchestrator']>>;
}

function mockConversationManagerFixture(manager: WsConversationManager): MockConversationManagerFixture {
  return {
    get openConversation() {
      return manager.openConversation;
    },
    set openConversation(value) {
      manager.openConversation = value;
    },
    get rebuildSlotState() {
      return manager.rebuildSlotState;
    },
    set rebuildSlotState(value) {
      manager.rebuildSlotState = value;
    },
    get getLastKnownGitBranch() {
      return manager.getLastKnownGitBranch;
    },
    set getLastKnownGitBranch(value) {
      manager.getLastKnownGitBranch = value;
    },
    get getLoginOrchestrator() {
      return () => manager.getLoginOrchestrator();
    },
    set getLoginOrchestrator(value) {
      Object.defineProperty(manager, 'getLoginOrchestrator', { configurable: true, writable: true, value });
    },
  };
}

type RuntimeContract = ManagedSlot['runtime'];
type MockRuntimeFixture = Pick<RuntimeContract, 'newSession' | 'fork'> & { rebind?: () => Promise<void> };

const mockRuntimeFixtures = new WeakMap<ManagedSlot, MockRuntimeFixture>();

function mockRuntimeFixture(slot: ManagedSlot): MockRuntimeFixture {
  const fixture = mockRuntimeFixtures.get(slot);
  if (!fixture) {
    throw new Error('Mock runtime fixture not found');
  }
  return fixture;
}

const mockConversationFixtures = new WeakMap<ManagedSlot, MockConversationFixture>();

function mockConversationFixture(slot: ManagedSlot): MockConversationFixture {
  const fixture = mockConversationFixtures.get(slot);
  if (!fixture) {
    throw new Error('Mock session fixture not found');
  }
  return fixture;
}

function createMockSlot(
  overrides: Partial<{
    id: string;
    workspacePath: string;
    connectedClientId: string | null;
    idleSince: number;
    status: 'idle' | 'working';
    needsAttention: boolean;
    unsubscribe: () => void;
    eventBuffer: EventBuffer;
    extensionsBound: boolean;
    session: MockConversationFixture;
    panelState: Map<string, any>;
    downloads: Array<DownloadItem>;
    eventBus: EventBusController | null;
  }> = {},
): ManagedSlot {
  const id = overrides.id ?? 'session-1';
  const defaults: MockConversationFixture = {
    subscribe: () => () => {},
    dispose: () => {},
    messages: [],
    model: null,
    thinkingLevel: 'default',
    getAvailableThinkingLevels: () => [],
    isStreaming: false,
    isIdle: true,
    state: { streamingMessage: undefined, pendingToolCalls: new Set<string>() },
    isCompacting: false,
    sessionFile: undefined,
    sessionId: id,
    sessionName: undefined,
    autoCompactionEnabled: false,
    resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
    promptTemplates: [],
    bindExtensions: async () => {},
    modelRuntime: { getAvailable: async () => [] },
    clearQueue: () => ({ steering: [], followUp: [] }),
    sessionManager: {
      buildContextEntries: () => [],
      getBranch: () => [],
      getEntries: () => [],
      getEntry: () => undefined,
      getCwd: () => overrides.workspacePath ?? '/home/user/project',
    },
  };

  const mockConversation: MockConversationFixture = overrides.session ?? defaults;
  for (const property of Object.keys(defaults)) {
    if (!(property in mockConversation)) {
      Object.defineProperty(mockConversation, property, Object.getOwnPropertyDescriptor(defaults, property)!);
    }
  }

  const runtime: any = { session: mockConversation, rebind: undefined };
  runtime.setRebindSession = (callback: () => Promise<void>) => {
    runtime.rebind = callback;
  };

  const slotState: SlotState = {
    id,
    eventBuffer: overrides.eventBuffer ?? createMockEventBuffer(),
    status: overrides.status ?? 'idle',
    needsAttention: overrides.needsAttention ?? false,
    idleSince: overrides.idleSince ?? Date.now(),
    unsubscribe: overrides.unsubscribe ?? (() => {}),
    pendingUiResponses: new Map(),
    extensionsBound: overrides.extensionsBound ?? false,
    sessionIdentity: runtime.session,
    panelState: overrides.panelState ?? new Map(),
    downloads: overrides.downloads ?? [],
    panelListenerUnsubs: [],
    panelThrottleTimer: null,
    treeNavigationInProgress: false,
    interaction: createConversationInteractionState(),
  };

  const observer: ConversationObserver | null =
    overrides.connectedClientId !== null && overrides.connectedClientId !== undefined
      ? { ws: { readyState: 1, send: () => {} }, clientId: overrides.connectedClientId, cursor: 0, onConversationReset: null }
      : null;
  const slot: ManagedSlot = {
    runtime,
    workspacePath: overrides.workspacePath ?? '/home/user/project',
    eventBusRef: { current: overrides.eventBus ?? null },
    observers: observer ? new Map([[observer.clientId, observer]]) : new Map(),
    slotState,
    get session() {
      return this.runtime.session;
    },
  };

  mockConversationFixtures.set(slot, mockConversation);
  mockRuntimeFixtures.set(slot, runtime);
  slot.slotState.sessionIdentity = slot.session;
  return slot;
}

type MockSubagentHost = NonNullable<ManagedSlot['subagentHost']>;

function createMockSubagentHost(overrides: Partial<MockSubagentHost>): MockSubagentHost {
  const unimplemented = async () => {
    throw new Error('Unexpected mock subagent host call');
  };
  return {
    start: unimplemented,
    watchStep: unimplemented,
    openView: unimplemented,
    closeView: unimplemented,
    readViewBranch: () => undefined,
    detachObserver: unimplemented,
    dispatch: unimplemented,
    stop: unimplemented,
    setHold: unimplemented,
    snapshot: () => {
      throw new Error('Unexpected mock subagent host call');
    },
    resurrect: unimplemented,
    teardown: unimplemented,
    shutdown: unimplemented,
    ...overrides,
  };
}

const mockSurfaceBindings = new WeakMap<ManagedSlot, { session: unknown; buffer: EventBuffer }>();

function ensureMockSurface(slot: ManagedSlot, getGitBranch: () => string | null = () => null): void {
  slot.session.sessionManager.getCwd ??= () => slot.workspacePath;
  const previous = mockSurfaceBindings.get(slot);
  if (slot.conversationSurface && (!previous || (previous.session === slot.session && previous.buffer === slot.slotState.eventBuffer))) {
    return;
  }
  slot.conversationSurface?.close();
  slot.conversationSurface = createConversationSurface({
    conversationId: slot.slotState.id,
    session: slot.session,
    kind: 'root',
    eventBuffer: slot.slotState.eventBuffer,
    interaction: slot.slotState.interaction,
    connectedUsers: () => [...slot.observers.values()].flatMap((observer) => (observer.ws.readyState === 1 && observer.username ? [observer.username] : [])),
    getGitBranch,
    beforeAbort: () => {
      slot.eventBusRef.current?.emit('pimote:voice:cancel-pending', undefined);
      resolveAllSlotPendingUi(slot);
    },
    sendToClient: (clientId, event) => {
      const observer = slot.observers.get(clientId);
      return observer ? sendObserverEvent(slot, observer, event) : false;
    },
  });
  mockSurfaceBindings.set(slot, { session: slot.session, buffer: slot.slotState.eventBuffer });
  slot.conversationSurface.subscribe((event) => sendSlotEvent(slot, event));
  void slot.conversationSurface.ensureInitialized();
}

class MockConversationManagerRef {
  private manager: WsConversationManager | undefined;

  set(manager: WsConversationManager): void {
    this.manager = manager;
  }

  get(): WsConversationManager {
    if (!this.manager) {
      throw new Error('Mock session manager is not ready');
    }
    return this.manager;
  }
}

function createMockConversationManager(conversations: Map<string, ManagedSlot> = new Map()): WsConversationManager {
  const managerRef = new MockConversationManagerRef();
  const requireManager = (): WsConversationManager => managerRef.get();
  const bindStartup = async (slot: ManagedSlot): Promise<void> => {
    if (slot.slotState.extensionsBound) {
      return;
    }
    await slot.session.bindExtensions({ commandContextActions: createCommandContextActions(slot, requireManager()) });
    slot.slotState.extensionsBound = true;
    slot.runtime.setRebindSession(async () => mockManager.applyConversationReset(slot));
  };
  const mockManager = {
    getConversation: (id: string) => {
      const slot = conversations.get(id);
      if (slot) {
        ensureMockSurface(slot, () => mockManager.getLastKnownGitBranch(slot.slotState.id));
      }
      if (slot && !mockRuntimeFixture(slot).rebind) {
        slot.runtime.setRebindSession(async () => mockManager.applyConversationReset(slot));
      }
      return slot;
    },
    getSlot: (id: string) => conversations.get(id) ?? null,
    getAllConversations: () => Array.from(conversations.values()),
    openConversation: async () => 'new-conversation-id',
    forkConversation: async (): ReturnType<WsConversationManager['forkConversation']> => ({ cancelled: true }),
    withConversationOperation: async <T>(_id: string, operation: () => Promise<T>): Promise<T> => operation(),
    closeConversation: async (id: string) => {
      conversations.delete(id);
    },
    startIdleCheck: () => {},
    stopIdleCheck: () => {},
    dispose: async () => {},
    rebuildSlotState: () => {},
    reKeyConversation: (slot: ManagedSlot, oldId: string, newId: string) => {
      conversations.delete(oldId);
      conversations.set(newId, slot);
    },
    getLastKnownGitBranch: (_conversationId: string) => null,
    getLoginOrchestrator: () => ({
      listProviders: async () => [],
      logout: async () => {},
      isBusy: () => false,
      runLogin: async () => {
        throw new Error('Unexpected mock login call');
      },
    }),
    onSlotEvicted: undefined as undefined | ((conversationId: string) => void),
    attachObserver: async (id: string, observer: ConversationObserver) => {
      const slot = conversations.get(id);
      slot?.observers.set(observer.clientId, observer);
      if (slot) {
        await bindStartup(slot);
      }
    },
    detachObserver: (id: string, clientId: string, ws?: ConversationObserver['ws']) => {
      const observer = conversations.get(id)?.observers.get(clientId);
      if (!observer || (ws !== undefined && observer.ws !== ws)) {
        return;
      }
      conversations.get(id)?.observers.delete(clientId);
    },
    applyConversationReset: async (slot: ManagedSlot) => {
      const newId = slot.runtime.session.sessionId;
      const oldId = slot.slotState.id;
      const observers = [...slot.observers.values()];
      if (newId === oldId) {
        slot.slotState.eventBuffer.invalidateReplay?.();
        for (const observer of observers) {
          await observer.onConversationReset?.(slot, { kind: 'unchanged' });
        }
        return;
      }
      const manager = requireManager();
      manager.rebuildSlotState(slot);
      const occupant = conversations.get(newId);
      if (occupant && occupant !== slot) {
        manager.onSlotEvicted?.(newId);
        await manager.closeConversation(newId);
      }
      manager.reKeyConversation(slot, oldId, newId);
      for (const observer of observers) {
        await observer.onConversationReset?.(slot, { kind: 'rekeyed', oldId, newId, workspacePath: slot.workspacePath });
      }
    },
  };
  const typedManager: WsConversationManager = mockManager;
  managerRef.set(typedManager);
  return typedManager;
}

function mockConversationRecords<T extends Partial<WsConversationRecords>>(fixture: T): WsConversationRecords {
  return {
    listConversationRecords: async () => [],
    resolveConversationPath: async () => undefined,
    renameConversation: async () => false,
    deleteConversation: async () => false,
    ...fixture,
  };
}

function createMockConversationRecords(overrides: Partial<WsConversationRecords> = {}): WsConversationRecords {
  return mockConversationRecords(overrides);
}

function createMockWs() {
  const sent: Array<PimoteEvent | PimoteResponse> = [];
  const ws = {
    readyState: 1, // OPEN
    send: (data: string) => {
      sent.push(JSON.parse(data));
    },
  };
  return { ws, sent };
}

type MockWorkspaceRegistryContract = Pick<WsWorkspaceRegistry, 'list'> & Partial<WsWorkspaceRegistry>;
type MockRepoIndexContract = Pick<WsRepoIndex, 'roots'> & Partial<WsRepoIndex>;

function mockWorkspaceRegistry<T extends MockWorkspaceRegistryContract>(fixture: T): WsWorkspaceRegistry {
  const unimplemented = async (): Promise<never> => {
    throw new Error('Unexpected mock workspace registry call');
  };
  return {
    list: fixture.list,
    listLazy: fixture.listLazy ?? fixture.list,
    requestStatusRefresh: fixture.requestStatusRefresh ?? (async () => {}),
    update: fixture.update ?? unimplemented,
    createHub: fixture.createHub ?? unimplemented,
    addMember: fixture.addMember ?? unimplemented,
    removeMember: fixture.removeMember ?? unimplemented,
    disbandHub: fixture.disbandHub ?? unimplemented,
    ...fixture,
  };
}

function mockRepoIndex<T extends MockRepoIndexContract>(fixture: T): WsRepoIndex {
  const unimplemented = async (): Promise<never> => {
    throw new Error('Unexpected mock repo index call');
  };
  return {
    roots: fixture.roots,
    listWorkspaceParents: async () => fixture.roots,
    resolveWorkspaceParent: async (path) => {
      if (!fixture.roots.includes(path)) {
        throw new Error('Unavailable workspace location');
      }
      return path;
    },
    listLazy: fixture.listLazy ?? unimplemented,
    requestStatusRefresh: fixture.requestStatusRefresh ?? (async () => {}),
    runOpenHooks: fixture.runOpenHooks ?? (async () => {}),
    invalidateListing: fixture.invalidateListing ?? (() => {}),
    ...fixture,
  };
}

function createMockWorkspaceListing(overrides: Partial<WorkspaceListingService>): WorkspaceListingService {
  const unimplemented = async (): Promise<never> => {
    throw new Error('Unexpected mock workspace listing call');
  };
  return {
    pin: unimplemented,
    readCatalog: unimplemented,
    releaseConnection: () => {},
    query: unimplemented,
    searchLauncher: unimplemented,
    taskIndex: unimplemented,
    archiveIndex: unimplemented,
    buildDelta: unimplemented,
    invalidateConversationMetadata: () => {},
    ...overrides,
  };
}

function createMockPushService(): PushNotificationService {
  return new PushNotificationService(
    { sendNotification: async () => ({ statusCode: 200 }) },
    { load: async () => [], save: async () => {} },
    {
      hasOpenConversation: () => false,
      recordNotification: () => 1,
      notificationState: (user) => ({ type: 'notification_state', user, version: 1, pending: [] }),
      invalidateIdle() {},
      retainDownloads() {},
      resolveInteraction() {},
    },
  );
}

function createMockConversationMetadataStore(initialArchived: Array<string> = []): WsConversationMetadataStore {
  const archived = new Set(initialArchived);
  return {
    get: (path: string) => (archived.has(path) ? { archived: true, archivedAt: '2026-04-05T00:00:00.000Z' } : undefined),
    isArchived: (path: string) => archived.has(path),
    getArchivedLookup: (paths: Array<string>) => new Map(paths.map((path) => [path, archived.has(path)])),
    setArchived: async (path: string, next: boolean) => {
      if (next) {
        archived.add(path);
      } else {
        archived.delete(path);
      }
    },
    delete: async (path: string) => {
      archived.delete(path);
    },
  };
}

interface ManagedSlotRef {
  slot: ManagedSlot | null;
}

interface DeepTreeCommand {
  type: string;
  message?: string;
  conversationId?: string;
  path?: Array<string>;
  incarnation?: string;
  attachmentGeneration?: string;
  id?: string;
}

interface TestContext {
  handler: WsHandler;
  ws: any;
  sent: Array<PimoteEvent | PimoteResponse>;
  conversations: Map<string, ManagedSlot>;
  conversationManager: WsConversationManager;
  clientRegistry: ClientRegistry;
  conversationMetadataStore: ReturnType<typeof createMockConversationMetadataStore>;
}

function createTestHandler(
  clientId: string,
  opts?: {
    conversations?: Map<string, ManagedSlot>;
    clientRegistry?: ClientRegistry;
    conversationRecords?: WsConversationRecords;
    conversationMetadataStore?: ReturnType<typeof createMockConversationMetadataStore>;
    repoIndex?: WsRepoIndex;
    workspaceRegistry?: WsWorkspaceRegistry;
    workspaceListing?: WorkspaceListingService;
    reloadPimoteExtensions?: () => Promise<void>;
    taskWorkspaces?: WsServerDependencies['taskWorkspaces'];
    rotation?: WsServerDependencies['rotation'];
    collaboration?: Conversations;
    externalConversations?: ExternalConversations;
    userProfiles?: UserProfiles;
    user?: string;
  },
): TestContext {
  const conversations = opts?.conversations ?? new Map();
  const conversationManager = createMockConversationManager(conversations);
  const clientRegistry = opts?.clientRegistry ?? new Map();
  const { ws, sent } = createMockWs();
  const conversationRecords = opts?.conversationRecords ?? createMockConversationRecords();
  const pushService = createMockPushService();
  const conversationMetadataStore = opts?.conversationMetadataStore ?? createMockConversationMetadataStore();
  const workspaceRegistry = opts?.workspaceRegistry;
  if (workspaceRegistry) {
    workspaceRegistry.listLazy ??= workspaceRegistry.list;
    workspaceRegistry.requestStatusRefresh ??= async () => {};
  }

  const handler = new WsHandler(
    '/srv/manager-home',
    conversationManager,
    conversationRecords,
    ws,
    pushService,
    conversationMetadataStore,
    clientId,
    clientRegistry,
    undefined,
    opts?.repoIndex,
    opts?.workspaceRegistry,
    opts?.workspaceListing,
    opts?.reloadPimoteExtensions,
    { taskWorkspaces: opts?.taskWorkspaces, rotation: opts?.rotation, conversations: opts?.collaboration },
    opts?.userProfiles,
    opts?.user,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    opts?.externalConversations,
  );

  clientRegistry.set(clientId, handler);
  for (const slot of conversations.values()) {
    const observer = slot.observers.get(clientId);
    if (observer) {
      observer.ws = ws;
    }
  }

  return { handler, ws, sent, conversations, conversationManager, clientRegistry, conversationMetadataStore };
}

function taskService(path = '/tasks/change') {
  const task: TaskWorkspace = {
    id: 'change',
    name: 'Improve docs',
    path,
    primary: '/repo',
    state: 'active',
    createdAt: 42,
    checkouts: [
      { name: 'repo', mode: 'worktree', source: '/repo' },
      { name: 'docs', mode: 'shared', source: '/docs' },
    ],
  };
  return {
    getByPath: (candidate: string) => (candidate === path ? task : undefined),
    request: vi.fn<(request: TaskRequest) => Promise<TaskResult>>(),
    paths: () => [path],
    beginOpen: () => () => {},
    verify: async () => {},
  };
}

describe('task workspace transport', () => {
  it('does not attach an individually active conversation in a retired task on stale navigation', async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'pimote-retired-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const userProfiles = new UserProfiles(join(dir, 'profiles.json'));
    const taskWorkspaces = taskService();
    const workspacePath = taskWorkspaces.paths()[0];
    taskWorkspaces.getByPath(workspacePath)!.state = 'archived';
    const conversationRecords = mockConversationRecords({ resolveConversationPath: async () => '/disk/session' });
    const { handler, sent } = createTestHandler('device', { user: 'alice', userProfiles, taskWorkspaces, conversationRecords });
    const ref = { conversationId: 'saved', workspacePath };
    await handler.handleMessage(JSON.stringify({ type: 'view_conversation', ...ref, id: 'select' }));
    expect(userProfiles.get('alice')).toEqual([]);
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', ...ref, id: 'open' }));
    expect(findResponse(sent, 'open')).toMatchObject({ success: false, error: 'conversation_archived' });
  });

  it('counts shared and offline open conversations once per checkout and reports everyone holding each conversation', async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'pimote-open-conversations-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const changed = vi.fn();
    const userProfiles = new UserProfiles(join(dir, 'profiles.json'), changed);
    const taskWorkspaces = taskService();
    const task = taskWorkspaces.getByPath('/tasks/change')!;
    const primary = workspaceRow(task.primary);
    const shared = { workspacePath: task.path, conversationId: 'shared' };
    await userProfiles.link('bob', shared);
    await userProfiles.link('alice', shared);
    await userProfiles.link('bob', { ...shared, conversationId: 'another' });
    await userProfiles.linkView('bob', { ...shared, conversationId: 'child', rootConversationId: 'shared', path: ['child'] });
    await userProfiles.link('jan', { workspacePath: primary.path, conversationId: 'direct' });
    const record = { id: 'direct', path: '/disk/direct', cwd: primary.path, created: new Date(1), modified: new Date(2), messageCount: 2, firstMessage: 'Overview' };
    const workspaceListing = new WorkspaceListing({
      listRows: async () => [primary],
      listTasks: () => [task],
      openConversations: () => userProfiles.openConversations(),
      listLiveConversations: () => [],
      enrichRows: async () => {},
      conversationSummaries: { listMany: async () => new Map([[task.path, [{ ...record, cwd: task.path, id: 'shared', path: '/disk/shared' }]]]) },
      archivedLookup: () => new Map(),
    });
    const { handler, sent } = createTestHandler('viewer', {
      userProfiles,
      taskWorkspaces,
      workspaceListing,
      workspaceRegistry: mockWorkspaceRegistry({ list: async () => [primary] }),
      repoIndex: mockRepoIndex({ roots: ['/'] }),
      conversationRecords: mockConversationRecords({ listConversationRecords: async () => [record] }),
    });
    const index = { type: 'task_workspace', request: { op: 'index', tab: 'active', query: 'Overview' } };
    await handler.handleMessage(JSON.stringify({ id: 'index', ...index }));
    expect(findResponse(sent, 'index')?.data).toMatchObject({
      index: { rows: [{ id: task.id, openConversationCount: 2, openUsers: ['alice', 'bob'], matchedConversations: [{ id: 'shared', openUsers: ['alice', 'bob'] }] }] },
    });
    taskWorkspaces.request.mockResolvedValueOnce({ tasks: [{ ...task, conversations: [{ id: 'shared', name: 'Overview', updatedAt: 2, archived: false }] }] });
    await handler.handleMessage(JSON.stringify({ id: 'expanded', type: 'task_workspace', request: { op: 'list', primary: task.primary, id: task.id } }));
    expect(findResponse(sent, 'expanded')?.data).toMatchObject({ tasks: [{ conversations: [{ id: 'shared', openUsers: ['alice', 'bob'] }] }] });
    await handler.handleMessage(JSON.stringify({ id: 'primaries', type: 'list_workspaces' }));
    expect(findResponse(sent, 'primaries')?.data).toMatchObject({ workspaces: [{ activeConversationCount: 0, openConversationCount: 1, openUsers: ['jan'] }] });
    await handler.handleMessage(JSON.stringify({ id: 'details', type: 'list_conversations', workspacePath: primary.path }));
    expect(findResponse(sent, 'details')?.data).toMatchObject({ conversations: [{ id: 'direct', openUsers: ['jan'], liveStatus: null }] });
    await userProfiles.unlink('alice', 'shared');
    expect(changed).toHaveBeenLastCalledWith([task.path]);
    await handler.handleMessage(JSON.stringify({ id: 'updated', ...index }));
    expect(findResponse(sent, 'updated')?.data).toMatchObject({ index: { rows: [{ openConversationCount: 2, openUsers: ['bob'] }] } });
    await userProfiles.unlinkAll('direct');
    expect((await workspaceListing.buildDelta([primary.path], [])).changed).toMatchObject([{ openConversationCount: 0, openUsers: [] }]);
  });

  it('keeps task history even on an explicit conversation delete', async () => {
    const { handler, sent } = createTestHandler('tab', { taskWorkspaces: taskService() });
    await handler.handleMessage(JSON.stringify({ type: 'delete_conversation', id: 'delete', conversationId: 'history', workspacePath: '/tasks/change' }));
    expect(sent[0]).toMatchObject({ success: false, error: expect.stringMatching(/task.*archive/i) });
  });
  it('routes task requests and errors only to the requesting connection', async () => {
    const taskWorkspaces = taskService();
    const { handler, sent, clientRegistry } = createTestHandler('requester', { taskWorkspaces });
    const other = createTestHandler('other', { clientRegistry });
    const request: TaskRequest = { op: 'transcript', id: 'task', conversationId: 'session' };
    const result: TaskResult = { transcript: [{ role: 'user', text: 'Notes' }] };
    taskWorkspaces.request.mockResolvedValueOnce(result).mockRejectedValueOnce(new Error('Task no longer available'));
    await handler.handleMessage(JSON.stringify({ type: 'task_workspace', id: 'history', request }));
    await handler.handleMessage(JSON.stringify({ type: 'task_workspace', id: 'retry', request }));
    expect(taskWorkspaces.request).toHaveBeenCalledWith(request);
    expect(sent).toEqual([
      { id: 'history', success: true, data: result },
      { id: 'retry', success: false, error: 'Task no longer available' },
    ]);
    expect(other.sent).toEqual([]);
  });

  it('refuses malformed, conversation-scoped, subagent and stale connection requests before dispatch', async () => {
    const taskWorkspaces = taskService();
    const { handler, sent, clientRegistry } = createTestHandler('tab', { taskWorkspaces });
    const request = { op: 'create', primary: '/repo', name: 'Change', overrides: [] };
    const command = { type: 'task_workspace', request };
    const invalid = [
      { ...command, conversationId: 'root' },
      { ...command, type: 'subagent_task_workspace', conversationId: 'root' },
      { ...command, user: 'someone-else' },
      ...[
        null,
        { op: 'delete', id: 'a' },
        { ...request, path: '/arbitrary' },
        { ...request, overrides: [{ mode: 'shared', name: 'api', branch: 'main' }] },
        { ...request, overrides: [{ mode: 'worktree', name: 'api' }] },
        { op: 'choices', primary: '/repo', basedOn: 3 },
        { op: 'ready', id: 'a', landed: { api: 'HEAD' } },
        { op: 'archive', primary: '/repo', ids: [null] },
        { op: 'restore', id: 'a', replacements: [] },
        { op: 'isolate', id: 'a', name: 'api', branch: '' },
        { op: 'transcript', id: 'a', conversationId: ' ' },
      ].map((bad) => ({ ...command, request: bad })),
    ];
    for (const [index, bad] of invalid.entries()) {
      await handler.handleMessage(JSON.stringify({ id: String(index), ...bad }));
      expect(findResponse(sent, String(index))).toMatchObject({ success: false });
    }
    createTestHandler('tab', { clientRegistry, taskWorkspaces });
    await handler.handleMessage(JSON.stringify({ ...command, id: 'stale' }));
    expect(taskWorkspaces.request).not.toHaveBeenCalled();
  });

  it('does not attach to a live task via another workspace or while the task is being retired', async () => {
    const workspacePath = '/tasks/change';
    const slot = createMockSlot({ id: 'live', workspacePath });
    const taskWorkspaces = taskService(workspacePath);
    const { handler, sent } = createTestHandler('tab', { taskWorkspaces, conversations: new Map([['live', slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'live', workspacePath: '/repo', id: 'wrong-path' }));
    taskWorkspaces.beginOpen = () => {
      throw new Error('Task busy');
    };
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'live', id: 'busy' }));
    expect(findResponse(sent, 'wrong-path')).toMatchObject({ success: false });
    expect(findResponse(sent, 'busy')).toMatchObject({ success: false });
    expect(slot.observers.size).toBe(0);
  });
});

describe('persistent conversation transport', () => {
  async function setup(changed: () => void = vi.fn()) {
    const stateDir = mkdtempSync(join(tmpdir(), 'pimote-board-'));
    const managerRoot = join(stateDir, 'manager');
    const manager = await PimoteConversationManager.create({ roots: [], managerRoot, port: 0, bufferSize: 100, idleTimeout: 60_000 }, createMockPushService());
    const directory = new ConversationDirectoryStore({ stateDir, managerRoot, workspaces: async () => [], users: () => ['bob'], primary: (path) => path });
    onTestFinished(async () => {
      await manager.dispose();
      directory.close();
      rmSync(stateDir, { recursive: true, force: true });
    });
    const userProfiles = new UserProfiles(join(stateDir, 'profiles.json'), vi.fn());
    const rotation = { mention: vi.fn(), messageSent: vi.fn() };
    const conversations = new Conversations(directory, { manager, rotation, holders: () => [], linked: vi.fn(), changed, error: vi.fn() });
    return { stateDir, directory, userProfiles, rotation, conversations };
  }

  it('persists only the connected user’s icon and lets other clients fetch it by revision until cleared', async () => {
    const clientRegistry: ClientRegistry = new Map();
    const { userProfiles, conversations } = await setup(() => WsHandler.broadcastEvent(clientRegistry, { type: 'conversations_changed' }));
    const connect = (user: string) => createTestHandler(user, { user, userProfiles, clientRegistry, collaboration: conversations });
    const alice = connect('Alice Smith');
    const bob = connect('bob');
    const send = async (tab: TestContext, id: string, command: Record<string, unknown>) => {
      await tab.handler.handleMessage(JSON.stringify({ id, ...command }));
      return findResponse(tab.sent, id);
    };
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>🦊</text></svg>';
    expect(await send(alice, 'save', { type: 'save_user_icon', username: 'bob', svg })).toMatchObject({ success: true });
    expect(findEvents(bob.sent, 'conversations_changed')).toHaveLength(1);
    await userProfiles.load();
    const directory = (await send(bob, 'list', { type: 'conversation_directory' }))?.data as ConversationDirectory;
    expect(directory.userIcons).toEqual({ 'Alice Smith': expect.any(String) });
    const encoded = Buffer.from(svg).toString('base64');
    expect(JSON.stringify(directory)).not.toContain('🦊');
    expect(JSON.stringify(directory)).not.toContain(encoded);
    const get = { type: 'get_user_icon', username: 'Alice Smith', revision: directory.userIcons!['Alice Smith'] };
    expect(await send(bob, 'stale', { ...get, revision: 'stale' })).toMatchObject({ success: false });
    expect(await send(alice, 'unsafe', { type: 'save_user_icon', svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="go()"/>' })).toMatchObject({ success: false });
    expect(await send(bob, 'get', get)).toMatchObject({ success: true, data: encoded });
    expect(await send(alice, 'clear', { type: 'save_user_icon', svg: null })).toMatchObject({ success: true });
    expect(findEvents(bob.sent, 'conversations_changed')).toHaveLength(2);
    await userProfiles.load();
    expect(await send(bob, 'cleared', get)).toMatchObject({ success: false });
    expect((await send(bob, 'refresh', { type: 'conversation_directory' }))?.data).toHaveProperty('userIcons', {});
  });

  it('publishes passive mentions without prompting an external harness and wakes it when addressed', async () => {
    const { stateDir, conversations, rotation } = await setup();
    const prompt = vi.fn(async () => 'Ready.');
    const externalConversations = await ExternalConversations.load({
      directory: join(stateDir, 'external'),
      conversations,
      harnesses: () => [{ id: 'fixture', label: 'Fixture', open: async () => ({ externalId: 'example', prompt, cancel: async () => {}, dispose: async () => {} }) }],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    onTestFinished(() => externalConversations.shutdown());
    const { id: conversationId } = await externalConversations.create(stateDir, 'fixture');
    const { handler, sent } = createTestHandler('alice', { collaboration: conversations, externalConversations, user: 'alice' });
    const send = async (id: string, command: Record<string, unknown>) => {
      await handler.handleMessage(JSON.stringify({ id, conversationId, ...command }));
      return findResponse(sent, id);
    };
    expect(await send('open', { type: 'open_conversation' })).toMatchObject({ success: true });
    const post = { type: 'submit_chat_message', delivery: 'steer', message: '@bob Please review.' };
    expect(await send('invalid', { ...post, archiveAfterReplyRevision: 'done' })).toMatchObject({ success: false });
    expect(await send('image', { ...post, message: '@manager Please review.', images: ['image'] })).toMatchObject({ success: false, error: expect.stringMatching(/Guest Agents/) });
    expect(rotation.mention).not.toHaveBeenCalled();
    expect(await send('post', post)).toMatchObject({ success: true });
    expect(rotation.mention).toHaveBeenCalledWith('bob', conversationId, stateDir);
    expect(await send('history', { type: 'get_messages' })).toMatchObject({
      data: { messages: [{ author: { kind: 'human', id: 'alice' }, content: [{ text: post.message }] }] },
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(await send('wake', { type: 'prompt', message: '@coding Prepare the patch.' })).toMatchObject({ success: true });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  });

  it('shares authored history and live posts without a conversation runtime, and only detaches the leaving member', async () => {
    const { directory, userProfiles, rotation, conversations } = await setup();
    const { humans, agents } = await directory.list('alice');
    const team = await directory.saveTeam('alice', { name: 'Release', members: [...humans, ...agents], workspaces: [] });
    const clientRegistry: ClientRegistry = new Map();
    const connect = (user: string) => {
      const tab = createTestHandler(user, { clientRegistry, userProfiles, collaboration: conversations, user });
      const send = async (id: string, command: Record<string, unknown>) => {
        await tab.handler.handleMessage(JSON.stringify({ id, conversationId: team.id, ...command }));
        return findResponse(tab.sent, id);
      };
      return { ...tab, send };
    };
    const alice = connect('alice');
    const bob = connect('bob');
    const stranger = connect('charlie');
    const open = { type: 'open_conversation' };
    expect(await stranger.send('forbidden', open)).toMatchObject({ success: false });
    expect(await alice.send('open', open)).toMatchObject({
      success: true,
      data: { conversationId: team.id, workspacePath: team.workspacePath, meta: { durable: true, team: true } },
    });
    expect(findEvents(alice.sent, 'full_resync')).toMatchObject([{ state: { conversationName: team.name, model: null }, messages: [] }]);
    expect(await alice.send('submit', { type: 'submit_chat_message', delivery: 'steer', message: 'Release today?' })).toMatchObject({ success: true });
    expect(rotation.messageSent).toHaveBeenCalledWith('alice', team.id);
    const first = directory.posts(team.id)[0];
    const read = { type: 'get_entry_content', entryIds: [first.id] };
    expect(await bob.send('early', read)).toMatchObject({ success: false });
    await bob.send('attach', { ...open, transcript: { initial: { anchor: { kind: 'tail' }, count: 1 } } });
    expect(findEvents(bob.sent, 'transcript_sync')).toMatchObject([{ leafId: first.id, window: { entries: [{ message: { username: 'alice', author: first.author } }] } }]);
    const reply = await conversations.postAsAgent(team.id, agents[0].id, 'Ready.');
    expect(findEvents(bob.sent, 'message_end')).toMatchObject([
      { entry: { parentId: first.id }, message: { entryId: reply.id, role: 'assistant', author: { id: reply.author.id, handle: reply.author.handle } } },
    ]);
    expect(await bob.send('before', { type: 'get_transcript_window', query: { anchor: { kind: 'before', entryId: reply.id }, count: 1 } })).toMatchObject({
      data: { entries: [{ id: first.id, message: { content: [{ text: 'Release today?' }] } }] },
    });
    expect(await bob.send('content', read)).toMatchObject({ success: true, data: { entries: [{ id: first.id }] } });
    expect(await bob.send('archive', { type: 'archive_conversation', workspacePath: team.workspacePath })).toMatchObject({ success: false });
    expect(await bob.send('close', { type: 'detach_conversation' })).toMatchObject({ success: true });
    expect(await bob.send('detached', read)).toMatchObject({ success: false });
    await alice.send('again', { type: 'prompt', message: 'Ship it.' });
    expect(userProfiles.hasOpenConversation('alice', team.id)).toBe(true);
    expect(userProfiles.hasOpenConversation('bob', team.id)).toBe(false);
    expect(findEvents(bob.sent, 'message_end')).toHaveLength(1);
    expect(findEvents(alice.sent, 'message_end')).toHaveLength(3);
    expect(findEvents(stranger.sent, 'message_end')).toHaveLength(0);
    alice.handler.cleanup();
    const reconnected = connect('alice');
    await reconnected.send('restore', open);
    expect(findEvents(reconnected.sent, 'full_resync')[0].messages.map((message) => message.author?.id)).toEqual(['alice', agents[0].id, 'alice']);
    expect(reconnected.conversations.size).toBe(0);
  });
});

describe('windowed transcript attachment', () => {
  function conversation() {
    const slot = createMockSlot({ id: 'history', eventBuffer: new EventBuffer(20) });
    const entries: ReturnType<typeof slot.session.sessionManager.getBranch> = Array.from({ length: 100 }, (_, i) => ({
      id: `${i}`,
      parentId: i ? `${i - 1}` : null,
      timestamp: '2026-01-01T00:00:00Z',
      type: 'message',
      message: { role: 'user', content: `body-${i}`, timestamp: i },
    }));
    Object.assign(slot.session.sessionManager, {
      getBranch: (leaf = '99') => entries.slice(0, Number(leaf) + 1),
      getEntry: (id: string) => entries[Number(id)],
      getLeafId: () => '99',
      buildContextEntries: () => {
        throw new Error('unexpected full projection');
      },
    });
    const conversations = new Map([['history', slot]]);
    const tab = createTestHandler('reader', { conversations });
    const send = async (id: string, command: Record<string, unknown>) => {
      await tab.handler.handleMessage(JSON.stringify({ id, conversationId: 'history', ...command }));
      return findResponse(tab.sent, id);
    };
    return { ...tab, slot, send };
  }

  it('attaches with a bounded tail, serves distant reads only after attachment and delivers light live messages', async () => {
    const { sent, send, slot } = conversation();
    const lookup = { type: 'get_transcript_window', query: { anchor: { kind: 'around', entryId: '5' }, count: 1 } };
    expect(await send('early', lookup)).toMatchObject({ success: false });
    expect(await send('open', { type: 'open_conversation', transcript: { initial: { anchor: { kind: 'tail' }, count: 1 } } })).toMatchObject({ success: true });
    expect(findEvents(sent, 'transcript_sync')).toMatchObject([{ leafId: '99', window: { entries: [{ id: '99' }] } }]);
    expect(JSON.stringify(sent)).not.toContain('body-98');
    expect(await send('jump', lookup)).toMatchObject({ success: true, data: { entries: [{ id: '5' }] } });
    expect(await send('content', { type: 'get_entry_content', entryIds: ['6'] })).toMatchObject({
      success: true,
      data: { entries: [{ id: '6', message: { content: [{ text: 'body-6' }] } }] },
    });
    expect(await send('invalid', { ...lookup, query: { anchor: { kind: 'tail' }, count: -1 } })).toMatchObject({ success: false });
    sendSlotEvent(slot, {
      type: 'message_end',
      conversationId: 'history',
      cursor: 5,
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', entryId: '100', content: [{ type: 'thinking', text: 'hidden'.repeat(10_000) }] },
    });
    expect(JSON.stringify(sent)).not.toContain('hidden'.repeat(9000));
    expect(findEvents(sent, 'message_end').at(-1)?.message.deferred).toBe(true);
  });

  it('keeps a streaming baseline and finalized previews separate from a simultaneous full observer', async () => {
    const { slot, sent, send, conversations, clientRegistry } = conversation();
    const legacy = createTestHandler('desktop', { conversations, clientRegistry });
    const session = mockConversationFixture(slot);
    session.isStreaming = true;
    const pending = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'In flight' }] };
    Object.assign(session.state!, { streamingMessage: pending, pendingToolCalls: new Set(['read-1']) });
    await send('attach', { type: 'open_conversation', transcript: {} });
    expect(findEvents(sent, 'transcript_sync')[0]).toMatchObject({ streamingMessage: { content: [{ text: 'In flight' }] }, runningToolCallIds: ['read-1'] });
    slot.session.sessionManager.buildContextEntries = () => slot.session.sessionManager.getBranch();
    await legacy.handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'history', id: 'desktop' }));
    const text = 'wide output'.repeat(10_000);
    const base = { conversationId: 'history', timestamp: new Date().toISOString() };
    sendSlotEvent(slot, { ...base, type: 'tool_execution_start', cursor: 11, toolCallId: 'w', toolName: 'write', args: { content: text } });
    sendSlotEvent(slot, { ...base, type: 'presentation_update', toolCallId: 'w', final: true, ops: [{ op: 'append', path: ['output'], text }] });
    sendSlotEvent(slot, { ...base, type: 'agent_end', cursor: 12, messageEntryIds: ['a', 'b'] });
    expect(JSON.stringify(sent)).not.toContain(text);
    expect(findEvents(sent, 'agent_end')[0].messageEntryIds).toBeUndefined();
    expect(findEvents(legacy.sent, 'agent_end')[0].messageEntryIds).toEqual(['a', 'b']);
    expect(findEvents(legacy.sent, 'tool_execution_start')[0].args).toEqual({ content: text });
    expect(findEvents(legacy.sent, 'full_resync')[0].messages).toHaveLength(100);
  });

  it('replays lightweight finals, pending UI and the requested window independently', async () => {
    const { sent, send, slot } = conversation();
    const buffer = slot.slotState.eventBuffer;
    const position = { lastReplayId: buffer.replayId, lastCursor: buffer.currentCursor };
    const question = { type: 'extension_ui_request', conversationId: 'history', requestId: 'confirm', method: 'confirm', title: 'Proceed?' } as const;
    const answer = waitForSlotUiResponse(slot, question.requestId, question);
    const text = 'tool details'.repeat(30_000);
    buffer.onEvent({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', result: text, isError: false }, 'history', () => {});
    buffer.onEvent(
      { type: 'message_end', message: { role: 'toolResult', toolName: 'read', toolCallId: 'call', timestamp: 1, content: [{ type: 'text', text }], isError: false } },
      'history',
      () => {},
    );
    expect(await send('resume', { type: 'open_conversation', ...position, transcript: { initial: { anchor: { kind: 'previous', role: 'user' }, count: 1 } } })).toMatchObject({
      success: true,
    });
    expect(findEvents(sent, 'buffered_events')[0].events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({ deferred: true }) }));
    expect(findEvents(sent, 'transcript_sync')[0].window?.anchorId).toBe('99');
    expect(JSON.stringify(sent)).not.toContain(text);
    expect(findEvents(sent, 'extension_ui_request')).toContainEqual(question);
    await send('answer', { type: 'extension_ui_response', requestId: 'confirm', confirmed: true });
    await expect(answer).resolves.toBe(true);
  });

  it('does not refresh a detached observer after asynchronous extension reload', async () => {
    const { sent, send, slot } = conversation();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockConversationFixture(slot).reload = () => pending;
    await send('open', { type: 'open_conversation', transcript: {} });
    const reload = send('reload', { type: 'prompt', message: '/reload' });
    await send('detach', { type: 'detach_conversation' });
    expect(slot.observers.has('reader')).toBe(false);
    release();
    expect(await reload).toMatchObject({ success: true });
    expect(findEvents(sent, 'transcript_sync')).toHaveLength(1);
    expect(findEvents(sent, 'full_resync')).toEqual([]);
  });

  it('recovers without history on stale replay and after navigation', async () => {
    const { sent, send, slot } = conversation();
    expect(await send('open', { type: 'open_conversation', transcript: {}, lastReplayId: 'expired', lastCursor: 42 })).toMatchObject({ success: true });
    await slot.observers.get('reader')!.onConversationReset!(slot, { kind: 'unchanged' }, true, {});
    expect(findEvents(sent, 'transcript_sync')).toHaveLength(2);
    expect(findEvents(sent, 'connection_restored')).toHaveLength(1);
    expect(findEvents(sent, 'full_resync')).toHaveLength(0);
    expect(JSON.stringify(sent)).not.toContain('body-');
  });
});

describe('native branch snapshot wire fields', () => {
  it('includes hidden branch entries in a root full resync', async () => {
    const slot = createMockSlot({ id: 'branch-root' });
    const entries: ReturnType<typeof slot.session.sessionManager.getBranch> = [
      { type: 'message', id: 'visible-root', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Root text', timestamp: 1 } },
      { type: 'thinking_level_change', id: 'hidden-root', parentId: 'visible-root', timestamp: '2026-01-01T00:00:00.000Z', thinkingLevel: 'off' },
    ];
    slot.session.sessionManager.getBranch = () => entries;
    slot.session.sessionManager.buildContextEntries = () => entries;
    const { handler, sent } = createTestHandler('branch-client', { conversations: new Map([['branch-root', slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'open-branch', conversationId: 'branch-root', workspacePath: '/home/user/project' }));

    expect(findEvents(sent, 'full_resync')[0]).toMatchObject({ branchEntryIds: ['visible-root', 'hidden-root'] });
  });

  it('delivers the child branch snapshot as a view frame before the open response', async () => {
    const slot = createMockSlot({ id: 'branch-root' });
    const snapshot = {
      cursor: 1,
      replayId: 'child-buffer',
      state: {
        conversationId: 'child-branch',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: true,
        messageCount: 1,
      },
      messages: [{ role: 'user', entryId: 'visible-child', content: [{ type: 'text', text: 'Child text' }] }],
      branchEntryIds: ['visible-child', 'hidden-child'],
      pendingSteeringMessages: ['Queued before opening'],
    };
    slot.subagentHost = createMockSubagentHost({
      openView: async (observer) => {
        observer.deliver({ type: 'snapshot', snapshot }, ['worker'], 'inc-1', snapshot.cursor, 'generation-1');
        return { path: ['worker'], incarnation: 'inc-1', viewCursor: snapshot.cursor, mode: 'snapshot' };
      },
      snapshot: () =>
        ({ sequence: 1, ready: true, nodes: [{ path: ['worker'], incarnation: 'inc-1', conversationId: 'child-branch' }] }) as ReturnType<MockSubagentHost['snapshot']>,
    });
    const { handler, sent } = createTestHandler('branch-client', { conversations: new Map([['branch-root', slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open-child-branch', conversationId: 'branch-root', path: ['worker'] }));

    const snapshotFrameIndex = sent.findIndex((event) => event.type === 'subagent_view_snapshot');
    const responseIndex = sent.findIndex((event) => 'id' in event && event.id === 'open-child-branch');
    expect(snapshotFrameIndex).toBeGreaterThanOrEqual(0);
    expect(snapshotFrameIndex).toBeLessThan(responseIndex);
    expect(sent[snapshotFrameIndex]).toMatchObject({
      branchEntryIds: ['visible-child', 'hidden-child'],
      pendingSteeringMessages: ['Queued before opening'],
      incarnation: 'inc-1',
      viewCursor: 1,
      viewGeneration: 'generation-1',
      replayId: 'child-buffer',
    });
    expect(findResponse(sent, 'open-child-branch')).toMatchObject({ success: true, data: { mode: 'snapshot', viewCursor: 1 } });
  });

  it('identifies the surface in the child generation announcement and chunk frames', async () => {
    const slot = createMockSlot({ id: 'generation-root' });
    const snapshot = {
      cursor: 3,
      replayId: 'child-buffer',
      state: {
        conversationId: 'child',
        cwd: '/actual/child',
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 1,
      },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(300 * 1024) }] }],
    };
    slot.subagentHost = createMockSubagentHost({
      openView: async (observer) => {
        observer.deliver({ type: 'generation', childConversationId: 'child' }, ['worker'], 'inc', 3, 'generation-2');
        observer.deliver({ type: 'snapshot', snapshot }, ['worker'], 'inc', 3, 'generation-2');
        return { path: ['worker'], incarnation: 'inc', viewCursor: 3, mode: 'snapshot' };
      },
    });
    const { handler, sent } = createTestHandler('generation-client', { conversations: new Map([['generation-root', slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open-generation', conversationId: 'generation-root', path: ['worker'] }));

    expect(findEvents(sent, 'subagent_view_generation')).toContainEqual(expect.objectContaining({ childConversationId: 'child', viewGeneration: 'generation-2' }));
    const frames = findEvents(sent, 'subagent_view_event');
    expect(frames).toContainEqual(
      expect.objectContaining({
        viewGeneration: 'generation-2',
        event: expect.objectContaining({ type: 'full_resync_start', replayId: 'child-buffer', state: expect.objectContaining({ cwd: '/actual/child' }) }),
      }),
    );
    expect(frames.some(({ event }) => event.type === 'full_resync_json_chunk')).toBe(true);
    expect(frames.every(({ viewGeneration }) => viewGeneration === 'generation-2')).toBe(true);
  });
});

describe('child view open set', () => {
  it('sends the saved child view to the opener and other connections of the same user', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pimote-view-profile-'));
    try {
      const userProfiles = new UserProfiles(join(dir, 'profiles.json'));
      await userProfiles.load();
      const slot = createMockSlot({ id: 'view-root' });
      slot.subagentHost = createMockSubagentHost({
        openView: async (_observer, _path, _after, onAttach) => {
          await onAttach?.('child-1');
          return { path: ['worker'], incarnation: 'inc-1', viewCursor: 3, mode: 'snapshot' };
        },
        closeView: async (_observer, _path, onDetach) => {
          await onDetach?.();
        },
        snapshot: () => ({ sequence: 0, ready: true, nodes: [{ path: ['worker'], incarnation: 'inc-1', conversationId: 'child-1' }] }) as ReturnType<MockSubagentHost['snapshot']>,
      });
      const options = { conversations: new Map([['view-root', slot]]), clientRegistry: new Map(), userProfiles, user: 'alice' };
      const opener = createTestHandler('view-client', options);
      const other = createTestHandler('other-client', options);
      const view = { conversationId: 'child-1', rootConversationId: 'view-root', path: ['worker'], workspacePath: '/home/user/project' };

      await opener.handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open-view', conversationId: 'view-root', path: ['worker'] }));
      expect(userProfiles.views('alice')).toEqual([view]);
      for (const connection of [opener, other]) {
        expect(findEvents(connection.sent, 'user_conversations_changed').at(-1)).toMatchObject({ views: [view] });
      }

      await opener.handler.handleMessage(JSON.stringify({ type: 'subagent_close_view', id: 'close-view', conversationId: 'view-root', path: ['worker'] }));
      expect(userProfiles.views('alice')).toEqual([]);
      expect(findEvents(other.sent, 'user_conversations_changed').at(-1)).toMatchObject({ views: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('root-scoped subagent commands', () => {
  it('scopes step watches to attached clients and never persists a child chat', async () => {
    const slot = createMockSlot({ id: 'root' });
    const signals: Array<AbortSignal> = [];
    const host = createMockSubagentHost({
      watchStep: async (_ref, signal, publish) => {
        signals.push(signal);
        publish({ block: { type: 'text', text: 'Testing changes' } });
      },
      snapshot: () => ({ sequence: 1, ready: true, nodes: [] }),
    });
    slot.subagentHost = host;
    const { handler, sent } = createTestHandler('monitor', { conversations: new Map([['root', slot]]) });
    const watch = (watchId: string, enabled = true) =>
      handler.handleMessage(
        JSON.stringify({
          type: 'subagent_watch_step',
          id: watchId,
          conversationId: 'root',
          path: ['worker'],
          incarnation: 'one',
          expectedConversationId: 'child',
          watchId,
          enabled,
        }),
      );
    await watch('before');
    expect(findResponse(sent, 'before')).toMatchObject({ success: false });
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'open', conversationId: 'root', workspacePath: '/home/user/project' }));
    await watch('a');
    expect(findEvents(sent, 'subagent_step')).toContainEqual(expect.objectContaining({ watchId: 'a', step: { block: { type: 'text', text: 'Testing changes' } } }));
    expect(findEvents(sent, 'subagent_view_snapshot')).toHaveLength(0);
    await watch('b');
    await watch('a', false);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    handler.cleanup();
    expect(signals[1].aborted).toBe(true);
  });

  it('routes commands only to the observed child incarnation and runtime', async () => {
    const slot = createMockSlot({ id: 'root' });
    const child = createMockSlot({ id: 'child' });
    mockConversationFixture(child).prompt = async (_text, options) => {
      options?.preflightResult?.('started');
    };
    const node = {
      path: ['worker'],
      incarnation: 'inc',
      conversationId: 'child',
      state: 'idle' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
    };
    const provider: SubagentPresentationProvider = {
      snapshot: () => ({ sequence: 0, ready: true, nodes: [node] }),
      subscribe: () => () => undefined,
      presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
      acquire: async ({ path, incarnation }) => ({
        path,
        incarnation,
        session: child.session,
        capabilities: {
          operations: ['state', 'completion', 'prompt'],
          getSettings: () => ({ availableThinkingLevels: [], autoCompactionEnabled: false }),
          getCommands: () => [],
          completeArgs: (name, prefix) => [{ value: `${name}:${prefix}`, label: 'completion', description: '' }],
        },
        subscribe: () => () => undefined,
        release: () => undefined,
      }),
      teardown: async ({ path }) => ({ path, removed: false }),
      stop: async () => undefined,
      setHold: async () => undefined,
      resurrect: async () => ({ path: [] }),
    };
    const host = createSubagentHost({ provider, emitParentEvent: () => undefined });
    slot.subagentHost = host;
    await host.start();
    const conversations = new Map([['root', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const first = createTestHandler('first', { conversations, clientRegistry });
    const second = createTestHandler('second', { conversations, clientRegistry });
    const address = { conversationId: 'root', path: ['worker'], incarnation: 'inc', expectedConversationId: 'child' };
    const send = (ctx: TestContext, command: PimoteCommand) => ctx.handler.handleMessage(JSON.stringify(command));

    try {
      await send(first, { type: 'subagent_open_view', id: 'open', conversationId: 'root', path: ['worker'] });
      await send(first, { ...address, type: 'subagent_get_state', id: 'state' });
      await send(first, { ...address, type: 'subagent_submit_chat_message', id: 'chat', delivery: 'steer', message: 'Check the build.' });
      await send(first, { ...address, type: 'subagent_complete_args', id: 'complete', commandName: 'tree', prefix: 'src' });
      await send(first, { ...address, type: 'subagent_complete_args', id: 'unsafe', commandName: 'search', prefix: 'src' });
      await send(first, { ...address, type: 'subagent_get_state', id: 'stale-inc', incarnation: 'old' });
      await send(first, { ...address, type: 'subagent_get_state', id: 'stale-child', expectedConversationId: 'old-child' });
      await send(second, { ...address, type: 'subagent_get_state', id: 'not-observed' });

      expect(findResponse(first.sent, 'open')).toMatchObject({ success: true });
      expect(findResponse(first.sent, 'state')).toMatchObject({ success: true, data: { state: { conversationId: 'child' } } });
      expect(findResponse(first.sent, 'chat')).toMatchObject({ success: true, data: { outcome: 'started' } });
      expect(findResponse(first.sent, 'complete')).toMatchObject({ success: true, data: { items: [{ value: 'tree:src' }] } });
      expect(findResponse(first.sent, 'unsafe')).toMatchObject({ success: false, error: 'command search is not available on a child surface' });
      expect(findResponse(first.sent, 'stale-inc')).toMatchObject({ success: false, error: 'stale child incarnation' });
      expect(findResponse(first.sent, 'stale-child')).toMatchObject({ success: false, error: 'stale child runtime' });
      expect(findResponse(second.sent, 'not-observed')).toMatchObject({ success: false, error: 'subagent view is not open' });

      const snapshot = findEvents(first.sent, 'subagent_view_snapshot')[0];
      await send(first, { type: 'subagent_close_view', id: 'close', conversationId: 'root', path: ['worker'] });
      await send(first, {
        type: 'subagent_open_view',
        id: 'reopen',
        conversationId: 'root',
        path: ['worker'],
        viewCursor: snapshot.viewCursor,
        viewGeneration: snapshot.viewGeneration,
      });
      expect(findResponse(first.sent, 'reopen')).toMatchObject({ success: true, data: { mode: 'events' } });
    } finally {
      await host.shutdown();
    }
  });

  it('rejects child conversation rename commands', async () => {
    const slot = createMockSlot({ id: 'root' });
    const { handler, sent } = createTestHandler('client', { conversations: new Map([['root', slot]]) });

    await handler.handleMessage(
      JSON.stringify({
        type: 'subagent_set_conversation_name',
        id: 'rename',
        conversationId: 'root',
        path: ['worker'],
        incarnation: 'inc',
        expectedConversationId: 'child',
        name: 'New name',
      }),
    );

    expect(findResponse(sent, 'rename')).toMatchObject({ success: false, error: 'Unknown command type: subagent_set_conversation_name' });
  });

  it('stops a hierarchy node without opening its child view', async () => {
    const slot = createMockSlot({ id: 'stop-root' });
    const stop = vi.fn(async () => {});
    slot.subagentHost = createMockSubagentHost({ stop });
    const { handler, sent } = createTestHandler('stop-client', { conversations: new Map([['stop-root', slot]]) });

    await handler.handleMessage(
      JSON.stringify({
        type: 'subagent_stop',
        id: 'stop-worker',
        conversationId: 'stop-root',
        path: ['worker'],
        incarnation: 'worker-incarnation',
        expectedConversationId: 'worker-session',
      }),
    );

    expect(stop).toHaveBeenCalledWith({ path: ['worker'], incarnation: 'worker-incarnation', expectedConversationId: 'worker-session' });
    expect(findResponse(sent, 'stop-worker')).toMatchObject({ success: true });
  });
});

function subagentProvider(overrides: Partial<SubagentPresentationProvider>): SubagentPresentationProvider {
  return {
    snapshot: () => ({ sequence: 0, ready: true, nodes: [] }),
    subscribe: () => () => undefined,
    presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
    acquire: async () => {
      throw new Error('unavailable');
    },
    teardown: async () => ({ path: [], removed: false }),
    stop: async () => undefined,
    setHold: async () => undefined,
    resurrect: async () => ({ path: [] }),
    ...overrides,
  };
}

describe('team boards', () => {
  const conversationId = 'board-root';
  const root: SubagentBoard = { boardId: 'team-a', parentPath: [], members: ['parent', 'worker'], latest: 5 };
  const nested: SubagentBoard = { boardId: 'team-b', parentPath: ['worker'], members: ['parent', 'scout'], latest: 1 };
  const { boardId } = nested;
  const assignment: SubagentBoardPost = { boardId, sequence: 1, timestamp: 100, author: 'parent', message: 'Review.', kind: 'assignment', mentions: ['scout'] };

  async function team() {
    const slot = createMockSlot({ id: conversationId, eventBuffer: new EventBuffer(20) });
    const connections = { conversations: new Map([[conversationId, slot]]), clientRegistry: new Map() };
    const listeners = new Set<(event: SubagentBoardEvent) => void>();
    const publish = (event: SubagentBoardEvent) => listeners.forEach((notify) => notify(event));
    const directory = [root, nested];
    const read = vi.fn(() => [assignment]);
    const post = vi.fn(async ({ message }: { message: string }) => {
      const posted: SubagentBoardPost = { ...assignment, kind: 'post', sequence: 2, timestamp: 200, author: 'user', message };
      publish({ kind: 'post', post: posted });
      return posted;
    });
    const provider = subagentProvider({
      boards: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        list: () => directory,
        read,
        post,
      },
    });
    const host = createSubagentHost({ provider, emitParentEvent: (event) => publishSubagentEvent(slot, event) });
    slot.subagentHost = host;
    await host.start();
    return { connect: (id: string) => createTestHandler(id, connections), host, listeners, read, post, directory, publish };
  }

  it('pages nested history and replays live human and agent posts on the root without opening a child', async () => {
    const { connect, read, post, host, publish } = await team();
    const tab = connect('tab');
    const other = connect('other');
    const open = { type: 'open_conversation', id: 'open', conversationId };
    for (const client of [tab, other]) {
      await client.handler.handleMessage(JSON.stringify(open));
      expect(findEvents(client.sent, 'subagent_boards')).toEqual([{ type: 'subagent_boards', conversationId, boards: [root, nested] }]);
    }
    expect(read).not.toHaveBeenCalled();
    const { cursor, replayId } = findEvents(other.sent, 'connection_restored')[0];
    other.handler.cleanup();

    await tab.handler.handleMessage(JSON.stringify({ type: 'subagent_board_read', id: 'read', conversationId, boardId, before: 2, limit: 1 }));
    expect(read).toHaveBeenCalledWith({ boardId, before: 2, limit: 1 });
    expect(findResponse(tab.sent, 'read')).toMatchObject({ success: true, data: { posts: [assignment] } });

    const message = '@scout Any blockers?';
    await tab.handler.handleMessage(
      JSON.stringify({ type: 'subagent_board_post', id: 'post', conversationId, boardId, message, author: 'parent', kind: 'assignment', mentions: ['parent'] }),
    );
    expect(post).toHaveBeenCalledWith({ boardId, message });
    const reply: SubagentBoardPost = { ...assignment, author: 'scout', message: 'None.', kind: 'post', sequence: 3, timestamp: 300, mentions: [] };
    publish({ kind: 'post', post: reply });
    const live = findEvents(tab.sent, 'subagent_board_post');
    expect(live).toMatchObject([
      { conversationId, post: { boardId, author: 'user', message, kind: 'post' } },
      { conversationId, post: reply },
    ]);
    expect(findResponse(tab.sent, 'post')).toMatchObject({ success: true, data: { post: live[0].post } });
    expect(findEvents(tab.sent, 'subagent_boards')).toHaveLength(1);

    const reconnected = connect('other');
    await reconnected.handler.handleMessage(JSON.stringify({ ...open, lastCursor: cursor, lastReplayId: replayId }));
    expect(findEvents(reconnected.sent, 'buffered_events')[0].events.filter((event) => event.type === 'subagent_board_post')).toEqual(live);
    expect(findEvents(reconnected.sent, 'subagent_boards').at(-1)?.boards).toEqual([root, { ...nested, latest: 3 }]);
    expect(read).toHaveBeenCalledOnce();
    await host.shutdown();
  });

  it('rejects unattached, stale and malformed requests before they reach the provider', async () => {
    const { connect, read, post, host, directory, publish, listeners } = await team();
    const tab = connect('tab');
    const reject = async (id: string, type: 'subagent_board_read' | 'subagent_board_post', fields: { message?: unknown; before?: number; limit?: number } = {}) => {
      await tab.handler.handleMessage(JSON.stringify({ id, type, conversationId, boardId, ...fields }));
      expect(findResponse(tab.sent, id)).toMatchObject({ success: false });
    };
    await reject('unattached-read', 'subagent_board_read');
    await reject('unattached-post', 'subagent_board_post', { message: 'Hi' });
    await tab.handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'open', conversationId }));
    await reject('limit', 'subagent_board_read', { limit: 101 });
    await reject('before', 'subagent_board_read', { before: 1.5 });
    await reject('empty', 'subagent_board_post', { message: '   ' });
    await reject('oversize', 'subagent_board_post', { message: 'a'.repeat(8001) });
    await reject('invalid', 'subagent_board_post', { message: {} });
    directory[1] = { ...nested, boardId: 'replacement' };
    publish({ kind: 'changed' });
    expect(findEvents(tab.sent, 'subagent_boards').at(-1)?.boards).toEqual(directory);
    await reject('stale-read', 'subagent_board_read');
    await reject('stale-post', 'subagent_board_post', { message: 'Hi' });
    expect(post).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    await host.shutdown();
    expect(listeners.size).toBe(0);
  });
});

describe('subagent hold and view lifecycle', () => {
  it('forwards a hold toggle to the provider', async () => {
    const slot = createMockSlot({ id: 'hold-root' });
    const setHold = vi.fn(async () => undefined);
    const provider = subagentProvider({ setHold });
    slot.subagentHost = createSubagentHost({ provider, emitParentEvent: () => undefined });
    await slot.subagentHost.start();
    const { handler, sent } = createTestHandler('hold-client', { conversations: new Map([['hold-root', slot]]) });

    await handler.handleMessage(JSON.stringify({ type: 'subagent_set_hold', id: 'hold', conversationId: 'hold-root', path: ['worker'], incarnation: 'inc-1', held: true }));

    expect(setHold).toHaveBeenCalledWith({ path: ['worker'], incarnation: 'inc-1', held: true });
    expect(findResponse(sent, 'hold')).toMatchObject({ success: true });
  });

  it('answers retry when a root has no subagent host', async () => {
    const slot = createMockSlot({ id: 'hostless-root' });
    const { handler, sent } = createTestHandler('hostless-client', { conversations: new Map([['hostless-root', slot]]) });

    await handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open', conversationId: 'hostless-root', path: ['worker'] }));

    expect(findResponse(sent, 'open')).toMatchObject({ success: false, error: 'subagent_view_retry' });
  });

  it('identifies a compaction snapshot to attached sockets', async () => {
    const conversationId = 'compaction-root';
    const slot = createMockSlot({ id: conversationId });
    const { handler, sent } = createTestHandler('attached', { conversations: new Map([[conversationId, slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'open-root', conversationId, workspacePath: '/home/user/project' }));

    await slot.observers.get('attached')?.onConversationReset?.(slot, { kind: 'compacted' });

    expect(findEvents(sent, 'full_resync').at(-1)).toMatchObject({ conversationId, reason: 'compaction' });
  });

  it('clears the root hierarchy for attached and reconnecting sockets after provider removal', async () => {
    const conversationId = 'provider-root';
    const slot = createMockSlot({ id: conversationId });
    slot.subagentHost = createMockSubagentHost({
      snapshot: () => ({ sequence: 5, ready: true, nodes: [{ path: ['worker'] }] }) as ReturnType<MockSubagentHost['snapshot']>,
    });
    const conversations = new Map([[conversationId, slot]]);
    const attached = createTestHandler('attached', { conversations });
    const open = JSON.stringify({ type: 'open_conversation', id: 'open-root', conversationId, workspacePath: '/home/user/project' });
    await attached.handler.handleMessage(open);
    expect(findEvents(attached.sent, 'subagent_snapshot').at(-1)).toMatchObject({ ready: true, nodes: [{ path: ['worker'] }] });

    slot.subagentHost = undefined;
    await slot.observers.get('attached')?.onConversationReset?.(slot, { kind: 'unchanged' });
    const reconnecting = createTestHandler('reconnecting', { conversations });
    await reconnecting.handler.handleMessage(open);

    for (const socket of [attached, reconnecting]) {
      expect(findEvents(socket.sent, 'subagent_snapshot').at(-1)).toMatchObject({ conversationId, ready: false, nodes: [] });
      expect(findEvents(socket.sent, 'subagent_boards').at(-1)).toMatchObject({ conversationId, boards: [] });
    }
  });

  it.each(['subagent_view_retry', 'subagent_view_unavailable'] as const)('passes the host answer %s through to the client', async (code) => {
    const slot = createMockSlot({ id: 'answer-root' });
    slot.subagentHost = createMockSubagentHost({
      openView: async () => {
        throw new SubagentViewError(code, 'not now');
      },
    });
    const { handler, sent } = createTestHandler('answer-client', { conversations: new Map([['answer-root', slot]]) });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open', conversationId: 'answer-root', path: ['worker'] }));
    quiet.mockRestore();

    expect(findResponse(sent, 'open')).toMatchObject({ success: false, error: code });
  });

  it('detaches child views on a root the connection never subscribed to when the socket closes', async () => {
    const slot = createMockSlot({ id: 'unsubscribed-root' });
    const opened: Array<unknown> = [];
    const detached: Array<unknown> = [];
    slot.subagentHost = createMockSubagentHost({
      openView: async (observer) => {
        opened.push(observer);
        return { path: ['worker'], incarnation: 'inc-1', viewCursor: 1, mode: 'snapshot' };
      },
      detachObserver: async (observer) => {
        detached.push(observer);
      },
      snapshot: () => ({ sequence: 0, ready: true, nodes: [{ path: ['worker'], incarnation: 'inc-1', conversationId: 'child-1' }] }) as ReturnType<MockSubagentHost['snapshot']>,
    });
    const { handler } = createTestHandler('view-only-client', { conversations: new Map([['unsubscribed-root', slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'subagent_open_view', id: 'open', conversationId: 'unsubscribed-root', path: ['worker'] }));

    handler.cleanup();

    await vi.waitFor(() => expect(detached).toEqual(opened));
    expect(opened).toHaveLength(1);
  });
});

describe('conversation browser discovery', () => {
  it('limits discovery and live access to the attached observer for the lifetime of its socket', async () => {
    const runtime = await import('./browser/runtime.js');
    const nested = runtime.browserSessionName(['team', 'review']);
    const names = ['review', 'root', nested, 'other'];
    const list = vi.spyOn(runtime, 'listBrowsers').mockResolvedValue(names);
    const conversationId = 'browser-owner';
    const slot = createMockSlot({ id: conversationId });
    slot.subagentHost = createMockSubagentHost({
      snapshot: () => ({ sequence: 1, ready: true, nodes: [{ path: ['review'] }, { path: ['team'] }, { path: ['team', 'review'] }] }) as ReturnType<MockSubagentHost['snapshot']>,
    });
    const conversations = new Map([[conversationId, slot]]);
    const tab = createTestHandler('viewer', { conversations });
    const other = createTestHandler('other', { conversations, clientRegistry: tab.clientRegistry });
    const query = JSON.stringify({ type: 'get_conversation_browsers', id: 'query', conversationId });
    try {
      await other.handler.handleMessage(query);
      expect(findResponse(other.sent, 'query')?.success).toBe(false);
      expect(list).not.toHaveBeenCalled();
      await tab.handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'open', conversationId }));
      await tab.handler.handleMessage(query);
      const result = findResponse(tab.sent, 'query');
      expect(nested).not.toBe('review');
      expect(result).toMatchObject({ success: true, data: { names, children: { '["review"]': 'review', '["team","review"]': nested } } });
      expect(list).toHaveBeenCalledWith(runtime.browserNamespace(conversationId));
      const data = result?.data;
      if (!data || typeof data !== 'object' || !('key' in data) || typeof data.key !== 'string') {
        throw new Error('Missing browser key');
      }
      expect(tab.handler.canViewBrowser(conversationId, data.key)).toBe(true);
      expect(other.handler.canViewBrowser(conversationId, data.key)).toBe(false);
      expect(tab.handler.canViewBrowser(conversationId, 'wrong')).toBe(false);
      tab.handler.cleanup();
      expect(tab.handler.canViewBrowser(conversationId, data.key)).toBe(false);
    } finally {
      list.mockRestore();
    }
  });
});

describe('global settings wire command', () => {
  it('checks the CLI and reports provider availability only after session extensions bind', async () => {
    const browser = { status: 'incompatible', version: '0.1.0' } as const;
    const probe = vi.spyOn(await import('./browser/runtime.js'), 'browserCapability').mockResolvedValue(browser);
    const slot = createMockSlot({ id: 'root' });
    const { handler, sent } = createTestHandler('settings-client', { conversations: new Map([['root', slot]]) });
    const check = async (subagents: string) => {
      await handler.handleMessage(JSON.stringify({ type: 'get_integrations', id: subagents }));
      expect(findResponse(sent, subagents)).toMatchObject({ success: true, data: { browser, subagents } });
    };
    try {
      await check('unknown');
      slot.slotState.extensionsBound = true;
      await check('missing');
      slot.subagentProvider = subagentProvider({});
      await check('available');
    } finally {
      probe.mockRestore();
    }
  });

  it('returns a conversation-independent manifest using the request response envelope', async () => {
    const { handler, sent } = createTestHandler('settings-client');
    await handler.handleMessage(JSON.stringify({ type: 'get_global_settings', id: 'settings-request' }));
    const response = findResponse(sent, 'settings-request');
    expect(response?.success).toBe(true);
    expect(response?.data).toMatchObject({ files: expect.any(Array) });
  });
});

describe('observer-targeted push', () => {
  it('rejects stale and closed sockets', () => {
    const { handler, ws, sent } = createTestHandler('observer');
    const event = {
      type: 'conversation_opened' as const,
      conversationId: 'target',
      workspace: {
        path: '/target',
        name: 'target',
        nature: 'code' as const,
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeConversationCount: 0,
        externalProcessCount: 0,
      },
    };
    handler.sendToObserver(createMockWs().ws, event);
    expect(sent).toEqual([]);
    ws.readyState = 3;
    handler.sendToObserver(ws, event);
    expect(sent).toEqual([]);
    ws.readyState = 1;
    handler.sendToObserver(ws, event);
    expect(sent).toEqual([event]);
  });
});

function findResponse(sent: Array<PimoteEvent | PimoteResponse>, id: string): PimoteResponse | undefined {
  return sent.find((event): event is PimoteResponse => 'id' in event && event.id === id);
}

function findEvents<const T extends PimoteEvent['type']>(sent: Array<PimoteEvent | PimoteResponse>, type: T): Array<Extract<PimoteEvent, { type: T }>> {
  return sent.filter((event): event is Extract<PimoteEvent, { type: T }> => 'type' in event && event.type === type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordArrayFromResponse(data: unknown, key: string): Array<Record<string, unknown>> {
  if (!isRecord(data) || !Array.isArray(data[key]) || !data[key].every(isRecord)) {
    throw new Error(`Expected response field ${key} to be an array of objects`);
  }
  return data[key];
}

function optionalArrayFromResponse(data: unknown, key: string): Array<unknown> {
  if (!isRecord(data)) {
    throw new Error('Expected object response data');
  }
  const value = data[key];
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`Expected response field ${key} to be an array`);
  }
  return value;
}

interface TestTreePayload {
  currentLeafId: string;
  tree: Array<Record<string, unknown>>;
}

interface TestTreeNode {
  id: string;
  conversationText: unknown;
  children: Array<unknown>;
}

interface TestChunkPayload {
  offset: number;
  data: string;
}

function readOrderToken(data: unknown): string {
  if (!isRecord(data) || typeof data.orderToken !== 'string') {
    throw new Error('Expected an order token in response data');
  }
  return data.orderToken;
}

function readTreePayload(data: unknown): TestTreePayload {
  if (!isRecord(data) || typeof data.currentLeafId !== 'string' || !Array.isArray(data.tree) || !data.tree.every(isRecord)) {
    throw new Error('Expected tree response data');
  }
  return { currentLeafId: data.currentLeafId, tree: data.tree };
}

function readTreeNode(value: unknown): TestTreeNode {
  if (!isRecord(value)) {
    throw new Error('Expected a tree node');
  }
  const id = value.id;
  const children = value.children;
  if (typeof id !== 'string' || !Array.isArray(children)) {
    throw new Error('Expected a tree node');
  }
  return { id, conversationText: value.conversationText, children };
}

function conversationListFromResponseData(data: unknown): Array<Record<string, unknown>> {
  if (!isRecord(data) || !Array.isArray(data.conversations) || !data.conversations.every(isRecord)) {
    throw new Error('Expected conversation-list response data');
  }
  return data.conversations;
}

function readChunkPayload(event: PimoteEvent): TestChunkPayload {
  const offset = 'offset' in event ? event.offset : undefined;
  const data = 'data' in event ? event.data : undefined;
  if (typeof offset !== 'number' || typeof data !== 'string') {
    throw new Error('Expected a chunk event with an offset and data');
  }
  return { offset, data };
}

const pendingDownload: DownloadItem = { id: 'opaque-1', filename: 'report.pdf', sizeBytes: 42, href: '/d/opaque-1' };

function workspaceRow(path: string, overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    path,
    name: basename(path),
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

function createRealWorkspaceListing(rows: Array<WorkspaceInfo>, listRows: () => Promise<Array<WorkspaceInfo>> = async () => rows): WorkspaceListing {
  return new WorkspaceListing({
    listRows,
    enrichRows: async () => {},
    conversationSummaries: { listMany: async () => new Map() },
    archivedLookup: () => new Map(),
    listLiveConversations: () => [],
  });
}

/** Let queued promise chains (fire-and-forget broadcasts) settle. */
function flushPromises(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('observer command boundary', () => {
  function pair(firstUser?: string, secondUser?: string, rotation?: WsServerDependencies['rotation']) {
    const slot = createMockSlot({ id: 'session-1', eventBuffer: createMockEventBuffer({ replayResult: [] }) });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const first = createTestHandler('a', { conversations, clientRegistry, user: firstUser, rotation });
    const second = createTestHandler('b', { conversations, clientRegistry, user: secondUser, rotation });
    for (const ctx of [first, second]) {
      ctx.conversationManager.attachObserver = async (id, observer) => {
        conversations.get(id)!.observers.set(observer.clientId, observer);
      };
      ctx.conversationManager.detachObserver = (id, clientId, ws) => {
        const observer = conversations.get(id)?.observers.get(clientId);
        if (!observer || (ws !== undefined && observer.ws !== ws)) {
          return;
        }
        conversations.get(id)?.observers.delete(clientId);
      };
    }
    return { slot, conversations, first, second };
  }
  async function open(ctx: TestContext, lastCursor = 0) {
    const lastReplayId = ctx.conversations.get('session-1')?.slotState.eventBuffer.replayId;
    await ctx.handler.handleMessage(
      JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', workspacePath: '/home/user/project', lastCursor, lastReplayId, id: 'open' }),
    );
    expect(findResponse(ctx.sent, 'open')).toMatchObject({ success: true });
  }

  it('requires a current observer and attributes chat posts to the connection user', async () => {
    const slot = createMockSlot({ id: 'session-1', eventBuffer: new EventBuffer(80) });
    Object.assign(mockConversationFixture(slot), {
      sessionManager: PiSessionManager.inMemory(slot.workspacePath),
      getQueuedUserMessageIds: () => [],
      recallUserMessage: () => false,
      clearQueuedUserMessages: () => ({ steering: [], followUp: [] }),
    });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const rotation = { snapshot: vi.fn(), action: vi.fn(), messageSent: vi.fn(async () => {}) };
    const alice = createTestHandler('tab', { conversations, clientRegistry, user: 'alice', rotation });
    const post = async (ctx: TestContext, id: string, delivery = 'nextTurn') => {
      await ctx.handler.handleMessage(JSON.stringify({ type: 'submit_chat_message', conversationId: 'session-1', id, delivery, message: id, username: 'spoofed' }));
      return findResponse(ctx.sent, id);
    };

    const typing = async (ctx: TestContext, id: string, value: unknown) => {
      await ctx.handler.handleMessage(JSON.stringify({ type: 'set_chat_typing', conversationId: 'session-1', id, typing: value, username: 'spoofed' }));
      return findResponse(ctx.sent, id);
    };
    expect(await post(alice, 'unattached')).toMatchObject({ success: false });
    expect(await typing(alice, 'unattached-typing', true)).toMatchObject({ success: false });
    await open(alice);
    expect(await post(alice, 'invalid', 'unsupported')).toMatchObject({ success: false });
    expect(await typing(alice, 'invalid-typing', 'true')).toMatchObject({ success: false });
    expect(await typing(alice, 'typing', true)).toMatchObject({ success: true });
    expect(slot.conversationSurface?.snapshot().chat?.typingUsers).toEqual(['alice']);
    expect(rotation.messageSent).not.toHaveBeenCalled();
    expect(await post(alice, 'first')).toMatchObject({ success: true });
    expect(rotation.messageSent).toHaveBeenCalledExactlyOnceWith('alice', 'session-1');
    expect(slot.conversationSurface?.snapshot().chat?.typingUsers ?? []).toEqual([]);
    expect(findEvents(alice.sent, 'message_end')).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ username: 'alice' }) }));

    const replacement = createTestHandler('tab', { conversations, clientRegistry, user: 'bob' });
    await open(replacement);
    expect(await post(alice, 'stale')).toMatchObject({ success: false });
    expect(await typing(alice, 'stale-typing', true)).toMatchObject({ success: false });
    expect(await typing(replacement, 'replacement-typing', true)).toMatchObject({ success: true });
    expect(slot.conversationSurface?.snapshot().chat?.typingUsers).toEqual(['bob']);
    expect(await typing(replacement, 'clear-typing', false)).toMatchObject({ success: true });
    expect(slot.conversationSurface?.snapshot().chat?.typingUsers ?? []).toEqual([]);
    expect(await post(replacement, 'second')).toMatchObject({ success: true });
    const rows = slot.conversationSurface?.snapshot().messages.filter((message) => message.role === 'user');
    expect(rows?.map((row) => ({ username: row.username, content: row.content }))).toEqual([
      { username: 'alice', content: [{ type: 'text', text: 'first' }] },
      { username: 'bob', content: [{ type: 'text', text: 'second' }] },
    ]);
  });

  it('routes chat slash input without relying on the client command catalog', async () => {
    const slot = createMockSlot({ id: 'session-1', eventBuffer: new EventBuffer(80) });
    const requests: Array<ReadonlyArray<NextTurnUserMessage['content']>> = [];
    const handled: Array<string> = [];
    Object.assign(mockConversationFixture(slot), {
      sessionManager: PiSessionManager.inMemory(slot.workspacePath),
      getQueuedUserMessageIds: () => [],
      recallUserMessage: () => false,
      clearQueuedUserMessages: () => ({ steering: [], followUp: [] }),
      promptTemplates: [{ name: 'fix-bug', description: 'Fix a bug' }],
      extensionRunner: { getCommand: (name: string) => (name === 'real-command' ? { name } : undefined) },
      expandPromptText: (text: string) => (text === '/fix-bug issue' ? 'Expanded model instructions' : text),
      prompt: async (text: string, opts: PromptOptions) => {
        if (text === '/real-command') {
          handled.push(text);
          opts.preflightResult?.('handled');
          return;
        }
        requests.push([text, ...(opts.nextTurnMessages ?? []).map((message) => message.content)]);
        opts.preflightResult?.('started');
      },
    });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const alice = createTestHandler('alice-tab', { conversations, clientRegistry, user: 'alice' });
    const bob = createTestHandler('bob-tab', { conversations, clientRegistry, user: 'bob' });
    const send = (ctx: TestContext, command: { id: string; type: string; message?: string; delivery?: string }) =>
      ctx.handler.handleMessage(JSON.stringify({ conversationId: 'session-1', ...command }));
    try {
      await open(alice);
      await open(bob);
      await send(alice, { id: 'start', type: 'submit_chat_message', message: 'Start the run.', delivery: 'steer' });
      await send(bob, { id: 'template', type: 'submit_chat_message', message: '/fix-bug issue', delivery: 'steer' });
      await send(bob, { id: 'ordinary', type: 'submit_chat_message', message: '/etc/hosts needs a check', delivery: 'steer' });
      await send(bob, { id: 'handler', type: 'submit_chat_message', message: '/real-command', delivery: 'steer' });
      await send(bob, { id: 'tree', type: 'submit_chat_message', message: '/tree', delivery: 'steer' });
      expect(findResponse(bob.sent, 'tree')).toMatchObject({ success: true, data: { tree: expect.any(Array) } });
      expect(handled).toEqual(['/real-command']);
      expect(requests).toEqual([]);
      expect(slot.conversationSurface?.snapshot().messages).toContainEqual(expect.objectContaining({ username: 'bob', content: [{ type: 'text', text: '/fix-bug issue' }] }));
      await send(bob, { id: 'run', type: 'run_chat_now' });
      expect(requests).toEqual([['Start the run.', 'Expanded model instructions', '/etc/hosts needs a check']]);
    } finally {
      slot.conversationSurface?.close();
    }
  });

  it('bounds legacy and chat admissions together without blocking hold or typing', async () => {
    const slot = createMockSlot({ id: 'session-1', eventBuffer: new EventBuffer(80) });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const alice = createTestHandler('alice-tab', { conversations, clientRegistry, user: 'alice' });
    const bob = createTestHandler('bob-tab', { conversations, clientRegistry, user: 'bob' });
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    Object.assign(mockConversationFixture(slot), {
      sessionManager: PiSessionManager.inMemory(slot.workspacePath),
      getQueuedUserMessageIds: () => [],
      recallUserMessage: () => false,
      clearQueuedUserMessages: () => ({ steering: [], followUp: [] }),
      prompt: async (text: string, opts: PromptOptions) => {
        if (text === 'Block admission.') {
          entered();
          await blocked;
        }
        opts.preflightResult?.('handled');
      },
    });
    const send = (
      ctx: TestContext,
      fields: { id: string; type: string; message?: string; delivery?: string; held?: boolean; typing?: boolean; username?: string; ignored?: string },
    ) => ctx.handler.handleMessage(JSON.stringify({ conversationId: 'session-1', ...fields }));
    const tasks: Array<Promise<void>> = [];
    try {
      await open(alice);
      await open(bob);
      await send(alice, { type: 'submit_chat_message', id: 'start', message: 'Start.', delivery: 'steer' });
      tasks.push(send(alice, { type: 'prompt', id: 'block', message: 'Block admission.' }));
      await started;
      tasks.push(send(bob, { type: 'submit_chat_message', id: 'queued-post', message: 'Queued context.', delivery: 'nextTurn' }));
      for (let i = 0; i < 24; i++) {
        tasks.push(send(alice, { type: 'follow_up', id: `legacy-${i}`, message: 'Wait.' }));
      }
      await send(bob, { type: 'submit_chat_message', id: 'chat-at-capacity', message: 'Too many.', delivery: 'nextTurn' });
      expect(findResponse(bob.sent, 'chat-at-capacity')).toMatchObject({ success: false, error: 'Conversation is busy admitting prompts' });
      await send(bob, { type: 'steer', id: 'oversize', message: 'Hi.', ignored: 'x'.repeat(9 * 1024 * 1024) });
      expect(findResponse(bob.sent, 'oversize')).toMatchObject({ success: false, error: 'Prompt command is too large' });
      await send(bob, { type: 'set_chat_hold', id: 'hold', held: true, username: 'spoofed' });
      expect(findResponse(bob.sent, 'hold')).toMatchObject({ success: true });
      expect(slot.conversationSurface?.snapshot().chat?.kickoff).toMatchObject({ held: true, manualHeld: true, heldBy: 'bob' });
      await send(bob, { type: 'set_chat_typing', id: 'typing', typing: true, username: 'spoofed' });
      expect(findResponse(bob.sent, 'typing')).toMatchObject({ success: true });
      expect(slot.conversationSurface?.snapshot().chat?.typingUsers).toEqual(['bob']);
      expect(slot.conversationSurface?.snapshot().chat?.kickoff).toMatchObject({ held: true, manualHeld: true, autoHeld: true, heldBy: 'bob' });
      await send(bob, { type: 'submit_chat_message', id: 'submit-at-capacity', message: 'Still full.', delivery: 'nextTurn' });
      expect(findResponse(bob.sent, 'submit-at-capacity')).toMatchObject({ success: false, error: 'Conversation is busy admitting prompts' });
      expect(slot.conversationSurface?.snapshot().chat?.typingUsers ?? []).toEqual([]);
      await send(bob, { type: 'set_chat_typing', id: 'new-draft', typing: true });
    } finally {
      release();
      await Promise.all(tasks);
      slot.conversationSurface?.close();
    }
    expect(findResponse(alice.sent, 'legacy-0')).toMatchObject({ success: true });
    expect(findResponse(alice.sent, 'legacy-23')).toMatchObject({ success: false, error: 'Conversation is busy admitting prompts' });
    expect(findResponse(bob.sent, 'queued-post')).toMatchObject({ success: true });
    expect(slot.conversationSurface?.snapshot().chat?.typingUsers).toEqual(['bob']);
  });

  it.each(['closed', 'replaced'] as const)('rejects an attach when the connection is %s while waiting', async (reason) => {
    const slot = createMockSlot({ id: 'session-1' });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const first = createTestHandler('client-1', { conversations, clientRegistry });
    const replacement = reason === 'replaced' ? createTestHandler('client-1', { conversations, clientRegistry }) : undefined;
    clientRegistry.set('client-1', first.handler);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalAttached!: () => void;
    const attached = new Promise<void>((resolve) => {
      signalAttached = resolve;
    });
    first.conversationManager.attachObserver = async (_id, observer) => {
      slot.observers.set(observer.clientId, observer);
      signalAttached();
      await waiting;
    };

    const rejected = expect(first.handler.claimConversation('session-1', slot, false)).rejects.toThrow('WebSocket is no longer connected');
    await attached;
    if (replacement) {
      clientRegistry.set('client-1', replacement.handler);
      await replacement.handler.claimConversation('session-1', slot, false);
    } else {
      first.ws.readyState = 3;
    }

    release();
    await rejected;
    if (replacement) {
      expect(slot.observers.get('client-1')?.ws).toBe(replacement.ws);
    } else {
      expect(slot.observers.has('client-1')).toBe(false);
    }
  });

  it('does not restore an old observer over a replacement during a failed open', async () => {
    const slot = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const first = createTestHandler('client-1', { conversations, clientRegistry });
    const previous = slot.observers.get('client-1')!;
    const replacement = createTestHandler('client-1', { conversations, clientRegistry });
    previous.ws = first.ws;
    clientRegistry.set('client-1', first.handler);
    let release!: () => void;
    let attached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attachedSignal = new Promise<void>((resolve) => {
      attached = resolve;
    });
    first.conversationManager.attachObserver = async (_id, observer) => {
      slot.observers.set(observer.clientId, observer);
      attached();
      await waiting;
    };

    const opening = first.handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', id: 'open' }));
    await attachedSignal;
    clientRegistry.set('client-1', replacement.handler);
    await replacement.handler.claimConversation('session-1', slot, false);
    release();
    await opening;
    sendSlotEvent(slot, { type: 'extension_error', conversationId: 'session-1', cursor: 1, error: 'replacement event' });

    expect(findResponse(first.sent, 'open')).toMatchObject({ success: false });
    expect(findEvents(first.sent, 'extension_error')).toEqual([]);
    expect(findEvents(replacement.sent, 'extension_error')).toContainEqual(expect.objectContaining({ error: 'replacement event' }));
  });

  it('opens two observers without closing either and detaches only the disconnected client', async () => {
    const { slot, first, second } = pair();
    await open(first);
    await open(second);
    expect([...slot.observers.keys()].sort()).toEqual(['a', 'b']);
    expect(findEvents(first.sent, 'conversation_closed')).toEqual([]);
    expect(findEvents(second.sent, 'conversation_closed')).toEqual([]);
    first.handler.cleanup();
    expect([...slot.observers.keys()]).toEqual(['b']);
  });

  it('detaches an expired draft only after bash dispatch and execution finish, without closing its runtime', async () => {
    const manager = await PimoteConversationManager.create({ roots: [], managerRoot: '/tmp/manager', port: 0, bufferSize: 100, idleTimeout: 60_000 }, createMockPushService());
    const slot = createMockSlot({ id: 'session-1', eventBuffer: createMockEventBuffer({ replayResult: [] }) });
    const conversations = new Map([['session-1', slot]]);
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const execute = vi.fn(async () => {
      await running;
      return { output: 'finished', exitCode: 0, cancelled: false, truncated: false };
    });
    mockConversationFixture(slot).executeBash = execute;
    const rotation = { snapshot: vi.fn(), action: vi.fn(), messageSent: vi.fn(), canExpireDraft: () => true };
    const ctx = createTestHandler('a', { conversations, rotation });
    ctx.conversationManager.canArchive = manager.canArchive.bind(manager);
    await open(ctx);
    const expire = () => ctx.handler.handleMessage(JSON.stringify({ type: 'expire_draft', conversationId: 'session-1', id: 'expire' }));
    try {
      const bash = ctx.handler.handleMessage(JSON.stringify({ type: 'bash', id: 'bang', conversationId: 'session-1', command: 'sleep 1', excludeFromContext: true }));
      await vi.waitFor(() => expect(execute).toHaveBeenCalled());
      await expire();
      expect(slot.observers.has('a')).toBe(true);
      finish();
      await bash;
      expect(findResponse(ctx.sent, 'bang')).toMatchObject({ success: true, data: { result: { output: 'finished' } } });
      await expire();
      expect(slot.observers.has('a')).toBe(false);
      expect(conversations.get('session-1')).toBe(slot);
    } finally {
      await manager.dispose();
    }
  });

  it('treats detach_conversation as a pre-attach no-op', async () => {
    const { slot, first } = pair();

    await first.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'session-1', id: 'detach-before-attach' }));

    expect(findResponse(first.sent, 'detach-before-attach')).toMatchObject({ success: true });
    expect(slot.observers.size).toBe(0);
  });

  it('detaches every connection of the user without closing the shared runtime', async () => {
    const { slot, conversations, first, second } = pair();
    await open(first);
    await open(second);

    await first.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'session-1', id: 'detach-after-attach' }));

    expect(findResponse(first.sent, 'detach-after-attach')).toMatchObject({ success: true });
    expect(slot.observers.has('a')).toBe(false);
    expect(slot.observers.has('b')).toBe(false);
    expect(conversations.get('session-1')).toBe(slot);
    expect(findEvents(first.sent, 'conversation_closed')).toEqual([]);
    expect(findEvents(second.sent, 'conversation_closed')).toEqual([]);
  });

  it('unlinks the user everywhere when a stale socket sends detach_conversation', async () => {
    const slot = createMockSlot({ id: 'session-1', eventBuffer: createMockEventBuffer({ replayResult: [] }) });
    const conversations = new Map([['session-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const first = createTestHandler('same-client', { conversations, clientRegistry });
    await open(first);
    const replacement = createTestHandler('same-client', { conversations, clientRegistry });
    await open(replacement);

    await first.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'session-1', id: 'stale-detach' }));

    expect(findResponse(first.sent, 'stale-detach')).toMatchObject({ success: true });
    // detach_conversation is a user-level unlink — the stale socket's user loses the
    // link everywhere, including the replacement's observer (ref-free removal).
    expect(slot.observers.has('same-client')).toBe(false);
  });

  it('keeps detach cleanup when its response socket fails', async () => {
    const { slot, first } = pair();
    await open(first);
    const send = first.ws.send.bind(first.ws);
    first.ws.send = (raw: string) => {
      if (JSON.parse(raw).id === 'detach-socket-fails') {
        throw new Error('socket closed');
      }
      send(raw);
    };

    await expect(first.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'session-1', id: 'detach-socket-fails' }))).resolves.toBeUndefined();

    expect(slot.observers.has('a')).toBe(false);
  });

  it('replays independently and resyncs only the observer past buffer eviction', async () => {
    const { slot, first, second } = pair();
    const events: Array<PimoteConversationEvent> = [{ type: 'agent_start', conversationId: 'session-1', cursor: 5 }];
    slot.slotState.eventBuffer.replay = (cursor: number) => (cursor === 4 ? events : null);
    await open(first, 4);
    await open(second, 0);
    expect(findEvents(first.sent, 'buffered_events')).toContainEqual(expect.objectContaining({ events }));
    expect(findEvents(first.sent, 'full_resync')).toEqual([]);
    expect(findEvents(second.sent, 'full_resync')).toHaveLength(1);
    expect(slot.observers.size).toBe(2);
  });

  it('admits sends from either observer into the same prompt path', async () => {
    const { slot, first, second } = pair();
    const prompt = vi.fn(async () => {});
    mockConversationFixture(slot).prompt = prompt;
    await open(first);
    await open(second);
    for (const [ctx, message] of [
      [first, 'first'],
      [second, 'second'],
    ] as const) {
      await ctx.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'session-1', message, id: message }));
      expect(findResponse(ctx.sent, message)).toMatchObject({ success: true });
    }
    expect(prompt.mock.calls.map((args: Array<any>) => args[0])).toEqual(['first', 'second']);
  });

  // The prompt response reports pi's dispatch outcome so the sender can
  // settle its optimistic entry. Only a started prompt stamps its echo.
  function promptWith(disposition: 'started' | 'queued' | 'handled') {
    return vi.fn(async (_text: string, options: any) => {
      options.preflightResult(disposition);
    });
  }

  it('a started prompt reports `started` and stamps its echo with the clientMessageId', async () => {
    const { slot, first } = pair();
    const prompt = promptWith('started');
    const expectPromptEcho = vi.fn();
    mockConversationFixture(slot).prompt = prompt;
    slot.slotState.eventBuffer.expectPromptEcho = expectPromptEcho;
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'session-1', message: 'hello', clientMessageId: 'c1', id: 'p' }));

    expect(findResponse(first.sent, 'p')).toMatchObject({ success: true, data: { outcome: 'started' } });
    expect(expectPromptEcho).toHaveBeenCalledWith('c1');
  });

  // A prompt that races a run start (agent_start still in flight on the
  // sender, so its composer took the prompt path) must not die inside pi's
  // "Agent is already processing" throw. pi queues it as steering under this
  // client's queue ownership; the sender drops its optimistic entry.
  it('a prompt racing an active run joins the steering queue and reports `queued`', async () => {
    const { slot, second } = pair();
    const prompt = promptWith('queued');
    const expectPromptEcho = vi.fn();
    const ownership = slot.slotState.interaction.queueOwnership;
    mockConversationFixture(slot).isStreaming = true;
    mockConversationFixture(slot).prompt = prompt;
    slot.slotState.eventBuffer.expectPromptEcho = expectPromptEcho;
    await open(second);

    await second.handler.handleMessage(
      JSON.stringify({ type: 'prompt', conversationId: 'session-1', message: 'raced the run start', images: ['data:image/png;base64,AAA'], clientMessageId: 'c1', id: 'race' }),
    );

    expect(findResponse(second.sent, 'race')).toMatchObject({ success: true, data: { outcome: 'queued' } });
    expect(prompt).toHaveBeenCalledWith(
      'raced the run start',
      expect.objectContaining({ streamingBehavior: 'steer', images: [expect.objectContaining({ mimeType: 'image/png' })] }),
    );
    ownership.syncFromPi('steering', ['raced the run start']);
    expect(ownership.snapshot().steering).toEqual([{ clientId: 'b', text: 'raced the run start' }]);
    expect(expectPromptEcho).not.toHaveBeenCalled();
  });

  it('a prompt an input handler consumes reports `handled`', async () => {
    const { slot, first } = pair();
    mockConversationFixture(slot).prompt = promptWith('handled');
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'session-1', message: 'consumed', clientMessageId: 'c1', id: 'p' }));

    expect(findResponse(first.sent, 'p')).toMatchObject({ success: true, data: { outcome: 'handled' } });
  });

  it('a prompt without a clientMessageId answers before pi dispatches it', async () => {
    // An extension command handler can wait on a dialog; the composer must
    // not wait with it.
    const { slot, first } = pair();
    mockConversationFixture(slot).prompt = vi.fn(() => new Promise<void>(() => {}));
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'session-1', message: '/ask-me', id: 'slash' }));

    expect(findResponse(first.sent, 'slash')).toEqual(expect.objectContaining({ success: true }));
    expect(findResponse(first.sent, 'slash')).not.toHaveProperty('data');
  });

  it('steer reports pi\u2019s outcome and releases its queue intent when pi does not queue it', async () => {
    const { slot, first } = pair();
    const prompt = promptWith('handled');
    const cancel = vi.spyOn(slot.slotState.interaction.queueOwnership, 'cancel');
    mockConversationFixture(slot).isStreaming = true;
    mockConversationFixture(slot).prompt = prompt;
    await open(first);

    await first.handler.handleMessage(
      JSON.stringify({ type: 'steer', conversationId: 'session-1', message: 'consumed by a handler', images: ['data:image/png;base64,AAA'], id: 's' }),
    );

    expect(findResponse(first.sent, 's')).toMatchObject({ success: true, data: { outcome: 'handled' } });
    expect(prompt).toHaveBeenCalledWith(
      'consumed by a handler',
      expect.objectContaining({ streamingBehavior: 'steer', images: [expect.objectContaining({ mimeType: 'image/png', data: 'AAA' })] }),
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('steer routes Pimote slash commands through command handling', async () => {
    const { slot, first } = pair();
    const prompt = vi.fn(async () => {});
    mockConversationFixture(slot).isStreaming = true;
    mockConversationFixture(slot).prompt = prompt;
    mockConversationFixture(slot).sessionManager = {
      getTree: () => [],
      getLeafId: () => null,
      getEntries: () => [],
    };
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'steer', conversationId: 'session-1', message: '/tree', id: 'tree-steer' }));

    expect(findResponse(first.sent, 'tree-steer')).toMatchObject({
      success: true,
      data: { tree: [], currentLeafId: null },
    });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('follow_up dispatches with the followUp behavior and fails the response when pi rejects it', async () => {
    const { slot, first } = pair();
    const prompt = vi.fn(async () => {
      throw new Error('Cannot submit a prompt while compaction is in progress.');
    });
    mockConversationFixture(slot).isStreaming = true;
    mockConversationFixture(slot).prompt = prompt;
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'follow_up', conversationId: 'session-1', message: 'later', id: 'f' }));

    expect(prompt).toHaveBeenCalledWith('later', expect.objectContaining({ streamingBehavior: 'followUp' }));
    expect(findResponse(first.sent, 'f')).toMatchObject({ success: false });
  });

  it('a mid-run full_resync carries the in-flight message and running tool calls', async () => {
    const { slot, first } = pair();
    mockConversationFixture(slot).isStreaming = true;
    mockConversationFixture(slot).state = {
      streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'half a sent' }] },
      pendingToolCalls: new Set(['tc-1']),
    };
    await first.handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', workspacePath: '/home/user/project', id: 'open' }));

    expect(findEvents(first.sent, 'full_resync')[0]).toMatchObject({
      streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'half a sent' }] },
      runningToolCallIds: ['tc-1'],
    });
  });

  it('a prompt pi rejects before dispatch fails the response', async () => {
    const { slot, first } = pair();
    mockConversationFixture(slot).prompt = vi.fn(async () => {
      throw new Error('Cannot submit a prompt while compaction is in progress.');
    });
    await open(first);

    await first.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'session-1', message: 'hello', clientMessageId: 'c1', id: 'p' }));

    expect(findResponse(first.sent, 'p')).toMatchObject({ success: false, error: 'Cannot submit a prompt while compaction is in progress.' });
  });

  it('archives every live slot and closes every observer before setting the flag', async () => {
    const { slot, conversations, first, second } = pair();
    mockConversationFixture(slot).sessionFile = '/tmp/shared.jsonl';
    const other = createMockSlot({ id: 'other' });
    mockConversationFixture(other).sessionFile = '/tmp/shared.jsonl';
    conversations.set('other', other);
    await open(first);
    await open(second);
    other.observers.set('b', slot.observers.get('b')!);
    const close = vi.fn(async (id: string) => {
      conversations.delete(id);
    });
    first.conversationManager.closeConversation = close;
    await first.handler.handleMessage(
      JSON.stringify({ type: 'archive_conversation', workspacePath: '/home/user/project', conversationIds: ['session-1', 'other'], archived: true, id: 'archive' }),
    );
    expect(close.mock.calls.map(([id]) => id).sort()).toEqual(['other', 'session-1']);
    for (const ctx of [first, second]) {
      expect(findEvents(ctx.sent, 'conversation_closed')).toContainEqual(expect.objectContaining({ conversationId: 'session-1', reason: 'archived' }));
    }
    expect(first.conversationMetadataStore.isArchived('/tmp/shared.jsonl')).toBe(true);
    await first.handler.handleMessage(
      JSON.stringify({ type: 'archive_conversation', workspacePath: '/home/user/project', conversationIds: ['session-1'], archived: false, id: 'unarchive' }),
    );
    expect(conversations.size).toBe(0);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('broadcasts a dialog and accepts only its first answer, dismissing other copies', async () => {
    const { slot, first, second } = pair();
    await open(first);
    await open(second);
    const request = { type: 'extension_ui_request', conversationId: 'session-1', requestId: 'dialog', method: 'confirm', title: 'Continue?' } as const;
    const result = waitForSlotUiResponse(slot, 'dialog', request);
    sendSlotEvent(slot, request);
    expect(findEvents(first.sent, 'extension_ui_request')).toContainEqual(request);
    expect(findEvents(second.sent, 'extension_ui_request')).toContainEqual(request);
    await first.handler.handleMessage(JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId: 'dialog', confirmed: true, id: 'answer-a' }));
    await expect(result).resolves.toBe(true);
    expect(slot.slotState.pendingUiResponses.has('dialog')).toBe(false);
    expect(findEvents(second.sent, 'extension_ui_resolved')).toEqual([{ type: 'extension_ui_resolved', conversationId: 'session-1', requestId: 'dialog' }]);
    expect(findEvents(first.sent, 'extension_ui_resolved')).toEqual([]);
    await second.handler.handleMessage(JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId: 'dialog', confirmed: false, id: 'answer-b' }));
    expect(findEvents(second.sent, 'extension_ui_resolved')).toHaveLength(1);
  });

  it('returns the conversation to rotation only for an accepted answer, not a dismissal or stale reply', async () => {
    const rotation = { snapshot: vi.fn(), action: vi.fn(), messageSent: vi.fn(async () => {}) };
    const { slot, first } = pair('alex', 'jo', rotation);
    await open(first);
    const options = { collectVotes: true, allowCustomAnswer: true };
    const ask = () => createExtensionUIBridge(slot).select('Pick a route', ['North'], options);
    const respond = (data: Partial<ExtensionUiResponseCommand>) => {
      const requestId = findEvents(first.sent, 'extension_ui_request').at(-1)?.requestId;
      return first.handler.handleMessage(JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId, ...data }));
    };

    const dismissed = ask();
    await respond({ cancelled: true });
    await expect(dismissed).resolves.toBeUndefined();
    const answered = ask();
    await respond({ vote: { optionIndex: 9 } });
    expect(rotation.messageSent).not.toHaveBeenCalled();
    await respond({ vote: { optionIndex: 0 } });
    await expect(answered).resolves.toBe('North');
    await respond({ vote: { optionIndex: 0 } });
    expect(rotation.messageSent).toHaveBeenCalledExactlyOnceWith('alex', 'session-1');
  });

  it('returns choices by descending vote count with each voter and note nested under their final choice', async () => {
    vi.useFakeTimers();
    try {
      const { slot, conversations, first, second } = pair('alex', 'jo');
      const third = createTestHandler('c', { conversations, clientRegistry: first.clientRegistry, user: 'sam' });
      await open(first);
      await open(second);
      await open(third);
      const onQuestionResult = vi.fn();
      const selectOptions = { allowCustomAnswer: true, collectVotes: true, onQuestionResult };
      const result = createExtensionUIBridge(slot).select('Pick a route', ['North', 'South'], selectOptions);
      const question = () => findEvents(first.sent, 'extension_ui_request').at(-1);
      const requestId = question()?.requestId;
      const respond = (observer: TestContext, data: Partial<ExtensionUiResponseCommand>) =>
        observer.handler.handleMessage(JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId, ...data }));

      await respond(second, { cancelled: true });
      expect(findEvents(first.sent, 'extension_ui_resolved')).toHaveLength(0);
      await respond(third, { vote: { customAnswer: 'Ferry' } });
      expect(question()?.question).toMatchObject({ voteCount: 1, countdown: { deadlineMs: Date.now() + 15_000 } });
      await respond(first, { vote: { optionIndex: 0 } });
      expect(question()?.question?.ownVote).toEqual({ optionIndex: 0 });
      expect(findEvents(second.sent, 'extension_ui_request').at(-1)?.question?.ownVote).toBeUndefined();
      await vi.advanceTimersByTimeAsync(15_000);
      await respond(second, { vote: { optionIndex: 1, annotation: 'Less traffic' } });
      expect(question()?.question).toMatchObject({ voteCount: 3, countdown: { deadlineMs: Date.now() + 1200 } });
      await respond(first, { vote: { optionIndex: 1, annotation: 'More shade' } });
      expect(question()?.question?.voteCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1200);
      expect(findEvents(first.sent, 'extension_ui_resolved')).toHaveLength(0);
      expect(onQuestionResult).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(900);
      expect(JSON.parse((await result) ?? 'null')).toEqual({
        result: [
          {
            choice: 'South',
            optionIndex: 1,
            count: 2,
            votes: expect.arrayContaining([
              { username: 'alex', annotation: 'More shade' },
              { username: 'jo', annotation: 'Less traffic' },
            ]),
          },
          { choice: 'Ferry', count: 1, votes: [{ username: 'sam' }] },
        ],
      });
      expect(onQuestionResult).toHaveBeenCalledExactlyOnceWith({
        kind: 'shared',
        choices: [
          {
            answer: 'South',
            optionIndex: 1,
            votes: expect.arrayContaining([
              { username: 'alex', note: 'More shade' },
              { username: 'jo', note: 'Less traffic' },
            ]),
          },
          { answer: 'Ferry', votes: [{ username: 'sam' }] },
        ],
      });
      for (const observer of [first, second, third]) {
        expect(findEvents(observer.sent, 'extension_ui_resolved')).toContainEqual(expect.objectContaining({ requestId }));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['resume', 'finish'] as const)('holds a shared question at zero and supports %s after replay', async (action) => {
    vi.useFakeTimers();
    try {
      const { slot, first, second } = pair('alex', 'jo');
      await open(first);
      await open(second);
      const selectOptions = { allowCustomAnswer: true, collectVotes: true };
      const result = createExtensionUIBridge(slot).select('Pick a route', ['North'], selectOptions);
      const requestId = findEvents(first.sent, 'extension_ui_request').at(-1)?.requestId;
      const respond = (observer: TestContext, data: Partial<ExtensionUiResponseCommand>) =>
        observer.handler.handleMessage(JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId, ...data }));
      await respond(second, { vote: { optionIndex: 0 } });
      await respond(first, { vote: { customAnswer: 'Take the ferry' } });
      await respond(first, { questionControl: 'hold' });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(findEvents(first.sent, 'extension_ui_resolved')).toHaveLength(0);
      await open(second);
      expect(findEvents(second.sent, 'extension_ui_request').at(-1)?.question).toMatchObject({ voteCount: 2, ownVote: { optionIndex: 0 }, countdown: { held: true } });
      await respond(second, { questionControl: action });
      expect(JSON.parse((await result) ?? 'null')).toMatchObject({
        result: expect.arrayContaining([expect.objectContaining({ choice: 'North', count: 1 }), expect.objectContaining({ choice: 'Take the ferry', count: 1 })]),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves questions immediate when both browsers have the same username', async () => {
    const { slot, first, second } = pair('alex', 'alex');
    await open(first);
    await open(second);
    const onQuestionResult = vi.fn();
    const selectOptions = { allowCustomAnswer: true, collectVotes: true, onQuestionResult };
    const result = createExtensionUIBridge(slot).select('Pick a route', ['North'], selectOptions);
    const requestId = findEvents(first.sent, 'extension_ui_request').at(-1)?.requestId;
    await first.handler.handleMessage(
      JSON.stringify({ type: 'extension_ui_response', conversationId: 'session-1', requestId, vote: { optionIndex: 0, annotation: 'Less traffic' } }),
    );
    await expect(result).resolves.toBe('North\nAnnotation: Less traffic');
    expect(onQuestionResult).toHaveBeenCalledExactlyOnceWith({ kind: 'solo', answer: 'North', optionIndex: 0, note: 'Less traffic' });
    expect(findEvents(first.sent, 'extension_ui_resolved')).toContainEqual(expect.objectContaining({ requestId }));
  });
});

describe('WsHandler', () => {
  describe('clientId', () => {
    it('exposes the clientId passed to constructor', () => {
      const { handler } = createTestHandler('client-abc');
      expect(handler.clientId).toBe('client-abc');
    });
  });

  describe('server-global login commands', () => {
    it('waits for asynchronous OAuth provider listing before responding', async () => {
      let release!: () => void;
      const providersGate = new Promise<Array<{ id: string; name: string; loggedIn: boolean }>>((resolve) => {
        release = () => resolve([{ id: 'anthropic', name: 'Claude', loggedIn: true }]);
      });
      const { handler, sent, conversationManager } = createTestHandler('client-1');
      mockConversationManagerFixture(conversationManager).getLoginOrchestrator = () => ({ listProviders: () => providersGate });

      const handling = handler.handleMessage(JSON.stringify({ type: 'login_list', id: 'req-login-list' }));
      await Promise.resolve();
      expect(findResponse(sent, 'req-login-list')).toBeUndefined();

      release();
      await handling;
      expect(findResponse(sent, 'req-login-list')).toMatchObject({ success: true, data: { providers: [{ id: 'anthropic', name: 'Claude', loggedIn: true }] } });
    });

    it('waits for logout and its model refresh before confirming success', async () => {
      let release!: () => void;
      const logoutGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const logout = vi.fn(() => logoutGate);
      const { handler, sent, conversationManager } = createTestHandler('client-1');
      mockConversationManagerFixture(conversationManager).getLoginOrchestrator = () => ({ logout });

      const handling = handler.handleMessage(JSON.stringify({ type: 'logout', providerId: 'anthropic', id: 'req-logout' }));
      await Promise.resolve();
      expect(logout).toHaveBeenCalledWith('anthropic');
      expect(findResponse(sent, 'req-logout')).toBeUndefined();

      release();
      await handling;
      expect(findResponse(sent, 'req-logout')).toMatchObject({ success: true, data: { ok: true } });
    });
  });

  describe('conversation model runtime controls', () => {
    it('waits for session.modelRuntime before listing available models', async () => {
      let release!: () => void;
      const modelsGate = new Promise<Array<{ provider: string; id: string; name: string }>>((resolve) => {
        release = () => resolve([{ provider: 'anthropic', id: 'claude', name: 'Claude' }]);
      });
      const slot = createMockSlot();
      const getAvailable = vi.fn(() => modelsGate);
      mockConversationFixture(slot).modelRuntime = { getAvailable };
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      const handling = handler.handleMessage(JSON.stringify({ type: 'get_available_models', conversationId: slot.slotState.id, id: 'req-model-list' }));
      await Promise.resolve();
      expect(getAvailable).toHaveBeenCalledOnce();
      expect(findResponse(sent, 'req-model-list')).toBeUndefined();

      release();
      await handling;
      expect(findResponse(sent, 'req-model-list')).toMatchObject({
        success: true,
        data: { models: [{ provider: 'anthropic', id: 'claude', name: 'Claude' }] },
      });
    });

    it('serves cached models during a shared picker refresh and returns the updated catalog to both callers', async () => {
      const slot = createMockSlot();
      const gate = Promise.withResolvers<void>();
      const models = [{ provider: 'anthropic', id: 'old', name: 'Cached' }];
      const refresh = vi.fn(async () => {
        await gate.promise;
        models.push({ provider: 'anthropic', id: 'new', name: 'New' });
        return { aborted: false, errors: new Map<string, Error>() };
      });
      mockConversationFixture(slot).modelRuntime = { getAvailable: async () => [], getAvailableSnapshot: () => models, refresh };
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });
      const list = (id: string, catalog: string) => handler.handleMessage(JSON.stringify({ type: 'get_available_models', conversationId: slot.slotState.id, id, catalog }));

      const first = list('first', 'refresh');
      const second = list('second', 'refresh');
      await list('cached', 'snapshot');
      expect(findResponse(sent, 'cached')).toMatchObject({ success: true, data: { models: [{ name: 'Cached' }] } });
      expect(refresh).toHaveBeenCalledOnce();

      gate.resolve();
      await Promise.all([first, second]);
      for (const id of ['first', 'second']) {
        expect(findResponse(sent, id)).toMatchObject({ success: true, data: { models } });
      }
    });

    it('selects a matching model from session.modelRuntime', async () => {
      const model = { provider: 'anthropic', id: 'claude', name: 'Claude' };
      const slot = createMockSlot();
      const setModel = vi.fn(async () => {
        slot.session.model = model;
        slot.session.thinkingLevel = 'off';
        slot.session.getAvailableThinkingLevels = () => ['off', 'minimal', 'low'];
      });
      mockConversationFixture(slot).modelRuntime = { getAvailable: vi.fn(async () => [model]) };
      mockConversationFixture(slot).setModel = setModel;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'set_model', conversationId: slot.slotState.id, provider: 'anthropic', modelId: 'claude', id: 'req-set-model' }));

      expect(setModel).toHaveBeenCalledWith(model);
      expect(findResponse(sent, 'req-set-model')).toMatchObject({
        success: true,
        data: {
          model,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off', 'minimal', 'low'],
        },
      });
    });
  });

  it('lists only the pinned Agent while cold and rejects destructive operations and mismatched workspace links', async ({ onTestFinished }) => {
    const folder = mkdtempSync(join(tmpdir(), 'pimote-agent-listing-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, 'SOUL.md'), 'Research');
    const { conversationManager, handler, sent } = createTestHandler('agent');
    conversationManager.agentFolder = async (path) => (path === folder ? folder : undefined);
    conversationManager.agentActivity = new AgentActivity();
    conversationManager.openAgent = vi.fn();
    const conversationId = agentConversationId(folder);
    await handler.handleMessage(JSON.stringify({ id: 'list', type: 'list_conversations', workspacePath: folder }));
    expect(findResponse(sent, 'list')).toMatchObject({ success: true, data: { conversations: [{ id: conversationId, durable: true, liveStatus: null }] } });
    for (const command of [
      { type: 'archive_conversation', conversationIds: [conversationId], archived: true },
      { type: 'delete_conversation', conversationId },
      { type: 'rename_conversation', conversationId, name: 'Other' },
      { type: 'handoff', conversationId, prompt: 'Continue' },
      { type: 'switch_harness', conversationId, harnessId: 'external' },
    ]) {
      await handler.handleMessage(JSON.stringify({ id: command.type, workspacePath: folder, ...command }));
      expect(findResponse(sent, command.type)).toMatchObject({ success: false, error: expect.stringMatching(/pinned Agent/) });
    }
    for (const workspacePath of [folder, '/srv/manager-home']) {
      await handler.handleMessage(JSON.stringify({ id: workspacePath, type: 'open_conversation', workspacePath, harnessId: 'external' }));
      expect(findResponse(sent, workspacePath)).toMatchObject({ success: false, error: expect.stringMatching(/pinned conversation/) });
    }
    await handler.handleMessage(JSON.stringify({ id: 'open', type: 'open_conversation', workspacePath: folder, conversationId: agentConversationId('/other') }));
    expect(findResponse(sent, 'open')).toMatchObject({ success: false, error: 'conversation_not_found' });
    expect(conversationManager.openAgent).not.toHaveBeenCalled();
  });

  describe('open_conversation — existing conversation missing', () => {
    it('responds with conversation_not_found when conversation does not exist in memory or on disk', async () => {
      const { handler, sent } = createTestHandler('client-1');

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'nonexistent-session',
          id: 'req-1',
        }),
      );

      const resp = findResponse(sent, 'req-1');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('conversation_not_found');
    });
  });

  describe('open_conversation — workspace source open hooks', () => {
    it('runs runOpenHooks before opening a new conversation', async () => {
      const order: Array<string> = [];
      const repoIndex = mockRepoIndex({
        roots: ['/home/user/projects'],
        list: async () => [],
        listSourceHubs: async () => [],
        runOpenHooks: async (path: string) => {
          order.push(`hooks:${path}`);
        },
      });
      const { handler, sent, conversationManager } = createTestHandler('client-1', { repoIndex });
      // Sentinel open: proves hooks ran first without plumbing a full slot.
      conversationManager.openConversation = async () => {
        order.push('open');
        throw new Error('halt');
      };

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/projects/alpha', id: 'req-hooks' }));

      const resp = findResponse(sent, 'req-hooks');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('halt');
      expect(order).toEqual(['hooks:/home/user/projects/alpha', 'open']);
    });

    it('a hook error aborts the open and surfaces the message', async () => {
      const order: Array<string> = [];
      const repoIndex = mockRepoIndex({
        roots: ['/home/user/projects'],
        list: async () => [],
        listSourceHubs: async () => [],
        runOpenHooks: async () => {
          throw new Error('scaffold failed: unmounted volume');
        },
      });
      const { handler, sent, conversationManager } = createTestHandler('client-1', { repoIndex });
      conversationManager.openConversation = async () => {
        order.push('open');
        return 'never';
      };

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/projects/alpha', id: 'req-hook-err' }));

      const resp = findResponse(sent, 'req-hook-err');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toContain('scaffold failed');
      expect(order).toEqual([]);
    });
  });

  describe('open_conversation — same client ID (live restore)', () => {
    it('restores the previous observer and its live events when attachment fails', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).bindExtensions = async () => {
        sendSlotEvent(session, { type: 'extension_error', conversationId: 'session-1', cursor: 1, error: 'during attachment' });
        throw new Error('attach failed');
      };
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['session-1', session]]) });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', id: 'open-failed' }));
      sendSlotEvent(session, { type: 'extension_error', conversationId: 'session-1', cursor: 2, error: 'after attachment' });

      expect(findResponse(sent, 'open-failed')).toMatchObject({ success: false, error: 'attach failed' });
      expect(findEvents(sent, 'extension_error').map((event) => event.error)).toEqual(['during attachment', 'after attachment']);
    });

    it('detaches an observer left behind when restore fails after claimConversation', async () => {
      const session = createMockSlot({ id: 'session-1', eventBuffer: createMockEventBuffer({ replayResult: [] }) });
      const conversations = new Map([['session-1', session]]);
      const { handler, conversationManager, sent } = createTestHandler('client-1', { conversations });
      conversationManager.attachObserver = async (_conversationId, observer) => {
        session.observers.set(observer.clientId, observer);
        throw new Error('restore failed after attach');
      };

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', id: 'restore-after-attach' }));

      expect(findResponse(sent, 'restore-after-attach')).toMatchObject({ success: false, error: 'restore failed after attach' });
      expect(session.observers.has('client-1')).toBe(false);
      await handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'session-1', id: 'detach-after-failure' }));
      expect(findResponse(sent, 'detach-after-failure')).toMatchObject({ success: true });
      expect(session.observers.has('client-1')).toBe(false);
      expect(conversations.get('session-1')).toBe(session);
    });

    it('replays buffered events when the cursor names the current buffer', async () => {
      const bufferedEvents: Array<PimoteConversationEvent> = [
        { type: 'agent_start', conversationId: 'session-1', cursor: 5 },
        { type: 'agent_end', conversationId: 'session-1', cursor: 6 },
      ];

      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
        eventBuffer: createMockEventBuffer({ replayResult: bufferedEvents }),
        downloads: [pendingDownload],
      });

      session.session.sessionManager.getCwd = () => '/runtime/reopened';
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-1',
          lastCursor: 4,
          lastReplayId: session.slotState.eventBuffer.replayId,
          id: 'req-2',
        }),
      );

      const buffered = findEvents(sent, 'buffered_events');
      expect(buffered).toHaveLength(1);
      expect(buffered[0]).toMatchObject({ events: bufferedEvents });

      const restored = findEvents(sent, 'connection_restored');
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({ state: { cwd: '/runtime/reopened' } });
      expect(findEvents(sent, 'download_update')).toContainEqual({
        type: 'download_update',
        conversationId: 'session-1',
        cause: 'restored',
        downloads: [pendingDownload],
      });

      const resp = findResponse(sent, 'req-2');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({ workspacePath: '/home/user/project', restoreMode: 'incremental_replay' });
    });

    it.each([undefined, 'different-buffer'])('sends a snapshot when the cursor has no matching buffer identity: %s', async (lastReplayId) => {
      const session = createMockSlot({
        id: 'session-1',
        eventBuffer: createMockEventBuffer({ replayResult: [{ type: 'agent_start', conversationId: 'session-1', cursor: 5 }] }),
      });
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['session-1', session]]) });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', lastCursor: 4, lastReplayId, id: 'open' }));

      expect(findEvents(sent, 'full_resync')).toContainEqual(expect.objectContaining({ replayId: session.slotState.eventBuffer.replayId }));
      expect(findEvents(sent, 'buffered_events')).toEqual([]);
      expect(findResponse(sent, 'open')).toMatchObject({ success: true, data: { restoreMode: 'full_resync_cursor_stale' } });
    });

    it('sends full_resync when lastCursor is omitted', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
        eventBuffer: createMockEventBuffer({ replayResult: [] }),
        downloads: [pendingDownload],
      });

      session.session.sessionManager.getCwd = () => '/runtime/reopened';
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-1',
          id: 'req-3',
        }),
      );

      const resync = findEvents(sent, 'full_resync');
      expect(resync).toHaveLength(1);
      expect(resync[0]).toMatchObject({ conversationId: 'session-1', state: { cwd: '/runtime/reopened' } });
      expect(findEvents(sent, 'download_update')).toContainEqual({
        type: 'download_update',
        conversationId: 'session-1',
        cause: 'restored',
        downloads: [pendingDownload],
      });

      const resp = findResponse(sent, 'req-3');
      expect(resp!.success).toBe(true);
    });

    it('splits even one oversized transcript message into bounded JSON fragments', async () => {
      const slot = createMockSlot({ id: 'large-resync' });
      slot.session.sessionManager.getCwd = () => '/runtime/large';
      const entries: ReturnType<typeof slot.session.sessionManager.getBranch> = [
        {
          type: 'message',
          id: 'large-entry',
          parentId: null,
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: 'x'.repeat(400_000), timestamp: 1 },
        },
      ];
      slot.session.sessionManager.getBranch = () => entries;
      slot.session.sessionManager.buildContextEntries = () => entries;
      const { handler, sent } = createTestHandler('large-client', { conversations: new Map([['large-resync', slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'large-open', conversationId: 'large-resync', workspacePath: '/home/user/project' }));

      const starts = findEvents(sent, 'full_resync_start');
      const chunks = findEvents(sent, 'full_resync_json_chunk');
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ conversationId: 'large-resync', totalMessages: 1, totalBranchEntryIds: 1, state: { cwd: '/runtime/large' } });
      expect(chunks.length).toBeGreaterThan(1);
      const chunkPayloads = chunks.map(readChunkPayload);
      expect(chunkPayloads.map((chunk) => chunk.offset)).toEqual(
        chunkPayloads.map((_, index) => chunkPayloads.slice(0, index).reduce((total, prior) => total + prior.data.length, 0)),
      );
      expect(chunks.every((chunk) => Buffer.byteLength(JSON.stringify(chunk)) <= 64 * 1024)).toBe(true);
      expect(JSON.parse(chunkPayloads.map((chunk) => chunk.data).join(''))).toMatchObject([{ role: 'user', content: [{ text: 'x'.repeat(400_000) }] }]);
      expect(findEvents(sent, 'full_resync_branch_chunk')).toHaveLength(1);
    });

    it('splits a large in-flight message out of the full-resync start frame', async () => {
      const slot = createMockSlot({ id: 'large-stream-resync' });
      slot.session.isStreaming = true;
      slot.session.state = { streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(400_000) }] }, pendingToolCalls: new Set() };
      const { handler, sent } = createTestHandler('large-stream-client', { conversations: new Map([['large-stream-resync', slot]]) });

      await handler.handleMessage(
        JSON.stringify({ type: 'open_conversation', id: 'large-stream-open', conversationId: 'large-stream-resync', workspacePath: '/home/user/project' }),
      );

      const start = findEvents(sent, 'full_resync_start')[0];
      const chunks = findEvents(sent, 'full_resync_data_chunk');
      expect(start).toMatchObject({ totalMessages: 0, hasStreamingMessage: true });
      expect(start).not.toHaveProperty('streamingMessage');
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]).toMatchObject({ field: 'streamingMessage' });
      expect(chunks.every((chunk) => Buffer.byteLength(JSON.stringify(chunk)) < 64 * 1024)).toBe(true);
      expect(JSON.parse(chunks.map((chunk) => chunk.data).join('')).content[0].text).toBe('y'.repeat(400_000));
    });

    it('includes the conversation workspace row in the response so restore keeps workspace icon facts', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
        workspacePath: '/home/user/projects/agent',
        eventBuffer: createMockEventBuffer({ replayResult: [] }),
      });
      const agentRow = workspaceRow('/home/user/projects/agent', { nature: 'agent', shortcutCount: 2, agent: { name: 'Helper' } });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [agentRow] });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/projects/agent',
          conversationId: 'session-1',
          id: 'req-workspace-row',
        }),
      );

      const resp = findResponse(sent, 'req-workspace-row');
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({
        workspace: { path: '/home/user/projects/agent', nature: 'agent', shortcutCount: 2 },
        meta: { gitBranch: null, lifetimeCostUsd: 0 },
        commands: expect.arrayContaining([expect.objectContaining({ name: 'new' })]),
      });
    });

    it('returns the conversation response before a requested status refresh settles', async () => {
      let releaseRefresh!: () => void;
      const pendingRefresh = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const row = workspaceRow('/home/user/project');
      const fullList = vi.fn(async () => {
        throw new Error('full workspace listing must not run');
      });
      const lazyList = vi.fn(async () => [row]);
      const requestStatusRefresh = vi.fn(() => pendingRefresh);
      const workspaceRegistry = mockWorkspaceRegistry({ list: fullList, listLazy: lazyList, requestStatusRefresh });
      const session = createMockSlot({ id: 'session-1', workspacePath: row.path, eventBuffer: createMockEventBuffer({ replayResult: [] }) });
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

      const command = handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', workspacePath: row.path, id: 'req-async-status' }));
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await Promise.resolve();
      }

      expect(requestStatusRefresh).toHaveBeenCalledOnce();
      expect(findResponse(sent, 'req-async-status')).toMatchObject({ success: true });
      expect(fullList).not.toHaveBeenCalled();

      releaseRefresh();
      await command;
    });

    it('recovers after a requested status refresh rejects', async () => {
      const row = workspaceRow('/home/user/project');
      const requestStatusRefresh = vi.fn().mockRejectedValueOnce(new Error('status unavailable')).mockResolvedValue(undefined);
      const workspaceRegistry = mockWorkspaceRegistry({
        list: async () => {
          throw new Error('full workspace listing must not run');
        },
        listLazy: async () => [row],
        requestStatusRefresh,
      });
      const session = createMockSlot({ id: 'session-1', workspacePath: row.path, eventBuffer: createMockEventBuffer({ replayResult: [] }) });
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', workspacePath: row.path, id: 'req-status-fail' }));
      await Promise.resolve();
      expect(findResponse(sent, 'req-status-fail')).toMatchObject({ success: true });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', workspacePath: row.path, id: 'req-status-retry' }));
      expect(findResponse(sent, 'req-status-retry')).toMatchObject({ success: true });
      expect(requestStatusRefresh).toHaveBeenCalledTimes(2);
    });

    it('sends full_resync when cursor is too old', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
        eventBuffer: createMockEventBuffer({ replayResult: null }),
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-1',
          lastCursor: 0,
          lastReplayId: session.slotState.eventBuffer.replayId,
          id: 'req-4',
        }),
      );

      const resync = findEvents(sent, 'full_resync');
      expect(resync).toHaveLength(1);
      expect(resync[0]).toMatchObject({ conversationId: 'session-1' });

      const resp = findResponse(sent, 'req-4');
      expect(resp!.success).toBe(true);
    });
  });

  function stubDiskReopen(
    conversationManager: WsConversationManager,
    conversations: Map<string, ManagedSlot>,
    options: { workspace: string; file: string; conversationId: string; messages?: MockConversationFixture['messages'] },
  ): void {
    const { workspace, file, conversationId, messages = [] } = options;
    mockConversationManagerFixture(conversationManager).openConversation = async (workspacePath, sessionFilePath) => {
      expect(workspacePath).toBe(workspace);
      expect(sessionFilePath).toBe(file);
      const reopened = createMockSlot({
        id: conversationId,
        workspacePath,
        session: { messages, thinkingLevel: 'off', sessionFile: sessionFilePath },
      });
      conversations.set(conversationId, reopened);
      return conversationId;
    };
  }

  describe('open_conversation — disk-backed reopen', () => {
    it('loads a persisted conversation from disk and sends full_resync when it is not live in memory', async () => {
      const conversations = new Map<string, ManagedSlot>();
      const conversationManager = createMockConversationManager(conversations);
      const reopenedConversationId = 'session-1';

      stubDiskReopen(conversationManager, conversations, {
        workspace: '/home/user/project',
        file: '/tmp/conversation-1.jsonl',
        conversationId: reopenedConversationId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      });

      const conversationRecords = createMockConversationRecords({
        resolveConversationPath: async (_workspacePath: string, conversationId: string) => (conversationId === reopenedConversationId ? '/tmp/conversation-1.jsonl' : undefined),
      });

      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const pushService = createMockPushService();
      const handler = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        conversationRecords,
        ws,
        pushService,
        createMockConversationMetadataStore(),
        'client-1',
        clientRegistry,
      );
      clientRegistry.set('client-1', handler);

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: reopenedConversationId,
          lastCursor: 42,
          id: 'req-disk-reopen',
        }),
      );

      const resync = findEvents(sent, 'full_resync');
      expect(resync).toHaveLength(1);
      expect(resync[0]).toMatchObject({ conversationId: reopenedConversationId });

      const resp = findResponse(sent, 'req-disk-reopen');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({ conversationId: reopenedConversationId, restoreMode: 'disk_full_resync' });
    });

    it('includes the reopened workspace row in the response', async () => {
      const conversations = new Map<string, ManagedSlot>();
      const reopenedConversationId = 'session-1';

      const { handler, sent, conversationManager } = createTestHandler('client-1', {
        conversations,
        conversationRecords: createMockConversationRecords({
          resolveConversationPath: async (_workspacePath: string, conversationId: string) => (conversationId === reopenedConversationId ? '/tmp/conversation-1.jsonl' : undefined),
        }),
        workspaceRegistry: mockWorkspaceRegistry({ list: async () => [workspaceRow('/home/user/projects/hub', { shortcutCount: 3 })] }),
      });
      stubDiskReopen(conversationManager, conversations, { workspace: '/home/user/projects/hub', file: '/tmp/conversation-1.jsonl', conversationId: reopenedConversationId });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/projects/hub',
          conversationId: reopenedConversationId,
          id: 'req-disk-workspace-row',
        }),
      );

      const resp = findResponse(sent, 'req-disk-workspace-row');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({
        workspace: { path: '/home/user/projects/hub', nature: 'code', shortcutCount: 3 },
      });
    });
  });

  describe('open_conversation — ID-only deep-link reopen', () => {
    function stubDeepLinkReopen(conversationManager: WsConversationManager, conversations: Map<string, ManagedSlot>, workspace: string, file: string): void {
      stubDiskReopen(conversationManager, conversations, {
        workspace,
        file,
        conversationId: 'conversation-deep',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      });
    }

    it('finds conversations by ID in task workspaces outside discovery', async () => {
      const path = '/tasks/change';
      const file = '/tmp/conversation-deep.jsonl';
      const { handler, sent, conversationManager, conversations } = createTestHandler('tab', {
        taskWorkspaces: taskService(path),
        repoIndex: mockRepoIndex({
          roots: [],
          runOpenHooks: async () => {
            throw new Error('Task checkouts are not scaffolded by sources');
          },
        }),
        conversationRecords: createMockConversationRecords({
          resolveConversationPath: async (workspace, id) => (workspace === path && id === 'conversation-deep' ? file : undefined),
        }),
      });
      stubDeepLinkReopen(conversationManager, conversations, path, file);
      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'conversation-deep', id: 'task-open' }));
      expect(findResponse(sent, 'task-open')).toMatchObject({
        success: true,
        data: {
          conversationId: 'conversation-deep',
          workspacePath: path,
          workspace: { path, name: 'Improve docs', members: [{ name: 'docs', representation: 'symlink' }] },
        },
      });
    });

    it('does not attach to a different task conversation if the resolved file was replaced', async () => {
      const path = '/tasks/change';
      const file = '/tmp/replaced.jsonl';
      const { handler, sent, conversationManager, conversations } = createTestHandler('tab', {
        taskWorkspaces: taskService(path),
        conversationRecords: createMockConversationRecords({ resolveConversationPath: async (workspace) => (workspace === path ? file : undefined) }),
      });
      stubDeepLinkReopen(conversationManager, conversations, path, file);
      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'requested', id: 'task-open' }));
      expect(findResponse(sent, 'task-open')).toMatchObject({ success: false });
      expect(findEvents(sent, 'full_resync')).toEqual([]);
    });

    it('resolves the workspace but rejects an archived conversation without unarchiving', async () => {
      const conversations = new Map<string, ManagedSlot>();
      const conversationManager = createMockConversationManager(conversations);
      stubDeepLinkReopen(conversationManager, conversations, '/home/user/beta', '/tmp/conversation-deep.jsonl');

      const conversationRecords = createMockConversationRecords({
        resolveConversationPath: async (workspacePath: string, conversationId: string) =>
          workspacePath === '/home/user/beta' && conversationId === 'conversation-deep' ? '/tmp/conversation-deep.jsonl' : undefined,
      });
      const workspaceRegistry = mockWorkspaceRegistry({
        list: async () => [workspaceRow('/home/user/alpha'), workspaceRow('/home/user/beta', { archived: true })],
        listLazy: async () => [workspaceRow('/home/user/alpha'), workspaceRow('/home/user/beta', { archived: true })],
        requestStatusRefresh: async () => {},
      });
      const conversationMetadataStore = createMockConversationMetadataStore(['/tmp/conversation-deep.jsonl']);

      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const handler = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        conversationRecords,
        ws,
        createMockPushService(),
        conversationMetadataStore,
        'client-1',
        clientRegistry,
        undefined,
        undefined,
        workspaceRegistry,
      );
      clientRegistry.set('client-1', handler);

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'conversation-deep', id: 'req-ID-only' }));

      const resp = findResponse(sent, 'req-ID-only');
      expect(resp).toBeDefined();
      expect(resp).toMatchObject({ success: false, error: 'conversation_archived' });
      expect(conversationMetadataStore.isArchived('/tmp/conversation-deep.jsonl')).toBe(true);
      expect(findEvents(sent, 'conversation_archived')).toEqual([]);
      expect(conversations.size).toBe(0);
    });

    it('responds conversation_not_found when no known workspace holds the conversation', async () => {
      const conversationManager = createMockConversationManager(new Map());
      const workspaceRegistry = mockWorkspaceRegistry({
        list: async () => [workspaceRow('/home/user/alpha'), workspaceRow('/home/user/beta')],
        listLazy: async () => [workspaceRow('/home/user/alpha'), workspaceRow('/home/user/beta')],
        requestStatusRefresh: async () => {},
      });

      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const handler = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        createMockConversationRecords(),
        ws,
        createMockPushService(),
        createMockConversationMetadataStore(),
        'client-1',
        clientRegistry,
        undefined,
        undefined,
        workspaceRegistry,
      );
      clientRegistry.set('client-1', handler);

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'ghost-session', id: 'req-ID-only-miss' }));

      const resp = findResponse(sent, 'req-ID-only-miss');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('conversation_not_found');
    });

    it('rejects creating a new conversation without a workspacePath', async () => {
      const { handler, sent } = createTestHandler('client-1');

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'req-no-workspace' }));

      const resp = findResponse(sent, 'req-no-workspace');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('workspace_required');
    });
  });

  describe('kill_conflicting_conversations', () => {
    it('closes specified conversations and responds with success', async () => {
      const targetConversation = createMockSlot({
        id: 'target-session',
        connectedClientId: 'other-client',
      });

      const conversations = new Map([['target-session', targetConversation]]);
      const clientRegistry: ClientRegistry = new Map();

      const _otherCtx = createTestHandler('other-client', { conversations, clientRegistry });
      const myCtx = createTestHandler('my-client', { conversations, clientRegistry });

      await myCtx.handler.handleMessage(
        JSON.stringify({
          type: 'kill_conflicting_conversations',
          conversationIds: ['target-session'],
          id: 'req-13',
        }),
      );

      const resp = findResponse(myCtx.sent, 'req-13');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
    });

    it('sends conversation_closed with reason killed to owning client', async () => {
      const targetConversation = createMockSlot({
        id: 'target-session',
        connectedClientId: 'other-client',
      });

      const conversations = new Map([['target-session', targetConversation]]);
      const clientRegistry: ClientRegistry = new Map();

      const otherCtx = createTestHandler('other-client', { conversations, clientRegistry });
      const myCtx = createTestHandler('my-client', { conversations, clientRegistry });

      await myCtx.handler.handleMessage(
        JSON.stringify({
          type: 'kill_conflicting_conversations',
          conversationIds: ['target-session'],
          id: 'req-14',
        }),
      );

      const closedEvents = findEvents(otherCtx.sent, 'conversation_closed');
      expect(closedEvents).toHaveLength(1);
      expect(closedEvents[0]).toMatchObject({ conversationId: 'target-session' });
      expect(closedEvents[0]).toMatchObject({ reason: 'killed' });
    });

    it('closes multiple conversations at once', async () => {
      const conversation1 = createMockSlot({
        id: 'conversation-a',
        connectedClientId: 'other-client',
      });
      const conversation2 = createMockSlot({
        id: 'conversation-b',
        connectedClientId: 'other-client',
      });

      const conversations = new Map([
        ['conversation-a', conversation1],
        ['conversation-b', conversation2],
      ]);
      const clientRegistry: ClientRegistry = new Map();

      const otherCtx = createTestHandler('other-client', { conversations, clientRegistry });
      const myCtx = createTestHandler('my-client', { conversations, clientRegistry });

      await myCtx.handler.handleMessage(
        JSON.stringify({
          type: 'kill_conflicting_conversations',
          conversationIds: ['conversation-a', 'conversation-b'],
          id: 'req-15',
        }),
      );

      const resp = findResponse(myCtx.sent, 'req-15');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);

      const closedEvents = findEvents(otherCtx.sent, 'conversation_closed');
      expect(closedEvents).toHaveLength(2);

      const closedConversationIds = closedEvents.map((e: any) => e.conversationId).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      expect(closedConversationIds).toEqual(['conversation-a', 'conversation-b']);

      for (const event of closedEvents) {
        expect(event).toMatchObject({ reason: 'killed' });
      }
    });

    it('handles killing conversations whose client is no longer connected', async () => {
      const targetConversation = createMockSlot({
        id: 'orphaned-session',
        connectedClientId: 'gone-client',
      });

      const conversations = new Map([['orphaned-session', targetConversation]]);
      const clientRegistry: ClientRegistry = new Map();

      const myCtx = createTestHandler('my-client', { conversations, clientRegistry });

      await myCtx.handler.handleMessage(
        JSON.stringify({
          type: 'kill_conflicting_conversations',
          conversationIds: ['orphaned-session'],
          id: 'req-16',
        }),
      );

      const resp = findResponse(myCtx.sent, 'req-16');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
    });

    it('ignores nonexistent conversation IDs without failing', async () => {
      const conversations = new Map<string, ManagedSlot>();
      const clientRegistry: ClientRegistry = new Map();

      const myCtx = createTestHandler('my-client', { conversations, clientRegistry });

      await myCtx.handler.handleMessage(
        JSON.stringify({
          type: 'kill_conflicting_conversations',
          conversationIds: ['does-not-exist'],
          id: 'req-17',
        }),
      );

      const resp = findResponse(myCtx.sent, 'req-17');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
    });
  });

  describe('list_conversations — live status', () => {
    it('annotates active conversations with liveStatus', async () => {
      const myConversation = createMockSlot({
        id: 'my-session',
        connectedClientId: 'my-client',
        status: 'working',
      });
      const otherConversation = createMockSlot({
        id: 'other-session',
        connectedClientId: 'other-client',
        status: 'idle',
      });

      const conversations = new Map([
        ['my-session', myConversation],
        ['other-session', otherConversation],
      ]);

      const conversationRecords = mockConversationRecords({
        listConversationRecords: async (_workspacePath: string) => [
          {
            path: '/tmp/file-conversation-a.jsonl',
            id: 'file-conversation-a',
            cwd: '/home/user/project',
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 5,
            firstMessage: 'Hello',
            allMessagesText: 'Hello',
          },
          {
            path: '/tmp/file-conversation-b.jsonl',
            id: 'file-conversation-b',
            cwd: '/home/user/project',
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 3,
            firstMessage: '',
            allMessagesText: '',
          },
        ],
      });

      const clientRegistry: ClientRegistry = new Map();
      const { handler, sent } = createTestHandler('my-client', {
        conversations,
        clientRegistry,
        conversationRecords,
      });

      await handler.handleMessage(
        JSON.stringify({
          type: 'list_conversations',
          workspacePath: '/home/user/project',
          id: 'req-list',
        }),
      );

      const resp = findResponse(sent, 'req-list');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);

      const listedConversations = conversationListFromResponseData(resp!.data);
      // 2 from disk records + 2 active in-memory (different IDs) = 4
      expect(listedConversations).toHaveLength(4);

      for (const s of listedConversations) {
        expect(s).toHaveProperty('liveStatus');
      }
    });

    it.each([
      { scenario: 'working for the requesting client', connectedClientId: 'my-client', status: 'working' },
      { scenario: 'idle for another client', connectedClientId: 'other-client', status: 'idle' },
      { scenario: 'not live in memory', connectedClientId: null, status: null },
    ] as const)('lists liveStatus when a session is $scenario', async ({ connectedClientId, status }) => {
      const workspacePath = '/home/user/project';
      const conversationId = 'conversation-a';
      const conversations = new Map<string, ManagedSlot>();
      if (status !== null) {
        conversations.set(conversationId, createMockSlot({ id: conversationId, workspacePath, connectedClientId, status }));
      }
      const conversationRecords = mockConversationRecords({
        listConversationRecords: async () => [
          {
            path: '/tmp/conversation-a.jsonl',
            id: conversationId,
            cwd: workspacePath,
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 5,
            firstMessage: '',
            allMessagesText: '',
          },
        ],
      });
      const { handler, sent } = createTestHandler('my-client', { conversations, conversationRecords });

      await handler.handleMessage(JSON.stringify({ type: 'list_conversations', workspacePath, id: 'req-list' }));

      const resp = findResponse(sent, 'req-list');
      expect(resp).toMatchObject({ success: true });
      expect(conversationListFromResponseData(resp!.data)).toMatchObject([{ id: conversationId, liveStatus: status }]);
    });
  });

  describe('archive_conversation and archived listings', () => {
    it('hides archived conversations from list_conversations by default', async () => {
      const conversationRecords = mockConversationRecords({
        listConversationRecords: async () => [
          {
            path: '/tmp/visible.jsonl',
            id: 'visible',
            cwd: '/home/user/project',
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 1,
            firstMessage: '',
            allMessagesText: '',
          },
          {
            path: '/tmp/archived.jsonl',
            id: 'archived',
            cwd: '/home/user/project',
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 2,
            firstMessage: '',
            allMessagesText: '',
          },
        ],
      });

      const { handler, sent } = createTestHandler('client-1', {
        conversationRecords,
        conversationMetadataStore: createMockConversationMetadataStore(['/tmp/archived.jsonl']),
      });

      await handler.handleMessage(JSON.stringify({ type: 'list_conversations', workspacePath: '/home/user/project', id: 'req-archived-default' }));

      expect(findResponse(sent, 'req-archived-default')!.data).toMatchObject({ conversations: [expect.objectContaining({ id: 'visible', archived: false })] });
    });

    it('includes archived conversations when includeArchived=true', async () => {
      const conversationRecords = mockConversationRecords({
        listConversationRecords: async () => [
          {
            path: '/tmp/archived.jsonl',
            id: 'archived',
            cwd: '/home/user/project',
            name: undefined,
            created: new Date('2025-01-01T00:00:00.000Z'),
            modified: new Date('2025-01-02T00:00:00.000Z'),
            messageCount: 2,
            firstMessage: '',
            allMessagesText: '',
          },
        ],
      });

      const { handler, sent } = createTestHandler('client-1', {
        conversationRecords,
        conversationMetadataStore: createMockConversationMetadataStore(['/tmp/archived.jsonl']),
      });

      await handler.handleMessage(JSON.stringify({ type: 'list_conversations', workspacePath: '/home/user/project', includeArchived: true, id: 'req-archived-all' }));

      expect(findResponse(sent, 'req-archived-all')!.data).toMatchObject({ conversations: [expect.objectContaining({ id: 'archived', archived: true })] });
    });

    it('only stops background work on an explicit single-conversation archive', async () => {
      const slot = createMockSlot({ status: 'working' });
      const abort = vi.fn(async () => {});
      const file = '/tmp/background.jsonl';
      Object.assign(mockConversationFixture(slot), { sessionFile: file, abort });
      const conversations = new Map([[slot.slotState.id, slot]]);
      const conversationMetadataStore = createMockConversationMetadataStore();
      const { handler, sent, conversationManager } = createTestHandler('client-1', { conversations, conversationMetadataStore });
      conversationManager.canArchive = () => false;
      const command = { type: 'archive_conversation', workspacePath: slot.workspacePath, conversationIds: [slot.slotState.id], archived: true };
      await handler.handleMessage(JSON.stringify({ ...command, id: 'ordinary' }));
      await handler.handleMessage(JSON.stringify({ ...command, abort: true, conversationIds: [...command.conversationIds, 'other'], id: 'batch' }));
      expect(findResponse(sent, 'ordinary')?.success).toBe(false);
      expect(findResponse(sent, 'batch')?.success).toBe(false);
      expect(abort).not.toHaveBeenCalled();
      await handler.handleMessage(JSON.stringify({ ...command, abort: true, id: 'stop' }));
      expect(findResponse(sent, 'stop')).toMatchObject({ success: true });
      expect(abort).toHaveBeenCalledOnce();
      expect(conversations.size).toBe(0);
      expect(conversationMetadataStore.isArchived(file)).toBe(true);
    });

    it('archives a conversation and broadcasts conversation_archived', async () => {
      const conversationRecords = createMockConversationRecords({
        resolveConversationPath: async () => '/tmp/archive-me.jsonl',
      });
      const conversationMetadataStore = createMockConversationMetadataStore();
      const { handler, sent } = createTestHandler('client-1', { conversationRecords, conversationMetadataStore });

      await handler.handleMessage(
        JSON.stringify({ type: 'archive_conversation', workspacePath: '/home/user/project', conversationIds: ['archive-me'], archived: true, id: 'req-archive' }),
      );

      expect(conversationMetadataStore.isArchived('/tmp/archive-me.jsonl')).toBe(true);
      expect(findEvents(sent, 'conversation_archived')).toEqual([
        {
          type: 'conversation_archived',
          conversationId: 'archive-me',
          workspacePath: '/home/user/project',
          archived: true,
        },
      ]);
    });

    it('rejects opening a persisted archived conversation without clearing its archive flag', async () => {
      const reopenedConversationId = 'archived-session';
      const sessionPath = '/tmp/archived-session.jsonl';
      const conversations = new Map<string, ManagedSlot>();
      const conversationManager = createMockConversationManager(conversations);
      const conversationRecords = createMockConversationRecords({
        resolveConversationPath: async () => sessionPath,
      });
      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const pushService = createMockPushService();
      const conversationMetadataStore = createMockConversationMetadataStore([sessionPath]);
      const handler = new WsHandler('/srv/manager-home', conversationManager, conversationRecords, ws, pushService, conversationMetadataStore, 'client-1', clientRegistry);
      clientRegistry.set('client-1', handler);

      await handler.handleMessage(
        JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/project', conversationId: reopenedConversationId, id: 'req-open-archived' }),
      );

      expect(conversationMetadataStore.isArchived(sessionPath)).toBe(true);
      const response = findResponse(sent, 'req-open-archived');
      expect(response).toMatchObject({ success: false, error: 'conversation_archived' });
    });
  });

  describe('open_conversation — catch-up replay after claimConversation', () => {
    it('delivers live tool updates and queued drafts after the snapshot', async () => {
      const slot = createMockSlot({ id: 'session-1', eventBuffer: new EventBuffer(32) });
      mockConversationFixture(slot).state = { streamingMessage: undefined, pendingToolCalls: new Set(['tool-1']) };
      mockConversationFixture(slot).bindExtensions = async () => {
        sendSlotEvent(slot, { type: 'tool_execution_update', conversationId: 'session-1', cursor: 0, toolCallId: 'tool-1', content: 'still running' });
        slot.slotState.interaction.queueOwnership.holdDrafts('client-1', { steering: ['my draft'], followUp: [] });
        slot.conversationSurface?.restoreQueuedDrafts('client-1');
      };
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['session-1', slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', id: 'open' }));

      const snapshot = sent.findIndex((event) => 'type' in event && event.type === 'full_resync');
      const batch = sent.findIndex((event) => 'type' in event && event.type === 'event_batch');
      const drafts = sent.findIndex((event) => 'type' in event && event.type === 'queued_drafts_restored');
      expect(snapshot).toBeGreaterThanOrEqual(0);
      expect(batch).toBeGreaterThan(snapshot);
      expect(drafts).toBeGreaterThan(snapshot);
      expect(findEvents(sent, 'event_batch').flatMap((event) => event.events)).toContainEqual(
        expect.objectContaining({ type: 'tool_execution_update', toolCallId: 'tool-1', content: 'still running' }),
      );
      expect(findEvents(sent, 'queued_drafts_restored')).toEqual([expect.objectContaining({ steering: ['my draft'], followUp: [] })]);
      expect(findResponse(sent, 'open')).toMatchObject({ success: true });
    });

    it('includes messages completed while the observer attaches', async () => {
      const eventBuffer = new EventBuffer(32);
      eventBuffer.onEvent({ type: 'agent_start' }, 'session-1', () => {});
      const slot = createMockSlot({ id: 'session-1', eventBuffer });
      mockConversationFixture(slot).bindExtensions = async () =>
        eventBuffer.onEvent(
          {
            type: 'message_end',
            message: { role: 'user', content: [{ type: 'text', text: 'during attach' }], timestamp: 1 },
          },
          'session-1',
          (event) => sendSlotEvent(slot, event),
        );
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['session-1', slot]]) });
      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId: 'session-1', lastCursor: 0, lastReplayId: eventBuffer.replayId, id: 'req-catchup' }));
      const delivered = sent.flatMap((event) => ('type' in event && event.type === 'buffered_events' ? event.events : [event]));
      expect(delivered).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({ content: [{ type: 'text', text: 'during attach' }] }) }));
      expect(findResponse(sent, 'req-catchup')).toMatchObject({ success: true });
    });

    it('does not replay events that were already delivered live during claimConversation', async () => {
      // Real buffer so the two replay calls see true cursor ranges.
      const eventBuffer = new EventBuffer(64);
      // History the reconnecting client already holds (cursor 1).
      eventBuffer.onEvent({ type: 'agent_start' }, 'session-1', () => {});

      const slot = createMockSlot({ id: 'session-1', eventBuffer });
      // Extensions bind during claimConversation. The agent consumes the in-flight
      // prompt inside that window, so the user message fans out live to the
      // just-attached observer — the same sendSlotEvent path the production
      // subscription uses.
      mockConversationFixture(slot).bindExtensions = async () => {
        const sendLive = (e: PimoteConversationEvent) => sendSlotEvent(slot, e);
        const messageStart = { type: 'message_start', message: { role: 'user', content: [] } } satisfies IncomingSdkEvent;
        const messageEnd = { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } satisfies IncomingSdkEvent;
        eventBuffer.onEvent(messageStart, 'session-1', sendLive);
        eventBuffer.onEvent(messageEnd, 'session-1', sendLive);
      };

      const conversations = new Map([['session-1', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-1',
          lastCursor: 0,
          lastReplayId: eventBuffer.replayId,
          id: 'req-live-during-claim',
        }),
      );

      const delivered = sent.flatMap((event) => ('type' in event && event.type === 'buffered_events' ? event.events : [event]));
      const userMessages = delivered.filter((event: any) => event.type === 'message_end' && event.message.role === 'user');
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0].message.content).toEqual([{ type: 'text', text: 'hello' }]);
    });
  });

  describe('view_conversation — download snapshot', () => {
    it('sends the viewed conversation pending-download snapshot without treating it as a new offer', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1', downloads: [pendingDownload] });
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'view_conversation', conversationId: 'session-1', id: 'req-view-downloads' }));

      expect(findEvents(sent, 'download_update')).toEqual([
        {
          type: 'download_update',
          conversationId: 'session-1',
          cause: 'restored',
          downloads: [pendingDownload],
        },
      ]);
    });
  });

  describe('cleanup', () => {
    it('detaches this client observer from managed slots', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });

      const conversations = new Map([['session-1', session]]);
      const { handler } = createTestHandler('client-1', { conversations });
      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/project', conversationId: 'session-1' }));
      handler.cleanup();

      expect(session.observers.has('client-1')).toBe(false);
    });

    it('clears viewedConversationId', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
        eventBuffer: createMockEventBuffer({ replayResult: [] }),
      });

      const conversations = new Map([['session-1', session]]);
      const { handler } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'view_conversation',
          conversationId: 'session-1',
          id: 'req-view',
        }),
      );

      expect(handler.getViewedConversationId()).toBe('session-1');

      handler.cleanup();

      expect(handler.getViewedConversationId()).toBeNull();
    });
  });

  describe('dequeue_steering', () => {
    it('responds with conversation not found when conversationId does not exist', async () => {
      const { handler, sent } = createTestHandler('client-1');

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          conversationId: 'nonexistent',
          id: 'req-dequeue-1',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-1');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toContain('not found');
    });

    it('responds with error when conversationId is missing', async () => {
      const { handler, sent } = createTestHandler('client-1');

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          id: 'req-dequeue-2',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-2');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toContain('conversationId');
    });

    it('returns empty arrays when no messages are queued', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          conversationId: 'session-1',
          id: 'req-dequeue-3',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-3');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toEqual({ steering: [], followUp: [] });
    });

    it('returns queued steering and follow-up messages from clearQueue', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });
      mockConversationFixture(session).clearQueue = () => ({
        steering: ['fix the bug', 'also update tests'],
        followUp: ['then deploy'],
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          conversationId: 'session-1',
          id: 'req-dequeue-4',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-4');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toEqual({
        steering: ['fix the bug', 'also update tests'],
        followUp: ['then deploy'],
      });
    });

    it('removes only the newest matching steering entry when message is set and requeues the rest', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });
      const prompts: Array<{ text: string; options?: Record<string, unknown> }> = [];
      mockConversationFixture(session).clearQueue = () => ({
        steering: ['queued one', 'queued two'],
        followUp: ['later thing'],
      });
      mockConversationFixture(session).prompt = (text: string, options?: Record<string, unknown>) => {
        prompts.push({ text, options });
        return Promise.resolve();
      };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          conversationId: 'session-1',
          message: 'queued two',
          id: 'req-dequeue-5',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-5');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toEqual({ steering: ['queued two'], followUp: [] });
      expect(prompts).toEqual([
        { text: 'queued one', options: { streamingBehavior: 'steer' } },
        { text: 'later thing', options: { streamingBehavior: 'followUp' } },
      ]);
    });

    it('returns empty steering when no queued entry matches the requested message', async () => {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });
      const prompts: Array<{ text: string; options?: Record<string, unknown> }> = [];
      mockConversationFixture(session).clearQueue = () => ({ steering: ['queued one'], followUp: [] });
      mockConversationFixture(session).prompt = (text: string, options?: Record<string, unknown>) => {
        prompts.push({ text, options });
        return Promise.resolve();
      };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'dequeue_steering',
          conversationId: 'session-1',
          message: 'missing',
          id: 'req-dequeue-6',
        }),
      );

      const resp = findResponse(sent, 'req-dequeue-6');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toEqual({ steering: [], followUp: [] });
      expect(prompts).toEqual([{ text: 'queued one', options: { streamingBehavior: 'steer' } }]);
    });
  });

  describe('handleConversationReset — conversation replacement via extension commands', () => {
    it('sends conversation_replaced and broadcasts sidebar updates when conversation ID changes', async () => {
      let capturedOnReset: (() => Promise<void>) | undefined;
      const mockAgentSession = {
        sessionId: 'old-session',
        subscribe: () => () => {},
        dispose: () => {},
        messages: [],
        model: null,
        thinkingLevel: 'default',
        getAvailableThinkingLevels: () => [],
        isStreaming: false,
        state: { streamingMessage: undefined, pendingToolCalls: new Set<string>() },
        isCompacting: false,
        sessionFile: undefined,
        sessionName: undefined,
        autoCompactionEnabled: false,
        bindExtensions: async (bindings: any) => {
          if (bindings.commandContextActions) {
            capturedOnReset = async () => {
              mockAgentSession.sessionId = 'new-session';
              await bindings.commandContextActions.newSession();
            };
          }
        },
        modelRuntime: { getAvailable: async () => [] },
        resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
        promptTemplates: [],
        clearQueue: () => ({ steering: [], followUp: [] }),
        navigateTree: async () => ({ cancelled: false }),
        sessionManager: { buildContextEntries: () => [], getBranch: () => [], getEntries: () => [] },
      };

      const slot = createMockSlot({
        id: 'old-session',
        session: mockAgentSession,
        connectedClientId: null,
      });
      // Wire the runtime to support newSession
      mockRuntimeFixture(slot).newSession = async () => {
        mockAgentSession.sessionId = 'new-session';
        await mockRuntimeFixture(slot).rebind?.();
        return { cancelled: false };
      };

      const conversations = new Map([['old-session', slot]]);
      const conversationManager = createMockConversationManager(conversations);

      // Only the slot ID changes in this fixture.
      mockConversationManagerFixture(conversationManager).rebuildSlotState = (s: ManagedSlot) => {
        s.slotState = { ...s.slotState, id: s.runtime.session.sessionId };
      };

      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const conversationRecords = createMockConversationRecords();
      const pushService = createMockPushService();

      const handler = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        conversationRecords,
        ws,
        pushService,
        createMockConversationMetadataStore(),
        'my-client',
        clientRegistry,
      );
      clientRegistry.set('my-client', handler);

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'old-session',
          id: 'req-open',
        }),
      );

      sent.length = 0;

      expect(capturedOnReset).toBeDefined();
      await capturedOnReset!();

      const replaced = findEvents(sent, 'conversation_replaced');
      expect(replaced).toHaveLength(1);
      expect(replaced[0]).toMatchObject({ oldConversationId: 'old-session' });
      expect(replaced[0]).toMatchObject({ newConversationId: 'new-session' });
      expect(replaced[0]).toMatchObject({ workspace: { path: '/home/user/project' } });
      // Unlisted cwd: the fallback row is the classified basename with plain defaults.
      expect(replaced[0]).toMatchObject({
        workspace: {
          name: 'project',
          nature: 'code',
          shortcutCount: 0,
          favorite: false,
          archived: false,
          tags: [],
          missing: false,
          activeConversationCount: 1,
          externalProcessCount: 0,
        },
      });

      const stateChanges = findEvents(sent, 'conversation_state_changed');
      const oldChange = stateChanges.find((event) => 'conversationId' in event && event.conversationId === 'old-session');
      const newChange = stateChanges.find((event) => 'conversationId' in event && event.conversationId === 'new-session');
      expect(oldChange).toBeDefined();
      expect(newChange).toBeDefined();
      expect(oldChange).toMatchObject({ liveStatus: null });

      expect(conversations.has('old-session')).toBe(false);
      expect(conversations.has('new-session')).toBe(true);
    });

    it('reconciles the conversation map even when the slot has no owner (#6a — no phantom)', async () => {
      // A reset with no observer must still re-key the conversation map.
      const mockAgentSession = {
        subscribe: () => () => {},
        dispose: () => {},
        messages: [],
        model: null,
        sessionId: 'orphan-old',
        bindExtensions: async () => {},
        clearQueue: () => ({ steering: [], followUp: [] }),
        sessionManager: { buildContextEntries: () => [], getBranch: () => [], getEntries: () => [] },
      };
      const slot = createMockSlot({ id: 'orphan-old', session: mockAgentSession, connectedClientId: null });
      mockRuntimeFixture(slot).newSession = async () => {
        mockAgentSession.sessionId = 'orphan-new';
        await mockRuntimeFixture(slot).rebind?.();
        return { cancelled: false };
      };
      const conversations = new Map([['orphan-old', slot]]);
      const { handler } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'new_conversation', conversationId: 'orphan-old', id: 'req-ns' }));

      expect(conversations.has('orphan-old')).toBe(false);
      expect(conversations.has('orphan-new')).toBe(true);
    });

    it('sends full_resync (not conversation_replaced) when conversation ID stays the same (navigateTree)', async () => {
      let capturedBindings: any;
      const mockAgentSession = {
        sessionId: 'same-session',
        subscribe: () => () => {},
        dispose: () => {},
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        model: { provider: 'test', id: 'test-model', name: 'Test' },
        thinkingLevel: 'default',
        getAvailableThinkingLevels: () => [],
        isStreaming: false,
        state: { streamingMessage: undefined, pendingToolCalls: new Set<string>() },
        isCompacting: false,
        sessionFile: '/tmp/session.json',
        sessionName: undefined,
        autoCompactionEnabled: false,
        bindExtensions: async (bindings: any) => {
          capturedBindings = bindings;
        },
        modelRuntime: { getAvailable: async () => [] },
        resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
        promptTemplates: [],
        clearQueue: () => ({ steering: [], followUp: [] }),
        navigateTree: async () => ({ cancelled: false }),
        sessionManager: { buildContextEntries: () => [], getBranch: () => [], getEntries: () => [] },
      };

      const slot = createMockSlot({
        id: 'same-session',
        session: mockAgentSession,
        connectedClientId: null,
      });

      const conversations = new Map([['same-session', slot]]);
      const conversationManager = createMockConversationManager(conversations);

      const clientRegistry: ClientRegistry = new Map();
      const { ws, sent } = createMockWs();
      const conversationRecords = createMockConversationRecords();
      const pushService = createMockPushService();

      const handler = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        conversationRecords,
        ws,
        pushService,
        createMockConversationMetadataStore(),
        'my-client',
        clientRegistry,
      );
      clientRegistry.set('my-client', handler);

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'same-session',
          id: 'req-open',
        }),
      );

      sent.length = 0;

      await capturedBindings.commandContextActions.navigateTree('entry-123');

      const replaced = findEvents(sent, 'conversation_replaced');
      expect(replaced).toHaveLength(0);

      const resync = findEvents(sent, 'full_resync');
      expect(resync).toHaveLength(1);
      expect(resync[0]).toMatchObject({ conversationId: 'same-session' });
    });
  });

  describe('reload prompt', () => {
    it('awaits global Pimote reload before reloading the current Pi session', async () => {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let globalReady = false;
      let piSawGlobalReady = false;
      const slot = createMockSlot({ id: 'conversation-reload', connectedClientId: 'client-1' });
      mockConversationFixture(slot).reload = async () => {
        piSawGlobalReady = globalReady;
      };
      const { handler, sent } = createTestHandler('client-1', {
        conversations: new Map([['conversation-reload', slot]]),
        reloadPimoteExtensions: async () => {
          started();
          await gate;
          globalReady = true;
        },
      });
      const handling = handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'conversation-reload', message: '/reload', id: 'global-reload' }));
      await entered;
      expect(findResponse(sent, 'global-reload')).toBeUndefined();
      release();
      await handling;
      expect(piSawGlobalReady).toBe(true);
      expect(findResponse(sent, 'global-reload')?.success).toBe(true);
    });

    it('defers a reload that arrives during a run until the conversation is idle', async () => {
      let releaseIdle: (() => void) | undefined;
      const slot = createMockSlot({ id: 'conversation-reload', connectedClientId: 'client-1' });
      const session = mockConversationFixture(slot);
      session.isStreaming = true;
      session.waitForIdle = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseIdle = resolve;
          }),
      );
      session.reload = vi.fn(async () => {});
      const reloadPimoteExtensions = vi.fn(async () => {});
      const { handler, sent } = createTestHandler('client-1', {
        conversations: new Map([['conversation-reload', slot]]),
        reloadPimoteExtensions,
      });

      await handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'conversation-reload', message: '/reload', id: 'deferred-reload' }));

      expect(findResponse(sent, 'deferred-reload')?.success).toBe(true);
      expect(reloadPimoteExtensions).not.toHaveBeenCalled();
      expect(session.reload).not.toHaveBeenCalled();

      session.isStreaming = false;
      releaseIdle!();

      await vi.waitFor(() => expect(session.reload).toHaveBeenCalledOnce());
      expect(reloadPimoteExtensions).toHaveBeenCalledOnce();
      expect(findEvents(sent, 'full_resync')).toHaveLength(1);
    });

    it('waits for reload and sends a full resync with refreshed thinking levels', async () => {
      let finishReload: (() => void) | undefined;
      const reload = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishReload = resolve;
          }),
      );
      const slot = createMockSlot({ id: 'conversation-reload', connectedClientId: 'client-1' });
      mockConversationFixture(slot).reload = reload;
      mockConversationFixture(slot).model = { provider: 'genetec-openai-responses', id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' };
      mockConversationFixture(slot).thinkingLevel = 'high';
      mockConversationFixture(slot).getAvailableThinkingLevels = () => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

      const conversations = new Map([['conversation-reload', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });
      const handling = handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'conversation-reload', message: '/reload', id: 'req-reload' }));

      await Promise.resolve();
      expect(reload).toHaveBeenCalledOnce();
      expect(findResponse(sent, 'req-reload')).toBeUndefined();

      finishReload!();
      await handling;

      const resync = findEvents(sent, 'full_resync');
      expect(resync).toHaveLength(1);
      expect(resync[0]).toMatchObject({ state: { availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } });
      expect(findResponse(sent, 'req-reload')!.success).toBe(true);
    });

    it('publishes the refreshed command list after reload', async () => {
      let skills: Array<{ name: string; description: string }> = [];
      const slot = createMockSlot({ id: 'conversation-reload', connectedClientId: 'client-1' });
      mockConversationFixture(slot).reload = vi.fn(async () => {
        skills = [{ name: 'fresh-skill', description: 'Fresh skill' }];
      });
      mockConversationFixture(slot).resourceLoader = {
        getSkills: () => ({
          skills: skills.map((skill) => ({ ...skill, filePath: '/fake', baseDir: '/fake', source: 'test', disableModelInvocation: false })),
          diagnostics: [],
        }),
      };

      const conversations = new Map([['conversation-reload', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'conversation-reload', message: '/reload', id: 'req-reload-commands' }));

      const updates = findEvents(sent, 'conversation_commands_changed');
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: 'skill:fresh-skill', description: 'Fresh skill' })]) });
    });
  });

  describe('fork command', () => {
    it('responds with error when entryId is missing', async () => {
      const session = createMockSlot({ id: 'conversation-fork', connectedClientId: 'client-1' });
      const conversations = new Map([['conversation-fork', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'fork', conversationId: 'conversation-fork', id: 'req-fork-no-entry' }));

      const resp = findResponse(sent, 'req-fork-no-entry');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(false);
      expect(resp!.error).toContain('entryId');
    });

    it.each([undefined, '/worktrees/feature'])('opens a separate conversation for the requesting user (%s)', async (workspacePath) => {
      const dir = mkdtempSync(join(tmpdir(), 'pimote-fork-profile-'));
      try {
        const userProfiles = new UserProfiles(join(dir, 'profiles.json'));
        await userProfiles.load();
        const original = createMockSlot({ id: 'original', connectedClientId: 'alice-tab' });
        const conversations = new Map([['original', original]]);
        const clientRegistry: ClientRegistry = new Map();
        const options = { conversations, clientRegistry, userProfiles };
        const alice = createTestHandler('alice-tab', { ...options, user: 'alice' });
        const secondTab = createTestHandler('alice-other', { ...options, user: 'alice' });
        const bob = createTestHandler('bob-tab', { ...options, user: 'bob' });
        const destination = workspacePath ?? original.workspacePath;
        for (const user of ['alice', 'bob']) {
          await userProfiles.link(user, { conversationId: 'original', workspacePath: original.workspacePath });
        }
        alice.conversationManager.forkConversation = async (_slot, _entryId, target) => {
          conversations.set('forked', createMockSlot({ id: 'forked', workspacePath: target }));
          return { cancelled: false, conversationId: 'forked', selectedText: 'Selected prompt' };
        };

        await alice.handler.handleMessage(JSON.stringify({ type: 'fork', conversationId: 'original', entryId: 'prompt', workspacePath, id: 'fork' }));

        expect(findResponse(alice.sent, 'fork')).toMatchObject({
          success: true,
          data: { conversationId: 'forked', workspacePath: destination, selectedText: 'Selected prompt' },
        });
        expect(findEvents(alice.sent, 'full_resync')).toContainEqual(expect.objectContaining({ conversationId: 'forked' }));
        expect(conversations.get('original')).toBe(original);
        expect(userProfiles.get('alice').map((item) => item.conversationId)).toEqual(expect.arrayContaining(['original', 'forked']));
        expect(userProfiles.get('bob').map((item) => item.conversationId)).toEqual(['original']);
        expect(findEvents(secondTab.sent, 'conversation_opened')).toMatchObject([{ conversationId: 'forked' }]);
        expect(findEvents(bob.sent, 'conversation_opened')).toHaveLength(0);
        expect(findEvents(bob.sent, 'conversation_replaced')).toHaveLength(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('leaves the original open when the fork is cancelled', async () => {
      const slot = createMockSlot({ id: 'original', connectedClientId: 'client-1' });
      const conversations = new Map([['original', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'fork', conversationId: 'original', entryId: 'prompt', id: 'fork' }));

      expect(findResponse(sent, 'fork')).toMatchObject({ success: true, data: { cancelled: true } });
      expect([...conversations.keys()]).toEqual(['original']);
      expect(findEvents(sent, 'conversation_replaced')).toHaveLength(0);
    });
  });

  describe('tree navigation interfaces', () => {
    it('maps full conversation text for message nodes and omits it for non-message nodes', () => {
      const tree: Parameters<typeof mapTreeNodes>[0] = [
        {
          entry: {
            id: 'entry-user',
            type: 'message',
            message: {
              role: 'user',
              content: [
                { type: 'text', text: 'First instruction.' },
                { type: 'thinking', text: 'Not part of the conversation.' },
                { type: 'text', text: 'Follow-up instruction.' },
              ],
            },
            timestamp: '2026-04-11T12:00:00.000Z',
          },
          children: [
            {
              entry: {
                id: 'entry-summary',
                type: 'branch_summary',
                summary: 'An abandoned branch summary',
                timestamp: '2026-04-11T12:01:00.000Z',
              },
              children: [],
            },
          ],
        },
      ];

      const mapped = mapTreeNodes(tree);

      expect(mapped[0].conversationText).toBe('First instruction.\n\nFollow-up instruction.');
      expect(mapped[0].children[0]).not.toHaveProperty('conversationText');
    });

    it('serializes conversation text in direct tree responses', () => {
      const tree: Array<PimoteTreeNode> = [
        {
          id: 'entry-assistant',
          type: 'message',
          role: 'assistant',
          preview: 'A short preview',
          conversationText: 'The complete assistant response.',
          timestamp: '2026-04-11T12:00:00.000Z',
          children: [],
        },
      ];

      expect(JSON.parse(serializeTreeResponse('req-tree-text', tree, 'entry-assistant'))).toMatchObject({
        data: { tree: [{ conversationText: 'The complete assistant response.' }] },
      });
    });

    it('maps deeply nested trees without overflowing the call stack', () => {
      const root: TestConversationTreeNode = {
        entry: {
          id: 'entry-0',
          type: 'message',
          message: { role: 'user', content: [{ type: 'text', text: 'root' }] },
          timestamp: '2026-04-11T12:00:00.000Z',
        },
        children: [],
      };
      let parent = root;
      for (let i = 1; i < 5000; i += 1) {
        const child: TestConversationTreeNode = {
          entry: {
            id: `entry-${i}`,
            type: 'message',
            message: { role: 'assistant', content: [{ type: 'text', text: `node ${i}` }] },
            timestamp: '2026-04-11T12:00:00.000Z',
          },
          children: [],
        };
        parent.children = [child];
        parent = child;
      }

      const mapped = mapTreeNodes([root]);
      expect(mapped).toHaveLength(1);
      let node = mapped[0];
      for (let i = 0; i < 5000; i += 1) {
        expect(node.id).toBe(`entry-${i}`);
        if (i < 4999) {
          node = node.children[0];
        }
      }
      expect(node.children).toEqual([]);
    });

    it('serializes deeply nested tree responses without overflowing JSON.stringify', () => {
      const tree: Array<PimoteTreeNode> = [];
      let children = tree;
      for (let i = 0; i < 10_000; i += 1) {
        const next: PimoteTreeNode = {
          id: `entry-${i}`,
          type: i % 2 === 0 ? 'message' : 'custom',
          ...(i % 2 === 0 ? { role: 'assistant' } : { customType: 'trace' }),
          preview: `node ${i}`,
          timestamp: '2026-04-11T12:00:00.000Z',
          children: [],
        };
        children.push(next);
        children = next.children;
      }

      const parsed: unknown = JSON.parse(serializeTreeResponse('req-tree-deep', tree, 'entry-9999'));
      if (!isRecord(parsed) || !isRecord(parsed.data) || !Array.isArray(parsed.data.tree)) {
        throw new Error('Expected serialized tree response');
      }

      expect(parsed.id).toBe('req-tree-deep');
      expect(parsed.success).toBe(true);
      expect(parsed.data.currentLeafId).toBe('entry-9999');
      expect(parsed.data.tree).toHaveLength(1);
      let node = readTreeNode(parsed.data.tree[0]);
      for (let i = 0; i < 10_000 - 1; i += 1) {
        node = readTreeNode(node.children[0]);
      }
      expect(node.id).toBe('entry-9999');
      expect(node.children).toEqual([]);
    });

    it('returns mapped tree data for a direct get_tree command', async () => {
      const tree = [
        {
          entry: {
            id: 'entry-user',
            type: 'message',
            message: {
              role: 'user',
              content: [{ type: 'text', text: 'Show the latest tree node' }],
            },
            timestamp: '2026-04-11T12:00:00.000Z',
          },
          children: [],
        },
      ];

      const session = createMockSlot({
        id: 'conversation-get-tree',
        connectedClientId: 'client-1',
      });

      mockConversationFixture(session).sessionManager = {
        getTree: () => tree,
        getLeafId: () => 'entry-user',
      };

      const conversations = new Map([['conversation-get-tree', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'get_tree',
          conversationId: 'conversation-get-tree',
          id: 'req-get-tree',
        }),
      );

      const resp = findResponse(sent, 'req-get-tree');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({ currentLeafId: 'entry-user', tree: [{ conversationText: 'Show the latest tree node' }] });
    });

    it.each(['root', 'child', 'child /tree'] as const)('sends complete deep tree responses from a %s surface', async (route) => {
      const kind = route === 'root' ? 'root' : 'child';
      const slot = createMockSlot({ id: 'conversation-deep-tree', connectedClientId: 'client-1' });
      const tree: ReturnType<BorrowedAgentSession['sessionManager']['getTree']> = [];
      let children = tree;
      for (let index = 0; index < 10_000; index += 1) {
        const node = {
          entry: {
            id: `entry-${index}`,
            type: 'message' as const,
            parentId: index === 0 ? null : `entry-${index - 1}`,
            message: { role: 'user' as const, content: `node ${index}`, timestamp: 1 },
            timestamp: '2026-04-11T12:00:00.000Z',
          },
          children: [],
        };
        children.push(node);
        children = node.children;
      }
      slot.session.sessionManager.getTree = () => tree;
      slot.session.sessionManager.getLeafId = () => 'entry-9999';
      const surface = createConversationSurface({
        conversationId: slot.session.sessionId,
        session: slot.session,
        kind,
        capabilities: { ...createConversationCapabilities(slot.session), operations: ['tree', 'prompt'] },
      });
      if (kind === 'root') {
        slot.conversationSurface = surface;
      } else {
        slot.subagentHost = createMockSubagentHost({ dispatch: (_connection, _view, command) => surface.dispatch(command) });
      }
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['conversation-deep-tree', slot]]) });

      const command = {
        type: route === 'root' ? 'get_tree' : route === 'child' ? 'subagent_get_tree' : 'subagent_prompt',
      } as DeepTreeCommand;
      if (route === 'child /tree') {
        command.message = '/tree';
      }
      command.conversationId = 'conversation-deep-tree';
      command.path = ['worker'];
      command.incarnation = 'incarnation';
      command.attachmentGeneration = 'attachment';
      command.id = 'req-deep-tree';
      await handler.handleMessage(JSON.stringify(command));

      const response = findResponse(sent, 'req-deep-tree');
      expect(response?.success).toBe(true);
      if (!isRecord(response!.data) || typeof response!.data.currentLeafId !== 'string' || !Array.isArray(response!.data.tree)) {
        throw new Error('Expected tree response data');
      }
      expect(response!.data.currentLeafId).toBe('entry-9999');
      expect(response!.data.tree).toHaveLength(1);
      let node = readTreeNode(response!.data.tree[0]);
      for (let index = 1; index < 10_000; index += 1) {
        node = readTreeNode(node.children[0]);
      }
      expect(node.id).toBe('entry-9999');
      expect(node.conversationText).toBe('node 9999');
      expect(node.children).toEqual([]);
      surface.close();
    });

    it('returns mapped tree data when prompt message is /tree', async () => {
      const tree = [
        {
          entry: {
            id: 'entry-user',
            type: 'message',
            message: {
              role: 'user',
              content: [{ type: 'text', text: 'Show me the latest tree node' }],
            },
            timestamp: '2026-04-11T12:00:00.000Z',
          },
          label: 'root',
          labelTimestamp: '2026-04-11T12:00:01.000Z',
          children: [
            {
              entry: {
                id: 'entry-summary',
                type: 'branch_summary',
                summary: 'A summary of a previously navigated branch',
                timestamp: '2026-04-11T12:05:00.000Z',
              },
              children: [],
            },
          ],
        },
      ];

      const session = createMockSlot({
        id: 'conversation-tree',
        connectedClientId: 'client-1',
      });

      mockConversationFixture(session).sessionManager = {
        getTree: () => tree,
        getLeafId: () => 'entry-summary',
      };

      const conversations = new Map([['conversation-tree', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'prompt',
          conversationId: 'conversation-tree',
          message: '/tree',
          id: 'req-tree-prompt',
        }),
      );

      const resp = findResponse(sent, 'req-tree-prompt');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);

      const payload = readTreePayload(resp!.data);
      expect(payload.currentLeafId).toBe('entry-summary');
      expect(payload.tree).toHaveLength(1);
      expect(payload.tree[0]).toMatchObject({
        id: 'entry-user',
        type: 'message',
        role: 'user',
        preview: 'Show me the latest tree node',
        timestamp: '2026-04-11T12:00:00.000Z',
        label: 'root',
        labelTimestamp: '2026-04-11T12:00:01.000Z',
      });
      const root = readTreeNode(payload.tree[0]);
      expect(root.children).toHaveLength(1);
      expect(root.children[0]).toMatchObject({
        id: 'entry-summary',
        type: 'branch_summary',
        preview: 'A summary of a previously navigated branch',
        timestamp: '2026-04-11T12:05:00.000Z',
      });
    });

    it('truncates long previews and falls back to entry type in /tree mapping', async () => {
      const longText = 'x'.repeat(250);
      const tree = [
        {
          entry: {
            id: 'entry-long',
            type: 'message',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: longText }],
            },
            timestamp: '2026-04-11T13:00:00.000Z',
          },
          children: [
            {
              entry: {
                id: 'entry-custom',
                type: 'custom',
                timestamp: '2026-04-11T13:01:00.000Z',
              },
              children: [],
            },
          ],
        },
      ];

      const session = createMockSlot({
        id: 'conversation-tree-truncation',
        connectedClientId: 'client-1',
      });

      mockConversationFixture(session).sessionManager = {
        getTree: () => tree,
        getLeafId: () => 'entry-custom',
      };

      const conversations = new Map([['conversation-tree-truncation', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'prompt',
          conversationId: 'conversation-tree-truncation',
          message: '/tree',
          id: 'req-tree-truncation',
        }),
      );

      const resp = findResponse(sent, 'req-tree-truncation');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);

      const payload = readTreePayload(resp!.data);
      const root = payload.tree[0];
      if (typeof root?.preview !== 'string') {
        throw new Error('Expected tree preview text');
      }
      expect(root.preview).toHaveLength(200);
      expect(root.preview.endsWith('...')).toBe(true);
      expect(readTreeNode(root).children[0]).toMatchObject({
        id: 'entry-custom',
        type: 'custom',
        preview: 'custom',
      });
    });

    it('navigates to a tree entry with start/end lifecycle events and optional editorText', async () => {
      const navigateTree = vi.fn().mockResolvedValue({
        cancelled: false,
        editorText: 'Use this summary as the next prompt',
      });

      const session = createMockSlot({
        id: 'conversation-tree-nav',
        connectedClientId: 'client-1',
        // Real EventBuffer (not the no-op mock) so tree_navigation lifecycle events
        // flow through the production mapEvent path, not a test-only fallback.
        eventBuffer: new EventBuffer(100),
        session: { navigateTree },
      });

      const conversations = new Map([['conversation-tree-nav', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      // Claim the conversation so client-1 is the owner whose onConversationReset fires.
      // navigate_tree now routes the resync through the owner (not the issuer).
      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/project', conversationId: 'conversation-tree-nav', id: 'req-claim' }));
      sent.length = 0;

      await handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-nav',
          targetId: 'entry-target',
          summarize: true,
          customInstructions: 'Focus on unresolved TODOs',
          replaceInstructions: false,
          label: 'checkpoint',
          id: 'req-navigate-tree',
        }),
      );

      expect(navigateTree).toHaveBeenCalledWith('entry-target', {
        summarize: true,
        customInstructions: 'Focus on unresolved TODOs',
        replaceInstructions: false,
        label: 'checkpoint',
      });

      const startEvents = findEvents(sent, 'tree_navigation_start');
      const endEvents = findEvents(sent, 'tree_navigation_end');
      expect(startEvents).toEqual([
        {
          type: 'tree_navigation_start',
          conversationId: 'conversation-tree-nav',
          cursor: expect.any(Number),
          timestamp: expect.any(String),
          targetId: 'entry-target',
          summarizing: true,
        },
      ]);
      expect(endEvents).toEqual([
        {
          type: 'tree_navigation_end',
          conversationId: 'conversation-tree-nav',
          cursor: expect.any(Number),
          timestamp: expect.any(String),
        },
      ]);

      const fullResync = findEvents(sent, 'full_resync');
      expect(fullResync).toHaveLength(1);

      const resp = findResponse(sent, 'req-navigate-tree');
      expect(resp).toEqual({
        id: 'req-navigate-tree',
        success: true,
        data: { cancelled: false, editorText: 'Use this summary as the next prompt' },
      });
    });

    it('resyncs a disconnected observer after navigation instead of replaying lifecycle-only events', async () => {
      const oldEntry = {
        type: 'message',
        id: 'entry-old',
        timestamp: '2026-04-11T12:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'old branch' }] },
      };
      const currentEntry = {
        type: 'message',
        id: 'entry-current',
        timestamp: '2026-04-11T12:01:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'current branch' }] },
      };
      let branchEntries = [oldEntry];
      const session = createMockSlot({
        id: 'conversation-tree-reconnect',
        eventBuffer: new EventBuffer(100),
        session: {
          messages: [oldEntry.message],
          navigateTree: vi.fn(async () => {
            branchEntries = [currentEntry];
            session.session.messages = [currentEntry.message];
            return { cancelled: false };
          }),
          sessionManager: {
            buildContextEntries: () => branchEntries,
            getBranch: () => branchEntries,
            getEntries: () => branchEntries,
          },
        },
      });
      const conversations = new Map([['conversation-tree-reconnect', session]]);
      const clientRegistry: ClientRegistry = new Map();
      const live = createTestHandler('client-tree-live', { conversations, clientRegistry });
      const offline = createTestHandler('client-tree-offline', { conversations, clientRegistry });

      await live.handler.handleMessage(
        JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/project', conversationId: 'conversation-tree-reconnect', id: 'req-live-claim' }),
      );
      expect(findEvents(live.sent, 'full_resync')).toEqual([
        expect.objectContaining({
          messages: [expect.objectContaining({ entryId: 'entry-old', content: [{ type: 'text', text: 'old branch' }] })],
        }),
      ]);

      await offline.handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'conversation-tree-reconnect',
          lastCursor: session.slotState.eventBuffer.currentCursor,
          id: 'req-offline-claim',
        }),
      );

      // Seed a real pre-navigation cursor, then disconnect only the second observer.
      session.slotState.eventBuffer.onEvent({ type: 'agent_start' }, 'conversation-tree-reconnect', (event) => sendSlotEvent(session, event));
      live.sent.length = 0;
      offline.sent.length = 0;
      const offlineCursorBeforeNavigation = session.observers.get('client-tree-offline')!.cursor;
      offline.handler.cleanup();
      expect(session.observers.has('client-tree-offline')).toBe(false);

      await live.handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-reconnect',
          targetId: 'entry-target',
          id: 'req-navigate-tree',
        }),
      );

      // The connected observer receives each lifecycle event and one reset snapshot.
      expect(findEvents(live.sent, 'tree_navigation_start')).toHaveLength(1);
      expect(findEvents(live.sent, 'tree_navigation_end')).toHaveLength(1);
      expect(findEvents(live.sent, 'full_resync')).toHaveLength(1);
      expect(findEvents(live.sent, 'full_resync')[0]).toMatchObject({
        messages: [expect.objectContaining({ entryId: 'entry-current', content: [{ type: 'text', text: 'current branch' }] })],
      });

      const reconnect = createTestHandler('client-tree-reconnect', { conversations, clientRegistry });
      await reconnect.handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'conversation-tree-reconnect',
          lastCursor: offlineCursorBeforeNavigation,
          lastReplayId: session.slotState.eventBuffer.replayId,
          id: 'req-reconnect',
        }),
      );

      const restoreEvents = findEvents(reconnect.sent, 'conversation_restore');
      expect(restoreEvents).toEqual([
        expect.objectContaining({ mode: 'full_resync_cursor_stale', status: 'started' }),
        expect.objectContaining({ mode: 'full_resync_cursor_stale', status: 'completed' }),
      ]);
      const fullResync = findEvents(reconnect.sent, 'full_resync');
      expect(fullResync).toHaveLength(1);
      expect(fullResync[0]).toMatchObject({
        messages: [
          expect.objectContaining({
            role: 'user',
            entryId: 'entry-current',
            content: [{ type: 'text', text: 'current branch' }],
          }),
        ],
      });
      expect(findEvents(reconnect.sent, 'buffered_events')).toHaveLength(0);
      expect(findEvents(reconnect.sent, 'tree_navigation_start')).toHaveLength(0);
      expect(findEvents(reconnect.sent, 'tree_navigation_end')).toHaveLength(0);
      expect(findResponse(reconnect.sent, 'req-reconnect')).toMatchObject({ success: true });
      expect(findEvents(live.sent, 'tree_navigation_start')).toHaveLength(1);
      expect(findEvents(live.sent, 'tree_navigation_end')).toHaveLength(1);
      expect(findEvents(live.sent, 'full_resync')).toHaveLength(1);
    });

    it('emits lifecycle events for cancelled navigation and skips full_resync', async () => {
      const refs: ManagedSlotRef = { slot: null };
      const navigateTree = vi.fn().mockImplementation(async () => {
        expect(refs.slot?.slotState.treeNavigationInProgress).toBe(true);
        return { cancelled: true };
      });

      const slot = createMockSlot({
        id: 'conversation-tree-cancel',
        connectedClientId: 'client-1',
        eventBuffer: new EventBuffer(100),
        session: { navigateTree },
      });

      refs.slot = slot;

      const conversations = new Map([['conversation-tree-cancel', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-cancel',
          targetId: 'entry-cancel',
          id: 'req-navigate-tree-cancel',
        }),
      );

      expect(navigateTree).toHaveBeenCalledWith('entry-cancel', expect.any(Object));
      expect(slot.slotState.treeNavigationInProgress).toBe(false);

      const startEvents = findEvents(sent, 'tree_navigation_start');
      const endEvents = findEvents(sent, 'tree_navigation_end');
      expect(startEvents).toEqual([
        {
          type: 'tree_navigation_start',
          conversationId: 'conversation-tree-cancel',
          cursor: expect.any(Number),
          timestamp: expect.any(String),
          targetId: 'entry-cancel',
          summarizing: false,
        },
      ]);
      expect(endEvents).toEqual([
        {
          type: 'tree_navigation_end',
          conversationId: 'conversation-tree-cancel',
          cursor: expect.any(Number),
          timestamp: expect.any(String),
        },
      ]);

      expect(findEvents(sent, 'full_resync')).toHaveLength(0);
      expect(findResponse(sent, 'req-navigate-tree-cancel')).toEqual({
        id: 'req-navigate-tree-cancel',
        success: true,
        data: { cancelled: true },
      });
    });

    it('reports navigation as finished in the surface-path reset resync', async () => {
      const refs: ManagedSlotRef = { slot: null };
      const navigateTree = vi.fn().mockImplementation(async () => {
        expect(refs.slot?.slotState.treeNavigationInProgress).toBe(true);
        return { cancelled: false };
      });

      const slot = createMockSlot({
        id: 'conversation-tree-surface',
        connectedClientId: 'client-1',
        eventBuffer: new EventBuffer(100),
        session: { navigateTree },
      });

      refs.slot = slot;

      const conversations = new Map([['conversation-tree-surface', slot]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'open_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'conversation-tree-surface',
          id: 'req-open-tree-surface',
        }),
      );
      sent.length = 0;

      await handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-surface',
          targetId: 'entry-target',
          id: 'req-navigate-tree-surface',
        }),
      );

      expect(navigateTree).toHaveBeenCalledWith('entry-target', expect.any(Object));
      expect(slot.slotState.treeNavigationInProgress).toBe(false);

      const endIndex = sent.findIndex((event) => 'type' in event && event.type === 'tree_navigation_end');
      const resyncs = findEvents(sent, 'full_resync');
      expect(resyncs).toHaveLength(1);
      expect(endIndex).toBeLessThan(sent.indexOf(resyncs[0]));
      expect(resyncs[0]).toMatchObject({ state: { isNavigatingTree: false } });

      expect(findResponse(sent, 'req-navigate-tree-surface')).toMatchObject({ success: true, data: { cancelled: false } });
    });

    it('rejects overlapping tree navigation requests for the same conversation', async () => {
      let resolveNavigation: ((value: { cancelled: boolean; editorText?: string }) => void) | undefined;
      const navigateTree = vi.fn().mockImplementation(
        () =>
          new Promise<{ cancelled: boolean; editorText?: string }>((resolve) => {
            resolveNavigation = resolve;
          }),
      );

      const session = createMockSlot({
        id: 'conversation-tree-overlap',
        connectedClientId: 'client-1',
        eventBuffer: new EventBuffer(100),
        session: { navigateTree },
      });

      const conversations = new Map([['conversation-tree-overlap', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      const firstRequest = handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-overlap',
          targetId: 'entry-first',
          id: 'req-navigate-first',
        }),
      );

      await Promise.resolve();

      await handler.handleMessage(
        JSON.stringify({
          type: 'navigate_tree',
          conversationId: 'conversation-tree-overlap',
          targetId: 'entry-second',
          id: 'req-navigate-second',
        }),
      );

      expect(findResponse(sent, 'req-navigate-second')).toEqual({
        id: 'req-navigate-second',
        success: false,
        error: 'conversation_reset_in_progress',
      });

      expect(findEvents(sent, 'tree_navigation_start')).toHaveLength(1);
      expect(findEvents(sent, 'tree_navigation_end')).toHaveLength(0);

      resolveNavigation?.({ cancelled: true });
      await firstRequest;

      expect(findEvents(sent, 'tree_navigation_end')).toHaveLength(1);
    });

    it('sets or clears a tree label through the conversation manager and responds with success', async () => {
      const appendLabelChange = vi.fn().mockReturnValue('label-entry-id');
      const session = createMockSlot({ id: 'conversation-tree-label', connectedClientId: 'client-1' });
      mockConversationFixture(session).sessionManager = {
        appendLabelChange,
        getTree: () => [],
        getLeafId: () => null,
      };

      const conversations = new Map([['conversation-tree-label', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'set_tree_label',
          conversationId: 'conversation-tree-label',
          entryId: 'entry-42',
          label: 'important',
          id: 'req-set-tree-label',
        }),
      );

      expect(appendLabelChange).toHaveBeenCalledWith('entry-42', 'important');
      expect(findResponse(sent, 'req-set-tree-label')).toEqual({
        id: 'req-set-tree-label',
        success: true,
        data: { success: true },
      });
    });

    it('treats empty labels as a clear operation', async () => {
      const appendLabelChange = vi.fn();
      const session = createMockSlot({ id: 'conversation-tree-label-clear', connectedClientId: 'client-1' });
      mockConversationFixture(session).sessionManager = {
        appendLabelChange,
        getTree: () => [],
        getLeafId: () => null,
      };

      const conversations = new Map([['conversation-tree-label-clear', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'set_tree_label',
          conversationId: 'conversation-tree-label-clear',
          entryId: 'entry-clear',
          label: '',
          id: 'req-set-tree-label-clear',
        }),
      );

      expect(appendLabelChange).toHaveBeenCalledWith('entry-clear', undefined);
      expect(findResponse(sent, 'req-set-tree-label-clear')).toEqual({
        id: 'req-set-tree-label-clear',
        success: true,
        data: { success: true },
      });
    });
  });

  describe('call_end', () => {
    it('keeps another observer from hanging up the holder’s call', async () => {
      const slot = createMockSlot({ id: 'call-session', connectedClientId: 'A' });
      const conversations = new Map([['call-session', slot]]);
      const conversationManager = createMockConversationManager(conversations);
      const clientRegistry: ClientRegistry = new Map();

      const endCall = vi.fn(async () => {});
      const orchestrator: WsVoiceOrchestrator = {
        endCall,
        connected: vi.fn(),
        hasMedia: () => true,
        bindId: () => 'active',
        bindCall: vi.fn(),
        callHolder: new Map([['call-session', 'A']]),
      };

      const { ws: wsA, sent: sentA } = createMockWs();
      const handlerA = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        createMockConversationRecords(),
        wsA,
        createMockPushService(),
        createMockConversationMetadataStore(),
        'A',
        clientRegistry,
        orchestrator,
      );
      clientRegistry.set('A', handlerA);

      const { ws: wsB, sent: sentB } = createMockWs();
      const handlerB = new WsHandler(
        '/srv/manager-home',
        conversationManager,
        createMockConversationRecords(),
        wsB,
        createMockPushService(),
        createMockConversationMetadataStore(),
        'B',
        clientRegistry,
        orchestrator,
      );
      clientRegistry.set('B', handlerB);

      await handlerB.handleMessage(JSON.stringify({ type: 'call_end', conversationId: 'call-conversation', id: 'req-end' }));
      expect(endCall).not.toHaveBeenCalled();
      expect(findEvents(sentA, 'call_ended')).toHaveLength(0);
      expect(findEvents(sentB, 'call_ended')).toHaveLength(0);
      await handlerB.handleMessage(JSON.stringify({ type: 'abort', conversationId: 'call-session', id: 'req-stop' }));
      expect(findResponse(sentB, 'req-stop')?.error).toBe('not_call_holder');
      expect(findResponse(sentB, 'req-end')!.success).toBe(true);
    });
  });

  describe('get_conversation_meta', () => {
    it('uses Pi complete-conversation totals and category usage, without a forecast', async () => {
      const tokens = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 };
      const usage = { ...tokens, totalTokens: 100, cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 } };
      const slot = createMockSlot({ id: 'conversation-usage' });
      mockConversationFixture(slot).getSessionStats = () => ({ cost: 7, tokens });
      mockConversationFixture(slot).sessionManager = { getEntries: () => [{ type: 'usage', id: 'alternate-branch', usage }] };
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([['conversation-usage', slot]]) });
      await handler.handleMessage(JSON.stringify({ type: 'get_conversation_meta', conversationId: 'conversation-usage', id: 'req-usage' }));
      const data = findResponse(sent, 'req-usage')!.data;
      expect(data).toMatchObject({
        meta: { lifetimeCostUsd: 7, usageBreakdown: { tokens, cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4 } } },
      });
      expect(data).not.toHaveProperty('meta.nextRoundtripCostUsd');
    });
    it('returns the cached git branch (no synchronous git shell-out on the hot path)', async () => {
      const session = createMockSlot({
        id: 'conversation-meta',
        session: {
          subscribe: () => () => {},
          dispose: () => {},
          messages: [],
          model: null,
          conversationId: 'conversation-meta',
          getContextUsage: () => null,
          sessionManager: { getEntries: () => [] },
        },
      });
      const conversations = new Map([['conversation-meta', session]]);
      const { handler, sent, conversationManager } = createTestHandler('client-1', { conversations });
      // Cache populated by the branch poll / open seed; hot path reads it.
      mockConversationManagerFixture(conversationManager).getLastKnownGitBranch = (id: string) => (id === 'conversation-meta' ? 'feature-x' : null);

      await handler.handleMessage(JSON.stringify({ type: 'get_conversation_meta', conversationId: 'conversation-meta', id: 'req-meta' }));

      const resp = findResponse(sent, 'req-meta');
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({ meta: { gitBranch: 'feature-x' } });
    });

    it('omits the forecast even when context tokens and cache pricing are available', async () => {
      const session = createMockSlot({
        id: 'conversation-cost',
        session: {
          subscribe: () => () => {},
          dispose: () => {},
          messages: [],
          // cacheRead is USD per MILLION tokens.
          model: { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
          conversationId: 'conversation-cost',
          getSessionStats: () => ({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
          getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
          sessionManager: { getEntries: () => [] },
        },
      });
      const conversations = new Map([['conversation-cost', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'get_conversation_meta', conversationId: 'conversation-cost', id: 'req-cost' }));

      const data = findResponse(sent, 'req-cost')!.data;
      expect(data).toMatchObject({ meta: { lifetimeCostUsd: 0, usageBreakdown: { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } });
      expect(data).not.toHaveProperty('meta.nextRoundtripCostUsd');
    });

    it('omits the forecast when context tokens and pricing are unknown', async () => {
      const session = createMockSlot({
        id: 'conversation-nocost',
        session: {
          subscribe: () => () => {},
          dispose: () => {},
          messages: [],
          model: null,
          conversationId: 'conversation-nocost',
          getSessionStats: () => ({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
          getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
          sessionManager: { getEntries: () => [] },
        },
      });
      const conversations = new Map([['conversation-nocost', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'get_conversation_meta', conversationId: 'conversation-nocost', id: 'req-nocost' }));

      const data = findResponse(sent, 'req-nocost')!.data;
      expect(data).toMatchObject({ meta: { lifetimeCostUsd: 0 } });
      expect(data).not.toHaveProperty('meta.nextRoundtripCostUsd');
    });
  });

  describe('rename_conversation', () => {
    it('renames an active conversation via the live AgentSession', async () => {
      const setSessionName = vi.fn();
      const session = createMockSlot({ id: 'session-1', session: { setSessionName } });
      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'rename_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-1',
          name: '  Renamed Conversation  ',
          id: 'req-rename-1',
        }),
      );

      expect(setSessionName).toHaveBeenCalledWith('Renamed Conversation');
      expect(findEvents(sent, 'conversation_renamed')).toEqual([
        {
          type: 'conversation_renamed',
          conversationId: 'session-1',
          workspacePath: '/home/user/project',
          name: 'Renamed Conversation',
        },
      ]);
      expect(findResponse(sent, 'req-rename-1')).toMatchObject({ success: true, data: { name: 'Renamed Conversation' } });
    });

    it('renames an inactive persisted conversation via ConversationRecords', async () => {
      const renameConversation = vi.fn().mockResolvedValue(true);
      const conversationRecords = createMockConversationRecords({ renameConversation });
      const { handler, sent } = createTestHandler('client-1', { conversationRecords });

      await handler.handleMessage(
        JSON.stringify({
          type: 'rename_conversation',
          workspacePath: '/home/user/project',
          conversationId: 'session-2',
          name: 'Renamed Persisted Conversation',
          id: 'req-rename-2',
        }),
      );

      expect(renameConversation).toHaveBeenCalledWith('/home/user/project', 'session-2', 'Renamed Persisted Conversation');
      expect(findEvents(sent, 'conversation_renamed')).toEqual([
        {
          type: 'conversation_renamed',
          conversationId: 'session-2',
          workspacePath: '/home/user/project',
          name: 'Renamed Persisted Conversation',
        },
      ]);
      expect(findResponse(sent, 'req-rename-2')).toMatchObject({ success: true, data: { name: 'Renamed Persisted Conversation' } });
    });
  });

  describe('conversation name state broadcasts', () => {
    it('sends an explicit empty name when a live conversation name is cleared', () => {
      const slot = createMockSlot({ id: 'session-1', workspacePath: '/home/user/project' });
      mockConversationFixture(slot).sessionName = undefined;
      const manager = createMockConversationManager(new Map([['session-1', slot]]));
      const events: Array<PimoteEvent> = [];
      const client = createTestHandler('client-1').handler;
      vi.spyOn(client, 'sendToClient').mockImplementation((event) => events.push(event));
      const clients: ClientRegistry = new Map([['client-1', client]]);

      WsHandler.broadcastSidebarUpdate('session-1', '/home/user/project', manager, clients);

      expect(findEvents(events, 'conversation_state_changed')).toMatchObject([{ conversationId: 'session-1', conversationName: '' }]);
    });
  });

  describe('get_commands', () => {
    function createConversationWithSources(opts: {
      skills?: Array<{ name: string; description: string }>;
      promptTemplates?: Array<{ name: string; description: string }>;
      extensionCommands?: Array<{
        name: string;
        description?: string;
        getArgumentCompletions?: (prefix: string) => any;
      }>;
    }) {
      const session = createMockSlot({
        id: 'session-1',
        connectedClientId: 'client-1',
      });

      mockConversationFixture(session).resourceLoader = {
        getSkills: () => ({
          skills: (opts.skills ?? []).map((s) => ({
            name: s.name,
            description: s.description,
            filePath: '/fake',
            baseDir: '/fake',
            source: 'test',
            disableModelInvocation: false,
          })),
          diagnostics: [],
        }),
      };

      mockConversationFixture(session).promptTemplates = (opts.promptTemplates ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        content: '',
        source: 'test',
        filePath: '/fake',
      }));

      if (opts.extensionCommands) {
        mockConversationFixture(session).extensionRunner = {
          getRegisteredCommands: () =>
            opts.extensionCommands!.map((cmd) => ({
              name: cmd.name,
              description: cmd.description,
              getArgumentCompletions: cmd.getArgumentCompletions,
              handler: async () => {},
            })),
          getCommand: (name: string) => {
            const found = opts.extensionCommands!.find((c) => c.name === name);
            if (!found) {
              return undefined;
            }
            return {
              name: found.name,
              description: found.description,
              getArgumentCompletions: found.getArgumentCompletions,
              handler: async () => {},
            };
          },
        };
      }

      return session;
    }

    it('returns empty commands when conversation has no skills, templates, or extension commands', async () => {
      const session = createConversationWithSources({});

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'get_commands',
          conversationId: 'session-1',
          id: 'req-cmds-1',
        }),
      );

      const resp = findResponse(sent, 'req-cmds-1');
      expect(resp).toBeDefined();
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({
        commands: [
          { name: 'new', description: 'Start a new conversation', hasArgCompletions: false },
          { name: 'reload', description: 'Reload extensions and skills', hasArgCompletions: false },
          { name: 'tree', description: 'Navigate conversation history', hasArgCompletions: false },
          { name: 'login', description: 'Log in to a model provider', hasArgCompletions: false },
          { name: 'logout', description: 'Log out from a model provider', hasArgCompletions: false },
          { name: 'compact', description: 'Manually compact the conversation context', hasArgCompletions: false },
        ],
      });
    });

    it('returns skills as "skill:<name>" commands with hasArgCompletions=false', async () => {
      const session = createConversationWithSources({
        skills: [
          { name: 'brainstorm', description: 'Brainstorm ideas' },
          { name: 'code-review', description: 'Review code' },
        ],
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'get_commands',
          conversationId: 'session-1',
          id: 'req-cmds-2',
        }),
      );

      const resp = findResponse(sent, 'req-cmds-2');
      const commands = recordArrayFromResponse(resp!.data, 'commands');
      expect(commands).toHaveLength(8);
      expect(commands[0]).toEqual({ name: 'skill:brainstorm', description: 'Brainstorm ideas', hasArgCompletions: false, source: 'skill' });
      expect(commands[1]).toEqual({ name: 'skill:code-review', description: 'Review code', hasArgCompletions: false, source: 'skill' });
    });

    it('returns prompt templates as commands with hasArgCompletions=false', async () => {
      const session = createConversationWithSources({
        promptTemplates: [{ name: 'fix-bug', description: 'Fix a bug' }],
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'get_commands', conversationId: 'session-1', id: 'req-cmds-3' }));

      const resp = findResponse(sent, 'req-cmds-3');
      const commands = recordArrayFromResponse(resp!.data, 'commands');
      expect(commands).toHaveLength(7);
      expect(commands[0]).toEqual({ name: 'fix-bug', description: 'Fix a bug', hasArgCompletions: false, source: 'prompt' });
    });

    it('returns extension commands with correct hasArgCompletions', async () => {
      const session = createConversationWithSources({
        extensionCommands: [
          { name: 'deploy', description: 'Deploy to production', getArgumentCompletions: () => [] },
          { name: 'reload', description: undefined },
        ],
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'get_commands',
          conversationId: 'session-1',
          id: 'req-cmds-4',
        }),
      );

      const resp = findResponse(sent, 'req-cmds-4');
      const commands = recordArrayFromResponse(resp!.data, 'commands');
      expect(commands).toHaveLength(8);
      expect(commands[0]).toEqual({
        name: 'deploy',
        description: 'Deploy to production',
        hasArgCompletions: true,
      });
      expect(commands[1]).toEqual({
        name: 'reload',
        description: '',
        hasArgCompletions: false,
      });
      expect(commands[2]).toEqual({
        name: 'new',
        description: 'Start a new conversation',
        hasArgCompletions: false,
      });
      expect(commands[3]).toEqual({
        name: 'reload',
        description: 'Reload extensions and skills',
        hasArgCompletions: false,
      });
      expect(commands[4]).toEqual({
        name: 'tree',
        description: 'Navigate conversation history',
        hasArgCompletions: false,
      });
      expect(commands[5]).toEqual({
        name: 'login',
        description: 'Log in to a model provider',
        hasArgCompletions: false,
      });
      expect(commands[6]).toEqual({
        name: 'logout',
        description: 'Log out from a model provider',
        hasArgCompletions: false,
      });
    });

    it('combines all three sources in order: skills, templates, extension commands', async () => {
      const session = createConversationWithSources({
        skills: [{ name: 'brainstorm', description: 'Brainstorm' }],
        promptTemplates: [{ name: 'fix-bug', description: 'Fix a bug' }],
        extensionCommands: [{ name: 'deploy', description: 'Deploy' }],
      });

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'get_commands', conversationId: 'session-1', id: 'req-cmds-5' }));

      const resp = findResponse(sent, 'req-cmds-5');
      const commands = recordArrayFromResponse(resp!.data, 'commands');
      expect(commands).toHaveLength(9);
      expect(commands[0].name).toBe('skill:brainstorm');
      expect(commands[1].name).toBe('fix-bug');
      expect(commands[2].name).toBe('deploy');
      expect(commands[3].name).toBe('new');
      expect(commands[4].name).toBe('reload');
      expect(commands[5].name).toBe('tree');
      expect(commands[6].name).toBe('login');
      expect(commands[7].name).toBe('logout');
      expect(commands[8].name).toBe('compact');
    });

    it('handles missing extensionRunner gracefully', async () => {
      const session = createConversationWithSources({
        skills: [{ name: 'test', description: 'Test' }],
      });
      // Explicitly remove extensionRunner
      mockConversationFixture(session).extensionRunner = undefined;

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(
        JSON.stringify({
          type: 'get_commands',
          conversationId: 'session-1',
          id: 'req-cmds-6',
        }),
      );

      const resp = findResponse(sent, 'req-cmds-6');
      expect(resp!.success).toBe(true);
      // Should still return the built-in commands (new/reload/tree/login/logout/compact)
      expect(recordArrayFromResponse(resp!.data, 'commands')).toHaveLength(7);
    });
  });

  describe('complete_args', () => {
    it('returns items from extension command with argument completions', async () => {
      const completionItems = [
        { value: 'staging', label: 'staging', description: 'Staging environment' },
        { value: 'production', label: 'production', description: 'Production environment' },
      ];

      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = {
        getRegisteredCommands: () => [],
        getCommand: (name: string) => {
          if (name === 'deploy') {
            return {
              name: 'deploy',
              description: 'Deploy',
              getArgumentCompletions: (prefix: string) => completionItems.filter((i) => i.value.startsWith(prefix)),
              handler: async () => {},
            };
          }
          return undefined;
        },
      };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'deploy', prefix: 'sta', id: 'req-args-1' }));

      const resp = findResponse(sent, 'req-args-1');
      expect(resp!.success).toBe(true);
      expect(optionalArrayFromResponse(resp!.data, 'items')).toEqual([{ value: 'staging', label: 'staging', description: 'Staging environment' }]);
    });

    it('returns null when command does not exist', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = { getRegisteredCommands: () => [], getCommand: () => undefined };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'nonexistent', prefix: '', id: 'req-args-2' }));

      const resp = findResponse(sent, 'req-args-2');
      expect(resp!.success).toBe(true);
      expect(optionalArrayFromResponse(resp!.data, 'items')).toEqual([]);
    });

    it('returns null when command exists but has no getArgumentCompletions', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = {
        getRegisteredCommands: () => [],
        getCommand: (name: string) => {
          if (name === 'reload') {
            return {
              name: 'reload',
              description: 'Reload',
              handler: async () => {},
              // no getArgumentCompletions
            };
          }
          return undefined;
        },
      };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'reload', prefix: '', id: 'req-args-3' }));

      const resp = findResponse(sent, 'req-args-3');
      expect(resp!.success).toBe(true);
      expect(optionalArrayFromResponse(resp!.data, 'items')).toEqual([]);
    });

    it('returns null when extensionRunner is not available', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = undefined;

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'anything', prefix: '', id: 'req-args-4' }));

      const resp = findResponse(sent, 'req-args-4');
      expect(resp!.success).toBe(true);
      expect(optionalArrayFromResponse(resp!.data, 'items')).toEqual([]);
    });

    it('passes prefix through to getArgumentCompletions', async () => {
      let receivedPrefix: string | undefined;

      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = {
        getRegisteredCommands: () => [],
        getCommand: (name: string) => {
          if (name === 'deploy') {
            return {
              name: 'deploy',
              getArgumentCompletions: (prefix: string) => {
                receivedPrefix = prefix;
                return [];
              },
              handler: async () => {},
            };
          }
          return undefined;
        },
      };

      const conversations = new Map([['session-1', session]]);
      const { handler } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'deploy', prefix: 'prod', id: 'req-args-5' }));

      expect(receivedPrefix).toBe('prod');
    });

    it('normalizes null return from getArgumentCompletions', async () => {
      const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1' });
      mockConversationFixture(session).resourceLoader = { getSkills: () => ({ skills: [], diagnostics: [] }) };
      mockConversationFixture(session).promptTemplates = [];
      mockConversationFixture(session).extensionRunner = {
        getRegisteredCommands: () => [],
        getCommand: (name: string) => {
          if (name === 'deploy') {
            return {
              name: 'deploy',
              getArgumentCompletions: () => null,
              handler: async () => {},
            };
          }
          return undefined;
        },
      };

      const conversations = new Map([['session-1', session]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });

      await handler.handleMessage(JSON.stringify({ type: 'complete_args', conversationId: 'session-1', commandName: 'deploy', prefix: '', id: 'req-args-6' }));

      const resp = findResponse(sent, 'req-args-6');
      expect(resp!.success).toBe(true);
      expect(optionalArrayFromResponse(resp!.data, 'items')).toEqual([]);
    });
  });

  describe('list_workspaces', () => {
    it('includes roots and serves registry WorkspaceInfo rows with live conversation counts', async () => {
      const repoIndex = mockRepoIndex({ roots: ['/home/user/projects', '/opt/repos'], list: async () => [] });
      const agentRow = workspaceRow('/home/user/projects/agent', {
        nature: 'agent',
        agent: { name: 'Helper', description: 'helps' },
        favorite: true,
        tags: ['x'],
        userTags: ['x'],
      });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [agentRow, workspaceRow('/home/user/projects/api')] });
      const conversations = new Map<string, ManagedSlot>([
        ['s1', createMockSlot({ id: 's1', workspacePath: '/home/user/projects/agent' })],
        ['s2', createMockSlot({ id: 's2', workspacePath: '/home/user/projects/agent' })],
      ]);
      const workspaceListing = createMockWorkspaceListing({
        pin: async () => ({ token: 'tok', epoch: 0 }),
        query: async () => ({ rows: [{ ...agentRow, activeConversationCount: 2 }, workspaceRow('/home/user/projects/api')], total: 2, more: false, orderToken: 'tok', epoch: 0 }),
      });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry, conversations, workspaceListing });

      await handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'req-list' }));

      const resp = findResponse(sent, 'req-list');
      expect(resp!.success).toBe(true);
      expect(resp!.data).toMatchObject({ roots: ['/home/user/projects', '/opt/repos'] });
      const workspaces = recordArrayFromResponse(resp!.data, 'workspaces');
      expect(workspaces).toHaveLength(2);
      expect(workspaces[0]).toMatchObject({
        path: '/home/user/projects/agent',
        nature: 'agent',
        agent: { name: 'Helper', description: 'helps' },
        favorite: true,
        tags: ['x'],
        userTags: ['x'],
        activeConversationCount: 2,
      });
      expect(workspaces[1]).toMatchObject({ path: '/home/user/projects/api', nature: 'code', activeConversationCount: 0 });
    });

    it('serves one window through the workspace listing service and maps the window fields onto the response', async () => {
      const query = vi.fn(async () => ({ rows: [workspaceRow('/w/a')], total: 3, more: true, orderToken: 'tok-2', epoch: 5 }));
      const workspaceListing = createMockWorkspaceListing({
        pin: async () => ({ token: 'tok-2', epoch: 5 }),
        query,
        buildDelta: async () => ({ type: 'workspaces_changed' as const, changed: [], removedPaths: [], epoch: 5 }),
        invalidateConversationMetadata: () => {},
      });
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [] });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry, workspaceListing });

      await handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'req-win', offset: 10, limit: 5, query: 'x', includeArchived: true, orderToken: 'tok-1' }));

      const workspaceConnectionId = query.mock.calls[0]?.[0]?.connectionId;
      expect(workspaceConnectionId).toEqual(expect.any(String));
      if (typeof workspaceConnectionId !== 'string') {
        throw new Error('Expected a workspace connection ID');
      }
      expect(workspaceConnectionId).not.toBe('client-1');
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ connectionId: workspaceConnectionId, token: 'tok-1', offset: 10, limit: 5, query: 'x', includeArchived: true }));
      expect(findResponse(sent, 'req-win')!.data).toMatchObject({ workspaces: [workspaceRow('/w/a')], roots: ['/w'], total: 3, orderToken: 'tok-2', more: true });
      expect(findResponse(sent, 'req-win')!.data).toMatchObject({ epoch: 5 });
    });

    it('pins at connection open, awaits that pin for early commands, reuses it, repins on refresh, and releases on close', async () => {
      let resolve!: (value: { token: string; epoch: number }) => void;
      const initial = new Promise<{ token: string; epoch: number }>((res) => {
        resolve = res;
      });
      // Authorized test-infrastructure amendment: pin ownership moved wholly
      // into WorkspaceListingService (one business operation, one layer), so
      // this fake models the service's pin contract — pending open-time pin,
      // omitted-token reuse, repin replacement — instead of echoing a token
      // the handler resolved itself. Every pinned behavior keeps a behavioral
      // assertion at the wire boundary.
      let connectionToken: string | undefined;
      const openPin = initial.then((value) => {
        connectionToken = value.token;
        return value;
      });
      let pending: Promise<unknown> | undefined = openPin;
      const pin = vi
        .fn()
        .mockReturnValueOnce(openPin)
        .mockImplementation(async () => {
          connectionToken = 'refreshed';
          pending = undefined;
          return { token: 'refreshed', epoch: 2 };
        });
      const query = vi.fn(async (req: any) => {
        if (req.repin) {
          return { rows: [], total: 0, more: false, orderToken: (await pin()).token, epoch: 2 };
        }
        if (pending) {
          await pending;
        }
        return { rows: [], total: 0, more: false, orderToken: req.token ?? connectionToken, epoch: 2 };
      });
      const releaseConnection = vi.fn();
      const workspaceListing = createMockWorkspaceListing({ pin, query, releaseConnection });
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [] });
      const { handler, sent } = createTestHandler('client-open', { workspaceListing, repoIndex, workspaceRegistry });
      expect(pin).toHaveBeenCalledOnce();
      const workspaceConnectionId = pin.mock.calls[0]?.[0];
      expect(workspaceConnectionId).toEqual(expect.any(String));
      if (typeof workspaceConnectionId !== 'string') {
        throw new Error('Expected a workspace connection ID');
      }
      expect(workspaceConnectionId).not.toBe('client-open');
      const early = handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'early' }));
      // Early commands await the pending open-time pin.
      expect(findResponse(sent, 'early')).toBeUndefined();
      resolve({ token: 'initial', epoch: 1 });
      await early;
      await handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'again' }));
      // Omitted-token commands are served under the connection's pin.
      expect([findResponse(sent, 'early'), findResponse(sent, 'again')].map((resp) => readOrderToken(resp!.data))).toEqual(['initial', 'initial']);
      expect(pin).toHaveBeenCalledTimes(1);
      await handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'refresh', repin: true }));
      expect(findResponse(sent, 'refresh')!.data).toMatchObject({ orderToken: 'refreshed' });
      handler.cleanup();
      expect(releaseConnection).toHaveBeenCalledWith(workspaceConnectionId);
    });

    it('keeps the reconnecting handler token stable across continuation pages', async () => {
      const rows = [workspaceRow('/w/a'), workspaceRow('/w/b')];
      const workspaceListing = createRealWorkspaceListing(rows);
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => rows });
      const first = createTestHandler('reconnect-client', { repoIndex, workspaceRegistry, workspaceListing });

      await first.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'first-page', limit: 1 }));
      const firstToken = readOrderToken(findResponse(first.sent, 'first-page')!.data);
      first.handler.cleanup();

      const reconnect = createTestHandler('reconnect-client', {
        clientRegistry: first.clientRegistry,
        repoIndex,
        workspaceRegistry,
        workspaceListing,
      });
      await reconnect.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'reconnected-page', limit: 1 }));
      const reconnectToken = readOrderToken(findResponse(reconnect.sent, 'reconnected-page')!.data);
      expect(reconnectToken).not.toBe(firstToken);

      await reconnect.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'continuation', orderToken: reconnectToken, offset: 1, limit: 1 }));
      const continuationToken = readOrderToken(findResponse(reconnect.sent, 'continuation')!.data);
      expect(continuationToken).toBe(reconnectToken);
    });

    it('does not let takeover cleanup orphan a replacement pin or adopt an old token', async () => {
      const rows = [workspaceRow('/w/a'), workspaceRow('/w/b')];
      let deferPins = false;
      let releaseRows!: () => void;
      const rowsReady = new Promise<void>((resolve) => {
        releaseRows = resolve;
      });
      const listRows = async () => {
        if (deferPins) {
          await rowsReady;
        }
        return rows;
      };
      const workspaceListing = createRealWorkspaceListing(rows, listRows);
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => rows });
      const old = createTestHandler('takeover-client', { repoIndex, workspaceRegistry, workspaceListing });

      await old.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'old-page', limit: 1 }));
      const oldToken = readOrderToken(findResponse(old.sent, 'old-page')!.data);
      deferPins = true;

      const replacement = createTestHandler('takeover-client', {
        clientRegistry: old.clientRegistry,
        repoIndex,
        workspaceRegistry,
        workspaceListing,
      });
      // Model the server's construction-before-takeover order: the test seam
      // registers handlers eagerly, so restore the old owner until takeover.
      old.clientRegistry.set('takeover-client', old.handler);
      takeOverClientSlot(old.clientRegistry, 'takeover-client', replacement.handler);
      releaseRows();

      await replacement.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'replacement-page', limit: 1 }));
      const replacementToken = readOrderToken(findResponse(replacement.sent, 'replacement-page')!.data);
      expect(replacementToken).not.toBe(oldToken);
      await replacement.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'replacement-continuation', orderToken: replacementToken, offset: 1, limit: 1 }));
      expect(readOrderToken(findResponse(replacement.sent, 'replacement-continuation')!.data)).toBe(replacementToken);

      await replacement.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'old-token', orderToken: oldToken, limit: 1 }));
      const afterOldToken = readOrderToken(findResponse(replacement.sent, 'old-token')!.data);
      expect(afterOldToken).not.toBe(oldToken);
      await replacement.handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'after-old-token', orderToken: afterOldToken, offset: 1, limit: 1 }));
      expect(readOrderToken(findResponse(replacement.sent, 'after-old-token')!.data)).toBe(afterOldToken);
    });

    it('reports listing service failures as error responses', async () => {
      const workspaceListing = createMockWorkspaceListing({
        pin: async () => ({ token: 'tok', epoch: 0 }),
        query: async () => {
          throw new Error('listing unavailable');
        },
      });
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [] });
      const { handler, sent } = createTestHandler('client-1', { workspaceListing, repoIndex, workspaceRegistry });
      await handler.handleMessage(JSON.stringify({ type: 'list_workspaces', id: 'failed' }));
      expect(findResponse(sent, 'failed')).toMatchObject({ success: false, error: 'listing unavailable' });
    });
  });

  describe('conversation metadata invalidation', () => {
    it.each([
      { type: 'rename_conversation', conversationId: 's', name: 'new name', event: 'conversation_renamed' },
      { type: 'delete_conversation', conversationId: 's', event: 'conversation_deleted' },
      { type: 'archive_conversation', conversationIds: ['s'], archived: true, event: 'conversation_archived' },
      { type: 'archive_conversation', conversationIds: ['s'], archived: false, event: 'conversation_archived' },
    ])('$type invalidates targeted metadata without a workspace delta', async ({ event, ...command }) => {
      const invalidateConversationMetadata = vi.fn();
      const buildDelta = vi.fn();
      const workspaceListing = createMockWorkspaceListing({ invalidateConversationMetadata, buildDelta });
      const conversationRecords = createMockConversationRecords({
        resolveConversationPath: async () => '/tmp/s.jsonl',
        renameConversation: async () => true,
        deleteConversation: async () => true,
      });
      const { handler, sent } = createTestHandler('conversation-client', { workspaceListing, conversationRecords });
      await handler.handleMessage(JSON.stringify({ ...command, workspacePath: '/w/a', id: 'change' }));
      expect(findResponse(sent, 'change')).toMatchObject({ success: true });
      expect(invalidateConversationMetadata).toHaveBeenCalledWith(['/w/a']);
      expect(findEvents(sent, event)).toHaveLength(1);
      expect(buildDelta).not.toHaveBeenCalled();
      expect(findEvents(sent, 'workspaces_changed')).toEqual([]);
    });
  });

  describe('update_workspace', () => {
    it('forwards the curation patch keyed by workspacePath', async () => {
      const update = vi.fn(async () => {});
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [], update });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'update_workspace', id: 'req-up', workspacePath: '/w/a', favorite: true, addTags: ['x'], removeTags: ['y'] }));

      expect(update).toHaveBeenCalledWith({ workspacePath: '/w/a', favorite: true, archived: undefined, addTags: ['x'], removeTags: ['y'] });
      expect(findResponse(sent, 'req-up')).toMatchObject({ success: true });
    });

    it('surfaces an unknown-workspace rejection as an error response', async () => {
      const repoIndex = mockRepoIndex({ roots: ['/w'], list: async () => [] });
      const workspaceRegistry = mockWorkspaceRegistry({
        list: async () => [],
        update: async () => {
          throw new Error('Unknown workspace: /w/nope');
        },
      });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'update_workspace', id: 'req-up-err', workspacePath: '/w/nope', favorite: true }));

      expect(findResponse(sent, 'req-up-err')).toMatchObject({ success: false, error: 'Unknown workspace: /w/nope' });
    });
  });

  describe('create_hub', () => {
    it('rejects a root outside the configured roots without touching the registry', async () => {
      const createHub = vi.fn();
      const invalidate = vi.fn();
      const repoIndex = mockRepoIndex({ roots: ['/home/user/projects'], list: async () => [], invalidate });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [], createHub });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'create_hub', id: 'req-ch-1', name: 'hub', root: '/tmp/hacked', memberPaths: ['/home/user/projects/a'] }));

      expect(findResponse(sent, 'req-ch-1')).toMatchObject({ success: false, error: 'Unavailable workspace location' });
      expect(createHub).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('creates the hub through the registry and responds with workspacePath', async () => {
      const invalidate = vi.fn();
      const invalidateListing = vi.fn();
      const createHub = vi.fn(async () => workspaceRow('/home/user/projects/hub', { repos: [] }));
      const repoIndex = mockRepoIndex({ roots: ['/home/user/projects'], list: async () => [], invalidate, invalidateListing });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [], createHub });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(
        JSON.stringify({ type: 'create_hub', id: 'req-ch-2', name: 'hub', root: '/home/user/projects', memberPaths: ['/home/user/projects/a', '/home/user/projects/b'] }),
      );

      expect(createHub).toHaveBeenCalledWith({ name: 'hub', root: '/home/user/projects', memberPaths: ['/home/user/projects/a', '/home/user/projects/b'] });
      expect(findResponse(sent, 'req-ch-2')).toMatchObject({ success: true, data: { workspacePath: '/home/user/projects/hub' } });
      // The registry owns invalidation before its broadcast; the wire handler
      // does not duplicate it.
      expect(invalidateListing).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('surfaces hub validation errors without invalidating the index', async () => {
      const invalidate = vi.fn();
      const repoIndex = mockRepoIndex({ roots: ['/home/user/projects'], list: async () => [], invalidate });
      const workspaceRegistry = mockWorkspaceRegistry({
        list: async () => [],
        createHub: async () => {
          throw new Error('Unknown repo: /home/user/projects/ghost');
        },
      });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'create_hub', id: 'req-ch-3', name: 'hub', root: '/home/user/projects', memberPaths: ['/home/user/projects/ghost'] }));

      expect(findResponse(sent, 'req-ch-3')).toMatchObject({ success: false, error: 'Unknown repo: /home/user/projects/ghost' });
      expect(invalidate).not.toHaveBeenCalled();
    });
  });

  describe('workspaces_changed broadcast', () => {
    it('sends the listing service-built delta to every connected client', async () => {
      const delta = { type: 'workspaces_changed' as const, changed: [workspaceRow('/w/a')], removedPaths: ['/w/gone'], epoch: 7 };
      const buildDelta = vi.fn(async () => delta);
      const workspaceListing = createMockWorkspaceListing({ buildDelta });
      const clientRegistry: ClientRegistry = new Map();
      const a = createTestHandler('A', { clientRegistry });
      const b = createTestHandler('B', { clientRegistry });
      a.sent.length = 0;
      b.sent.length = 0;

      WsHandler.broadcastWorkspacesChanged(workspaceListing, ['/w/a'], ['/w/gone'], clientRegistry);
      await flushPromises();

      // Each mutation site reports the paths it touched; only sending happens here.
      expect(buildDelta).toHaveBeenCalledWith(['/w/a'], ['/w/gone']);
      for (const sent of [a.sent, b.sent]) {
        expect(findEvents(sent, 'workspaces_changed')).toEqual([delta]);
      }
    });
  });

  describe('workspaces_changed queue', () => {
    it('keeps broadcasts ordered when async delta enrichment would complete in reverse', async () => {
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstEnrichment = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const secondEnrichment = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      const firstDelta = { type: 'workspaces_changed' as const, changed: [workspaceRow('/w/first')], removedPaths: [], epoch: 1 };
      const secondDelta = { type: 'workspaces_changed' as const, changed: [workspaceRow('/w/second')], removedPaths: [], epoch: 2 };
      const buildDelta = async (changedPaths: Array<string>) => {
        if (changedPaths[0] === '/w/first') {
          await firstEnrichment;
          return firstDelta;
        }
        await secondEnrichment;
        return secondDelta;
      };
      const workspaceListing = createMockWorkspaceListing({ buildDelta });
      const clientRegistry: ClientRegistry = new Map();
      const client = createTestHandler('ordered', { clientRegistry });
      client.sent.length = 0;

      WsHandler.broadcastWorkspacesChanged(workspaceListing, ['/w/first'], [], clientRegistry);
      WsHandler.broadcastWorkspacesChanged(workspaceListing, ['/w/second'], [], clientRegistry);
      releaseSecond();
      await flushPromises();
      expect(findEvents(client.sent, 'workspaces_changed')).toEqual([]);

      releaseFirst();
      await flushPromises();
      expect(findEvents(client.sent, 'workspaces_changed').map((delta) => delta.epoch)).toEqual([firstDelta.epoch, secondDelta.epoch]);
    });

    it('keeps the queue ordered across a failed retry and recovers for the next broadcast', async () => {
      const calls: Array<string> = [];
      const secondDelta = { type: 'workspaces_changed' as const, changed: [workspaceRow('/w/second')], removedPaths: [], epoch: 2 };
      const buildDelta = async (changedPaths: Array<string>) => {
        const path = changedPaths[0];
        calls.push(path);
        if (path === '/w/first') {
          throw new Error('first build failed');
        }
        return secondDelta;
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const workspaceListing = createMockWorkspaceListing({ buildDelta });
      const clientRegistry: ClientRegistry = new Map();
      const client = createTestHandler('retry', { clientRegistry });
      client.sent.length = 0;

      WsHandler.broadcastWorkspacesChanged(workspaceListing, ['/w/first'], [], clientRegistry);
      WsHandler.broadcastWorkspacesChanged(workspaceListing, ['/w/second'], [], clientRegistry);
      await flushPromises();

      expect(calls).toEqual(['/w/first', '/w/first', '/w/second']);
      expect(client.sent).toEqual([secondDelta]);
      expect(warn).toHaveBeenCalledWith('[WsHandler] workspaces_changed delta failed:', 'first build failed');
      warn.mockRestore();
    });
  });

  describe('create_workspace', () => {
    it('rejects empty name', async () => {
      const conversationRecords = createMockConversationRecords();
      const { handler, sent } = createTestHandler('client-1', { conversationRecords });

      await handler.handleMessage(JSON.stringify({ type: 'create_workspace', root: '/home/user/projects', name: '', id: 'req-cp-1' }));

      const resp = findResponse(sent, 'req-cp-1');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('Invalid workspace name');
    });

    it('rejects name with path separators', async () => {
      const conversationRecords = createMockConversationRecords();
      const { handler, sent } = createTestHandler('client-1', { conversationRecords });

      await handler.handleMessage(JSON.stringify({ type: 'create_workspace', root: '/home/user/projects', name: 'foo/bar', id: 'req-cp-2' }));

      const resp = findResponse(sent, 'req-cp-2');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('Invalid workspace name');
    });

    it('rejects . and .. names', async () => {
      const conversationRecords = createMockConversationRecords();
      const { handler, sent } = createTestHandler('client-1', { conversationRecords });

      await handler.handleMessage(JSON.stringify({ type: 'create_workspace', root: '/home/user/projects', name: '..', id: 'req-cp-3' }));

      const resp = findResponse(sent, 'req-cp-3');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('Invalid workspace name');
    });

    it('rejects a parent outside the scan', async () => {
      const repoIndex = mockRepoIndex({ roots: ['/home/user/projects'] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [] });
      const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'create_workspace', root: '/tmp/hacked', name: 'evil', id: 'req-cp-4' }));

      const resp = findResponse(sent, 'req-cp-4');
      expect(resp!.success).toBe(false);
      expect(resp!.error).toBe('Unavailable workspace location');
    });

    it('broadcasts a workspaces_changed delta naming the created workspace and re-walks the listing without clearing warm git probes', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pimote-create-workspace-'));
      const createdPath = join(root, 'new');
      try {
        const invalidate = vi.fn();
        const invalidateListing = vi.fn();
        const buildDelta = vi.fn(async () => ({ type: 'workspaces_changed' as const, changed: [workspaceRow(createdPath)], removedPaths: [], epoch: 1 }));
        const workspaceListing = createMockWorkspaceListing({ buildDelta });
        const repoIndex = mockRepoIndex({ roots: [root], list: async () => [], invalidate, invalidateListing });
        const workspaceRegistry = mockWorkspaceRegistry({
          list: async () => [workspaceRow(createdPath)],
          listLazy: async () => [workspaceRow(createdPath)],
          requestStatusRefresh: async () => {},
        });
        const clientRegistry: ClientRegistry = new Map();
        const a = createTestHandler('A', { repoIndex, workspaceRegistry, clientRegistry, workspaceListing });
        const b = createTestHandler('B', { repoIndex, workspaceRegistry, clientRegistry, workspaceListing });
        a.sent.length = 0;
        b.sent.length = 0;

        await a.handler.handleMessage(JSON.stringify({ type: 'create_workspace', root, name: 'new', id: 'req-cp-5' }));

        expect(findResponse(a.sent, 'req-cp-5')).toMatchObject({ success: true, data: { workspacePath: createdPath } });
        expect(invalidateListing).toHaveBeenCalledOnce();
        expect(invalidate).not.toHaveBeenCalled();
        await flushPromises();
        // The mutation site reports exactly the path it created.
        expect(buildDelta).toHaveBeenCalledWith([createdPath], []);
        expect(findEvents(a.sent, 'workspaces_changed')).toHaveLength(1);
        expect(findEvents(b.sent, 'workspaces_changed')).toHaveLength(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('refreshes the owning workspace for Agent identity edits but not code instructions', async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'pimote-agent-owner-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const row = workspaceRow(dir);
    const fullList = vi.fn(async () => [row]);
    const workspaceRegistry = mockWorkspaceRegistry({ list: fullList, listLazy: async () => [row] });
    const invalidateListing = vi.fn();
    const repoIndex = mockRepoIndex({ roots: [dir], invalidateListing });
    const buildDelta = vi.fn(async () => ({ type: 'workspaces_changed' as const, changed: [row], removedPaths: [], epoch: 1 }));
    const workspaceListing = createMockWorkspaceListing({ buildDelta });
    const { handler, sent } = createTestHandler('client-1', { repoIndex, workspaceRegistry, workspaceListing });
    const save = async (file: string, content: string) => {
      await handler.handleMessage(JSON.stringify({ type: 'file_put', path: join(dir, file), content, id: file }));
      expect(findResponse(sent, file)).toMatchObject({ success: true });
    };

    await save('AGENTS.md', '---\nkind: persona\n---\n');
    expect(invalidateListing).not.toHaveBeenCalled();
    expect(buildDelta).not.toHaveBeenCalled();

    await save('SOUL.md', 'Research');
    await save('.pimote/agent.json', '{"name":"Sidekick"}');
    expect(invalidateListing).toHaveBeenCalledTimes(2);
    expect(buildDelta).toHaveBeenCalledTimes(2);
    expect(buildDelta).toHaveBeenLastCalledWith([dir], []);
    expect(fullList).not.toHaveBeenCalled();
  });

  describe('conversation workspace resolution (conversation events)', () => {
    it('serves the registry WorkspaceInfo row (Agent metadata + curation) in the open response', async () => {
      const row = workspaceRow('/home/user/projects/agent', {
        nature: 'agent',
        agent: { name: 'Helper', description: 'helps' },
        shortcutCount: 2,
        favorite: true,
        archived: true,
        tags: ['t'],
        userTags: ['t'],
      });
      const update = vi.fn(async () => {});
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [row], update });
      const conversations = new Map<string, ManagedSlot>([['new-conversation-id', createMockSlot({ id: 'new-conversation-id', workspacePath: '/home/user/projects/agent' })]]);
      const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/projects/agent', id: 'req-open-listed' }));

      expect(findEvents(sent, 'conversation_opened')).toEqual([]);
      expect(findResponse(sent, 'req-open-listed')).toMatchObject({
        success: true,
        data: {
          conversationId: 'new-conversation-id',
          workspacePath: '/home/user/projects/agent',
          workspace: {
            path: '/home/user/projects/agent',
            name: 'agent',
            nature: 'agent',
            agent: { name: 'Helper', description: 'helps' },
            shortcutCount: 2,
            favorite: true,
            archived: true,
            tags: ['t'],
            userTags: ['t'],
            missing: false,
            activeConversationCount: 1,
            externalProcessCount: 0,
          },
        },
      });
    });

    it.each(['open_conversation', 'takeover_workspace'] as const)('keeps %s scoped to the initiating user', async (type) => {
      const slot = createMockSlot({ id: 'new-conversation-id' });
      let startedMessage: string | undefined;
      Object.assign(mockConversationFixture(slot), {
        sessionManager: PiSessionManager.inMemory(slot.workspacePath),
        getQueuedUserMessageIds: () => [],
        recallUserMessage: () => false,
        clearQueuedUserMessages: () => ({ steering: [], followUp: [] }),
        prompt: async (message: string, options: PromptOptions) => {
          startedMessage = message;
          options.preflightResult?.('started');
        },
      });
      const conversations = new Map([['new-conversation-id', slot]]);
      const clientRegistry: ClientRegistry = new Map();
      const alice = createTestHandler('alice', { conversations, clientRegistry, user: 'alice' });
      const aliceOtherDevice = createTestHandler('alice-other-device', { conversations, clientRegistry, user: 'alice' });
      const bob = createTestHandler('bob', { conversations, clientRegistry, user: 'bob' });

      await alice.handler.handleMessage(JSON.stringify({ type, workspacePath: slot.workspacePath, id: 'create' }));

      expect(findResponse(alice.sent, 'create')).toMatchObject({ success: true });
      expect(findEvents(aliceOtherDevice.sent, 'conversation_opened')).toContainEqual(expect.objectContaining({ conversationId: 'new-conversation-id' }));
      expect(findEvents(bob.sent, 'conversation_opened')).toEqual([]);

      await aliceOtherDevice.handler.handleMessage(
        JSON.stringify({ type: 'open_conversation', conversationId: 'new-conversation-id', workspacePath: slot.workspacePath, id: 'attach' }),
      );
      expect(findResponse(aliceOtherDevice.sent, 'attach')).toMatchObject({ success: true });
      expect(slot.conversationSurface?.snapshot().chat?.participants).toEqual(['alice']);
      await alice.handler.handleMessage(
        JSON.stringify({ type: 'submit_chat_message', conversationId: 'new-conversation-id', message: 'Start now', delivery: 'steer', id: 'send' }),
      );
      expect(findResponse(alice.sent, 'send')).toMatchObject({ success: true });
      expect(startedMessage).toBe('Start now');
      expect(slot.conversationSurface?.snapshot().chat?.kickoff).toBeUndefined();
      expect(findEvents(alice.sent, 'conversation_chat').some((event) => event.chat.kickoff !== undefined)).toBe(false);
    });

    it('broadcasts new-conversation availability to the same user’s other connections', async () => {
      const row = workspaceRow('/home/user/projects/agent', { favorite: true });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [row] });
      const conversations = new Map<string, ManagedSlot>([['new-conversation-id', createMockSlot({ id: 'new-conversation-id', workspacePath: '/home/user/projects/agent' })]]);
      const clientRegistry: ClientRegistry = new Map();
      const first = createTestHandler('client-1', { conversations, workspaceRegistry, clientRegistry });
      const second = createTestHandler('client-2', { conversations, workspaceRegistry, clientRegistry });
      first.sent.length = 0;
      second.sent.length = 0;

      await first.handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: '/home/user/projects/agent', id: 'req-open-broadcast' }));

      expect(findEvents(first.sent, 'conversation_opened')).toEqual([]);
      expect(findEvents(second.sent, 'conversation_opened')).toHaveLength(1);
      expect(findResponse(first.sent, 'req-open-broadcast')).toMatchObject({
        success: true,
        data: { conversationId: 'new-conversation-id', workspacePath: '/home/user/projects/agent', workspace: row },
      });
    });

    it('sends the new-conversation response before a conflict push', async ({ onTestFinished }) => {
      const workspacePath = '/home/user/projects/agent';
      const conversationId = 'new-conversation-id';
      const conversations = new Map([[conversationId, createMockSlot({ id: conversationId, workspacePath })]]);
      const { handler, sent } = createTestHandler('client-1', { conversations });
      const findProcesses = vi.mocked(findExternalPiProcesses).mockResolvedValueOnce([1234]);
      onTestFinished(() => {
        findProcesses.mockRestore();
      });

      await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath, id: 'req-open-conflict' }));

      const response = findResponse(sent, 'req-open-conflict');
      const [conflict] = findEvents(sent, 'conversation_conflict');
      expect(response).toMatchObject({ success: true, data: { conversationId } });
      expect(conflict).toMatchObject({ conversationId, processes: [{ pid: 1234, command: 'pi' }] });
      expect(sent.indexOf(response!)).toBeLessThan(sent.indexOf(conflict));
    });

    it('classifies an unlisted cwd on the fly and never lists or curates it', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pimote-workspace-'));
      writeFileSync(join(dir, 'SOUL.md'), '# Sidekick\n');
      mkdirSync(join(dir, '.pimote'));
      writeFileSync(join(dir, '.pimote', 'agent.json'), JSON.stringify({ name: 'Sidekick', description: 'runs errands' }));
      try {
        const update = vi.fn(async () => {});
        const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [], update });
        const conversations = new Map<string, ManagedSlot>([['new-conversation-id', createMockSlot({ id: 'new-conversation-id', workspacePath: dir })]]);
        const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

        await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: dir, id: 'req-open-agent' }));

        expect(findEvents(sent, 'conversation_opened')).toEqual([]);
        expect(findResponse(sent, 'req-open-agent')).toMatchObject({
          success: true,
          data: {
            conversationId: 'new-conversation-id',
            workspacePath: dir,
            workspace: {
              path: dir,
              name: basename(dir),
              nature: 'agent',
              agent: { name: 'Sidekick', description: 'runs errands' },
              shortcutCount: 0,
              favorite: false,
              archived: false,
              tags: [],
              missing: false,
              activeConversationCount: 1,
              externalProcessCount: 0,
            },
          },
        });
        // Opening a conversation in an unlisted cwd neither lists nor curates it.
        expect(update).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('serves an unlisted code cwd as a plain fallback row', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pimote-workspace-'));
      try {
        const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [] });
        const conversations = new Map<string, ManagedSlot>([['new-conversation-id', createMockSlot({ id: 'new-conversation-id', workspacePath: dir })]]);
        const { handler, sent } = createTestHandler('client-1', { conversations, workspaceRegistry });

        await handler.handleMessage(JSON.stringify({ type: 'open_conversation', workspacePath: dir, id: 'req-open-code' }));

        expect(findEvents(sent, 'conversation_opened')).toEqual([]);
        expect(findResponse(sent, 'req-open-code')).toMatchObject({
          success: true,
          data: {
            conversationId: 'new-conversation-id',
            workspacePath: dir,
            workspace: {
              path: dir,
              name: basename(dir),
              nature: 'code',
              shortcutCount: 0,
              favorite: false,
              archived: false,
              tags: [],
              missing: false,
              activeConversationCount: 1,
            },
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('resolves the workspace row for takeover_workspace', async () => {
      const row = workspaceRow('/home/user/projects/agent', { favorite: true, tags: ['kept'] });
      const workspaceRegistry = mockWorkspaceRegistry({ list: async () => [row] });
      const conversations = new Map<string, ManagedSlot>([['new-conversation-id', createMockSlot({ id: 'new-conversation-id', workspacePath: '/home/user/projects/agent' })]]);
      const clientRegistry: ClientRegistry = new Map();
      const requester = createTestHandler('client-1', { conversations, workspaceRegistry, clientRegistry });
      const other = createTestHandler('client-2', { conversations, workspaceRegistry, clientRegistry });
      requester.sent.length = 0;
      other.sent.length = 0;

      await requester.handler.handleMessage(JSON.stringify({ type: 'takeover_workspace', workspacePath: '/home/user/projects/agent', id: 'req-takeover' }));

      expect(findEvents(requester.sent, 'conversation_opened')).toEqual([]);
      expect(findEvents(other.sent, 'conversation_opened')).toHaveLength(1);
      expect(findResponse(requester.sent, 'req-takeover')).toMatchObject({
        success: true,
        data: {
          conversationId: 'new-conversation-id',
          workspacePath: '/home/user/projects/agent',
          workspace: { path: '/home/user/projects/agent', favorite: true, tags: ['kept'], activeConversationCount: 1 },
          killedProcesses: 0,
        },
      });
    });
  });

  describe('native bash commands', () => {
    it('rejects a bash command without its required conversation scope', async () => {
      const { handler, sent } = createTestHandler('client-1');

      await handler.handleMessage(JSON.stringify({ type: 'bash', id: 'bash-no-session', command: 'pwd' }));

      expect(findResponse(sent, 'bash-no-session')).toMatchObject({ success: false, error: 'conversationId is required' });
    });

    it('executes a visible bash command while the model streams and returns its native result', async () => {
      const slot = createMockSlot({ id: 'conversation-bash', connectedClientId: 'client-1' });
      const executeBash = vi.fn(async () => ({ output: String.raw`hello\n`, exitCode: 0, cancelled: false, truncated: false }));
      const recordBashResult = vi.fn();
      const emitUserBash = vi.fn(async () => undefined);
      mockConversationFixture(slot).executeBash = executeBash;
      mockConversationFixture(slot).recordBashResult = recordBashResult;
      mockConversationFixture(slot).extensionRunner = { emitUserBash };
      mockConversationFixture(slot).isBashRunning = false;
      mockConversationFixture(slot).isStreaming = true;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(
        JSON.stringify({
          type: 'bash',
          id: 'bash-request-1',
          conversationId: slot.slotState.id,
          command: String.raw`printf 'hello\n'`,
          excludeFromContext: false,
        }),
      );

      expect(emitUserBash).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'user_bash',
          command: String.raw`printf 'hello\n'`,
          excludeFromContext: false,
          cwd: slot.workspacePath,
        }),
      );
      expect(executeBash).toHaveBeenCalledWith(String.raw`printf 'hello\n'`, undefined, {
        id: 'bash-request-1',
        excludeFromContext: false,
        operations: undefined,
      });
      // executeBash records its own native result. Recording it again would
      // duplicate the entry in Pi history.
      expect(recordBashResult).not.toHaveBeenCalled();
      expect(findResponse(sent, 'bash-request-1')).toMatchObject({
        success: true,
        data: { result: { output: String.raw`hello\n`, exitCode: 0, cancelled: false, truncated: false } },
      });
    });

    it('fails closed with a distinct error when the user_bash extension handler throws', async () => {
      const slot = createMockSlot({ id: 'conversation-bash-throws', connectedClientId: 'client-1' });
      const executeBash = vi.fn();
      const recordBashResult = vi.fn();
      mockConversationFixture(slot).executeBash = executeBash;
      mockConversationFixture(slot).recordBashResult = recordBashResult;
      mockConversationFixture(slot).extensionRunner = {
        emitUserBash: vi.fn(async () => {
          throw new Error('handler boom');
        }),
      };
      mockConversationFixture(slot).isBashRunning = false;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'bash', id: 'bash-request-throws', conversationId: slot.slotState.id, command: 'pwd' }));

      // Fail-closed: neither local execution nor extension result recording runs.
      expect(executeBash).not.toHaveBeenCalled();
      expect(recordBashResult).not.toHaveBeenCalled();
      // Dispatch flags are reset by the case's finally, so the next command is admissible.
      expect(slot.conversationSurface?.isBashDispatching).toBe(false);
      expect(findResponse(sent, 'bash-request-throws')).toMatchObject({ success: false, error: 'bash_extension_error' });
    });

    it('passes extension-provided operations into native execution', async () => {
      const slot = createMockSlot({ id: 'conversation-bash-operations', connectedClientId: 'client-1' });
      const executeBash = vi.fn(async () => ({ output: String.raw`remote\n`, exitCode: 0, cancelled: false, truncated: false }));
      const operations = {};
      mockConversationFixture(slot).executeBash = executeBash;
      mockConversationFixture(slot).extensionRunner = { emitUserBash: vi.fn(async () => ({ operations })) };
      mockConversationFixture(slot).isBashRunning = false;
      const { handler } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'bash', id: 'bash-request-operations', conversationId: slot.slotState.id, command: 'pwd' }));

      expect(executeBash).toHaveBeenCalledWith('pwd', undefined, expect.objectContaining({ operations }));
    });

    it('records an extension-handled !! result without executing or duplicating native bash', async () => {
      const slot = createMockSlot({ id: 'conversation-bash-excluded', connectedClientId: 'client-1' });
      const executeBash = vi.fn();
      const recordBashResult = vi.fn();
      const result = {
        output: String.raw`secret\n`,
        exitCode: 17,
        cancelled: false,
        truncated: true,
        fullOutputPath: '/tmp/pimote-bash-output.log',
      };
      mockConversationFixture(slot).executeBash = executeBash;
      mockConversationFixture(slot).recordBashResult = recordBashResult;
      mockConversationFixture(slot).extensionRunner = { emitUserBash: vi.fn(async () => ({ result })) };
      mockConversationFixture(slot).isBashRunning = false;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(
        JSON.stringify({
          type: 'bash',
          id: 'bash-request-2',
          conversationId: slot.slotState.id,
          command: 'printf secret',
          excludeFromContext: true,
        }),
      );

      expect(executeBash).not.toHaveBeenCalled();
      expect(recordBashResult).toHaveBeenCalledWith('printf secret', result, { excludeFromContext: true });
      expect(findResponse(sent, 'bash-request-2')).toMatchObject({ success: true, data: { result } });
    });

    it('rejects a second bash while native execution is running without invoking an extension or process', async () => {
      const slot = createMockSlot({ id: 'conversation-bash-conflict', connectedClientId: 'client-1' });
      const executeBash = vi.fn(async () => ({ output: '', exitCode: 0, cancelled: false, truncated: false }));
      const emitUserBash = vi.fn();
      mockConversationFixture(slot).executeBash = executeBash;
      mockConversationFixture(slot).extensionRunner = { emitUserBash };
      mockConversationFixture(slot).isBashRunning = true;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'bash', id: 'bash-request-3', conversationId: slot.slotState.id, command: 'echo second' }));

      expect(emitUserBash).not.toHaveBeenCalled();
      expect(executeBash).not.toHaveBeenCalled();
      expect(findResponse(sent, 'bash-request-3')).toMatchObject({ success: false, error: 'bash_already_running' });
    });

    it('issues native abortBash for abort_bash without aborting the model stream', async () => {
      const slot = createMockSlot({ id: 'conversation-bash-abort', connectedClientId: 'client-1' });
      const abortBash = vi.fn();
      const abort = vi.fn(async () => {});
      mockConversationFixture(slot).abortBash = abortBash;
      mockConversationFixture(slot).abort = abort;
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });

      await handler.handleMessage(JSON.stringify({ type: 'abort_bash', id: 'bash-abort-1', conversationId: slot.slotState.id }));

      expect(abortBash).toHaveBeenCalledOnce();
      expect(abort).not.toHaveBeenCalled();
      expect(findResponse(sent, 'bash-abort-1')).toMatchObject({ success: true });
    });
  });
});

describe('abort queue recovery', () => {
  it('clears queued messages before abort and returns them only after settlement', async () => {
    const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
    const queued = { steering: ['first', 'second'], followUp: ['later'] };
    const cancelVoice = vi.fn();
    slot.eventBusRef.current = { emit: cancelVoice, on: () => () => {}, clear: () => {} };
    const clearQueue = vi.fn(() => {
      expect(cancelVoice).toHaveBeenCalledWith('pimote:voice:cancel-pending', undefined);
      return queued;
    });
    mockConversationFixture(slot).clearQueue = clearQueue;
    let finishAbort: () => void = () => {};
    mockConversationFixture(slot).abort = vi.fn(() => {
      expect(clearQueue).toHaveBeenCalledOnce();
      return new Promise<void>((resolve) => {
        finishAbort = resolve;
      });
    });
    const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });
    const pending = handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-queue', conversationId: slot.slotState.id }));
    await vi.waitFor(() => expect(mockConversationFixture(slot).abort).toHaveBeenCalledOnce());
    expect(findResponse(sent, 'abort-queue')).toBeUndefined();
    finishAbort();
    await pending;
    expect(findResponse(sent, 'abort-queue')).toMatchObject({ success: true, data: queued });
  });

  it('returns only the aborting client’s queued messages', async () => {
    const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
    const ownership = slot.slotState.interaction.queueOwnership;
    ownership.intend('steering', 'client-1', 'mine');
    ownership.syncFromPi('steering', ['mine']);
    ownership.intend('steering', 'client-2', 'theirs');
    ownership.syncFromPi('steering', ['mine', 'theirs']);
    mockConversationFixture(slot).clearQueue = () => ({ steering: ['mine', 'theirs'], followUp: [] });
    mockConversationFixture(slot).abort = async () => {};
    const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-own', conversationId: slot.slotState.id }));
    expect(findResponse(sent, 'abort-own')).toMatchObject({ success: true, data: { steering: ['mine'], followUp: [] } });
  });

  it('sends each other sender its own queued messages as drafts', async () => {
    const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
    const ownership = slot.slotState.interaction.queueOwnership;
    ownership.intend('steering', 'client-1', 'mine');
    ownership.syncFromPi('steering', ['mine']);
    ownership.intend('followUp', 'client-2', 'theirs-later');
    ownership.syncFromPi('followUp', ['theirs-later']);
    mockConversationFixture(slot).clearQueue = () => ({ steering: ['mine'], followUp: ['theirs-later'] });
    mockConversationFixture(slot).abort = async () => {};
    const conversations = new Map([[slot.slotState.id, slot]]);
    const other = createTestHandler('client-2', { conversations });
    await other.handler.claimConversation(slot.slotState.id, slot);
    const { handler } = createTestHandler('client-1', { conversations });
    await handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-drafts', conversationId: slot.slotState.id }));
    expect(findEvents(other.sent, 'queued_drafts_restored')).toEqual([
      {
        type: 'queued_drafts_restored',
        conversationId: slot.slotState.id,
        steering: [],
        followUp: ['theirs-later'],
      },
    ]);
  });

  it('holds an offline sender\u2019s drafts and delivers them on its next claim', async () => {
    const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
    const ownership = slot.slotState.interaction.queueOwnership;
    ownership.intend('followUp', 'client-2', 'theirs-later');
    ownership.syncFromPi('followUp', ['theirs-later']);
    mockConversationFixture(slot).clearQueue = () => ({ steering: [], followUp: ['theirs-later'] });
    mockConversationFixture(slot).abort = async () => {};
    const conversations = new Map([[slot.slotState.id, slot]]);
    const { handler } = createTestHandler('client-1', { conversations });
    await handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-offline', conversationId: slot.slotState.id }));

    const returning = createTestHandler('client-2', { conversations });
    await returning.handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'reopen', conversationId: slot.slotState.id, workspacePath: slot.workspacePath }));

    expect(findEvents(returning.sent, 'queued_drafts_restored')).toEqual([
      expect.objectContaining({ conversationId: slot.slotState.id, steering: [], followUp: ['theirs-later'] }),
    ]);
    await returning.handler.claimConversation(slot.slotState.id, slot);
    expect(findEvents(returning.sent, 'queued_drafts_restored')).toHaveLength(1);
  });

  it('returns captured messages when abort rejects', async () => {
    const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
    const queued = { steering: ['unsent'], followUp: [] };
    mockConversationFixture(slot).clearQueue = () => queued;
    mockConversationFixture(slot).abort = async () => {
      throw new Error('abort failed');
    };
    const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });
    await handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-error', conversationId: slot.slotState.id }));
    expect(findResponse(sent, 'abort-error')).toMatchObject({ success: false, data: queued, error: 'abort failed' });
  });

  it('returns captured messages when cancellation times out', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const slot = createMockSlot({ connectedClientId: 'client-1', status: 'working' });
      mockConversationFixture(slot).abort = () => new Promise(() => {});
      mockConversationFixture(slot).clearQueue = () => ({ steering: ['unsent'], followUp: [] });
      const { handler, sent } = createTestHandler('client-1', { conversations: new Map([[slot.slotState.id, slot]]) });
      const pending = handler.handleMessage(JSON.stringify({ type: 'abort', id: 'abort-timeout', conversationId: slot.slotState.id }));
      await vi.advanceTimersByTimeAsync(30_000);
      await pending;
      expect(findResponse(sent, 'abort-timeout')).toMatchObject({ success: false, error: 'abort_timeout', data: { steering: ['unsent'], followUp: [] } });
      expect(slot.slotState.status).toBe('working');
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('panel resync requests', () => {
  function createCapturingBus(): EventBusController & { emits: Array<{ channel: string; data: unknown }> } {
    const emits: Array<{ channel: string; data: unknown }> = [];
    return {
      emits,
      emit: (channel: string, data: unknown) => {
        emits.push({ channel, data });
      },
      on: () => () => {},
      clear: () => {},
    };
  }

  it('emits pimote:panels:sync with reason "claim" when a client claims a conversation', async () => {
    const bus = createCapturingBus();
    const session = createMockSlot({ id: 'session-1', connectedClientId: 'client-1', eventBus: bus });
    const conversations = new Map([['session-1', session]]);
    const { handler } = createTestHandler('client-1', { conversations });

    await handler.handleMessage(
      JSON.stringify({
        type: 'open_conversation',
        workspacePath: '/home/user/project',
        conversationId: 'session-1',
        id: 'req-claim',
      }),
    );

    const syncs = bus.emits.filter((e) => e.channel === 'pimote:panels:sync');
    expect(syncs).toHaveLength(1);
    expect(syncs[0].data).toEqual({ reason: 'claim' });
  });

  it('emits pimote:panels:sync with reason "reset" after a conversation replacement rebinds extensions', async () => {
    let capturedOnReset: (() => Promise<void>) | undefined;
    const bus = createCapturingBus();
    const mockAgentSession = {
      sessionId: 'old-session',
      subscribe: () => () => {},
      dispose: () => {},
      messages: [],
      model: null,
      thinkingLevel: 'default',
      getAvailableThinkingLevels: () => [],
      isStreaming: false,
      state: { streamingMessage: undefined, pendingToolCalls: new Set<string>() },
      isCompacting: false,
      sessionFile: undefined,
      sessionName: undefined,
      autoCompactionEnabled: false,
      resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
      promptTemplates: [],
      bindExtensions: async (bindings: any) => {
        if (bindings.commandContextActions) {
          capturedOnReset = async () => {
            mockAgentSession.sessionId = 'new-session';
            await bindings.commandContextActions.newSession();
          };
        }
      },
      modelRuntime: { getAvailable: async () => [] },
      clearQueue: () => ({ steering: [], followUp: [] }),
      navigateTree: async () => ({ cancelled: false }),
      sessionManager: { buildContextEntries: () => [], getBranch: () => [], getEntries: () => [] },
    };

    const slot = createMockSlot({ id: 'old-session', session: mockAgentSession, connectedClientId: null, eventBus: bus });
    mockRuntimeFixture(slot).newSession = async () => {
      mockAgentSession.sessionId = 'new-session';
      await mockRuntimeFixture(slot).rebind?.();
      return { cancelled: false };
    };

    const conversations = new Map([['old-session', slot]]);
    const { handler, conversationManager } = createTestHandler('my-client', { conversations });
    mockConversationManagerFixture(conversationManager).rebuildSlotState = (s: ManagedSlot) => {
      s.slotState = { ...s.slotState, id: s.runtime.session.sessionId };
    };

    await handler.handleMessage(
      JSON.stringify({
        type: 'open_conversation',
        workspacePath: '/home/user/project',
        conversationId: 'old-session',
        id: 'req-open',
      }),
    );
    expect(capturedOnReset).toBeDefined();
    await capturedOnReset!();

    const syncs = bus.emits.filter((e) => e.channel === 'pimote:panels:sync');
    expect(syncs).toMatchObject([{ data: { reason: 'claim' } }, { data: { reason: 'reset' } }]);
  });
});

describe('call_bind — dormant conversation reopen', () => {
  const SIGNAL_URL = 'https://speechmux.test/signal';

  function stubVoiceConversation(bindExtensions: () => Promise<void>, sessionFile?: string): MockConversationFixture {
    return {
      subscribe: () => () => {},
      dispose: () => {},
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      model: null,
      thinkingLevel: 'off',
      getAvailableThinkingLevels: () => [],
      isStreaming: false,
      state: { streamingMessage: undefined, pendingToolCalls: new Set<string>() },
      isCompacting: false,
      sessionFile,
      sessionId: 'session-1',
      sessionName: undefined,
      autoCompactionEnabled: false,
      bindExtensions,
      modelRuntime: { getAvailable: async () => [] },
      clearQueue: () => ({ steering: [], followUp: [] }),
      sessionManager: { buildContextEntries: () => [], getBranch: () => [], getEntries: () => [], getCwd: () => '/home/user/project' },
    };
  }

  function buildHarness(args: {
    monitorQueue?: (username: string) => Promise<{ snapshot: string; release: () => void }>;
    conversations: Map<string, ManagedSlot>;
    conversationRecords: WsConversationRecords;
    conversationMetadataStore?: WsConversationMetadataStore;
    workspaceRegistry?: WsWorkspaceRegistry;
  }) {
    const conversationManager = createMockConversationManager(args.conversations);
    if (args.workspaceRegistry) {
      args.workspaceRegistry.listLazy ??= args.workspaceRegistry.list;
      args.workspaceRegistry.requestStatusRefresh ??= async () => {};
    }
    const bus = { on: vi.fn(() => () => {}), emit: vi.fn(), clear: vi.fn() };
    const orchestrator = new VoiceOrchestrator({
      monitorQueue: args.monitorQueue,
      config: {
        roots: [],
        managerRoot: '/srv/manager-home',
        idleTimeout: 1_800_000,
        bufferSize: 1000,
        port: 0,
        voice: { speechmuxSignalUrl: SIGNAL_URL, speechmuxLlmWsUrl: 'wss://speechmux.test/llm' },
      } satisfies PimoteConfig,
      busResolver: {
        getEventBus: (id) => conversationManager.getAgent?.(id)?.voiceBus ?? (args.conversations.has(id) ? bus : null),
      },
    });
    const clientRegistry: ClientRegistry = new Map();
    const { ws, sent } = createMockWs();
    const handler = new WsHandler(
      '/srv/manager-home',
      conversationManager,
      args.conversationRecords,
      ws,
      createMockPushService(),
      args.conversationMetadataStore ?? createMockConversationMetadataStore(),
      'client-1',
      clientRegistry,
      orchestrator,
      undefined,
      args.workspaceRegistry,
    );
    clientRegistry.set('client-1', handler);
    return { handler, sent, conversationManager, orchestrator, bus, conversations: args.conversations };
  }

  function agentHarness() {
    const release = vi.fn();
    const monitorQueue = vi.fn(async (username: string) => ({ snapshot: username + ' queue', release }));
    const harness = buildHarness({ conversations: new Map(), conversationRecords: createMockConversationRecords(), monitorQueue });
    const cancel = vi.fn(async () => {});
    const folder = '/srv/manager-home';
    const conversationId = agentConversationId(folder);
    const chat = { id: conversationId, folder, voiceBus: harness.bus, cancel } as unknown as AgentChat;
    let live = false;
    harness.conversationManager.getAgent = (id) => (live && id === conversationId ? chat : undefined);
    harness.conversationManager.resolveAgentFolder = async (id) => (id === conversationId ? folder : undefined);
    harness.conversationManager.openAgent = async (path) => {
      if (path !== folder) {
        return undefined;
      }
      live = true;
      return chat;
    };
    return { ...harness, release, monitorQueue, cancel, conversationId };
  }

  it('binds the shared Manager without an observer and follows only the connection profile', async () => {
    const { handler, sent, orchestrator, bus, cancel, conversationId, release } = agentHarness();
    await handler.handleMessage(JSON.stringify({ id: 'early', type: 'call_abort', conversationId }));
    expect(findResponse(sent, 'early')?.success).toBe(false);
    await handler.handleMessage(JSON.stringify({ id: 'bind', type: 'call_bind', queue: true, username: 'someone-else' }));
    expect(findResponse(sent, 'bind')).toMatchObject({ success: true, data: { conversationId, webrtcSignalUrl: SIGNAL_URL } });
    expect(findEvents(sent, 'conversation_opened')).toEqual([]);
    expect(bus.emit).not.toHaveBeenCalled();
    await handler.handleMessage(JSON.stringify({ id: 'premature', type: 'call_abort', conversationId }));
    expect(findResponse(sent, 'premature')?.success).toBe(false);
    await handler.handleMessage(JSON.stringify({ id: 'ready', type: 'call_connected', conversationId, bindId: 'bind' }));
    expect(findResponse(sent, 'ready')).toMatchObject({ success: true });
    const snapshot = bus.emit.mock.calls.find(([type]) => type === 'pimote:voice:activate')?.[1].queueSnapshot;
    await expect(snapshot).resolves.toBe('default queue');
    await handler.handleMessage(JSON.stringify({ id: 'stop', type: 'call_abort', conversationId }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(orchestrator.isCallActive(conversationId)).toBe(true);
    handler.cleanup();
    expect(orchestrator.isCallActive(conversationId)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(bus.emit).toHaveBeenCalledWith('pimote:voice:deactivate', expect.objectContaining({ conversationId }));
  });

  it('direct calls to Manager do not start monitoring and compete for the same holder', async () => {
    const { handler, sent, conversationId, monitorQueue } = agentHarness();
    await handler.handleMessage(JSON.stringify({ id: 'bind', type: 'call_bind', conversationId }));
    expect(findResponse(sent, 'bind')).toMatchObject({ success: true, data: { conversationId } });
    await handler.handleMessage(JSON.stringify({ id: 'queue', type: 'call_bind', queue: true }));
    expect(findResponse(sent, 'queue')).toMatchObject({ success: false, error: 'call_bind_failed_owned' });
    expect(monitorQueue).not.toHaveBeenCalled();
    handler.cleanup();
  });

  function recordsWithConversationFile(file: string): WsConversationRecords {
    return createMockConversationRecords({
      resolveConversationPath: async (workspacePath: string, conversationId: string) =>
        workspacePath === '/home/user/project' && conversationId === 'session-1' ? file : undefined,
    });
  }

  it('reopens a record-backed dormant conversation without attaching an observer or syncing a transcript', async () => {
    const conversations = new Map<string, ManagedSlot>();
    const bindExtensions = vi.fn(async () => {});
    const { handler, sent, orchestrator, conversationManager } = buildHarness({
      conversations,
      conversationRecords: recordsWithConversationFile('/tmp/conversation-1.jsonl'),
      workspaceRegistry: mockWorkspaceRegistry({ list: async () => [workspaceRow('/home/user/project')] }),
    });
    mockConversationManagerFixture(conversationManager).openConversation = async (workspacePath: string, sessionFilePath?: string) => {
      expect(workspacePath).toBe('/home/user/project');
      expect(sessionFilePath).toBe('/tmp/conversation-1.jsonl');
      const slot = createMockSlot({
        id: 'session-1',
        workspacePath,
        session: stubVoiceConversation(bindExtensions, sessionFilePath),
      });
      conversations.set('session-1', slot);
      await slot.session.bindExtensions({});
      slot.slotState.extensionsBound = true;
      return 'session-1';
    };

    await handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId: 'session-1', id: 'req-bind' }));

    const resp = findResponse(sent, 'req-bind');
    expect(resp).toBeDefined();
    expect(resp!.success).toBe(true);
    expect(resp!.data).toMatchObject({ webrtcSignalUrl: SIGNAL_URL });
    // Holder recorded; no observer attached; extensions bound for the voice bus.
    expect(orchestrator.callHolder.get('session-1')).toBe('client-1');
    expect(conversations.get('session-1')!.observers.size).toBe(0);
    expect(bindExtensions).toHaveBeenCalledTimes(1);
    // No transcript or open fan-out — only the call status and the sidebar refresh.
    expect(findEvents(sent, 'conversation_opened')).toHaveLength(0);
    expect(findEvents(sent, 'full_resync')).toHaveLength(0);
    const statuses = findEvents(sent, 'call_status');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ status: 'binding' });
    const sidebar = findEvents(sent, 'conversation_state_changed');
    expect(sidebar).toHaveLength(1);
    expect(sidebar[0]).toMatchObject({ workspaceActiveConversationCount: 1 });
  });

  it('reports conversation_not_found when no record exists and never opens a conversation', async () => {
    const conversations = new Map<string, ManagedSlot>();
    const { handler, sent, conversationManager } = buildHarness({
      conversations,
      conversationRecords: createMockConversationRecords(),
      workspaceRegistry: mockWorkspaceRegistry({ list: async () => [workspaceRow('/home/user/project')] }),
    });
    const openConversation = vi.fn();
    mockConversationManagerFixture(conversationManager).openConversation = openConversation;

    await handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId: 'session-1', id: 'req-bind' }));

    const resp = findResponse(sent, 'req-bind');
    expect(resp).toBeDefined();
    expect(resp!.success).toBe(false);
    expect(resp!.error).toBe('call_bind_failed_conversation_not_found');
    expect(openConversation).not.toHaveBeenCalled();
  });

  it('reports conversation_not_found for an archived record without unarchiving', async () => {
    const conversations = new Map<string, ManagedSlot>();
    const { handler, sent, conversationManager } = buildHarness({
      conversations,
      conversationRecords: recordsWithConversationFile('/tmp/conversation-1.jsonl'),
      conversationMetadataStore: createMockConversationMetadataStore(['/tmp/conversation-1.jsonl']),
      workspaceRegistry: mockWorkspaceRegistry({ list: async () => [workspaceRow('/home/user/project')] }),
    });
    const openConversation = vi.fn();
    mockConversationManagerFixture(conversationManager).openConversation = openConversation;

    await handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId: 'session-1', id: 'req-bind' }));

    const resp = findResponse(sent, 'req-bind');
    expect(resp).toBeDefined();
    expect(resp!.success).toBe(false);
    expect(resp!.error).toBe('call_bind_failed_conversation_not_found');
    expect(openConversation).not.toHaveBeenCalled();
  });

  it.each([true, false, 'true', 1, undefined])('opts in only for literal car: true (received %j)', async (car) => {
    const conversations = new Map([['session-1', createMockSlot({ id: 'session-1' })]]);
    const { handler, bus } = buildHarness({ conversations, conversationRecords: createMockConversationRecords() });
    await handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId: 'session-1', id: 'bind', car }));
    await handler.handleMessage(JSON.stringify({ type: 'call_connected', id: 'ready', conversationId: 'session-1', bindId: 'bind' }));
    const activation = { type: 'pimote:voice:activate', username: 'default', speechmuxWsUrl: 'wss://speechmux.test/llm', conversationId: 'session-1' };
    expect(bus.emit).toHaveBeenCalledWith(activation.type, car === true ? { ...activation, car: true } : activation);
  });

  it.each([true, false])('releases only the matching bind of this holder, without a delayed call_ended (car: %s)', async (car) => {
    const conversationId = 'session-1';
    const conversations = new Map([[conversationId, createMockSlot({ id: conversationId })]]);
    const { handler, sent, orchestrator } = buildHarness({ conversations, conversationRecords: createMockConversationRecords() });
    const bind = (id: string) => handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId, id, car, force: true }));
    const release = (bindId: string) => handler.handleMessage(JSON.stringify({ type: 'call_end', conversationId, id: 'end-' + bindId, bindId }));

    await bind('first');
    await bind('second');
    await release('first');
    expect(findResponse(sent, 'end-first')?.success).toBe(true);
    expect(orchestrator.isCallActive(conversationId)).toBe(true);

    await release('second');
    expect(findResponse(sent, 'end-second')?.success).toBe(true);
    expect(orchestrator.isCallActive(conversationId)).toBe(false);

    expect(findEvents(sent, 'call_ended')).toHaveLength(0);
    await bind('handset');
    await orchestrator.bindCall({ conversationId, clientId: 'another-client', force: true, car, bindId: 'third' });
    sent.length = 0;
    await release('handset');
    await release('third');
    expect(orchestrator.callHolder.get(conversationId)).toBe('another-client');
    expect(findEvents(sent, 'call_ended')).toHaveLength(0);
  });

  it('binds a live conversation directly without touching the disk', async () => {
    const bindExtensions = vi.fn(async () => {});
    const conversations = new Map<string, ManagedSlot>([['session-1', createMockSlot({ id: 'session-1', session: stubVoiceConversation(bindExtensions) })]]);
    const { handler, sent, conversationManager, orchestrator } = buildHarness({ conversations, conversationRecords: createMockConversationRecords() });
    const openConversation = vi.fn();
    mockConversationManagerFixture(conversationManager).openConversation = openConversation;

    await handler.handleMessage(JSON.stringify({ type: 'call_bind', conversationId: 'session-1', id: 'req-bind' }));

    const resp = findResponse(sent, 'req-bind');
    expect(resp).toBeDefined();
    expect(resp!.success).toBe(true);
    expect(openConversation).not.toHaveBeenCalled();
    expect(orchestrator.callHolder.get('session-1')).toBe('client-1');
  });
});

describe('client slot takeover', () => {
  function createHandlerFor(clientId: string, clientRegistry: ClientRegistry) {
    const { ws } = createMockWs();
    const handler = new WsHandler(
      '/srv/manager-home',
      createMockConversationManager(),
      createMockConversationRecords(),
      ws,
      createMockPushService(),
      createMockConversationMetadataStore(),
      clientId,
      clientRegistry,
    );
    handler.cleanup = vi.fn();
    handler.closeWebSocket = vi.fn();
    return handler;
  }

  it('lets distinct clientIds coexist and evicts only the same id', () => {
    const clientRegistry: ClientRegistry = new Map();
    const tabOne = createHandlerFor('client-1', clientRegistry);
    const tabTwoReloaded = createHandlerFor('client-1', clientRegistry);
    const otherClient = createHandlerFor('client-2', clientRegistry);

    takeOverClientSlot(clientRegistry, 'client-1', tabOne);
    takeOverClientSlot(clientRegistry, 'client-2', otherClient);

    // The two-tab regression: distinct ids are first-class, no eviction.
    expect(tabOne.cleanup).not.toHaveBeenCalled();
    expect(tabOne.closeWebSocket).not.toHaveBeenCalled();
    expect(otherClient.cleanup).not.toHaveBeenCalled();
    expect(clientRegistry.get('client-1')).toBe(tabOne);
    expect(clientRegistry.get('client-2')).toBe(otherClient);

    // Same id reconnect (page reload of the same tab): evict only that id.
    takeOverClientSlot(clientRegistry, 'client-1', tabTwoReloaded);
    expect(tabOne.cleanup).toHaveBeenCalledTimes(1);
    expect(tabOne.closeWebSocket).toHaveBeenCalledTimes(1);
    expect(otherClient.cleanup).not.toHaveBeenCalled();
    expect(otherClient.closeWebSocket).not.toHaveBeenCalled();
    expect(clientRegistry.get('client-1')).toBe(tabTwoReloaded);
  });

  it('points the registry at the replacement before evicting the stale handler', () => {
    // The stale handler's close handler skips its own cleanup once the
    // registry no longer names it — registration must land first.
    const clientRegistry: ClientRegistry = new Map();
    const oldHandler = createHandlerFor('client-1', clientRegistry);
    clientRegistry.set('client-1', oldHandler);
    const registryAtEviction: Array<ClientRegistry> = [];
    oldHandler.cleanup = vi.fn(() => {
      registryAtEviction.push(new Map(clientRegistry));
    });

    const newHandler = createHandlerFor('client-1', clientRegistry);
    takeOverClientSlot(clientRegistry, 'client-1', newHandler);

    expect(registryAtEviction).toHaveLength(1);
    expect(registryAtEviction[0].get('client-1')).toBe(newHandler);
  });
});
