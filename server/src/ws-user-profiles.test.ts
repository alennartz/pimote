import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createConversationSurface, createConversationInteractionState } from './conversation-surface.js';
import type { BorrowedAgentSession } from '@pimote/sdk/subagents';
import { UserProfiles } from './user-profiles.js';
import { waitForSlotUiResponse } from './conversation-slot.js';
import type { ConversationRef } from './user-profiles.js';
import { WsHandler } from './ws-handler.js';
import type { ClientRegistry, WsServerDependencies } from './ws-handler.js';
import { createServer } from './server.js';
import type { PimoteServer } from './server.js';
import { InMemoryStaticHostRegistry } from './static-host/registry.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';
import type { DownloadItem, PimoteEvent, PimoteResponse, PimoteConversationEvent } from '../../shared/dist/index.js';
import { EventBuffer } from './event-buffer.js';
import type { ManagedSlot, PimoteConversationManager, ConversationObserver, SlotState } from './conversation-manager.js';
import type { ConversationRecords } from './conversation-records.js';
import { PushNotificationService } from './push-notification.js';
import { FilePushSubscriptionStore } from './push-infrastructure.js';

// Harness (mirrors ws-handler.test.ts's handler/registry pair construction)

interface UserConversationsTestEvent {
  type: 'user_conversations_changed';
  conversations: Array<{ conversationId: string; workspacePath: string }>;
  fresh: boolean;
}

function isUserConversationsTestEvent(value: unknown): value is UserConversationsTestEvent {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('type' in value) ||
    value.type !== 'user_conversations_changed' ||
    !('fresh' in value) ||
    typeof value.fresh !== 'boolean' ||
    !('conversations' in value) ||
    !Array.isArray(value.conversations)
  ) {
    return false;
  }
  return value.conversations.every(
    (conversation) =>
      typeof conversation === 'object' &&
      conversation !== null &&
      'conversationId' in conversation &&
      typeof conversation.conversationId === 'string' &&
      'workspacePath' in conversation &&
      typeof conversation.workspacePath === 'string',
  );
}

function createMockEventBuffer(opts?: { replayResult?: Array<PimoteConversationEvent> | null }): EventBuffer {
  const events = opts?.replayResult;
  const maxCursor = events && events.length > 0 ? Math.max(...events.map((e) => e.cursor)) : 0;
  const buffer = new EventBuffer(10);
  Object.defineProperty(buffer, 'currentCursor', { get: () => maxCursor });
  buffer.replay = (fromCursor: number) => {
    if (events === null) {
      return null;
    }
    return (events ?? []).filter((event) => event.cursor > fromCursor);
  };
  buffer.onEvent = () => {};
  buffer.expectPromptEcho = () => {};
  buffer.invalidateReplay = vi.fn();
  return buffer;
}

function createMockSlot(id: string, workspacePath = '/home/user/project'): ManagedSlot {
  const mockConversation = createMockAgentSession(id, workspacePath);

  const slotState: SlotState = {
    id,
    eventBuffer: createMockEventBuffer(),
    status: 'idle',
    needsAttention: false,
    idleSince: Date.now(),
    unsubscribe: () => {},
    pendingUiResponses: new Map(),
    extensionsBound: false,
    sessionIdentity: mockConversation,
    panelState: new Map(),
    downloads: [] as Array<DownloadItem>,
    panelListenerUnsubs: [],
    panelThrottleTimer: null,
    treeNavigationInProgress: false,
    interaction: createConversationInteractionState(),
  };

  const runtime: any = { session: mockConversation, rebind: undefined };
  runtime.setRebindSession = () => {};

  const slot: ManagedSlot = {
    runtime,
    workspacePath,
    eventBusRef: { current: null },
    observers: new Map(),
    slotState,
    get session() {
      return this.runtime.session;
    },
  };
  slot.conversationSurface = createConversationSurface({
    conversationId: id,
    session: mockConversation,
    kind: 'root',
    eventBuffer: slotState.eventBuffer,
    interaction: slotState.interaction,
  });
  void slot.conversationSurface.initialize();
  return slot;
}

/** Members the harness needs on the mock beyond the borrowed projection. */
type MockAgentSessionExtras = {
  dispose: () => void;
  getAvailableThinkingLevels: () => Array<string>;
  resourceLoader: { getSkills: () => { skills: Array<never>; diagnostics: Array<never> } };
  promptTemplates: Array<never>;
  bindExtensions: () => Promise<void>;
  modelRuntime: { getAvailable: () => Promise<Array<never>> };
  sessionName: undefined;
  autoCompactionEnabled: boolean;
};

function createMockAgentSession(id: string, workspacePath: string): BorrowedAgentSession & MockAgentSessionExtras {
  return {
    sessionId: id,
    sessionFile: undefined,
    messages: [],
    model: null,
    thinkingLevel: 'default',
    isStreaming: false,
    isIdle: false,
    isCompacting: false,
    isBashRunning: false,
    subscribe: () => () => {},
    prompt: vi.fn(() => new Promise<void>(() => {})),
    steer: vi.fn(),
    followUp: vi.fn(),
    abort: vi.fn(async () => undefined),
    executeBash: vi.fn(),
    abortBash: vi.fn(),
    setModel: vi.fn(async () => undefined),
    cycleModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(),
    cycleThinkingLevel: vi.fn(() => undefined),
    setAutoCompactionEnabled: vi.fn(),
    compact: vi.fn(async () => undefined),
    navigateTree: vi.fn(async () => undefined),
    getContextUsage: vi.fn(() => undefined),
    getSessionStats: vi.fn(),
    clearQueue: () => ({ steering: [], followUp: [] }),
    sessionManager: {
      getEntries: () => [],
      getBranch: () => [],
      buildContextEntries: () => [],
      getTree: () => [],
      getLeafId: () => undefined,
      getLabel: () => undefined,
      appendLabelChange: () => {},
      getCwd: () => workspacePath,
    },
    getSteeringMessages: vi.fn(() => []),
    state: { streamingMessage: undefined, pendingToolCalls: new Set<string>(), errorMessage: undefined },
    dispose: () => {},
    getAvailableThinkingLevels: () => [],
    resourceLoader: { getSkills: () => ({ skills: [], diagnostics: [] }) },
    promptTemplates: [],
    bindExtensions: async () => {},
    modelRuntime: { getAvailable: async () => [] },
    sessionName: undefined,
    autoCompactionEnabled: false,
  };
}

function createMockConversationManager(conversations: Map<string, ManagedSlot>): PimoteConversationManager {
  return {
    getConversation: (id: string) => conversations.get(id),
    getSlot: (id: string) => conversations.get(id) ?? null,
    getAllConversations: () => Array.from(conversations.values()),
    getLastKnownGitBranch: () => null,
    withConversationOperation: async <T>(_id: string, operation: () => Promise<T>): Promise<T> => operation(),
    attachObserver: async (id: string, observer: ConversationObserver) => {
      conversations.get(id)?.observers.set(observer.clientId, observer);
    },
    detachObserver: (id: string, clientId: string, ws?: ConversationObserver['ws']) => {
      const observer = conversations.get(id)?.observers.get(clientId);
      if (!observer || (ws !== undefined && observer.ws !== ws)) {
        return;
      }
      conversations.get(id)?.observers.delete(clientId);
    },
    openConversation: async (workspacePath: string) => {
      const id = `fresh-${conversations.size + 1}`;
      conversations.set(id, createMockSlot(id, workspacePath));
      return id;
    },
    closeConversation: async () => {},
  };
}

