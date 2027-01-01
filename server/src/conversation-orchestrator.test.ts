import { once } from 'node:events';
import { WebSocket } from 'ws';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentText, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import type { Context, Model, Api } from '@earendil-works/pi-ai';
import type { ModelRuntime as PiModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ExternalHarness, ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalModel } from '@pimote/sdk/pimote';
import { DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT } from '../../shared/dist/index.js';
import type { PimoteEvent, PimoteTreeNode } from '../../shared/dist/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PimoteConfig } from './config.js';
import { generateCompactionCheckpoint } from './conversation-distill.js';
import { ConversationOrchestrator } from './conversation-orchestrator.js';
import type { HarnessSwitchedEvent } from './conversation-orchestrator.js';
import { ConversationStore } from './conversation-store.js';
import { ExternalConversations } from './external-conversations.js';
import type { ExternalSlot } from './external-conversations.js';
import { HarnessModelCatalog } from './harness-model-catalog.js';
import { extractHarnessSwitchDetails } from './message-mapper.js';
import { bootstrapFileDownloads } from './file-download/bootstrap.js';
import { Rotation } from './rotation.js';
import { RotationCleanup } from './rotation-cleanup.js';
import { RotationFacts } from './rotation-facts.js';
import { createServer } from './server.js';
import { InMemoryStaticHostRegistry } from './static-host/index.js';
import { TaskWorkspaces } from './task-workspaces.js';
import { UserProfiles } from './user-profiles.js';
import type { PushNotificationService } from './push-notification.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { resolveConversationAcrossWorkspaces, ConversationRecords } from './conversation-records.js';
import { ConversationSummaryIndex } from './conversation-summaries.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

vi.mock('./git-branch.js', () => ({ getGitBranch: vi.fn(async () => null) }));
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<{ ModelRuntime: typeof PiModelRuntime }>();
  return {
    ...actual,
    ModelRuntime: {
      create: vi.fn(async () =>
        actual.ModelRuntime.create({
          credentials: new InMemoryCredentialStore(),
          modelsStore: new InMemoryModelsStore(),
          modelsPath: null,
          refreshOnCreate: false,
        }),
      ),
    },
  };
});

import { PimoteConversationManager } from './conversation-manager.js';

interface RecordedLlmCall {
  systemPrompt?: string;
  userText: string;
  modelId: string;
  provider: string;
}

interface FakeHarnessOpenCall {
  cwd: string;
  externalId?: string;
  modelId?: string;
}

interface FakeHarnessControl {
  readonly harness: ExternalHarness;
  readonly openCalls: Array<FakeHarnessOpenCall>;
  readonly prompts: Array<{ externalId: string; text: string }>;
  readonly compactCalls: Array<{ externalId: string; customInstructions?: string }>;
  readonly forkCalls: Array<{ externalId: string; cursor?: string }>;
  nextPromptGate?: Promise<void>;
}

interface FakeHarnessOptions {
  id: string;
  label: string;
  icon?: string;
  models: Array<ExternalModel>;
  nativeCompact?: boolean;
  supportsForkCursor?: boolean;
  listModels?: Array<ExternalModel>;
}

function createFakeHarness(options: FakeHarnessOptions): FakeHarnessControl {
  let seq = 0;
  let forkSeq = 0;
  const openCalls: Array<FakeHarnessOpenCall> = [];
  const prompts: Array<{ externalId: string; text: string }> = [];
  const compactCalls: Array<{ externalId: string; customInstructions?: string }> = [];
  const forkCalls: Array<{ externalId: string; cursor?: string }> = [];
  const turnCountByExternalId = new Map<string, number>();

  const control: FakeHarnessControl = {
    openCalls,
    prompts,
    compactCalls,
    forkCalls,
    harness: {
      id: options.id,
      label: options.label,
      ...(options.icon && { icon: options.icon }),
      ...(options.listModels && {
        listModels: async () => options.listModels!.map((model) => ({ ...model })),
      }),
      open: async (openOptions: ExternalHarnessOpenOptions): Promise<ExternalHarnessSession> => {
        openCalls.push({
          cwd: openOptions.cwd,
          externalId: openOptions.externalId,
          modelId: openOptions.modelId,
        });
        const externalId = openOptions.externalId ?? `${options.id}-conv-${++seq}`;
        let currentModel = options.models.find((candidate) => candidate.id === openOptions.modelId) ?? options.models[0];

        const session: ExternalHarnessSession = {
          externalId,
          models: {
            snapshot: () => ({ current: currentModel, available: options.models }),
            select: async (modelId: string) => {
              const found = options.models.find((candidate) => candidate.id === modelId);
              if (!found) {
                throw new Error(`Unknown model: ${modelId}`);
              }
              currentModel = found;
              openOptions.emit({ type: 'models_changed' });
            },
          },
          ...(options.supportsForkCursor && {
            acceptsForkCursor: true,
            forkConversation: async (cursor?: string) => {
              forkCalls.push({ externalId, cursor });
              return `${options.id}-fork-${++forkSeq}-${cursor ?? 'tip'}`;
            },
          }),
          ...(options.nativeCompact && {
            compact: async (customInstructions?: string) => {
              compactCalls.push({ externalId, customInstructions });
              const summary = customInstructions ? `Native summary (${customInstructions})` : `Native summary for ${externalId}`;
              return { summary };
            },
          }),
          prompt: async (text: string) => {
            prompts.push({ externalId, text });
            if (control.nextPromptGate) {
              const gate = control.nextPromptGate;
              control.nextPromptGate = undefined;
              await gate;
            }
            const turn = (turnCountByExternalId.get(externalId) ?? 0) + 1;
            turnCountByExternalId.set(externalId, turn);
            if (options.supportsForkCursor) {
              openOptions.emit({ type: 'fork_cursor', cursor: `${externalId}-cursor-${turn}` });
            }
            openOptions.emit({ type: 'text', text: `[${options.id}:${currentModel.id}] Reply to: ${text}` });
            return 'completed';
          },
          cancel: async () => {},
          dispose: async () => {},
        };

        return session;
      },
    },
  };

  return control;
}

function waitForEvent<T extends PimoteEvent['type']>(slot: ExternalSlot, type: T): Promise<Extract<PimoteEvent, { type: T }>> {
  const observer = { clientId: `waiter-${Math.random()}` };
  return new Promise((resolve) => {
    slot.attach(observer, (event) => {
      if (event.type === type) {
        slot.detach(observer);
        resolve(event as Extract<PimoteEvent, { type: T }>);
      }
      return true;
    });
  });
}

async function sendExternalTurn(slot: ExternalSlot, text: string): Promise<void> {
  const settled = waitForEvent(slot, 'agent_settled');
  await slot.prompt({ text });
  await settled;
}

function collectTreeNodes(nodes: ReadonlyArray<PimoteTreeNode>): Array<PimoteTreeNode> {
  const out: Array<PimoteTreeNode> = [];
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.shift()!;
    out.push(node);
    stack.unshift(...node.children);
  }
  return out;
}

function createPushStub(): PushNotificationService {
  return {
    notify: vi.fn(async () => {}),
    initialize: vi.fn(async () => {}),
    addSubscription: vi.fn(async () => {}),
    removeSubscription: vi.fn(async () => {}),
    getSubscriptions: vi.fn(() => []),
  } as unknown as PushNotificationService;
}

