import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { expect, vi } from 'vitest';
import { fauxProvider } from '@earendil-works/pi-ai';
import type { FauxProviderHandle, RegisterFauxProviderOptions } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isPimoteServerMessageEnvelope } from '@pimote/shared';
import type {
  AgentPath,
  FullResyncEvent,
  PimoteAgentMessage,
  PimoteCommand,
  PimoteEvent,
  PimoteResponse,
  PimoteSubagentPresentation,
  StreamingMessage,
  SubagentOpenViewResponseData,
} from '@pimote/shared';
import { EventBuffer } from '../../../server/src/event-buffer.js';
import { extractMessageEntryIds } from '../../../server/src/message-mapper.js';
import { PRESENTATION_UPDATE_INTERVAL_MS } from '../../../server/src/presentation-annotator.js';
import { ConversationEventGate, sendFullResync } from '../../../server/src/conversation-resync.js';
import { createConversationSurface } from '../../../server/src/conversation-surface.js';
import type { ConversationSurface } from '../../../server/src/conversation-surface.js';
import { makeConversationMeta } from '../../../server/src/conversation-usage.js';
import { createSubagentHost } from '../../../server/src/subagent-host.js';
import type { SubagentHost, SubagentViewChange, SubagentViewObserver } from '../../../server/src/subagent-host.js';
import { connection } from '../lib/stores/connection.svelte.js';
import { ConversationRegistry } from '../lib/stores/conversation-registry.svelte.js';
import { createFixture, createFixtureProvider } from './fixture.js';
import type { Fixture } from './fixture.js';

const WORKSPACE_PATH = '/workspace';
const WORKSPACE_NAME = 'workspace';
/** Fake-clock step while waiting for a condition. */
const STEP_MS = 5;
const WAIT_LIMIT_MS = 20_000;

/** One real pi session with the fixture tools and a scripted faux model. */
export interface FixtureSession {
  readonly session: AgentSession;
  readonly faux: FauxProviderHandle;
  readonly api: ExtensionAPI;
  dispose(): Promise<void>;
}

/** A transcript as a client renders it. */
export type TranscriptView = Readonly<{ messages: ReadonlyArray<PimoteAgentMessage>; streamingMessage: StreamingMessage | null }>;

export type ToolCallCard = Readonly<{ toolName: string; presentation: PimoteSubagentPresentation | null }>;
export type CustomRowCards = Readonly<{ customType: string; presentations: ReadonlyArray<PimoteSubagentPresentation> | null }>;

/** Every card a transcript shows, plus the identity of every native tool call. */
export type CardSet = Readonly<{
  toolCalls: Readonly<Record<string, ToolCallCard>>;
  customRows: ReadonlyArray<CustomRowCards>;
}>;

/**
 * Create a real AgentSession: in-memory storage and settings, a faux model,
 * no built-in tools, and the fixture extension.
 */
export interface FixtureSessionOptions {
  tokensPerSecond?: number;
  /** Context a compaction keeps verbatim. */
  keepRecentTokens?: number;
  sessionManager?: SessionManager;
}

export async function createFixtureSession(fixture: Fixture, options: FixtureSessionOptions = {}): Promise<FixtureSession> {
  const dir = await mkdtemp(join(tmpdir(), 'pimote-roundtrip-'));
  const cwd = options.sessionManager?.getCwd() ?? dir;
  const fauxOptions: RegisterFauxProviderOptions = { provider: 'faux', models: [{ id: 'faux-1', contextWindow: 200_000, maxTokens: 8000 }], tokenSize: { min: 1, max: 1 } };
  if (options.tokensPerSecond !== undefined) {
    fauxOptions.tokensPerSecond = options.tokensPerSecond;
  }
  const faux = fauxProvider(fauxOptions);
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const model = modelRuntime.getModel('faux', 'faux-1');
  if (!model) {
    throw new Error('faux model is not registered');
  }
  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: options.keepRecentTokens ?? 1 }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [
      fixture.extension((extensionApi) => {
        api = extensionApi;
      }),
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: dir,
    model,
    thinkingLevel: 'off',
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
    noTools: 'builtin',
  });
  await session.bindExtensions({});
  if (!api) {
    throw new Error('fixture extension did not load');
  }
  return {
    session,
    faux,
    api,
    dispose: async () => {
      session.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Send a value across a JSON boundary and read it back as a server frame. */
function overWire(value: PimoteEvent | PimoteResponse): PimoteEvent | PimoteResponse {
  const frame = JSON.stringify(value);
  const parsed: unknown = JSON.parse(frame);
  if (!isPimoteServerMessageEnvelope(parsed)) {
    throw new Error(`invalid server frame: ${JSON.stringify(value).slice(0, 200)}`);
  }
  return parsed;
}

function eventOverWire(event: PimoteEvent): PimoteEvent {
  const frame = overWire(event);
  if (!('type' in frame)) {
    throw new Error('an event crossed the wire as a response');
  }
  return frame;
}

function responseOverWire(response: PimoteResponse): PimoteResponse {
  const frame = overWire(response);
  if ('type' in frame) {
    throw new Error('a response crossed the wire as an event');
  }
  return frame;
}

/** Deliver one server event to a client registry. Chunked snapshots are out of scope. */
export function deliver(registry: ConversationRegistry, event: PimoteEvent): boolean {
  const received = eventOverWire(event);
  if (received.type.startsWith('full_resync_') || (received.type === 'subagent_view_event' && received.event.type.startsWith('full_resync_'))) {
    throw new Error(`the harness does not reassemble chunked snapshots (${received.type})`);
  }
  registry.handleEvent(received);
  return true;
}

/** Advance fake timers while real I/O runs, bounded by a monotonic real-time deadline. */
export async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + WAIT_LIMIT_MS;
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await vi.advanceTimersByTimeAsync(STEP_MS);
  }
}