function createMockConversationRecords(
  overrides: {
    listConversationRecords?: ConversationRecords['listConversationRecords'];
    resolveConversationPath?: ConversationRecords['resolveConversationPath'];
    deleteConversation?: ConversationRecords['deleteConversation'];
  } = {},
): ConversationRecords {
  return {
    listConversationRecords: overrides.listConversationRecords ?? (async () => []),
    resolveConversationPath: overrides.resolveConversationPath ?? (async () => undefined),
    deleteConversation: overrides.deleteConversation,
  };
}

function createMockConversationMetadataStore(): FileConversationMetadataStore {
  const archived = new Set<string>();
  return {
    isArchived: (path: string) => archived.has(path),
    getArchivedLookup: (paths: Array<string>) => new Map(paths.map((path) => [path, archived.has(path)])),
    setArchived: async (path: string, next: boolean) => {
      if (next) {
        archived.add(path);
      } else {
        archived.delete(path);
      }
    },
  };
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

interface TestContext {
  handler: WsHandler;
  ws: any;
  sent: Array<PimoteEvent | PimoteResponse>;
  user: string;
  conversationManager: PimoteConversationManager;
}

function createTestHandler(
  clientId: string,
  opts: {
    user: string;
    userProfiles: UserProfiles;
    acceptsConversationInvites?: boolean;
    rotation?: WsServerDependencies['rotation'];
    peer?: { shareManager: boolean };
    conversations?: Map<string, ManagedSlot>;
    conversationManager?: PimoteConversationManager;
    clientRegistry?: ClientRegistry;
    conversationRecords?: ConversationRecords;
    conversationMetadataStore?: ReturnType<typeof createMockConversationMetadataStore>;
    pushNotificationService?: PushNotificationService;
  },
): TestContext {
  const conversations = opts.conversations ?? new Map();
  const conversationManager = opts.conversationManager ?? createMockConversationManager(conversations);
  const clientRegistry = opts.clientRegistry ?? new Map();
  const pushNotificationService =
    opts.pushNotificationService ??
    new PushNotificationService({ sendNotification: async () => ({ statusCode: 201 }) }, { load: async () => [], save: async () => {} }, opts.userProfiles);
  const { ws, sent } = createMockWs();
  const handler = new WsHandler(
    '/srv/manager-home',
    conversationManager,
    opts.conversationRecords ?? createMockConversationRecords(),
    ws,
    pushNotificationService,
    opts.conversationMetadataStore ?? createMockConversationMetadataStore(),
    clientId,
    clientRegistry,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.rotation ? { rotation: opts.rotation } : undefined,
    opts.userProfiles,
    opts.user,
    undefined,
    undefined,
    opts.acceptsConversationInvites,
    opts.peer,
  );
  clientRegistry.set(clientId, handler);
  return { handler, ws, sent, user: opts.user, conversationManager };
}

/** Wire the manager's rekey hook exactly as server.ts does at boot. */
function wireRekeyRelink(conversationManager: PimoteConversationManager, store: UserProfiles, clientRegistry: ClientRegistry): void {
  conversationManager.onSlotRekeyed = (oldId, newId, workspacePath, observerClientIds) =>
    WsHandler.relinkConversationAcrossRekey(store, clientRegistry, oldId, newId, workspacePath, observerClientIds);
}

function findResponse(sent: Array<any>, id: string): PimoteResponse | undefined {
  return sent.find((m) => 'id' in m && m.id === id);
}

/** The set-and-freshness view of profile events — what the set flows assert.
 *  Order and selection have their own assertions below. */
function userConversationsEvents(sent: Array<any>): Array<{ type: string; conversations: Array<ConversationRef>; fresh: boolean }> {
  return sent.flatMap((m) => (m.type === 'user_conversations_changed' ? [{ type: m.type, conversations: m.conversations, fresh: m.fresh }] : []));
}

/** The whole profile event, order and selection included. */
function profileEvents(sent: Array<any>): Array<any> {
  return sent.filter((m) => m.type === 'user_conversations_changed');
}

async function open(ctx: TestContext, conversationId: string, id: string): Promise<void> {
  await ctx.handler.handleMessage(JSON.stringify({ type: 'open_conversation', conversationId, workspacePath: '/home/user/project', lastCursor: 0, id }));
  expect(findResponse(ctx.sent, id)).toMatchObject({ success: true });
}

function makeDownloads(): DownloadManagerShape {
  return {
    activate: vi.fn(),
    deactivate: vi.fn(),
    detach: vi.fn(),
    offer: vi.fn(),
    cancel: vi.fn(),
    claim: vi.fn(),
    snapshot: vi.fn(() => []),
  };
}
type DownloadManagerShape = ReturnType<typeof makeDownloads>;

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'ws-user-profiles-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function storePath(): string {
  return join(tempDir, 'user-profiles.json');
}

const S1: ConversationRef = { conversationId: 'conversation-1', workspacePath: '/home/user/project' };

describe('private conversation recaps', () => {
  it('keeps recap responses private and persists only participation and explicit progress', async () => {
    const userProfiles = new UserProfiles(storePath());
    await userProfiles.load();
    const slot = createMockSlot(S1.conversationId);
    const transcript = SessionManager.inMemory();
    const append = (text: string, username: string) => transcript.appendMessage({ role: 'user', content: text, timestamp: Date.now() }, { id: text, username });
    const first = append('Earlier discussion', 'alice');
    Object.defineProperties(slot.session, {
      sessionManager: { value: transcript },
      model: { value: { contextWindow: 8192, maxTokens: 1024 } },
      modelRuntime: { value: { completeSimple: async () => ({ content: [{ type: 'text', text: 'Private result' }] }) } },
      prompt: { value: async () => {} },
    });
    const opts = { userProfiles, conversations: new Map([[S1.conversationId, slot]]), clientRegistry: new Map() };
    const alice = createTestHandler('alice-tab', { ...opts, user: 'alice' });
    const bob = createTestHandler('bob-tab', { ...opts, user: 'bob' });
    let sequence = 0;
    const send = async (ctx: TestContext, type: string, fields = {}) => {
      const id = String(++sequence);
      await ctx.handler.handleMessage(JSON.stringify({ type, id, conversationId: S1.conversationId, ...fields }));
      return findResponse(ctx.sent, id);
    };
    expect(await send(bob, 'request_recap', { anchorId: null })).toMatchObject({ success: false });
    await open(alice, S1.conversationId, 'open-a');
    expect(await send(alice, 'get_recap_anchor')).toMatchObject({ data: { anchorId: null, eligible: false } });
    expect(await send(alice, 'request_recap', { anchorId: null })).toMatchObject({ success: false });
    expect(await send(alice, 'steer', { message: 'A queued contribution' })).toMatchObject({ success: true });
    expect(await send(alice, 'get_recap_anchor')).toMatchObject({ data: { anchorId: first, eligible: false } });
    await open(bob, S1.conversationId, 'open-b');
    const end = append('More discussion', 'bob');
    expect(await send(alice, 'request_recap', { anchorId: end })).toMatchObject({ success: false });
    const bobBefore = bob.sent.length;
    expect(await send(alice, 'request_recap', { anchorId: first })).toMatchObject({ data: { text: 'Private result', throughId: end } });
    expect(bob.sent.slice(bobBefore)).toEqual([]);
    expect(transcript.getLeafId()).toBe(end);
    expect(await send(alice, 'get_recap_anchor')).toMatchObject({ data: { anchorId: first, eligible: true } });
    append('Not covered', 'bob');
    expect(await send(alice, 'mark_caught_up', { throughId: end })).toMatchObject({ success: true });
    expect(await send(alice, 'mark_caught_up', { throughId: first })).toMatchObject({ success: true });
    expect(await send(alice, 'mark_caught_up', { throughId: 'other-conversation-entry' })).toMatchObject({ success: false });
    expect(await send(bob, 'get_recap_anchor')).toMatchObject({ data: { anchorId: null } });
    const restored = new UserProfiles(storePath());
    await restored.load();
    expect(restored.participationAnchor('alice', S1.conversationId)).toBe(end);
    expect(restored.participationAnchor('bob', S1.conversationId)).toBeNull();
    await send(bob, 'extension_ui_response', { requestId: 'stale', confirmed: true });
    expect(await send(bob, 'get_recap_anchor')).toMatchObject({ data: { anchorId: null } });
    const dialog = waitForSlotUiResponse(slot, 'decision', { type: 'extension_ui_request', requestId: 'decision', method: 'confirm', title: 'Proceed?' });
    await send(bob, 'extension_ui_response', { requestId: 'decision', confirmed: true });
    expect(await dialog).toBe(true);
    expect(await send(bob, 'get_recap_anchor')).toMatchObject({ data: { anchorId: transcript.getLeafId(), eligible: false } });
    expect(await send(alice, 'get_recap_anchor')).toMatchObject({ data: { anchorId: end, eligible: true } });
  });
});