interface TestFixture {
  root: string;
  workspaceA: string;
  workspaceB: string;
  stateDir: string;
  config: PimoteConfig;
  conversationManager: PimoteConversationManager;
  externalConversations: ExternalConversations;
  conversationStore: ConversationStore;
  modelCatalog: HarnessModelCatalog;
  conversationRecords: ConversationRecords;
  metadataStore: FileConversationMetadataStore;
  facts: RotationFacts;
  orchestrator: ConversationOrchestrator;
  harnessA: FakeHarnessControl;
  harnessB: FakeHarnessControl;
  harnessNativeCompact: FakeHarnessControl;
  llmCalls: Array<RecordedLlmCall>;
  setLlmResponder: (fn: (context: Context, model: Model<Api>) => Promise<string> | string) => void;
  switchedEvents: Array<HarnessSwitchedEvent>;
  broadcastEvents: Array<{ conversationId: string; event: PimoteEvent }>;
  linkedUsers: Array<{ username: string; conversationId: string; workspacePath: string }>;
  dispose: () => Promise<void>;
}

async function createFixture(configOverrides: Partial<PimoteConfig> = {}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), 'pimote-conv-orch-'));
  const workspaceA = join(root, 'workspace-a');
  const workspaceB = join(root, 'workspace-b');
  const agentDir = join(root, 'pi-agent');
  const stateDir = join(root, 'state');
  const externalDir = join(stateDir, 'external');
  const conversationsDir = join(stateDir, 'conversations');
  await Promise.all([mkdir(workspaceA, { recursive: true }), mkdir(workspaceB, { recursive: true }), mkdir(agentDir, { recursive: true }), mkdir(stateDir, { recursive: true })]);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);

  const config: PimoteConfig = {
    roots: [root],
    managerRoot: join(root, 'manager'),
    idleTimeout: 300_000,
    bufferSize: 200,
    port: 0,
    ...configOverrides,
  };

  const facts = new RotationFacts(join(stateDir, 'rotation.json'), () => {});
  const conversationManager = await PimoteConversationManager.create(config, createPushStub(), { configSupplier: () => config, rotationFacts: facts });
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'alpha', name: 'Alpha', contextWindow: 128_000, maxTokens: 8192 },
      { id: 'beta', name: 'Beta', reasoning: true, contextWindow: 128_000, maxTokens: 8192 },
    ],
  });
  conversationManager.getModelRuntime().registerNativeProvider(faux.provider);

  const llmCalls: Array<RecordedLlmCall> = [];
  let responder: (context: Context, model: Model<Api>) => Promise<string> | string = (context) => {
    const systemMessages = context.messages.filter((msg) => msg.role === 'system');
    const nonSystemMessages = context.messages.filter((msg) => msg.role !== 'system');
    const systemPrompt = context.systemPrompt ?? (systemMessages.length > 0 ? systemMessages.map((msg) => contentText(msg.content)).join('\n') : undefined);
    const userText = nonSystemMessages.map((msg) => contentText(msg.content)).join('\n');
    return `Distilled summary (${systemPrompt ? systemPrompt.length : 0}/${userText.length} chars)`;
  };

  const installNextResponse = () => {
    faux.setResponses([
      async (context, _options, _state, model) => {
        const systemMessages = context.messages.filter((msg) => msg.role === 'system');
        const nonSystemMessages = context.messages.filter((msg) => msg.role !== 'system');
        const systemPrompt = context.systemPrompt ?? (systemMessages.length > 0 ? systemMessages.map((msg) => contentText(msg.content)).join('\n') : undefined);
        const userText = nonSystemMessages.map((msg) => contentText(msg.content)).join('\n');
        llmCalls.push({
          systemPrompt,
          userText,
          modelId: model.id,
          provider: model.provider,
        });
        const reply = await responder(context, model);
        installNextResponse();
        return fauxAssistantMessage(reply);
      },
    ]);
  };
  installNextResponse();

  const harnessA = createFakeHarness({
    id: 'ext-a',
    label: 'External A',
    models: [
      { id: 'a-default', name: 'A Default' },
      { id: 'a-pro', name: 'A Pro' },
    ],
    nativeCompact: false,
    supportsForkCursor: true,
    listModels: [
      { id: 'a-default', name: 'A Default' },
      { id: 'a-pro', name: 'A Pro' },
    ],
  });

  const harnessB = createFakeHarness({
    id: 'ext-b',
    label: 'External B',
    models: [
      { id: 'b-fast', name: 'B Fast' },
      { id: 'b-deep', name: 'B Deep' },
    ],
    nativeCompact: false,
    supportsForkCursor: false,
    listModels: [
      { id: 'b-fast', name: 'B Fast' },
      { id: 'b-deep', name: 'B Deep' },
    ],
  });

  const harnessNativeCompact = createFakeHarness({
    id: 'ext-native',
    label: 'External Native',
    models: [{ id: 'native-1', name: 'Native 1' }],
    nativeCompact: true,
    supportsForkCursor: false,
  });

  const allHarnesses = [harnessA.harness, harnessB.harness, harnessNativeCompact.harness];

  const modelCatalog = new HarnessModelCatalog({
    stateDirectory: stateDir,
    modelRuntime: conversationManager.getModelRuntime(),
  });
  const conversationStore = new ConversationStore(conversationsDir);
  const conversationRecords = new ConversationRecords(new ConversationSummaryIndex(undefined, undefined, conversationStore));
  const metadataStore = new FileConversationMetadataStore(join(stateDir, 'conversation-metadata.json'));
  const switchedEvents: Array<HarnessSwitchedEvent> = [];
  const broadcastEvents: Array<{ conversationId: string; event: PimoteEvent }> = [];
  const linkedUsers: Array<{ username: string; conversationId: string; workspacePath: string }> = [];

  interface OrchestratorRef {
    current: ConversationOrchestrator | undefined;
  }
  const orchestratorRef: OrchestratorRef = { current: undefined };

  const externalConversations = await ExternalConversations.load({
    directory: externalDir,
    harnesses: () => allHarnesses,
    registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    modelCatalog,
    distillCompaction: ({ messages, customInstructions, signal }) =>
      generateCompactionCheckpoint({
        messages,
        modelRuntime: conversationManager.getModelRuntime(),
        recapModel: config.recapModel,
        customPrompt: customInstructions,
        signal,
      }),
    hasConversationTree: (conversationId) => orchestratorRef.current?.hasTreeSync(conversationId) ?? false,
  });

  const orchestrator = new ConversationOrchestrator({
    conversationManager,
    externalConversations,
    conversationStore,
    conversationRecords,
    getExternalHarnesses: () => allHarnesses,
    getConfig: () => config,
    modelCatalog,
    findPiConversationRecord: async (conversationId, workspacePath) => {
      const rootsToSearch = workspacePath ? [workspacePath] : [workspaceA, workspaceB];
      for (const cwd of rootsToSearch) {
        const filePath = await conversationRecords.resolveConversationPath(cwd, conversationId);
        if (filePath) {
          return { workspacePath: cwd, sessionFilePath: filePath };
        }
      }
      return undefined;
    },
    onHarnessSwitched: async (event) => {
      switchedEvents.push(event);
    },
    linkConversationForUser: async (username, conversationId, workspacePath) => {
      linkedUsers.push({ username, conversationId, workspacePath });
    },
    broadcastConversationEvent: (conversationId, event) => {
      broadcastEvents.push({ conversationId, event });
    },
  });
  orchestratorRef.current = orchestrator;
  await orchestrator.initialize();

  return {
    root,
    workspaceA,
    workspaceB,
    stateDir,
    config,
    conversationManager,
    externalConversations,
    conversationStore,
    modelCatalog,
    conversationRecords,
    metadataStore,
    facts,
    orchestrator,
    harnessA,
    harnessB,
    harnessNativeCompact,
    llmCalls,
    setLlmResponder: (fn) => {
      responder = fn;
    },
    switchedEvents,
    broadcastEvents,
    linkedUsers,
    dispose: async () => {
      await externalConversations.shutdown();
      await conversationManager.dispose();
      await facts.flush();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
  };
}