/** Run the fake clock until `promise` settles. */
export async function drive<T>(promise: Promise<T>, label: string): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  void promise.then(
    (value) => {
      outcome = { ok: true, value };
    },
    (error: unknown) => {
      outcome = { ok: false, error };
    },
  );
  await until(() => outcome !== undefined, label);
  if (!outcome) {
    throw new Error(`${label} did not settle`);
  }
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Let every coalesced presentation update fire. */
export async function flushCoalescing(): Promise<void> {
  await vi.advanceTimersByTimeAsync(PRESENTATION_UPDATE_INTERVAL_MS * 2);
}

/** Cards of one transcript: tool calls by id, custom rows by position. */
export function cards(view: TranscriptView): CardSet {
  const toolCalls: Record<string, ToolCallCard> = {};
  const customRows: Array<CustomRowCards> = [];
  const rows: Array<Pick<PimoteAgentMessage, 'role' | 'content' | 'customType' | 'presentations'>> = [...view.messages];
  if (view.streamingMessage) {
    rows.push(view.streamingMessage);
  }
  for (const row of rows) {
    if (row.role === 'custom' && row.customType !== undefined) {
      customRows.push({ customType: row.customType, presentations: row.presentations ?? null });
    }
    for (const block of row.content) {
      if (block.type === 'tool_call' && block.toolCallId !== undefined) {
        toolCalls[block.toolCallId] = { toolName: block.toolName ?? '', presentation: block.presentation ?? null };
      }
    }
  }
  return { toolCalls, customRows };
}

/** Cards as JSON text: registry state is live Svelte state, so a captured copy must not track later updates. */
function cardsJson(view: TranscriptView): string {
  return JSON.stringify(cards(view));
}

export function toolCallCard(view: TranscriptView, toolCallId: string): ToolCallCard | undefined {
  return cards(view).toolCalls[toolCallId];
}

function registryFor(conversationId: string): ConversationRegistry {
  const registry = new ConversationRegistry();
  registry.addConversation(conversationId, WORKSPACE_PATH, WORKSPACE_NAME);
  return registry;
}