describe('conversation push delivery', () => {
  it('piggybacks the complete profile and coalesces removals only for opted-in native subscribers', async () => {
    const profiles = new UserProfiles(storePath());
    await profiles.link('alice', S1);
    await profiles.link('bob', S1);
    const store = new FilePushSubscriptionStore(join(tempDir, 'push-subscriptions.json'));
    const deliveries: Array<{ endpoint: string; payload: string }> = [];
    const makeService = () =>
      new PushNotificationService(
        {
          async sendNotification({ endpoint }, payload) {
            deliveries.push({ endpoint, payload });
            return { statusCode: 201 };
          },
        },
        store,
        profiles,
      );
    const registration = makeService();
    for (const [user, endpoint, nativeSync] of [
      ['alice', 'chrome', false],
      ['alice', 'phone', true],
      ['bob', 'otherPhone', true],
    ] as const) {
      await registration.addSubscription(user, { endpoint, keys: { p256dh: 'public', auth: 'secret' }, nativeSync });
    }
    const push = makeService();
    await push.initialize();
    profiles.onNotificationRemoval = ({ user }) => push.scheduleSync(user);
    const ask = (requestId: string) => push.notify({ ...S1, workspaceName: 'project', reason: 'interaction', requestId, interaction: { method: 'input', title: 'Next?' } });
    await ask('one');
    await ask('two');
    const [one, two] = profiles.notificationState('alice').pending;
    expect(deliveries.flatMap(({ endpoint, payload }) => (endpoint === 'chrome' ? [JSON.parse(payload)] : []))).toMatchObject([
      { user: 'alice', state: { ids: [one.notificationId] } },
      { user: 'alice', state: { ids: [one.notificationId, two.notificationId] } },
    ]);
    deliveries.length = 0;
    vi.useFakeTimers();
    try {
      push.resolveInteraction(S1.conversationId, 'one');
      push.resolveInteraction(S1.conversationId, 'two');
      await ask('three');
      const third = profiles.notificationState('alice').pending[0];
      expect(deliveries).toHaveLength(3);
      deliveries.length = 0;
      await vi.runAllTimersAsync();
      expect(deliveries.map(({ endpoint }) => endpoint).sort()).toEqual(['otherPhone', 'phone']);
      for (const { endpoint, payload } of deliveries) {
        expect(JSON.parse(payload)).toEqual({
          type: 'notification_sync',
          user: endpoint === 'phone' ? 'alice' : 'bob',
          state: { version: expect.any(Number), ids: [third.notificationId] },
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a phone read on the same user’s desktop without consuming another user’s alert', async () => {
    const userProfiles = new UserProfiles(storePath());
    await userProfiles.load();
    const clientRegistry: ClientRegistry = new Map();
    userProfiles.onNotificationChange = (state) => WsHandler.sendToUser(clientRegistry, state.user, state);
    const connect = (user: string, id: string) => createTestHandler(id, { user, userProfiles, clientRegistry });
    const desktop = connect('alice', 'desktop');
    const phone = connect('alice', 'phone');
    const bob = connect('bob', 'other');
    await userProfiles.link('alice', S1);
    await userProfiles.link('bob', S1);
    const delivered: Array<string> = [];
    const push = new PushNotificationService(
      {
        async sendNotification(_sub, data) {
          delivered.push(data);
          return { statusCode: 201 };
        },
      },
      { load: async () => [], save: async () => {} },
      userProfiles,
    );
    for (const user of ['alice', 'bob']) {
      await push.addSubscription(user, { endpoint: user, keys: { p256dh: 'key', auth: 'auth' } });
    }
    const notify = () => push.notify({ ...S1, workspaceName: 'project', reason: 'idle' });
    await notify();
    const first = userProfiles.notificationState('alice').pending[0];
    expect(delivered.map((data) => JSON.parse(data))).toEqual(['alice', 'bob'].map((user) => expect.objectContaining({ user, notificationId: first.notificationId })));
    await notify();
    const current = userProfiles.notificationState('alice').pending;
    const read = async (notificationId: number) =>
      phone.handler.handleMessage(
        JSON.stringify({
          type: 'acknowledge_notification',
          id: 'read',
          conversationId: S1.conversationId,
          notificationId,
          user: 'bob',
        }),
      );
    await read(first.notificationId);
    expect(userProfiles.notificationState('alice').pending).toEqual(current);
    await read(current[0].notificationId);
    expect(desktop.sent.at(-1)).toMatchObject({ type: 'notification_state', user: 'alice', pending: [] });
    expect(bob.sent.at(-1)).toMatchObject({ type: 'notification_state', user: 'bob', pending: current });
    await userProfiles.unlinkAll(S1.conversationId);
    expect(bob.sent.at(-1)).toMatchObject({ type: 'notification_state', user: 'bob', pending: [] });
  });

  it('delivers to devices of linked users after disconnect and stops when a user leaves', async () => {
    const userProfiles = new UserProfiles(storePath());
    await userProfiles.load();
    const conversations = new Map([[S1.conversationId, createMockSlot(S1.conversationId, S1.workspacePath)]]);
    const clientRegistry: ClientRegistry = new Map();
    const pushStore = new FilePushSubscriptionStore(join(tempDir, 'push-subscriptions.json'));
    const received = new Set<string>();
    const makePushService = () =>
      new PushNotificationService(
        {
          sendNotification: async ({ endpoint }) => {
            received.add(endpoint);
            return { statusCode: 201 };
          },
        },
        pushStore,
        userProfiles,
      );
    const pushNotificationService = makePushService();
    await pushNotificationService.initialize();
    const connect = (user: string, id: string) => createTestHandler(id, { user, userProfiles, conversations, clientRegistry, pushNotificationService });
    const alice = connect('alice', 'alice-desktop');
    const phone = connect('alice', 'alice-phone');
    const bob = connect('bob', 'bob-phone');
    const carol = connect('carol', 'carol-desktop');
    const devices = [
      [alice, 'alice-desktop'],
      [phone, 'alice-phone'],
      [bob, 'bob-phone'],
      [carol, 'carol-desktop'],
    ] as const;
    await Promise.all(
      devices.map(async ([ctx, device]) => {
        await ctx.handler.handleMessage(
          JSON.stringify({
            type: 'register_push',
            id: 'register',
            subscription: { endpoint: `https://push.example.com/${device}`, keys: { p256dh: 'public', auth: 'secret' }, user: 'alice' },
          }),
        );
        expect(findResponse(ctx.sent, 'register')).toMatchObject({ success: true });
      }),
    );
    await open(alice, S1.conversationId, 'alice-open');
    await open(bob, S1.conversationId, 'bob-open');
    phone.handler.cleanup();
    bob.handler.cleanup();

    const pushAfterReload = makePushService();
    await pushAfterReload.initialize();
    const payload = { ...S1, workspaceName: 'project', reason: 'idle' } as const;
    await pushAfterReload.notify(payload);
    expect(received).toEqual(new Set(['alice-desktop', 'alice-phone', 'bob-phone'].map((device) => `https://push.example.com/${device}`)));

    received.clear();
    await alice.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: S1.conversationId, id: 'leave' }));
    expect(findResponse(alice.sent, 'leave')).toMatchObject({ success: true });
    await pushAfterReload.notify(payload);
    expect(received).toEqual(new Set(['https://push.example.com/bob-phone']));
  });
});

describe('conversation invitations', () => {
  async function setup() {
    const userProfiles = new UserProfiles(storePath());
    await userProfiles.load();
    const conversations = new Map([[S1.conversationId, createMockSlot(S1.conversationId, S1.workspacePath)]]);
    const clientRegistry: ClientRegistry = new Map();
    const connect = (clientId: string, user: string, acceptsConversationInvites = true) =>
      createTestHandler(clientId, { conversations, clientRegistry, userProfiles, user, acceptsConversationInvites });
    const sender = connect('alice', 'alice');
    await open(sender, S1.conversationId, 'open');
    return { userProfiles, conversations, connect, sender };
  }

  async function request(ctx: TestContext, type: 'list_conversation_invitees' | 'invite_to_conversation', id: string, user?: string) {
    await ctx.handler.handleMessage(JSON.stringify({ type, id, conversationId: S1.conversationId, user }));
    return findResponse(ctx.sent, id);
  }

  it('lists eligible users once and notifies only the invited user’s capable sockets without joining them', async () => {
    const { userProfiles, connect, sender } = await setup();
    const bobA = connect('bob-a', 'bob');
    const bobB = connect('bob-b', 'bob');
    const legacy = connect('legacy', 'bob', false);
    const carol = connect('carol', 'carol');
    connect('dan', 'dan', false);
    connect('alice-b', 'alice');
    connect('erin', 'erin');
    await userProfiles.link('erin', S1);
    await userProfiles.link('offline', { conversationId: 'elsewhere', workspacePath: '/' });

    expect(await request(sender, 'list_conversation_invitees', 'list')).toMatchObject({ success: true, data: { users: ['bob', 'carol'] } });
    expect(await request(sender, 'invite_to_conversation', 'send', 'bob')).toMatchObject({ success: true });
    const invitation = { type: 'conversation_invitation', ...S1, conversationName: '', fromUser: 'alice' };
    expect(bobA.sent).toContainEqual(invitation);
    expect(bobB.sent).toContainEqual(invitation);
    expect(legacy.sent).not.toContainEqual(invitation);
    expect(carol.sent).not.toContainEqual(invitation);
    expect(userProfiles.get('bob')).toEqual([]);
  });

  it('rejects stale recipients, nonmembers, self-invitations and vanished conversations at send time', async () => {
    const { connect, conversations, sender } = await setup();
    const bob = connect('bob', 'bob');
    const carol = connect('carol', 'carol');
    expect(await request(sender, 'list_conversation_invitees', 'list')).toMatchObject({ data: { users: ['bob', 'carol'] } });
    expect(await request(bob, 'list_conversation_invitees', 'not-member')).toMatchObject({ success: false });
    expect(await request(bob, 'invite_to_conversation', 'not-member-send', 'carol')).toMatchObject({ success: false });
    expect(await request(sender, 'invite_to_conversation', 'self', 'alice')).toMatchObject({ success: false });
    bob.ws.readyState = WebSocket.CLOSED;
    expect(await request(sender, 'invite_to_conversation', 'offline', 'bob')).toMatchObject({ success: false });
    await open(carol, S1.conversationId, 'join');
    expect(await request(sender, 'invite_to_conversation', 'joined', 'carol')).toMatchObject({ success: false });
    conversations.delete(S1.conversationId);
    const dan = connect('dan', 'dan');
    expect(await request(sender, 'invite_to_conversation', 'gone', 'dan')).toMatchObject({ success: false });
    for (const ctx of [bob, carol, dan]) {
      expect(ctx.sent).not.toContainEqual(expect.objectContaining({ type: 'conversation_invitation' }));
    }
  });
});

describe('user profile wire flows', () => {
  it('opens a conversation for one user and broadcasts the new set to their other connections only (no echo)', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const aliceB = createTestHandler('alice-b', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, conversations, clientRegistry });

    await open(aliceA, 'conversation-1', 'open-a');

    expect(store.get('alice')).toEqual([S1]);
    expect(userConversationsEvents(aliceA.sent)).toEqual([]);
    expect(userConversationsEvents(aliceB.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [S1], fresh: false }]);
    expect(userConversationsEvents(bob.sent)).toEqual([]);

    // A second connection opening the same conversation reports no profile change — no broadcast.
    const aliceAEventsBefore = userConversationsEvents(aliceA.sent).length;
    const aliceBEventsBefore = userConversationsEvents(aliceB.sent).length;
    await open(aliceB, 'conversation-1', 'open-b');
    expect(userConversationsEvents(aliceA.sent)).toHaveLength(aliceAEventsBefore);
    expect(userConversationsEvents(aliceB.sent)).toHaveLength(aliceBEventsBefore);
  });

  it('lists connected and offline users once and closes for a named user across tabs or offline', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const slot = createMockSlot(S1.conversationId);
    const conversationManager = createMockConversationManager(new Map([[S1.conversationId, slot]]));
    const clientRegistry: ClientRegistry = new Map();
    const connect = (id: string, user: string) => createTestHandler(id, { user, conversationManager, clientRegistry, userProfiles: store });
    const first = connect('a', 'alice');
    const second = connect('b', 'alice');
    const bob = connect('c', 'bob');
    connect('new', 'newcomer');
    await open(first, S1.conversationId, 'first');
    await open(second, S1.conversationId, 'second');
    await open(bob, S1.conversationId, 'other');
    await store.link('offline', S1);
    expect(WsHandler.listUsers(store, clientRegistry)).toEqual([
      { username: 'alice', connected: true },
      { username: 'bob', connected: true },
      { username: 'newcomer', connected: true },
      { username: 'offline', connected: false },
    ]);
    for (const user of ['alice', 'offline']) {
      expect(await WsHandler.closeForUser(conversationManager, clientRegistry, store, user, S1.conversationId)).toBe(true);
      expect(store.get(user)).toEqual([]);
    }
    for (const tab of [first, second]) {
      expect(userConversationsEvents(tab.sent).at(-1)?.conversations).toEqual([]);
    }
    expect([...slot.observers.keys()]).toEqual(['c']);
    expect(store.get('bob')).toEqual([S1]);
  });

  it('unlinks the requesting user everywhere on detach_conversation while other users keep their link', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const aliceB = createTestHandler('alice-b', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, conversations, clientRegistry });
    await open(aliceA, 'conversation-1', 'open-a');
    await open(aliceB, 'conversation-1', 'open-b');
    await open(bob, 'conversation-1', 'open-bob');

    const view = { ...S1, rootConversationId: S1.conversationId, conversationId: 'child-1', path: ['worker'] };
    await store.linkView('alice', view);
    await store.linkView('bob', view);
    await aliceA.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', conversationId: 'conversation-1', id: 'detach-a' }));

    expect(findResponse(aliceA.sent, 'detach-a')).toMatchObject({ success: true });
    expect(store.get('alice')).toEqual([]);
    expect(store.get('bob')).toEqual([S1]);
    expect(profileEvents(aliceB.sent).at(-1)?.views).toEqual([]);
    expect(store.views('bob')).toEqual([view]);
    expect(userConversationsEvents(aliceB.sent)).toEqual([
      { type: 'user_conversations_changed', conversations: [S1], fresh: false },
      { type: 'user_conversations_changed', conversations: [], fresh: false },
    ]);
    expect(slot.observers.has('alice-b')).toBe(false);
    // Bob's link and observer are untouched.
    expect(userConversationsEvents(bob.sent)).toEqual([]);
    expect(slot.observers.has('bob')).toBe(true);
    expect(slot.observers.has('alice-a')).toBe(false);
  });

  it('keeps the profile set unchanged when a socket dies', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    await open(aliceA, 'conversation-1', 'open-a');

    aliceA.handler.cleanup();

    expect(store.get('alice')).toEqual([S1]);
    expect(slot.observers.has('alice-a')).toBe(false);
    expect(slot.observers.has('alice-b')).toBe(false);
  });

  it('protects an archived draft across devices until five minutes after release, without affecting other readers', async () => {
    const store = new UserProfiles(storePath());
    const archived = { ...S1, archived: true } as const;
    await store.link('alice', archived);
    await store.link('bob', archived);
    const opts = { user: 'alice', userProfiles: store, clientRegistry: new Map() };
    const phone = createTestHandler('phone', opts);
    createTestHandler('desktop', opts);
    const bob = createTestHandler('bob', { ...opts, user: 'bob' });
    await bob.handler.handleMessage(JSON.stringify({ type: 'archive_view_state', conversationId: S1.conversationId, protected: true }));
    const protect = (active: boolean) => phone.handler.handleMessage(JSON.stringify({ type: 'archive_view_state', conversationId: S1.conversationId, protected: active }));
    const expire = () => WsHandler.expireArchiveViews(store, opts.clientRegistry);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await protect(true);
      vi.advanceTimersByTime(600_000);
      await expire();
      expect(store.get('alice')).toEqual([archived]);
      await protect(false);
      await expire();
      expect(store.get('alice')).toEqual([archived]);
      vi.advanceTimersByTime(300_000);
      await expire();
      expect(store.get('alice')).toEqual([]);
      expect(store.get('bob')).toEqual([archived]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains private draft protection through a disconnect and does not reset the away deadline on reconnect', async () => {
    const profiles = new UserProfiles(storePath());
    const archived = { ...S1, archived: true } as const;
    const clientRegistry: ClientRegistry = new Map();
    const connect = (userProfiles: UserProfiles) => createTestHandler('tablet', { user: 'alice', userProfiles, clientRegistry });
    const report = (tab: TestContext, draft: boolean) =>
      tab.handler.handleMessage(
        JSON.stringify({
          type: 'archive_view_state',
          conversationId: S1.conversationId,
          protected: draft,
          ...(draft && { draft: true }),
        }),
      );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await profiles.link('alice', archived);
      const first = connect(profiles);
      await report(first, true);
      first.handler.cleanup();
      clientRegistry.clear();
      const restored = new UserProfiles(storePath());
      await restored.load();
      vi.advanceTimersByTime(600_000);
      await WsHandler.expireArchiveViews(restored, clientRegistry);
      expect(restored.get('alice')).toEqual([archived]);
      const second = connect(restored);
      await report(second, false);
      vi.advanceTimersByTime(240_000);
      await report(connect(restored), false);
      await WsHandler.expireArchiveViews(restored, clientRegistry);
      expect(restored.get('alice')).toEqual([archived]);
      vi.advanceTimersByTime(60_000);
      const restarted = new UserProfiles(storePath());
      await restarted.load();
      await restarted.gc(new Set([S1.conversationId]), new Set([S1.conversationId]));
      expect(restarted.get('alice')).toEqual([]);
      // The original, disconnected instance never got the tab's final release.
      vi.advanceTimersByTime(8 * 24 * 60 * 60_000);
      await WsHandler.expireArchiveViews(profiles, new Map());
      expect(profiles.get('alice')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares an archived transcript and selection across devices without opening a runtime, including after restart', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const archived = { ...S1, archived: true };
    const path = join(tempDir, 'saved.jsonl');
    const timestamp = new Date().toISOString();
    await writeFile(
      path,
      [
        { type: 'session', version: 3, id: S1.conversationId, cwd: S1.workspacePath, timestamp },
        { type: 'message', id: 'first', parentId: null, timestamp, message: { role: 'user', content: 'Keep this context', timestamp: Date.now() } },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const conversationMetadataStore = createMockConversationMetadataStore();
    await conversationMetadataStore.setArchived(path, true);
    const conversations = new Map<string, ManagedSlot>();
    const options = {
      user: 'alice',
      userProfiles: store,
      conversations,
      clientRegistry: new Map(),
      conversationMetadataStore,
      conversationRecords: createMockConversationRecords({ resolveConversationPath: async () => path }),
    };
    const phone = createTestHandler('phone', options);
    const desktop = createTestHandler('desktop', options);
    const bob = createTestHandler('bob', { ...options, user: 'bob' });
    await phone.handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'read', ...archived }));
    expect(findResponse(phone.sent, 'read')).toMatchObject({ success: true, data: archived });
    expect(phone.sent).toContainEqual(expect.objectContaining({ type: 'full_resync', conversationId: S1.conversationId }));
    await phone.handler.handleMessage(JSON.stringify({ type: 'view_conversation', id: 'select', ...S1 }));
    expect(profileEvents(desktop.sent).at(-1)).toMatchObject({ conversations: [archived], selectedConversationId: S1.conversationId });
    expect(profileEvents(bob.sent)).toEqual([]);
    await desktop.handler.handleMessage(JSON.stringify({ type: 'expire_draft', id: 'stale', conversationId: S1.conversationId }));
    const restarted = new UserProfiles(storePath());
    await restarted.load();
    await restarted.gc(new Set([S1.conversationId]), new Set([S1.conversationId]));
    expect(restarted.get('alice')).toEqual([archived]);
    expect(restarted.selection('alice')).toBe(S1.conversationId);
    await desktop.handler.handleMessage(JSON.stringify({ type: 'detach_conversation', id: 'detach', conversationId: S1.conversationId }));
    expect(profileEvents(phone.sent).at(-1)).toMatchObject({ conversations: [], selectedConversationId: null });
    await phone.handler.handleMessage(JSON.stringify({ type: 'open_conversation', id: 'restore', ...archived, restoreArchive: true }));
    expect(findResponse(phone.sent, 'restore')).toMatchObject({ success: false });
    expect(store.get('alice')).toEqual([]);
    expect(conversations.size).toBe(0);
    expect(conversationMetadataStore.isArchived(path)).toBe(true);
  });

  it('removes an archived conversation from every profile and notifies each affected user, including the archiving connection', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('alice', S1);
    await store.link('bob', S1);
    const clientRegistry: ClientRegistry = new Map();
    const conversationMetadataStore = createMockConversationMetadataStore();
    const aliceA = createTestHandler('alice-a', {
      user: 'alice',
      userProfiles: store,
      clientRegistry,
      conversationMetadataStore,
      conversationRecords: createMockConversationRecords({ resolveConversationPath: async () => '/tmp/archive-me.jsonl' }),
    });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, clientRegistry, conversationMetadataStore });

    await aliceA.handler.handleMessage(
      JSON.stringify({ type: 'archive_conversation', workspacePath: '/home/user/project', conversationIds: ['conversation-1'], archived: true, id: 'archive' }),
    );

    expect(findResponse(aliceA.sent, 'archive')).toMatchObject({ success: true });
    expect(store.get('alice')).toEqual([]);
    expect(store.get('bob')).toEqual([]);
    // No exclusion: the archiving connection's user is affected and told too.
    expect(userConversationsEvents(aliceA.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
    expect(userConversationsEvents(bob.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
  });

  it('moves every holder across a rekey; observing connections are excluded, the other connections are told', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const conversationManager = createMockConversationManager(conversations);
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry, conversationManager });
    const aliceB = createTestHandler('alice-b', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob-a', { user: 'bob', userProfiles: store, conversations, clientRegistry });
    await open(aliceA, 'conversation-1', 'open-a');
    await open(bob, 'conversation-1', 'open-bob');

    const rekeyed: ConversationRef = { conversationId: 'conversation-2', workspacePath: '/home/user/project' };
    wireRekeyRelink(conversationManager, store, clientRegistry);
    await conversationManager.onSlotRekeyed!('conversation-1', 'conversation-2', '/home/user/project', new Set(['alice-a', 'bob-a']));

    // A rekey is shared: every holder follows, watcher or not.
    expect(store.get('alice')).toEqual([rekeyed]);
    expect(store.get('bob')).toEqual([rekeyed]);
    // Observers applied the swap locally via conversation_replaced — no echo.
    expect(userConversationsEvents(aliceA.sent)).toEqual([]);
    expect(userConversationsEvents(bob.sent)).toEqual([]);
    expect(userConversationsEvents(aliceB.sent)).toEqual([
      { type: 'user_conversations_changed', conversations: [S1], fresh: false },
      { type: 'user_conversations_changed', conversations: [rekeyed], fresh: false },
    ]);
  });

  it('follows a holder with no live observer to the new id instead of leaving the abandoned transcript', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('bob', S1);
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const conversationManager = createMockConversationManager(conversations);
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry, conversationManager });
    await open(aliceA, 'conversation-1', 'open-a');
    const bob = createTestHandler('bob-a', { user: 'bob', userProfiles: store, conversations, clientRegistry });

    const rekeyed: ConversationRef = { conversationId: 'conversation-2', workspacePath: '/home/user/project' };
    wireRekeyRelink(conversationManager, store, clientRegistry);
    await conversationManager.onSlotRekeyed!('conversation-1', 'conversation-2', '/home/user/project', new Set(['alice-a']));

    expect(store.get('bob')).toEqual([rekeyed]);
    expect(userConversationsEvents(bob.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [rekeyed], fresh: false }]);
  });

  it('tells every holder when a rekey fires with no observers at all', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('bob', S1);
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const conversationManager = createMockConversationManager(conversations);
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry, conversationManager });
    await open(aliceA, 'conversation-1', 'open-a');
    const bob = createTestHandler('bob-a', { user: 'bob', userProfiles: store, conversations, clientRegistry });

    const rekeyed: ConversationRef = { conversationId: 'conversation-2', workspacePath: '/home/user/project' };
    wireRekeyRelink(conversationManager, store, clientRegistry);
    await conversationManager.onSlotRekeyed!('conversation-1', 'conversation-2', '/home/user/project', new Set());

    expect(store.get('alice')).toEqual([rekeyed]);
    expect(store.get('bob')).toEqual([rekeyed]);
    // No conversation_replaced is coming for anyone — every connection is told.
    expect(userConversationsEvents(aliceA.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [rekeyed], fresh: false }]);
    expect(userConversationsEvents(bob.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [rekeyed], fresh: false }]);
  });

  it('intercepts a forwarded /new prompt: pi gets nothing, the actor moves to a fresh conversation, other holders stay', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('alice', S1);
    await store.link('bob', S1);
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const aliceB = createTestHandler('alice-b', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob-a', { user: 'bob', userProfiles: store, conversations, clientRegistry });
    await open(aliceA, 'conversation-1', 'open-a');
    await open(bob, 'conversation-1', 'open-bob');

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'prompt', conversationId: 'conversation-1', message: '/new', id: 'new-a' }));

    // The actor's profile moved to a fresh conversation in the same workspace.
    const newId = [...conversations.keys()].find((k) => k !== 'conversation-1')!;
    const newRef: ConversationRef = { conversationId: newId, workspacePath: '/home/user/project' };
    expect(findResponse(aliceA.sent, 'new-a')).toMatchObject({ success: true, data: { conversationId: newId, workspacePath: '/home/user/project' } });
    // pi never saw the prompt.
    expect(slot.session.prompt).not.toHaveBeenCalled();
    expect(store.get('alice')).toEqual([newRef]);
    // The acting connection now views the fresh conversation; its old observer is gone.
    expect(conversations.get(newId)!.observers.has('alice-a')).toBe(true);
    expect(slot.observers.has('alice-a')).toBe(false);
    // Other holders are untouched: bob keeps the old conversation live, linked, and observed.
    expect(store.get('bob')).toEqual([S1]);
    expect(slot.observers.has('bob-a')).toBe(true);
    // The identical sequence links then detaches; with the links pre-seeded,
    // Alice's other connection sees exactly the swap's two profile broadcasts.
    expect(userConversationsEvents(aliceB.sent)).toEqual([
      { type: 'user_conversations_changed', conversations: [S1, newRef], fresh: false },
      { type: 'user_conversations_changed', conversations: [newRef], fresh: false },
    ]);
    // The actor intercepted nothing locally, so the detach broadcast excludes
    // no one: it is told like any other connection and converges live.
    expect(userConversationsEvents(aliceA.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [newRef], fresh: false }]);
  });

  it('removes a closed conversation from every profile and notifies each affected user', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('alice', S1);
    await store.link('bob', S1);
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, conversations, clientRegistry });

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'close_conversation', conversationId: 'conversation-1', id: 'close-a' }));

    expect(findResponse(aliceA.sent, 'close-a')).toMatchObject({ success: true });
    expect(store.get('alice')).toEqual([]);
    expect(store.get('bob')).toEqual([]);
    expect(userConversationsEvents(aliceA.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
    expect(userConversationsEvents(bob.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
  });

  it('removes a deleted conversation from every profile and notifies each affected user', async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    await store.link('alice', S1);
    await store.link('bob', S1);
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', {
      user: 'alice',
      userProfiles: store,
      conversations,
      clientRegistry,
      conversationRecords: createMockConversationRecords({ resolveConversationPath: async () => undefined, deleteConversation: async () => true }),
    });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, conversations, clientRegistry });

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'delete_conversation', conversationId: 'conversation-1', workspacePath: '/home/user/project', id: 'delete-a' }));

    expect(findResponse(aliceA.sent, 'delete-a')).toMatchObject({ success: true });
    expect(store.get('alice')).toEqual([]);
    expect(store.get('bob')).toEqual([]);
    expect(userConversationsEvents(aliceA.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
    expect(userConversationsEvents(bob.sent)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: false }]);
  });

  it('survives a restart: a store reloaded over the same path serves the pre-restart sets', async () => {
    const path = storePath();
    const store = new UserProfiles(path);
    await store.load();
    const slot = createMockSlot('conversation-1');
    const conversations = new Map([['conversation-1', slot]]);
    const clientRegistry: ClientRegistry = new Map();
    const alice = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob-a', { user: 'bob', userProfiles: store, conversations, clientRegistry });
    await open(alice, 'conversation-1', 'open-a');
    await open(bob, 'conversation-1', 'open-bob');

    const reloaded = new UserProfiles(path);
    await reloaded.load();
    expect(reloaded.get('alice')).toEqual([S1]);
    expect(reloaded.get('bob')).toEqual([S1]);
    expect(reloaded.isFresh('alice')).toBe(false);
  });
});