let fixture: TestFixture | undefined;

beforeEach(() => {
  fixture = undefined;
});

afterEach(async () => {
  if (fixture) {
    await fixture.dispose();
    fixture = undefined;
  }
});

describe('1. Unified /compact on external harnesses', () => {
  it('runs native compact() in-place without changing externalId or setting freshSessionOnly', async () => {
    fixture = await createFixture();
    const slot = await fixture.externalConversations.create(fixture.workspaceA, 'ext-native');
    const originalExternalId = fixture.externalConversations.getRecord(slot.id)?.externalId;
    expect(originalExternalId).toBeTruthy();

    await sendExternalTurn(slot, 'Audit the authentication flow');
    const observedEvents: Array<PimoteEvent> = [];
    slot.attach({ clientId: 'obs-1' }, (event) => {
      observedEvents.push(event);
      return true;
    });

    const result = await slot.compact('Focus on token refresh');

    expect(result.summary).toBe('Native summary (Focus on token refresh)');
    expect(fixture.harnessNativeCompact.compactCalls).toEqual([{ externalId: originalExternalId, customInstructions: 'Focus on token refresh' }]);
    expect(fixture.harnessNativeCompact.openCalls).toHaveLength(1);
    expect(fixture.llmCalls).toHaveLength(0);
    expect(fixture.externalConversations.getRecord(slot.id)?.externalId).toBe(originalExternalId);

    const lastMessage = slot.messages().at(-1);
    expect(lastMessage).toMatchObject({
      role: 'compactionSummary',
      content: [{ type: 'text', text: 'Native summary (Focus on token refresh)' }],
    });
    expect(lastMessage?.harnessSwitch).toBeUndefined();

    expect(observedEvents.map((event) => event.type)).toEqual(expect.arrayContaining(['auto_compaction_start', 'auto_compaction_end', 'full_resync']));
    const endEvent = observedEvents.find((event) => event.type === 'auto_compaction_end');
    expect(endEvent).toMatchObject({ aborted: false, willRetry: false, result: { summary: 'Native summary (Focus on token refresh)' } });
    const resyncEvent = observedEvents.find((event) => event.type === 'full_resync');
    expect(resyncEvent).toMatchObject({ reason: 'compaction' });
  });

  it('runs Pimote distillation compaction and opens a fresh backend session with the selected model when native compact() is absent', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder(() => 'Checkpoint: auth middleware refactored, next step is tests.');
    const slot = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    await slot.selectModel(slot.harnessLabel, 'a-pro');
    const originalExternalId = fixture.externalConversations.getRecord(slot.id)?.externalId;

    await sendExternalTurn(slot, 'Refactor the auth middleware');
    const observedEvents: Array<PimoteEvent> = [];
    slot.attach({ clientId: 'obs-2' }, (event) => {
      observedEvents.push(event);
      return true;
    });

    const result = await slot.compact('Preserve middleware decisions');

    expect(result.summary).toBe('Checkpoint: auth middleware refactored, next step is tests.');
    expect(fixture.llmCalls).toHaveLength(1);
    expect(fixture.llmCalls[0]?.userText).toContain('Refactor the auth middleware');
    expect(fixture.llmCalls[0]?.userText).toContain('Preserve middleware decisions');

    expect(fixture.harnessA.openCalls).toHaveLength(2);
    expect(fixture.harnessA.openCalls[1]).toEqual({
      cwd: fixture.workspaceA,
      externalId: undefined,
      modelId: 'a-pro',
    });

    const newExternalId = fixture.externalConversations.getRecord(slot.id)?.externalId;
    expect(newExternalId).toBeTruthy();
    expect(newExternalId).not.toBe(originalExternalId);

    const lastMessage = slot.messages().at(-1);
    expect(lastMessage).toMatchObject({
      role: 'compactionSummary',
      content: [{ type: 'text', text: 'Checkpoint: auth middleware refactored, next step is tests.' }],
      harnessSwitch: {
        fromHarnessId: 'ext-a',
        toHarnessId: 'ext-a',
        toHarnessLabel: 'External A',
        toModel: 'A Pro',
        freshSessionOnly: true,
      },
    });
    expect(observedEvents.map((event) => event.type)).toEqual(expect.arrayContaining(['auto_compaction_start', 'auto_compaction_end', 'full_resync']));
  });
});