/** A root conversation behind a real surface, observed by real client registries. */
export interface RoundTrip {
  readonly fixture: Fixture;
  readonly root: FixtureSession;
  readonly conversationId: string;
  readonly surface: ConversationSurface;
  /** The client connected since the conversation started. */
  readonly live: ConversationRegistry;
  /** Root transcript of `registry`. */
  view(registry: ConversationRegistry): TranscriptView;
  /** A client that joins now through the production sync path and stays connected. */
  connect(): ConversationRegistry;
  /** A client built only from a fresh snapshot. It receives nothing after. */
  freshRegistry(): ConversationRegistry;
  /** Start a prompt through the surface. Resolves once pi accepts it. */
  prompt(message: string): Promise<void>;
  /** Run the clock until the session is idle and every presentation update fired. */
  idle(): Promise<void>;
  /** Navigate the session tree, then reset observers the way the server does. */
  navigate(targetId: string): Promise<void>;
  /** Compact through the surface. Observers receive the new native context. */
  compact(): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

interface RoundTripOptions extends FixtureSessionOptions {
  connectedUsers?: () => ReadonlyArray<string>;
  sendToClient?: Parameters<typeof createConversationSurface>[0]['sendToClient'];
  fakeDate?: boolean;
}

export async function createRoundTrip(options: RoundTripOptions = {}): Promise<RoundTrip> {
  const fixture = createFixture();
  const root = await createFixtureSession(fixture, options);
  const { session } = root;
  const conversationId = session.sessionId;
  // Mirror the root slot's shared buffer: its agent_end entry ids come from the native branch.
  const visibility = (customType: string): boolean => Boolean(session.extensionRunner.getEntryRenderer(customType));
  const eventBuffer = new EventBuffer(
    2048,
    visibility,
    0,
    () => extractMessageEntryIds(session.sessionManager.getBranch(), visibility),
    () => makeConversationMeta(session, null),
  );
  const gates = new Map<ConversationRegistry, ConversationEventGate>();
  const surface = createConversationSurface({
    conversationId,
    session,
    kind: 'root',
    eventBuffer,
    presenters: fixture.presenters,
    onCompaction: () => publishSnapshot('compaction'),
    connectedUsers: options.connectedUsers,
    sendToClient: options.sendToClient,
  });
  await surface.initialize();

  function publishSnapshot(reason?: FullResyncEvent['reason']): void {
    const snapshot = surface.refreshSnapshot();
    const event: FullResyncEvent = { ...snapshot, type: 'full_resync', conversationId };
    if (reason !== undefined) {
      event.reason = reason;
    }
    for (const registry of gates.keys()) {
      sendFullResync(event, (frame) => deliver(registry, frame));
    }
  }
  surface.subscribe((event) => {
    for (const gate of gates.values()) {
      gate.send(event);
    }
  });

  let clients = 0;
  const join = (stayConnected: boolean): ConversationRegistry => {
    const registry = registryFor(conversationId);
    const gate = new ConversationEventGate((event) => deliver(registry, event));
    if (stayConnected) {
      gates.set(registry, gate);
    }
    gate.synchronize(surface, `client-${++clients}`);
    return registry;
  };

  const send = vi.spyOn(connection, 'send').mockImplementation(async (command: PimoteCommand): Promise<PimoteResponse> => {
    const id = command.id ?? 'harness';
    if ((command.type === 'get_messages' || command.type === 'get_state') && command.conversationId === conversationId) {
      const data = await surface.dispatch({ type: command.type });
      return responseOverWire({ id, success: true, data });
    }
    return { id, success: false, error: `the harness does not route ${command.type}` };
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', ...(options.fakeDate ? (['Date'] as const) : [])] });

  const live = join(true);

  const view = (registry: ConversationRegistry): TranscriptView => {
    const state = registry.conversations[conversationId];
    if (!state) {
      throw new Error('the registry has no root conversation');
    }
    return state;
  };

  const idle = async (): Promise<void> => {
    await until(() => session.isIdle, 'the session to settle');
    await flushCoalescing();
  };

  return {
    fixture,
    root,
    conversationId,
    surface,
    live,
    view,
    connect: () => join(true),
    freshRegistry: () => join(false),
    prompt: async (message) => {
      await drive(surface.dispatch({ type: 'prompt', message }), 'the prompt to start');
    },
    idle,
    navigate: async (targetId) => {
      await drive(surface.dispatch({ type: 'navigate_tree', targetId }), 'tree navigation');
      publishSnapshot();
    },
    compact: async () => {
      await drive(surface.dispatch({ type: 'compact' }), 'compaction');
      await idle();
    },
    abort: async () => {
      await drive(surface.dispatch({ type: 'abort' }), 'abort');
      await idle();
    },
    dispose: async () => {
      vi.useRealTimers();
      send.mockRestore();
      surface.close();
      await root.dispose();
    },
  };
}

/**
 * The core invariant: the live client's cards equal the cards of a client
 * built from a fresh snapshot. At a settled point the snapshot must not
 * flush anything the live client lacked.
 */
export function expectConverged(trip: RoundTrip, options: { registries?: ReadonlyArray<ConversationRegistry>; settled?: boolean } = {}): void {
  const registries = options.registries ?? [trip.live];
  const before = registries.map((registry) => cardsJson(trip.view(registry)));
  const fresh = trip.freshRegistry();
  const expected = cardsJson(trip.view(fresh));
  for (const [index, registry] of registries.entries()) {
    const after = cardsJson(trip.view(registry));
    if (options.settled !== false) {
      expect(JSON.parse(after), `client ${index} changed when the snapshot flushed`).toEqual(JSON.parse(before[index]));
    }
    expect(JSON.parse(after), `client ${index} cards differ from a fresh snapshot`).toEqual(JSON.parse(expected));
  }
}

/** The child-view form of the invariant: a client that opens the view now sees the same cards. */
export async function expectChildConverged(trip: RoundTrip, views: ChildViews, registries: ReadonlyArray<ConversationRegistry>): Promise<void> {
  const before = registries.map((registry) => cardsJson(views.view(registry)));
  const fresh = trip.freshRegistry();
  await views.open(fresh);
  const expected = cardsJson(views.view(fresh));
  for (const [index, registry] of registries.entries()) {
    const after = cardsJson(views.view(registry));
    expect(JSON.parse(after), `client ${index} changed when the child snapshot flushed`).toEqual(JSON.parse(before[index]));
    expect(JSON.parse(after), `client ${index} child cards differ from a fresh snapshot`).toEqual(JSON.parse(expected));
  }
}

/**
 * After agent_end, each live row carries the entry id of the server row at
 * the same position. The live stream carries the base system prompt, which
 * the server's transcript projection omits, so that one row has no peer.
 */
export function expectEntryIdsMatch(trip: RoundTrip): void {
  const server = trip.surface.snapshot().messages;
  const live = trip.view(trip.live).messages;
  const rows = live[0]?.role === 'system' && server[0]?.role !== 'system' ? live.slice(1) : live;
  expect(server.every((row) => typeof row.entryId === 'string')).toBe(true);
  expect(rows.map((row) => [row.role, row.entryId])).toEqual(server.map((row) => [row.role, row.entryId]));
}

/** Child views of one root, opened through a real host over a fixture lease. */
export interface ChildViews {
  readonly host: SubagentHost;
  readonly path: AgentPath;
  /** Open the child view in `registry`, with a new connection. */
  open(registry: ConversationRegistry, after?: number, viewGeneration?: string): Promise<SubagentOpenViewResponseData>;
  /** Disconnect one observer without closing the view in its registry. */
  disconnect(registry: ConversationRegistry): Promise<void>;
  /** Child transcript of `registry`. */
  view(registry: ConversationRegistry): TranscriptView;
  dispose(): Promise<void>;
}

/** Translate one host view change into client frames the way the WebSocket handler does. */
function sendViewChange(
  rootConversationId: string,
  change: SubagentViewChange,
  path: AgentPath,
  incarnation: string,
  viewCursor: number,
  viewGeneration: string,
  send: (event: PimoteEvent) => boolean,
): boolean {
  if (change.type === 'snapshot') {
    return sendFullResync({ ...change.snapshot, type: 'full_resync', conversationId: change.snapshot.state.conversationId }, (event) =>
      sendViewChange(rootConversationId, { type: 'event', event }, path, incarnation, viewCursor, viewGeneration, send),
    );
  }
  if (change.type === 'closed') {
    return send({ type: 'subagent_view_closed', conversationId: rootConversationId, path, incarnation, reason: change.reason });
  }
  if (change.type === 'generation') {
    return send({ type: 'subagent_view_generation', conversationId: rootConversationId, childConversationId: change.childConversationId, path, incarnation, viewGeneration });
  }
  const event = change.event;
  if (event.type === 'full_resync') {
    const { cursor: _cursor, ...state } = event;
    return send({
      ...state,
      type: 'subagent_view_snapshot',
      conversationId: rootConversationId,
      childConversationId: event.state.conversationId,
      path,
      incarnation,
      viewCursor,
      viewGeneration,
    });
  }
  return send({ type: 'subagent_view_event', conversationId: rootConversationId, childConversationId: event.conversationId, path, incarnation, viewCursor, viewGeneration, event });
}

export async function createChildViews(trip: RoundTrip, child: AgentSession, path: AgentPath): Promise<ChildViews> {
  const host = createSubagentHost({ provider: createFixtureProvider(trip.fixture.presenters, path, child), emitParentEvent: () => undefined });
  await drive(host.start(), 'the subagent host to start');
  let observers = 0;
  const connections = new Map<ConversationRegistry, SubagentViewObserver>();
  return {
    host,
    path,
    open: async (registry, after, viewGeneration) => {
      const observer: SubagentViewObserver = {
        clientId: `view-${++observers}`,
        deliver: (change, changePath, incarnation, viewCursor, viewGeneration) =>
          sendViewChange(trip.conversationId, change, changePath, incarnation, viewCursor, viewGeneration, (event) => deliver(registry, event)),
      };
      connections.set(registry, observer);
      return drive(host.openView(observer, path, after, undefined, viewGeneration), 'the child view to open');
    },
    disconnect: async (registry) => {
      const observer = connections.get(registry);
      if (observer) {
        connections.delete(registry);
        await host.detachObserver(observer);
      }
    },
    view: (registry) => {
      const attachment = registry.getSubagentAttachment(trip.conversationId, path);
      if (!attachment) {
        throw new Error('the registry has no child view');
      }
      return attachment;
    },
    dispose: async () => {
      await host.shutdown();
    },
  };
}