describe('chip order wire flows', () => {
  it.each([true, false])('keeps Team membership, selection and rotation private on peer sockets (shareManager: %s)', async (shareManager) => {
    const userProfiles = aliceTeam();
    const team = { conversationId: 'team-beb33a7a-fee3-43f5-8f16-351239078855', workspacePath: 'team:beb33a7a-fee3-43f5-8f16-351239078855' };
    await userProfiles.link('alice', S1);
    await userProfiles.link('alice', team);
    await userProfiles.select('alice', team.conversationId);
    const rows = [S1, team].map((ref) => ({ ...ref, phase: 'waiting' as const, since: 1, revision: 'r' }));
    const rotation = { snapshot: async () => ({ rows, autoAdvance: true, archives: [], tasks: [] }), action: vi.fn(), messageSent: vi.fn() };
    const clientRegistry: ClientRegistry = new Map();
    const opts = { user: 'alice', clientRegistry, userProfiles, rotation };
    const peer = createTestHandler('peer', { ...opts, peer: { shareManager } });
    const local = createTestHandler('local', opts);
    peer.handler.sendToClient(WsHandler.userConversationsEvent(userProfiles, 'alice'));
    WsHandler.broadcastUserConversationsChanged(userProfiles, clientRegistry, 'alice');
    const projected = { conversations: [S1], order: [S1.conversationId], selectedConversationId: null };
    expect(profileEvents(peer.sent)).toMatchObject([projected, projected]);
    expect(profileEvents(local.sent)).toMatchObject([{ conversations: [S1, team], order: [S1.conversationId, team.conversationId], selectedConversationId: team.conversationId }]);
    expect(await peer.handler.readContribution({ type: 'get_rotation' }, 'alice')).toMatchObject({ rows: [rows[0]] });
    expect(await local.handler.readContribution({ type: 'get_rotation' })).toMatchObject({ rows });
    await peer.handler.handleMessage(
      JSON.stringify({ id: 'park', type: 'rotation_action', action: { op: 'park', conversationId: team.conversationId, park: { kind: 'manual' } } }),
    );
    expect(findResponse(peer.sent, 'park')).toMatchObject({ success: false });
    expect(rotation.action).not.toHaveBeenCalled();
  });

  it('routes rotation operations by the connected user and distinguishes automatic selection from deliberate navigation', async () => {
    const profiles = aliceTeam();
    const snapshot = { rows: [], autoAdvance: false, archives: [], tasks: [] };
    const rotation = { snapshot: vi.fn(async () => snapshot), action: vi.fn(async () => {}), messageSent: vi.fn() };
    const ctx = createTestHandler('conversation-client', { user: 'alex', userProfiles: profiles, rotation });
    await ctx.handler.handleMessage(JSON.stringify({ id: 'view', type: 'get_rotation', user: 'eve' }));
    expect(findResponse(ctx.sent, 'view')).toMatchObject({ success: true, data: snapshot });
    expect(rotation.snapshot).toHaveBeenCalledWith('alex');
    await ctx.handler.handleMessage(JSON.stringify({ id: 'update', type: 'rotation_action', action: { op: 'auto', enabled: true }, user: 'eve' }));
    expect(rotation.action).toHaveBeenCalledWith('alex', { op: 'auto', enabled: true });
    const { aliceA, aliceB } = await openTwo(profiles);
    await aliceA.handler.handleMessage(JSON.stringify({ id: 'auto', type: 'view_conversation', conversationId: 'conversation-1', automatic: true }));
    expect(profileEvents(aliceB.sent).at(-1)).toMatchObject({ selectedConversationId: 'conversation-1', automatic: true });
  });
  function aliceTeam() {
    const store = new UserProfiles(storePath());
    return store;
  }

  async function openTwo(store: UserProfiles) {
    const conversations = new Map([
      ['conversation-1', createMockSlot('conversation-1')],
      ['conversation-2', createMockSlot('conversation-2')],
    ]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const aliceB = createTestHandler('alice-b', { user: 'alice', userProfiles: store, conversations, clientRegistry });
    const bob = createTestHandler('bob', { user: 'bob', userProfiles: store, conversations, clientRegistry });
    await open(aliceA, 'conversation-1', 'open-1');
    await open(aliceA, 'conversation-2', 'open-2');
    return { store, conversations, aliceA, aliceB, bob };
  }

  it("stores a whole order and pushes it to the same user's other connections only", async () => {
    const store = aliceTeam();
    await store.load();
    const { aliceA, aliceB, bob } = await openTwo(store);
    expect(store.order('alice')).toEqual(['conversation-1', 'conversation-2']);

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'reorder_conversations', order: ['conversation-2', 'conversation-1'], baseVersion: 0, id: 'reorder-1' }));

    expect(findResponse(aliceA.sent, 'reorder-1')).toMatchObject({ success: true, data: { accepted: true, orderVersion: 1 } });
    expect(store.order('alice')).toEqual(['conversation-2', 'conversation-1']);
    expect(profileEvents(aliceA.sent)).toEqual([]);
    expect(profileEvents(aliceB.sent).at(-1)).toMatchObject({
      order: ['conversation-2', 'conversation-1'],
      selectedConversationId: null,
      orderVersion: 1,
    });
    expect(profileEvents(bob.sent)).toEqual([]);
  });

  it('refuses a reorder computed against a superseded order and hands the actor the current facts', async () => {
    const store = aliceTeam();
    await store.load();
    const { aliceA, aliceB } = await openTwo(store);

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'reorder_conversations', order: ['conversation-2', 'conversation-1'], baseVersion: 0, id: 'reorder-1' }));
    await aliceB.handler.handleMessage(JSON.stringify({ type: 'reorder_conversations', order: ['conversation-1', 'conversation-2'], baseVersion: 0, id: 'reorder-2' }));

    expect(findResponse(aliceB.sent, 'reorder-2')).toMatchObject({ success: true, data: { accepted: false, orderVersion: 1 } });
    expect(store.order('alice')).toEqual(['conversation-2', 'conversation-1']);
    expect(profileEvents(aliceB.sent).at(-1)).toMatchObject({ order: ['conversation-2', 'conversation-1'], orderVersion: 1 });
  });

  it('selects the viewed conversation for the whole user, clears its attention, and pushes it to the other connections', async () => {
    const store = aliceTeam();
    await store.load();
    const { conversations, aliceA, aliceB } = await openTwo(store);
    conversations.get('conversation-2')!.slotState.needsAttention = true;

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'view_conversation', conversationId: 'conversation-2', id: 'view-1' }));

    expect(store.selection('alice')).toBe('conversation-2');
    expect(conversations.get('conversation-2')!.slotState.needsAttention).toBe(false);
    expect(profileEvents(aliceA.sent)).toEqual([]);
    expect(profileEvents(aliceB.sent).at(-1)).toMatchObject({ selectedConversationId: 'conversation-2' });

    // Re-viewing the same conversation changes nothing, so nothing is pushed.
    const before = profileEvents(aliceB.sent).length;
    await aliceA.handler.handleMessage(JSON.stringify({ type: 'view_conversation', conversationId: 'conversation-2', id: 'view-2' }));
    expect(profileEvents(aliceB.sent)).toHaveLength(before);
  });

  it('links a viewed conversation the profile does not hold, so selection never names a conversation outside the set', async () => {
    const store = aliceTeam();
    await store.load();
    const conversationRecords = createMockConversationRecords({
      resolveConversationPath: async (workspacePath: string, conversationId: string) => `${workspacePath}/conversations/${conversationId}.jsonl`,
    });
    const conversations = new Map([['conversation-1', createMockSlot('conversation-1')]]);
    const clientRegistry: ClientRegistry = new Map();
    const aliceA = createTestHandler('alice-a', { user: 'alice', userProfiles: store, conversations, clientRegistry, conversationRecords });

    await aliceA.handler.handleMessage(JSON.stringify({ type: 'view_conversation', conversationId: 'conversation-1', workspacePath: '/home/user/project', id: 'view-1' }));

    expect(store.get('alice')).toEqual([{ conversationId: 'conversation-1', workspacePath: '/home/user/project' }]);
    expect(store.selection('alice')).toBe('conversation-1');
  });

  it('keeps an archived conversation out of the profile when a stale view arrives', async () => {
    const store = aliceTeam();
    await store.load();
    const other: ConversationRef = { conversationId: 'conversation-2', workspacePath: S1.workspacePath };
    await store.link('alice', other);
    await store.select('alice', other.conversationId);
    const sessionPath = '/tmp/archive-me.jsonl';
    const conversationMetadataStore = createMockConversationMetadataStore();
    await conversationMetadataStore.setArchived(sessionPath, true);
    const conversationRecords = createMockConversationRecords({ resolveConversationPath: async () => sessionPath });
    const alice = createTestHandler('alice', { user: 'alice', userProfiles: store, conversationMetadataStore, conversationRecords });

    await alice.handler.handleMessage(JSON.stringify({ type: 'view_conversation', conversationId: S1.conversationId, workspacePath: S1.workspacePath, id: 'view' }));

    expect(store.get('alice')).toEqual([other]);
    expect(store.selection('alice')).toBe(other.conversationId);
  });
});