describe('2. Harness switching (switchHarness)', () => {
  it('switches empty drafts (External A -> External B and Pi -> External) directly without invoking the summarizer LLM', async () => {
    fixture = await createFixture();

    // External A -> External B empty draft
    const extSlot = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    const extResult = await fixture.orchestrator.switchHarness(extSlot.id, { harnessId: 'ext-b', modelId: 'b-deep' });
    expect(extResult).toMatchObject({
      conversationId: extSlot.id,
      harnessId: 'ext-b',
      harnessLabel: 'External B',
      model: { id: 'b-deep', name: 'B Deep' },
    });
    expect(fixture.llmCalls).toHaveLength(0);
    expect(fixture.harnessB.openCalls.at(-1)).toMatchObject({
      cwd: fixture.workspaceA,
      modelId: 'b-deep',
    });
    expect(fixture.externalConversations.getLive(extSlot.id)?.harnessId).toBe('ext-b');
    expect(fixture.externalConversations.getLive(extSlot.id)?.messages()).toEqual([]);
    expect(fixture.switchedEvents.at(-1)).toMatchObject({
      conversationId: extSlot.id,
      fromHarnessId: 'ext-a',
      toHarnessId: 'ext-b',
      compacted: false,
    });

    // Pi -> External A empty draft
    const piId = await fixture.conversationManager.openConversation(fixture.workspaceA);
    const piResult = await fixture.orchestrator.switchHarness(piId, { harnessId: 'ext-a', modelId: 'a-pro' });
    expect(piResult).toMatchObject({
      conversationId: piId,
      harnessId: 'ext-a',
      harnessLabel: 'External A',
      model: { id: 'a-pro', name: 'A Pro' },
    });
    expect(fixture.llmCalls).toHaveLength(0);
    expect(fixture.conversationManager.getConversation(piId)).toBeUndefined();
    expect(fixture.externalConversations.getLive(piId)?.harnessId).toBe('ext-a');
    expect(fixture.switchedEvents.at(-1)).toMatchObject({
      conversationId: piId,
      fromHarnessId: 'pi',
      toHarnessId: 'ext-a',
      compacted: false,
    });
  });

  it('compacts non-empty External A -> External B using default and custom prompts, preserving transcript and updating ConversationStore', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder(() => 'Cross-harness checkpoint summary v1');

    const slot = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    await sendExternalTurn(slot, 'Design the rate limiter');
    const priorMessages = [...slot.messages()];

    const switched = await fixture.orchestrator.switchHarness(slot.id, {
      harnessId: 'ext-b',
      modelId: 'b-deep',
    });

    expect(switched).toMatchObject({
      conversationId: slot.id,
      harnessId: 'ext-b',
      harnessLabel: 'External B',
      model: { id: 'b-deep', name: 'B Deep' },
    });
    expect(fixture.llmCalls).toHaveLength(1);
    expect(fixture.llmCalls[0]?.userText).toContain(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
    expect(fixture.llmCalls[0]?.userText).toContain('Design the rate limiter');

    expect(fixture.harnessB.openCalls.at(-1)).toMatchObject({
      cwd: fixture.workspaceA,
      externalId: undefined,
      modelId: 'b-deep',
    });

    const liveB = fixture.externalConversations.getLive(slot.id)!;
    expect(liveB.harnessId).toBe('ext-b');
    const messagesAfterSwitch = liveB.messages();
    expect(messagesAfterSwitch.slice(0, priorMessages.length)).toEqual(priorMessages);
    expect(messagesAfterSwitch.at(-1)).toMatchObject({
      role: 'compactionSummary',
      content: [{ type: 'text', text: 'Cross-harness checkpoint summary v1' }],
      harnessSwitch: {
        fromHarnessId: 'ext-a',
        toHarnessId: 'ext-b',
        toHarnessLabel: 'External B',
        toModel: 'b-deep',
      },
    });

    const stored = await fixture.conversationStore.read(slot.id);
    expect(stored?.activeSessionId).toBe('session-2');
    expect(stored?.sessions.map((s) => ({ id: s.id, harnessId: s.harnessId }))).toEqual([
      { id: 'session-1', harnessId: 'ext-a' },
      { id: 'session-2', harnessId: 'ext-b' },
    ]);
    expect(stored?.entries.at(-1)).toMatchObject({
      kind: 'harness_switch',
      summary: 'Cross-harness checkpoint summary v1',
    });
    expect(fixture.switchedEvents.at(-1)).toMatchObject({
      conversationId: slot.id,
      fromHarnessId: 'ext-a',
      toHarnessId: 'ext-b',
      compacted: true,
      summary: 'Cross-harness checkpoint summary v1',
    });

    // Switch back External B -> External A with custom compactionPrompt override
    fixture.setLlmResponder(() => 'Custom prompt checkpoint v2');
    await sendExternalTurn(liveB, 'Add burst capacity');
    const customPrompt = 'Only list the sliding-window parameters and remaining TODOs.';
    await fixture.orchestrator.switchHarness(slot.id, {
      harnessId: 'ext-a',
      modelId: 'a-pro',
      compactionPrompt: customPrompt,
    });

    expect(fixture.llmCalls).toHaveLength(2);
    expect(fixture.llmCalls[1]?.userText).toContain(customPrompt);
    expect(fixture.llmCalls[1]?.userText).not.toContain(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
    expect(fixture.harnessA.openCalls.at(-1)).toMatchObject({
      modelId: 'a-pro',
    });

    const updatedRecord = await fixture.conversationStore.read(slot.id);
    expect(updatedRecord?.activeSessionId).toBe('session-3');
    expect(updatedRecord?.entries.at(-1)).toMatchObject({
      kind: 'harness_switch',
      summary: 'Custom prompt checkpoint v2',
      customPrompt,
    });
  });

  it('promotes Pi -> External keeping the conversation ID and original Pi .jsonl as session 1, and seeds External -> Pi via appendCompaction with harnessSwitch', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder((context) => {
      const text = context.messages.map((msg) => contentText(msg.content)).join('\n');
      if (text.includes('<conversation>')) {
        return text.includes('Continue in external') ? 'Summary back to Pi' : 'Summary from Pi to External';
      }
      return 'Pi initial assistant answer';
    });

    // 1. Start a real Pi session and run a real turn
    const conversationId = await fixture.conversationManager.openConversation(fixture.workspaceA, undefined, {
      provider: 'faux',
      modelId: 'alpha',
    });
    const piSlot = fixture.conversationManager.getConversation(conversationId)!;
    const originalPiFile = piSlot.session.sessionFile!;
    expect(originalPiFile).toBeTruthy();

    await piSlot.session.prompt('Start migrating the billing queue');
    await piSlot.session.agent.waitForIdle();
    expect(await fixture.conversationRecords.resolveConversationPath(fixture.workspaceA, conversationId)).toBe(originalPiFile);

    const designer = { kind: 'agent' as const, id: 'design', name: 'Designer', handle: 'designer' };
    await piSlot.conversationSurface!.appendContext('Use a darker border.', designer, 'review', false);
    fixture.conversationManager.guestBusy = (id) => id === conversationId;
    await expect(fixture.orchestrator.switchHarness(conversationId, { harnessId: 'ext-a' })).rejects.toThrow(/idle/);
    fixture.conversationManager.guestBusy = undefined;

    // 2. Switch Pi -> External A
    const toExternal = await fixture.orchestrator.switchHarness(conversationId, {
      harnessId: 'ext-a',
      modelId: 'a-default',
    });
    expect(toExternal).toMatchObject({
      conversationId,
      harnessId: 'ext-a',
      harnessLabel: 'External A',
    });
    expect(fixture.conversationManager.getConversation(conversationId)).toBeUndefined();
    expect(existsSync(originalPiFile)).toBe(true);

    expect(await resolveConversationAcrossWorkspaces(fixture.conversationRecords, [fixture.workspaceA], fixture.config.managerRoot, conversationId)).toBeUndefined();
    const afterPiToExt = await fixture.conversationStore.read(conversationId);
    expect(afterPiToExt?.id).toBe(conversationId);
    expect(afterPiToExt?.sessions[0]).toMatchObject({
      id: 'session-1',
      harnessId: 'pi',
      backendRef: originalPiFile,
    });
    expect(afterPiToExt?.sessions[1]).toMatchObject({
      id: 'session-2',
      harnessId: 'ext-a',
    });
    expect(afterPiToExt?.activeSessionId).toBe('session-2');

    // Run a turn in External A
    const extSlot = fixture.externalConversations.getLive(conversationId)!;
    expect(extSlot.messages().filter((row) => row.submissionId === 'review')).toMatchObject([{ author: designer, content: [{ text: 'Use a darker border.' }] }]);
    await sendExternalTurn(extSlot, 'Continue in external');

    // 3. Switch External A -> Pi
    const toPi = await fixture.orchestrator.switchHarness(conversationId, {
      harnessId: 'pi',
      provider: 'faux',
      modelId: 'beta',
    });
    expect(toPi).toMatchObject({
      conversationId,
      harnessId: 'pi',
      harnessLabel: 'Pi',
      model: { provider: 'faux', id: 'beta', name: 'Beta' },
    });
    expect(fixture.externalConversations.getLive(conversationId)).toBeUndefined();
    expect(fixture.externalConversations.getRecord(conversationId)).toBeUndefined();

    const newPiSlot = fixture.conversationManager.getConversation(conversationId)!;
    expect(newPiSlot).toBeTruthy();
    expect(newPiSlot.session.sessionId).toBe(conversationId);
    expect(newPiSlot.session.sessionFile).not.toBe(originalPiFile);

    const piEntries = newPiSlot.session.sessionManager.getEntries();
    const compactionEntry = [...piEntries].reverse().find((entry) => entry.type === 'compaction');
    expect(compactionEntry).toBeDefined();
    expect(compactionEntry?.summary).toBe('Summary back to Pi');
    expect(extractHarnessSwitchDetails(compactionEntry?.details)).toEqual({
      fromHarnessId: 'ext-a',
      toHarnessId: 'pi',
      toHarnessLabel: 'Pi',
      toModel: 'Beta',
    });

    // Verify getTree right after External -> Pi does NOT duplicate prior display messages!
    const treeImmediately = await fixture.orchestrator.getTree(conversationId);
    const nodesImmediately = collectTreeNodes(treeImmediately!.tree);
    const switchNode = nodesImmediately.find((node) => node.id === compactionEntry!.id);
    expect(switchNode).toBeDefined();
    expect(switchNode?.type).toBe('harness_switch');
    expect(switchNode?.children).toEqual([]);
    expect(treeImmediately?.currentLeafId).toBe(compactionEntry!.id);

    // Continue chatting on Pi and verify new turns append cleanly beneath the harness_switch node
    await newPiSlot.session.prompt('Finish billing migration on Pi');
    await newPiSlot.session.agent.waitForIdle();
    const treeAfterPiTurn = await fixture.orchestrator.getTree(conversationId);
    const cold = new ConversationRecords(new ConversationSummaryIndex(undefined, undefined, new ConversationStore(join(fixture.stateDir, 'conversations'))));
    for (const records of [fixture.conversationRecords, cold]) {
      expect((await records.listConversationRecords(fixture.workspaceA)).map((row) => row.path)).toEqual([newPiSlot.session.sessionFile]);
      expect((await resolveConversationAcrossWorkspaces(records, [fixture.workspaceA], fixture.config.managerRoot, conversationId))?.sessionFilePath).toBe(
        newPiSlot.session.sessionFile,
      );
    }
    const nodesAfterPiTurn = collectTreeNodes(treeAfterPiTurn!.tree);
    const switchNodeAfterTurn = nodesAfterPiTurn.find((node) => node.id === compactionEntry!.id);
    expect(switchNodeAfterTurn?.children).toHaveLength(1);
    expect(switchNodeAfterTurn?.children[0]).toMatchObject({
      type: 'message',
      role: 'user',
      conversationText: 'Finish billing migration on Pi',
    });
    expect(switchNodeAfterTurn?.children[0]?.children).toHaveLength(1);
    expect(switchNodeAfterTurn?.children[0]?.children[0]).toMatchObject({
      type: 'message',
      role: 'assistant',
    });
  });

  it('resumes each side of a fallback compaction at its own backend, including an unsent checkpoint', async () => {
    fixture = await createFixture();
    const { workspaceA, externalConversations, orchestrator, harnessB } = fixture;
    const source = await externalConversations.create(workspaceA, 'ext-a');
    await sendExternalTurn(source, 'origin');
    await orchestrator.switchHarness(source.id, { harnessId: 'ext-b' });
    const before = externalConversations.getLive(source.id)!;
    await sendExternalTurn(before, 'first branch');
    const tip = before.messages().at(-1)!.entryId!;
    const originalId = externalConversations.getRecord(source.id)!.externalId;
    fixture.setLlmResponder(() => 'remember the checkout');
    await before.compact();
    const checkpoint = before.messages().at(-1)!.entryId!;
    const replacementId = externalConversations.getRecord(source.id)!.externalId;
    expect(replacementId).not.toBe(originalId);
    await orchestrator.navigateTree(source.id, tip);
    expect(externalConversations.getRecord(source.id)?.externalId).toBe(originalId);
    await orchestrator.navigateTree(source.id, checkpoint);
    await sendExternalTurn(externalConversations.getLive(source.id)!, 'continue');
    expect(harnessB.prompts.at(-1)).toEqual({ externalId: replacementId, text: expect.stringContaining('remember the checkout') });
  });

  it('retains the external runtime and backend when the switch cannot be persisted', async () => {
    fixture = await createFixture();
    const { workspaceA, externalConversations, orchestrator, conversationStore, harnessA } = fixture;
    const slot = await externalConversations.create(workspaceA, 'ext-a');
    await sendExternalTurn(slot, 'first');
    const original = externalConversations.getRecord(slot.id)?.externalId;
    for (const harnessId of ['ext-b', 'pi']) {
      vi.spyOn(conversationStore, 'write').mockRejectedValueOnce(new Error('no space'));
      await expect(orchestrator.switchHarness(slot.id, { harnessId })).rejects.toThrow('no space');
      expect(externalConversations.getLive(slot.id)).toBe(slot);
      expect(fixture.conversationManager.getConversation(slot.id)).toBeUndefined();
      expect(await fixture.conversationRecords.listConversationRecords(workspaceA)).toEqual([]);
      await sendExternalTurn(slot, 'continue');
      expect(harnessA.prompts.at(-1)).toMatchObject({ externalId: original, text: 'continue' });
    }
  });

  it('keeps draft prompts on the selected harness and deletes the whole conversation after a round trip', async () => {
    fixture = await createFixture();
    const { workspaceA, config, stateDir, conversationManager, conversationRecords, metadataStore, conversationStore, harnessA } = fixture;
    const id = await conversationManager.openConversation(workspaceA, undefined, { provider: 'faux', modelId: 'alpha' });
    const original = conversationManager.getConversation(id)!.session;
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const open = harnessA.harness.open;
    harnessA.harness.open = async (options) => {
      opening.resolve();
      await release.promise;
      return open(options);
    };
    const deleted = vi.fn(async () => {});
    harnessA.harness.deleteConversation = deleted;
    const workspace = { path: workspaceA, name: 'Test', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
    const server = await createServer(
      config,
      conversationManager,
      conversationRecords,
      createPushStub(),
      metadataStore,
      undefined,
      new InMemoryStaticHostRegistry(),
      (await bootstrapFileDownloads({ storeDir: join(stateDir, 'downloads'), validConversationIds: null })).manager,
      undefined,
      undefined,
      { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as unknown as WorkspaceRegistry,
      undefined,
      { conversationStore, getExternalHarnesses: () => [harnessA.harness], externalConversationsDirectory: join(stateDir, 'http-external') },
    );
    const port = await server.start(0, '127.0.0.1');
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const observer = new WebSocket(client.url);
    const snapshots: Array<string> = [];
    const settled = Promise.withResolvers<void>();
    const responses = new Map<string, (value: { success: boolean; error?: string }) => void>();
    for (const socket of [client, observer]) {
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (typeof frame.success === 'boolean') {
          responses.get(frame.id)?.(frame);
          responses.delete(frame.id);
        }
        if (socket === observer) {
          for (const event of frame.type === 'event_batch' ? frame.events : [frame]) {
            if (event.type === 'full_resync') {
              snapshots.push(event.state.harnessId);
            }
            if (event.type === 'agent_settled') {
              settled.resolve();
            }
          }
        }
      });
    }
    const send = (type: string, params: Record<string, string> = {}, socket = client) => {
      const requestId = crypto.randomUUID();
      const response = Promise.withResolvers<{ success: boolean; error?: string }>();
      responses.set(requestId, response.resolve);
      socket.send(JSON.stringify({ type, conversationId: id, id: requestId, ...params }));
      return response.promise;
    };
    try {
      await Promise.all([once(client, 'open'), once(observer, 'open')]);
      expect(await send('open_conversation')).toMatchObject({ success: true });
      expect(await send('open_conversation', {}, observer)).toMatchObject({ success: true });
      const switching = send('switch_harness', { harnessId: 'ext-a' });
      await opening.promise;
      expect(await send('prompt', { message: 'not for Pi' }, observer)).toMatchObject({ success: false, error: expect.stringMatching(/switching/) });
      expect(original.messages.some((m) => m.role === 'user')).toBe(false);
      release.resolve();
      expect(await switching).toMatchObject({ success: true });
      expect(await send('prompt', { message: 'external work' })).toMatchObject({ success: true });
      await settled.promise;
      expect(harnessA.prompts.at(-1)?.text).toBe('external work');
      expect(snapshots.at(-1)).toBe('ext-a');
      expect(await send('switch_harness', { harnessId: 'pi', modelId: 'alpha', provider: 'faux' })).toMatchObject({ success: true });
      await expect.poll(() => snapshots.at(-1)).toBe('pi');
      const pi = conversationManager.getConversation(id)!.session;
      await pi.prompt('continue on Pi');
      await pi.agent.waitForIdle();
      expect(await send('switch_harness', { harnessId: 'ext-a' })).toMatchObject({ success: true });
      expect(await send('delete_conversation', { workspacePath: workspaceA })).toMatchObject({ success: true });
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(existsSync(pi.sessionFile!)).toBe(false);
      expect(await conversationStore.read(id)).toBeUndefined();
      expect(await conversationRecords.listConversationRecords(workspaceA)).toEqual([]);
      expect(await send('open_conversation')).toMatchObject({ success: false, error: 'conversation_not_found' });
    } finally {
      release.resolve();
      observer.terminate();
      client.terminate();
      await server.close();
    }
  });

  it('rejects switchHarness while a turn is actively streaming on either External or Pi', async () => {
    fixture = await createFixture();

    // External streaming guardrail
    const extGate = Promise.withResolvers<void>();
    fixture.harnessA.nextPromptGate = extGate.promise;
    const extSlot = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    const extSettled = waitForEvent(extSlot, 'agent_settled');
    await extSlot.prompt({ text: 'Long running external turn' });
    expect(extSlot.isStreaming).toBe(true);

    await expect(fixture.orchestrator.switchHarness(extSlot.id, { harnessId: 'ext-b' })).rejects.toThrow(/idle/i);
    expect(fixture.llmCalls).toHaveLength(0);
    expect(fixture.externalConversations.getLive(extSlot.id)?.harnessId).toBe('ext-a');

    extGate.resolve();
    await extSettled;
    await expect(fixture.orchestrator.switchHarness(extSlot.id, { harnessId: 'ext-b' })).resolves.toMatchObject({ harnessId: 'ext-b' });

    // Pi streaming guardrail
    const piEntered = Promise.withResolvers<void>();
    const piGate = Promise.withResolvers<void>();
    fixture.setLlmResponder(async () => {
      piEntered.resolve();
      await piGate.promise;
      return 'Pi finished';
    });
    const piId = await fixture.conversationManager.openConversation(fixture.workspaceA, undefined, { provider: 'faux', modelId: 'alpha' });
    const piSlot = fixture.conversationManager.getConversation(piId)!;
    const promptPromise = piSlot.session.prompt('Long running Pi turn');
    await piEntered.promise;
    expect(piSlot.session.isStreaming).toBe(true);

    await expect(fixture.orchestrator.switchHarness(piId, { harnessId: 'ext-a' })).rejects.toThrow(/idle/i);
    expect(fixture.conversationManager.getConversation(piId)).toBe(piSlot);

    piGate.resolve();
    await promptPromise;
    await piSlot.session.agent.waitForIdle();
    fixture.setLlmResponder(() => 'Pi to Ext checkpoint');
    await expect(fixture.orchestrator.switchHarness(piId, { harnessId: 'ext-a' })).resolves.toMatchObject({ harnessId: 'ext-a' });
  });
});

describe('3. Cross-session tree navigation (getTree / navigateTree)', () => {
  it('returns the full tree including harness_switch, resumes External A tip directly, and forks an interior entry via forkCursor', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder(() => 'Checkpoint A -> B');

    const slotA = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    const originalExternalAId = fixture.externalConversations.getRecord(slotA.id)!.externalId;

    await sendExternalTurn(slotA, 'Turn 1 on A');
    const firstAssistant = slotA.messages().find((msg) => msg.role === 'assistant')!;
    await sendExternalTurn(slotA, 'Turn 2 on A');
    const secondAssistant = [...slotA.messages()].reverse().find((msg) => msg.role === 'assistant')!;

    await fixture.orchestrator.switchHarness(slotA.id, { harnessId: 'ext-b', modelId: 'b-fast' });
    const slotB = fixture.externalConversations.getLive(slotA.id)!;
    await sendExternalTurn(slotB, 'Turn 3 on B');

    // 1. getTree includes all entries and the harness_switch node
    const treeData = await fixture.orchestrator.getTree(slotA.id);
    expect(treeData).toBeDefined();
    const allNodes = collectTreeNodes(treeData!.tree);
    expect(allNodes.some((node) => node.type === 'harness_switch')).toBe(true);
    expect(allNodes.map((node) => node.id)).toContain(firstAssistant.entryId);
    expect(allNodes.map((node) => node.id)).toContain(secondAssistant.entryId);
    expect(treeData!.currentLeafId).toBe(slotB.messages().at(-1)?.entryId);

    // 2. Navigate back to External A's tip -> resumes original externalId directly without forking or compacting
    const llmCallsBeforeTipNav = fixture.llmCalls.length;
    const tipNav = await fixture.orchestrator.navigateTree(slotA.id, secondAssistant.entryId!);
    expect(tipNav).toEqual({ cancelled: false });
    expect(fixture.llmCalls).toHaveLength(llmCallsBeforeTipNav);
    expect(fixture.harnessA.forkCalls).toHaveLength(0);
    expect(fixture.harnessA.openCalls.at(-1)).toMatchObject({
      cwd: fixture.workspaceA,
      externalId: originalExternalAId,
    });
    expect(fixture.externalConversations.getRecord(slotA.id)?.externalId).toBe(originalExternalAId);
    expect(fixture.externalConversations.getLive(slotA.id)?.harnessId).toBe('ext-a');
    expect((await fixture.conversationStore.read(slotA.id))?.leafId).toBe(secondAssistant.entryId);

    // 3. Navigate back to interior entry of External A with a forkCursor -> forks cleanly via forkConversation(cursor)
    const interiorNav = await fixture.orchestrator.navigateTree(slotA.id, firstAssistant.entryId!);
    expect(interiorNav).toEqual({ cancelled: false });
    expect(fixture.llmCalls).toHaveLength(llmCallsBeforeTipNav);
    expect(fixture.harnessA.forkCalls).toEqual([{ externalId: originalExternalAId, cursor: `${originalExternalAId}-cursor-1` }]);

    const forkedExternalId = fixture.externalConversations.getRecord(slotA.id)?.externalId;
    expect(forkedExternalId).toBe(`${'ext-a'}-fork-1-${originalExternalAId}-cursor-1`);
    expect(fixture.harnessA.openCalls.at(-1)).toMatchObject({
      cwd: fixture.workspaceA,
      externalId: forkedExternalId,
    });

    const activeSlot = fixture.externalConversations.getLive(slotA.id)!;
    expect(activeSlot.messages().map((m) => m.entryId)).toEqual([slotA.messages()[0]?.entryId, firstAssistant.entryId]);
    const storedAfterFork = await fixture.conversationStore.read(slotA.id);
    expect(storedAfterFork?.leafId).toBe(firstAssistant.entryId);
    expect(storedAfterFork?.sessions.find((s) => s.id === storedAfterFork.activeSessionId)?.backendRef).toBe(forkedExternalId);

    // 4. Navigate back to External B tip, then jump DIRECTLY from External B -> External A interior (cold fork path)
    const extBTipId = slotB.messages().at(-1)!.entryId!;
    await expect(fixture.orchestrator.navigateTree(slotA.id, extBTipId)).resolves.toEqual({ cancelled: false });
    expect(fixture.externalConversations.getLive(slotA.id)?.harnessId).toBe('ext-b');

    await expect(fixture.orchestrator.navigateTree(slotA.id, firstAssistant.entryId!)).resolves.toEqual({ cancelled: false });
    expect(fixture.harnessA.forkCalls).toHaveLength(2);
    expect(fixture.harnessA.forkCalls[1]).toEqual({ externalId: originalExternalAId, cursor: `${originalExternalAId}-cursor-1` });
    expect(fixture.externalConversations.getLive(slotA.id)?.harnessId).toBe('ext-a');
    expect(fixture.externalConversations.getRecord(slotA.id)?.externalId).toBe(`ext-a-fork-2-${originalExternalAId}-cursor-1`);
  });

  it('navigates from an external session back to the original Pi session on disk', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder((context) => {
      const text = context.messages.map((msg) => contentText(msg.content)).join('\n');
      return text.includes('<conversation>') ? 'Checkpoint Pi -> Ext' : 'Pi original reply';
    });

    const conversationId = await fixture.conversationManager.openConversation(fixture.workspaceA, undefined, { provider: 'faux', modelId: 'alpha' });
    const piSlot = fixture.conversationManager.getConversation(conversationId)!;
    const originalPiFile = piSlot.session.sessionFile!;
    await piSlot.session.prompt('Initial Pi work');
    await piSlot.session.agent.waitForIdle();
    const piMessageEntry = [...piSlot.session.sessionManager.getBranch()].reverse().find((entry) => entry.type === 'message')!;
    const piLeafId = piMessageEntry.id;

    await fixture.orchestrator.switchHarness(conversationId, { harnessId: 'ext-a' });
    const extSlot = fixture.externalConversations.getLive(conversationId)!;
    await sendExternalTurn(extSlot, 'External branch work');

    const nav = await fixture.orchestrator.navigateTree(conversationId, piLeafId);
    expect(nav).toEqual({ cancelled: false });
    expect(fixture.externalConversations.getLive(conversationId)).toBeUndefined();
    expect(fixture.externalConversations.getRecord(conversationId)).toBeUndefined();

    const reopenedPi = fixture.conversationManager.getConversation(conversationId)!;
    expect(reopenedPi).toBeDefined();
    expect(reopenedPi.session.sessionFile).toBe(originalPiFile);
    expect(reopenedPi.session.sessionManager.getLeafId()).toBe(piLeafId);
    expect((await fixture.conversationStore.read(conversationId))?.activeSessionId).toBe('session-1');
  });
});