describe('connect burst', () => {
  let server: PimoteServer;
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    log.mockRestore();
    warn.mockRestore();
    await server?.close();
  });

  function connect(port: number, clientId: string, user: string | null): Promise<{ events: Array<UserConversationsTestEvent>; ws: WebSocket }> {
    return new Promise((resolve, reject) => {
      const suffix = user === null ? '' : `&user=${encodeURIComponent(user)}`;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${clientId}${suffix}`);
      const events: Array<UserConversationsTestEvent> = [];
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('timed out waiting for user_conversations_changed'));
      }, 2000);
      ws.on('message', (raw) => {
        const event: unknown = JSON.parse(String(raw));
        if (!isUserConversationsTestEvent(event)) {
          return;
        }
        events.push(event);
        if (event.type === 'user_conversations_changed') {
          clearTimeout(timer);
          resolve({ events, ws });
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it("delivers the connecting user's set with fresh true exactly when they have no profile; an omitted user param binds default", async () => {
    const store = new UserProfiles(storePath());
    await store.load();
    const aliceSet: ConversationRef = { conversationId: 'conversation-1', workspacePath: '/home/user/project' };
    const defaultSet: ConversationRef = { conversationId: 'conversation-2', workspacePath: '/home/user/other' };
    await store.link('alice', aliceSet);
    await store.link('default', defaultSet);

    server = await createServer(
      { roots: [], managerRoot: '/tmp/manager-root', idleTimeout: 60_000, bufferSize: 10, port: 0 },
      { getAllConversations: () => [] } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      new InMemoryStaticHostRegistry(),
      makeDownloads(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      store,
    );
    await server.start(0);
    const port = (server.httpServer.address() as AddressInfo).port;

    // Existing profile: the burst carries the set with fresh false.
    const alice = await connect(port, 'alice-a', 'alice');
    expect(userConversationsEvents(alice.events)).toEqual([
      { type: 'user_conversations_changed', conversations: [{ ...aliceSet, conversationId: expect.stringMatching(/^[a-f0-9-]{36}~conversation-1$/) }], fresh: false },
    ]);
    alice.ws.close();

    // No profile yet: the burst carries an empty set with fresh true.
    const bob = await connect(port, 'bob-a', 'bob');
    expect(userConversationsEvents(bob.events)).toEqual([{ type: 'user_conversations_changed', conversations: [], fresh: true }]);
    bob.ws.close();

    // Omitted user param resolves to the default profile's set.
    const anon = await connect(port, 'anon-a', null);
    expect(userConversationsEvents(anon.events)).toEqual([
      { type: 'user_conversations_changed', conversations: [{ ...defaultSet, conversationId: expect.stringMatching(/^[a-f0-9-]{36}~conversation-2$/) }], fresh: false },
    ]);
    anon.ws.close();
  });
});