describe('4. Handoff (handoff)', () => {
  it('acknowledges immediately, starts one Pi turn and archives the source while the phone is disconnected', async () => {
    fixture = await createFixture();
    const { stateDir, conversationManager, conversationRecords, metadataStore, workspaceA, facts, config, conversationStore } = fixture;
    const id = await conversationManager.openConversation(workspaceA, undefined, { provider: 'faux', modelId: 'alpha' });
    const source = conversationManager.getConversation(id)!.session;
    await source.prompt('Investigate the flaky CI step');
    await source.agent.waitForIdle();
    const profiles = new UserProfiles(join(stateDir, 'profiles.json'));
    await profiles.load();
    await profiles.link('default', { workspacePath: workspaceA, conversationId: id });
    const tasks = await TaskWorkspaces.load(join(stateDir, 'tasks'), {
      discover: async () => [],
      closeIdle: async () => [],
      sharing: () => [],
      conversations: async () => [],
      transcript: async () => [],
    });
    const cleanup = new RotationCleanup({
      tasks,
      facts,
      manager: conversationManager,
      metadata: metadataStore,
      records: conversationRecords,
      closed: () => {},
      recover: async () => {},
      archived: async (conversationId) => {
        await profiles.unlinkAll(conversationId, 'archive');
      },
    });
    const errors: Array<string> = [];
    const rotation = new Rotation({
      profiles,
      facts,
      cleanup,
      tasks: () => [],
      participants: () => [],
      emit: (_, event) => {
        if (event.type === 'rotation_error') {
          errors.push(event.message);
        }
      },
    });
    const server = await createServer(
      config,
      conversationManager,
      conversationRecords,
      createPushStub(),
      metadataStore,
      undefined,
      new InMemoryStaticHostRegistry(),
      (await bootstrapFileDownloads({ storeDir: join(stateDir, 'downloads'), validConversationIds: null })).manager,
      undefined,
      undefined,
      undefined,
      undefined,
      { rotation, conversationStore },
      profiles,
    );
    const brief = Promise.withResolvers<string>();
    const reply = Promise.withResolvers<string>();
    fixture.setLlmResponder((context) => (context.messages.some((m) => contentText(m.content).includes('<conversation>')) ? brief.promise : reply.promise));
    const port = await server.start(0, '127.0.0.1');
    const phone = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const responses: Array<{ id: string; success: boolean }> = [];
    phone.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (typeof frame.success === 'boolean') {
        responses.push(frame);
      }
    });
    try {
      await once(phone, 'open');
      const command = { type: 'handoff', conversationId: id, prompt: 'Send a bug fix brief.', harnessId: 'pi', provider: 'faux', modelId: 'beta' };
      phone.send(JSON.stringify({ ...command, id: 'agent-home', workspacePath: config.managerRoot }));
      await expect.poll(() => responses.at(-1)).toMatchObject({ id: 'agent-home', success: false });
      phone.send(JSON.stringify({ ...command, id: 'first' }));
      await expect.poll(() => responses.at(-1)).toMatchObject({ id: 'first', success: true });
      expect(rotation.workRows('default')).toMatchObject([{ conversationId: id, phase: 'working' }]);
      phone.send(JSON.stringify({ ...command, id: 'duplicate' }));
      await expect.poll(() => responses.at(-1)).toMatchObject({ id: 'duplicate', success: false });
      phone.terminate();
      await once(phone, 'close');

      brief.resolve('Fix the flaky CI step by isolating the test database.');
      await expect.poll(() => errors[0] ?? !profiles.hasOpenConversation('default', id)).toBe(true);
      expect(metadataStore.isArchived(source.sessionFile!)).toBe(true);
      const rows = rotation.workRows('default');
      expect(rows).toMatchObject([{ phase: 'working', workspacePath: workspaceA }]);
      const target = conversationManager.getConversation(rows[0].conversationId)!.session;
      expect(target.model?.id).toBe('beta');
      expect(target.messages.filter((m) => m.role === 'user').map((m) => contentText(m.content))).toEqual([await brief.promise]);
      reply.resolve('Fixed.');
      await expect.poll(() => rotation.workRows('default')).toMatchObject([{ conversationId: target.sessionId, phase: 'waiting' }]);

      const reconnect = new WebSocket(phone.url);
      const conversations = Promise.withResolvers<Array<{ conversationId: string }>>();
      reconnect.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'user_conversations_changed') {
          conversations.resolve(frame.conversations);
        }
      });
      try {
        expect(await conversations.promise).toEqual([expect.objectContaining({ conversationId: expect.stringContaining(target.sessionId) })]);
      } finally {
        reconnect.terminate();
      }
    } finally {
      phone.terminate();
      brief.resolve('Brief');
      reply.resolve('Reply');
      await server.close();
      rotation.dispose();
    }
  });

  it('distills the requested brief and sends it as the first message in the selected external workspace and model', async () => {
    fixture = await createFixture();
    const brief = 'Brief: Only open API questions remain: pagination and rate limits.';
    fixture.setLlmResponder(() => brief);

    const source = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    await sendExternalTurn(source, 'Should pagination use cursors or offsets?');
    const prompt = 'List only the open API questions in 2 bullets.';
    await fixture.orchestrator.sendHandoff(source.id, { prompt, harnessId: 'ext-b', modelId: 'b-deep', workspacePath: fixture.workspaceB }, 'alice', () => {});

    expect(fixture.llmCalls).toHaveLength(1);
    const distillationCall = fixture.llmCalls[0];
    expect(distillationCall.userText).toContain('Should pagination use cursors or offsets?');
    expect(distillationCall.userText).toContain(prompt);
    expect(distillationCall.userText).not.toContain(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
    expect(distillationCall.systemPrompt).not.toContain('## Goal');
    expect(distillationCall.systemPrompt).not.toContain('<modified-files>');

    expect(fixture.harnessB.openCalls.at(-1)).toMatchObject({ cwd: fixture.workspaceB, modelId: 'b-deep' });
    expect(fixture.linkedUsers).toEqual([{ username: 'alice', conversationId: expect.any(String), workspacePath: fixture.workspaceB }]);
    const id = fixture.linkedUsers[0].conversationId;
    expect(id).not.toBe(source.id);
    expect(fixture.externalConversations.getRecord(id)?.messages[0]).toMatchObject({ role: 'user', username: 'alice', content: [{ type: 'text', text: brief }] });
    await expect.poll(() => fixture.harnessB.prompts.map((p) => p.text)).toEqual([brief]);
  });

  it('does not publish an empty session if the model fails to produce a brief', async () => {
    fixture = await createFixture();
    fixture.setLlmResponder(() => ' ');
    const source = await fixture.externalConversations.create(fixture.workspaceA, 'ext-a');
    await sendExternalTurn(source, 'Investigate flaky CI step');
    await expect(fixture.orchestrator.sendHandoff(source.id, { prompt: 'Write a fix brief.', harnessId: 'ext-b' }, 'alice', () => {})).rejects.toThrow(/empty handoff brief/);
    expect(fixture.linkedUsers).toEqual([]);
    expect(fixture.harnessB.openCalls).toEqual([]);
  });
});

describe('5. Hoisted defaultModel & HarnessModelCatalog', () => {
  it('uses the full default for ordinary launches and honors intentional model overrides', async () => {
    fixture = await createFixture({
      defaultModel: { harnessId: 'ext-b', provider: 'ext-b', modelId: 'b-deep', thinkingLevel: 'deep' },
    });

    expect(fixture.orchestrator.resolveDefaultCreationTarget()).toEqual(fixture.config.defaultModel);
    expect(fixture.orchestrator.resolveDefaultCreationTarget({ harnessId: 'ext-a' })).toEqual(fixture.config.defaultModel);

    // Explicit harnessId + modelId overrides config.defaultModel cleanly
    expect(fixture.orchestrator.resolveDefaultCreationTarget({ harnessId: 'ext-a', modelId: 'a-pro' })).toEqual({
      harnessId: 'ext-a',
      modelId: 'a-pro',
    });

    // Explicit harnessId: 'pi' does not leak config.defaultModel's external modelId
    expect(fixture.orchestrator.resolveDefaultCreationTarget({ harnessId: 'pi', provider: 'faux', modelId: 'alpha' })).toEqual({
      harnessId: 'pi',
      provider: 'faux',
      modelId: 'alpha',
    });

    // Unset defaultModel falls back to 'pi'
    delete fixture.config.defaultModel;
    expect(fixture.orchestrator.resolveDefaultCreationTarget()).toMatchObject({ harnessId: 'pi', modelId: expect.any(String), thinkingLevel: expect.any(String) });

    fixture.config.defaultModel = { harnessId: 'missing-harness', modelId: 'ghost' };
    expect(() => fixture!.orchestrator.resolveDefaultCreationTarget()).toThrow(/missing-harness.*settings/);
  });

  it('starts Pi on the configured model and effort without changing existing conversations', async () => {
    fixture = await createFixture({ defaultModel: { harnessId: 'pi', provider: 'faux', modelId: 'beta', thinkingLevel: 'high' } });
    const target = fixture.orchestrator.resolveDefaultCreationTarget();
    const id = await fixture.conversationManager.openConversation(fixture.workspaceA, undefined, target);
    const session = fixture.conversationManager.getConversation(id)!.session;
    expect(session.model?.id).toBe('beta');
    expect(session.thinkingLevel).toBe('high');
    fixture.config.defaultModel!.thinkingLevel = 'low';
    const next = await fixture.conversationManager.openConversation(fixture.workspaceA, undefined, fixture.orchestrator.resolveDefaultCreationTarget());
    expect(fixture.conversationManager.getConversation(next)!.session.thinkingLevel).toBe('low');
    expect(session.thinkingLevel).toBe('high');
  });

  it('HarnessModelCatalog persists models to disk, reloads them, and reflects them in describeHarnesses()', async () => {
    fixture = await createFixture();
    const harnesses = [fixture.harnessA.harness, fixture.harnessB.harness];

    // Probe harnesses and persist models to disk
    let changeNotifications = 0;
    await fixture.modelCatalog.probeHarnesses(harnesses, () => {
      changeNotifications += 1;
    });
    expect(changeNotifications).toBe(2);

    // Reload from disk in a brand-new HarnessModelCatalog instance
    const reloaded = new HarnessModelCatalog({
      stateDirectory: fixture.stateDir,
      modelRuntime: fixture.conversationManager.getModelRuntime(),
    });
    await reloaded.load();

    expect(reloaded.modelsFor('ext-a')).toEqual([
      { provider: 'ext-a', id: 'a-default', name: 'A Default' },
      { provider: 'ext-a', id: 'a-pro', name: 'A Pro' },
    ]);
    expect(reloaded.modelsFor('ext-b')).toEqual([
      { provider: 'ext-b', id: 'b-fast', name: 'B Fast' },
      { provider: 'ext-b', id: 'b-deep', name: 'B Deep' },
    ]);

    const descriptors = reloaded.describeHarnesses(harnesses, 'ext-b');
    const piDescriptor = descriptors.find((d) => d.id === 'pi');
    const extADescriptor = descriptors.find((d) => d.id === 'ext-a');
    const extBDescriptor = descriptors.find((d) => d.id === 'ext-b');

    expect(piDescriptor?.default).toBeUndefined();
    expect(piDescriptor?.models).toEqual(
      expect.arrayContaining([
        { provider: 'faux', id: 'alpha', name: 'Alpha', availableThinkingLevels: ['off'] },
        { provider: 'faux', id: 'beta', name: 'Beta', availableThinkingLevels: expect.arrayContaining(['medium', 'high']) },
      ]),
    );
    expect(extADescriptor?.default).toBeUndefined();
    expect(extADescriptor?.models).toEqual([
      { provider: 'ext-a', id: 'a-default', name: 'A Default' },
      { provider: 'ext-a', id: 'a-pro', name: 'A Pro' },
    ]);
    expect(extBDescriptor?.default).toBe(true);
    expect(extBDescriptor?.models).toEqual([
      { provider: 'ext-b', id: 'b-fast', name: 'B Fast' },
      { provider: 'ext-b', id: 'b-deep', name: 'B Deep' },
    ]);
  });
});
