import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { obj } from '@earendil-works/pi-schema';
import { registerProvider } from '@pimote/sdk/subagents';
import type { SubagentPresentationProvider, SubagentTurnSource, SubagentTurnStartSource } from '@pimote/sdk/subagents';
import type { PimoteConfig } from '../config.js';
import type { PushNotificationService } from '../push-notification.js';
import { ConversationRecords } from '../conversation-records.js';
import { PimoteConversationManager } from '../conversation-manager.js';
import { ConversationSummaryIndex } from '../conversation-summaries.js';
import { captureCheckout } from './git.js';
import type { Checkout } from './git.js';
import { ConversationChangeRecorder } from './recorder.js';
import type { ConversationChangeRecorderOptions } from './recorder.js';

const execFileAsync = promisify(execFile);
const managers = new Set<PimoteConversationManager>();
const childConversations = new Set<AgentSession>();
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pimote-history-extension-'));
  const agentDir = join(directory, 'agent');
  await mkdir(agentDir, { recursive: true });
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
});

afterEach(async () => {
  for (const manager of managers) {
    await manager.dispose();
  }
  managers.clear();
  for (const session of childConversations) {
    session.dispose();
  }
  childConversations.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
}

async function initRepo(name: string): Promise<string> {
  const cwd = join(directory, name);
  await mkdir(cwd, { recursive: true });
  await git(cwd, ['-c', 'init.defaultBranch=main', 'init']);
  await writeFile(join(cwd, 'file.txt'), 'before\n');
  return cwd;
}

type CaptureCheckout = (checkout: Checkout) => ReturnType<typeof captureCheckout>;
type ChildRef = { session?: AgentSession };
type ProviderBus = { register?: (provider: SubagentPresentationProvider) => () => void };
type ProviderRegistration = { remove?: () => void };

async function createHarness(options: { capture?: CaptureCheckout; extension?: ExtensionFactory; workspaces?: ConversationChangeRecorderOptions['workspaces'] } = {}) {
  const agentDir = join(directory, 'agent');
  const faux = fauxProvider({ models: [{ id: 'test', input: ['text'] }] });
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const recorderOptions: ConversationChangeRecorderOptions = {
    stateDir: join(directory, 'state'),
    workspaces: options.workspaces ?? { readHistoryWorkspace: async () => ({ kind: 'none' }) },
    conversationRecords: new ConversationRecords(new ConversationSummaryIndex(agentDir)),
  };
  const recorder = new ConversationChangeRecorder(options.capture ? { ...recorderOptions, captureCheckout: options.capture } : recorderOptions);
  const config: PimoteConfig = { roots: [directory], managerRoot: join(directory, 'manager'), idleTimeout: 300_000, bufferSize: 100, port: 0 };
  const push = { notify: async () => {} } as unknown as PushNotificationService;
  const manager = await PimoteConversationManager.create(config, push, { changeHistoryRecorder: recorder, staticHostFactory: options.extension });
  managers.add(manager);
  return { manager, recorder, faux, runtime, agentDir };
}

function createProvider() {
  const starts = new Set<(source: SubagentTurnStartSource) => Promise<void>>();
  const ends = new Set<(source: SubagentTurnSource) => Promise<void>>();
  const provider: SubagentPresentationProvider = {
    snapshot: () => ({ sequence: 0, ready: false, nodes: [] }),
    subscribe: () => () => undefined,
    presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
    acquire: async () => {
      throw new Error('A recording never leases a child');
    },
    teardown: async (ref) => ({ path: ref.path, removed: false }),
    stop: async () => undefined,
    setHold: async () => undefined,
    resurrect: async () => ({ path: [] }),
    subscribeTurnStart: (listener) => {
      starts.add(listener);
      return () => {
        starts.delete(listener);
      };
    },
    subscribeTurnEnd: (listener) => {
      ends.add(listener);
      return () => {
        ends.delete(listener);
      };
    },
  };
  return {
    provider,
    start: async (source: SubagentTurnStartSource) => {
      await Promise.all([...starts].map((listener) => listener(source)));
    },
    end: async (source: SubagentTurnSource) => {
      await Promise.all([...ends].map((listener) => listener(source)));
    },
  };
}

function captureGate(path: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const state = { held: false };
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    capture: async (checkout: Checkout) => {
      if (!state.held && checkout.checkoutPath === path) {
        state.held = true;
        entered.resolve();
        await release.promise;
      }
      return captureCheckout(checkout);
    },
  };
}

async function treeFile(cwd: string, observation: { kind: string; tree?: string }): Promise<string> {
  expect(observation.kind).toBe('available');
  return git(cwd, ['show', `${observation.tree}:file.txt`]);
}

async function createChild(
  cwd: string,
  harness: Awaited<ReturnType<typeof createHarness>>,
  provider: ReturnType<typeof createProvider>,
  boundaryIds: Array<string>,
): Promise<AgentSession> {
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const extension: ExtensionFactory = (pi) => {
    pi.on('turn_start', async (_event, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      const source = { conversationId: ctx.sessionManager.getSessionId(), cwd: ctx.sessionManager.getCwd(), childPath: ['nested', 'child'] };
      await provider.start(sessionFile ? { ...source, sessionFile } : source);
    });
    pi.on('turn_end', async (event, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      boundaryIds.push(event.messageEntryId);
      const source = {
        conversationId: ctx.sessionManager.getSessionId(),
        cwd: ctx.sessionManager.getCwd(),
        messageEntryId: event.messageEntryId,
        childPath: ['nested', 'child'],
      };
      await provider.end(sessionFile ? { ...source, sessionFile } : source);
    });
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: harness.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: [extension],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: harness.agentDir,
    model: harness.faux.getModel(),
    modelRuntime: harness.runtime,
    settingsManager,
    resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(directory, 'child-conversations')),
  });
  childConversations.add(session);
  await session.bindExtensions({});
  return session;
}

describe('conversation change history runtime bindings', () => {
  it('awaits the root baseline before the tool edit and records persisted turn anchors', async () => {
    const root = await initRepo('root');
    const gate = captureGate(root);
    const boundaryIds: Array<string> = [];
    const boundaryLeaves: Array<string | null> = [];
    const extension: ExtensionFactory = (pi) => {
      pi.on('turn_end', (event, ctx) => {
        boundaryIds.push(event.messageEntryId);
        boundaryLeaves.push(ctx.sessionManager.getLeafId());
      });
    };
    const harness = await createHarness({ capture: gate.capture, extension });
    const id = await harness.manager.openConversation(root);
    const slot = harness.manager.getSlot(id)!;
    await slot.session.setModel(harness.faux.getModel());
    harness.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: join(root, 'file.txt'), content: 'after\n' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done.'),
    ]);
    const run = slot.session.prompt('Edit the file.');
    try {
      const state = await Promise.race([gate.entered.then(() => 'baseline'), run.then(() => 'finished')]);
      expect(state).toBe('baseline');
      expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before\n');
    } finally {
      gate.release();
      await run;
    }
    const history = await harness.recorder.read(id);
    expect(history?.points).toHaveLength(2);
    const checkoutId = history!.scope[0].id;
    expect(await treeFile(root, history!.points[0].observations[checkoutId])).toBe('before\n');
    expect(await treeFile(root, history!.points[1].observations[checkoutId])).toBe('after\n');
    expect(history!.points[1].source).toMatchObject({ messageEntryId: boundaryIds[0], turnEndEntryId: boundaryLeaves[0] });
    const saved = SessionManager.open(slot.session.sessionFile!);
    expect(boundaryLeaves[0]).not.toBe(boundaryIds[0]);
    expect(saved.getEntry(boundaryLeaves[0]!)).toMatchObject({ type: 'message', message: { role: 'toolResult' } });
    for (const point of history!.points.slice(1)) {
      expect(point.source?.conversationId).toBe(id);
      expect(saved.getEntry(point.source!.messageEntryId)).toMatchObject({ type: 'message', message: { role: 'assistant' } });
    }
    vi.spyOn(harness.recorder, 'ensureBaseline').mockRejectedValueOnce(new Error('baseline unavailable'));
    vi.spyOn(harness.recorder, 'capture').mockRejectedValueOnce(new Error('capture unavailable'));
    harness.faux.setResponses([fauxAssistantMessage('Still working.')]);
    await expect(slot.session.prompt('Continue.')).resolves.toBeUndefined();
    expect(slot.session.getLastAssistantText()).toBe('Still working.');
  }, 30_000);

  it('anchors the first successful capture to the turn when the initial baseline fails', async () => {
    const root = await initRepo('root');
    const captures = vi.fn(captureCheckout).mockResolvedValueOnce({ kind: 'unavailable' });
    const { manager, recorder, faux } = await createHarness({ capture: captures });
    const id = await manager.openConversation(root);
    const { session } = manager.getSlot(id)!;
    await session.setModel(faux.getModel());
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: join(root, 'file.txt'), content: 'first capture\n' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done.'),
    ]);
    await session.prompt('Edit after the failed baseline.');
    const history = (await recorder.read(id))!;
    expect(history.points).toHaveLength(1);
    const [first] = history.points;
    const turnEndEntryId = first.source?.turnEndEntryId;
    expect(first.source?.conversationId).toBe(id);
    expect(session.sessionManager.getEntry(turnEndEntryId!)).toMatchObject({ type: 'message', message: { role: 'toolResult' } });
    expect(await treeFile(root, first.observations[history.scope[0].id])).toBe('first capture\n');
    expect(captures).toHaveBeenCalledTimes(3);
  }, 30_000);

  it.each([false, true])('skips a cancelled wait snapshot without losing edits from the same turn (write: %s)', async (write) => {
    const root = await initRepo('root');
    const waiting = Promise.withResolvers<void>();
    const { manager, recorder, faux } = await createHarness({
      extension: (pi) => {
        pi.registerTool({
          name: 'wait',
          label: 'Wait',
          description: 'Wait for a child to finish.',
          exposure: 'model-only',
          executionMode: 'sequential',
          parameters: obj({}),
          execute: async (_id, _args, signal) => {
            waiting.resolve();
            return new Promise<never>((_, reject) => {
              signal?.throwIfAborted();
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          },
        });
      },
    });
    const id = await manager.openConversation(root);
    const { session } = manager.getSlot(id)!;
    await session.setModel(faux.getModel());
    const calls = write ? [fauxToolCall('write', { path: join(root, 'file.txt'), content: 'edited' })] : [];
    faux.setResponses([fauxAssistantMessage([...calls, fauxToolCall('wait', {})], { stopReason: 'toolUse' })]);
    const run = session.prompt('Wait for the child.');
    await waiting.promise;
    await session.abort();
    await run;

    const history = (await recorder.read(id))!;
    expect(history.points).toHaveLength(write ? 2 : 1);
    const last = history.points.at(-1)!;
    expect(await treeFile(root, last.observations[history.scope[0].id])).toBe(write ? 'edited' : 'before\n');
  });

  it('binds an unobserved child before startup work and awaits the outside baseline', async () => {
    const root = await initRepo('root');
    const outside = await initRepo('outside');
    const gate = captureGate(outside);
    const provider = createProvider();
    const childRef: ChildRef = {};
    const extension: ExtensionFactory = (pi) => {
      pi.on('session_start', async () => {
        registerProvider(pi, provider.provider);
        await childRef.session!.prompt('Edit the outside file.');
      });
    };
    const harness = await createHarness({ capture: gate.capture, extension });
    const boundaryIds: Array<string> = [];
    const child = await createChild(outside, harness, provider, boundaryIds);
    childRef.session = child;
    harness.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: join(outside, 'file.txt'), content: 'child edit\n' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done.'),
    ]);
    const opening = harness.manager.openConversation(root);
    let rootId: string;
    try {
      const state = await Promise.race([gate.entered.then(() => 'baseline'), opening.then(() => 'finished')]);
      expect(state).toBe('baseline');
      expect(await readFile(join(outside, 'file.txt'), 'utf8')).toBe('before\n');
    } finally {
      gate.release();
      rootId = await opening;
    }
    const target = await harness.recorder.resolveChildHistory(rootId!, child.sessionId);
    expect(target?.historyId).not.toBe('root');
    const history = await harness.recorder.read(rootId!, target!.historyId);
    expect(history?.points).toHaveLength(2);
    expect(await treeFile(outside, history!.points[0].observations[target!.checkoutId])).toBe('before\n');
    expect(await treeFile(outside, history!.points[1].observations[target!.checkoutId])).toBe('child edit\n');
    expect(history!.points[1].source?.messageEntryId).toBe(boundaryIds[0]);
    const saved = SessionManager.open(child.sessionFile!);
    for (const point of history!.points.slice(1)) {
      expect(point.source?.childPath).toEqual(['nested', 'child']);
      expect(saved.getEntry(point.source!.messageEntryId)).toMatchObject({ type: 'message', message: { role: 'assistant' } });
    }
    const rootHistory = await harness.recorder.read(rootId!);
    expect(rootHistory?.points.map((point) => point.source)).toEqual([null]);
  }, 30_000);

  it('switches providers and routes root, member, outside, and non-Git children without observers', async () => {
    const root = await initRepo('root');
    const outside = await initRepo('outside');
    const member = await initRepo('member');
    const memberLink = join(root, 'member');
    const nonGit = join(directory, 'non-git');
    await symlink(member, memberLink);
    await mkdir(nonGit);
    const first = createProvider();
    const second = createProvider();
    const legacy = createProvider();
    const startOnly = createProvider();
    const bus: ProviderBus = {};
    const extension: ExtensionFactory = (pi) => {
      bus.register = (provider) => registerProvider(pi, provider);
    };
    const harness = await createHarness({
      extension,
      workspaces: {
        readHistoryWorkspace: async () => ({
          kind: 'found',
          value: { path: root, members: [{ name: 'member', path: member, nature: 'code', representation: 'symlink' }] } as never,
        }),
      },
    });
    const id = await harness.manager.openConversation(root);
    const removeFirst = bus.register!(first.provider);
    await first.start({ conversationId: 'child-one', cwd: outside, childPath: ['first'] });
    await writeFile(join(outside, 'file.txt'), 'first\n');
    await first.end({ conversationId: 'child-one', cwd: outside, messageEntryId: 'first-end', childPath: ['first'] });
    removeFirst();
    const removeSecond = bus.register!(second.provider);
    await writeFile(join(outside, 'file.txt'), 'never captured by the stale provider\n');
    await first.end({ conversationId: 'child-one', cwd: outside, messageEntryId: 'stale-end' });
    await second.start({ conversationId: 'child-two', cwd: outside, childPath: ['second'] });
    await writeFile(join(outside, 'file.txt'), 'second\n');
    await second.end({ conversationId: 'child-two', cwd: outside, messageEntryId: 'second-end', childPath: ['second'] });
    for (const [conversationId, cwd] of [
      ['root-child', root],
      ['member-child', memberLink],
      ['non-git-child', nonGit],
    ]) {
      await second.start({ conversationId, cwd });
      if (cwd !== nonGit) {
        await writeFile(join(cwd, 'file.txt'), `${conversationId} edit\n`);
      }
      await second.end({ conversationId, cwd, messageEntryId: `${conversationId}-end` });
    }
    removeSecond();
    const { subscribeTurnStart: _start, ...legacyProvider } = legacy.provider;
    const removeLegacy = bus.register!(legacyProvider);
    await writeFile(join(root, 'file.txt'), 'legacy provider edit\n');
    await legacy.end({ conversationId: 'legacy-child', messageEntryId: 'legacy-end' });
    removeLegacy();
    const removeStartOnly = bus.register!({
      ...startOnly.provider,
      subscribeTurnEnd: () => {
        throw new Error('end subscription unavailable');
      },
    });
    await startOnly.start({ conversationId: 'start-only-child', cwd: outside });
    removeStartOnly();
    const target = await harness.recorder.resolveChildHistory(id, 'child-one');
    expect(target).toBeDefined();
    expect(await harness.recorder.resolveChildHistory(id, 'child-two')).toEqual(target);
    expect(await harness.recorder.resolveChildHistory(id, 'start-only-child')).toEqual(target);
    const history = await harness.recorder.read(id, target!.historyId);
    expect(history?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'first-end', 'second-end']);
    const rootHistory = await harness.recorder.read(id);
    const rootCheckout = rootHistory!.scope.find((checkout) => checkout.checkoutPath === root)!;
    const memberCheckout = rootHistory!.scope.find((checkout) => checkout.checkoutPath === member)!;
    expect(await harness.recorder.resolveChildHistory(id, 'root-child')).toEqual({ historyId: 'root', checkoutId: rootCheckout.id });
    expect(await harness.recorder.resolveChildHistory(id, 'member-child')).toEqual({ historyId: 'root', checkoutId: memberCheckout.id });
    expect(await harness.recorder.resolveChildHistory(id, 'non-git-child')).toBeUndefined();
    expect(await harness.recorder.resolveChildHistory(id, 'legacy-child')).toBeUndefined();
    expect(rootHistory?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'root-child-end', 'member-child-end', 'legacy-end']);
    expect(await harness.recorder.listHistories(id)).toHaveLength(2);
  }, 30_000);

  it('retains a child end during the existing shutdown drain after provider removal', async () => {
    const root = await initRepo('root');
    const outside = await initRepo('outside');
    const provider = createProvider();
    const registration: ProviderRegistration = {};
    const extension: ExtensionFactory = (pi) => {
      pi.on('session_start', async () => {
        registration.remove = registerProvider(pi, provider.provider);
        await provider.start({ conversationId: 'draining-child', cwd: outside });
      });
      pi.on('session_shutdown', async () => {
        registration.remove?.();
        await provider.end({ conversationId: 'draining-child', cwd: outside, messageEntryId: 'drained-end' });
      });
    };
    const harness = await createHarness({ extension });
    const id = await harness.manager.openConversation(root);
    await writeFile(join(outside, 'file.txt'), 'drained\n');
    await harness.manager.closeConversation(id);
    const target = await harness.recorder.resolveChildHistory(id, 'draining-child');
    const history = await harness.recorder.read(id, target!.historyId);
    expect(history?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'drained-end']);
    expect(await treeFile(outside, history!.points[1].observations[target!.checkoutId])).toBe('drained\n');
  }, 30_000);

  it('retains a discovered provider through the child drain during runtime replacement', async () => {
    const root = await initRepo('root');
    const outside = await initRepo('outside');
    const extensionsDir = join(directory, 'agent', 'extensions');
    await mkdir(extensionsDir, { recursive: true });
    await writeFile(
      join(extensionsDir, 'provider.ts'),
      `
      export default function (pi) {
        const starts = new Set();
        const ends = new Set();
        const child = { conversationId: 'disk-child', cwd: ${JSON.stringify(outside)}, childPath: ['nested'] };
        const provider = {
          snapshot: () => ({ sequence: 0, ready: false, nodes: [] }),
          subscribe: () => () => {},
          presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
          acquire: async () => { throw new Error('not leased'); },
          teardown: async (ref) => ({ path: ref.path, removed: false }),
          stop: async () => {}, setHold: async () => {}, resurrect: async () => ({ path: [] }),
          subscribeTurnStart: (fn) => { starts.add(fn); return () => starts.delete(fn); },
          subscribeTurnEnd: (fn) => { ends.add(fn); return () => ends.delete(fn); },
        };
        let unregister;
        pi.on('session_start', async () => {
          unregister = pi.events.on('pimote:subagents:request', () => pi.events.emit('pimote:subagents:response', { provider }));
          pi.events.emit('pimote:subagents:response', { provider });
          await Promise.all([...starts].map((fn) => fn(child)));
        });
        pi.on('session_shutdown', async () => {
          if (!unregister) return;
          unregister();
          pi.events.emit('pimote:subagents:response', { provider: undefined });
          await Promise.all([...ends].map((fn) => fn({ ...child, messageEntryId: 'replacement-end' })));
        });
      }
    `,
    );
    const harness = await createHarness();
    const id = await harness.manager.openConversation(root);
    const slot = harness.manager.getSlot(id)!;
    const target = await harness.recorder.resolveChildHistory(id, 'disk-child');
    expect(target).toBeDefined();
    await writeFile(join(outside, 'file.txt'), 'drained on reload\n');
    await slot.session.reload();
    const afterReload = await harness.recorder.read(id, target!.historyId);
    expect(afterReload?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'replacement-end']);
    expect(await treeFile(outside, afterReload!.points[1].observations[target!.checkoutId])).toBe('drained on reload\n');
    await writeFile(join(outside, 'file.txt'), 'drained on replacement\n');
    await slot.runtime.newSession();
    const history = await harness.recorder.read(id, target!.historyId);
    expect(history?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'replacement-end', 'replacement-end']);
    expect(await treeFile(outside, history!.points[2].observations[target!.checkoutId])).toBe('drained on replacement\n');
    const replacementId = slot.session.sessionId;
    expect(replacementId).not.toBe(id);
    const replacementTarget = await harness.recorder.resolveChildHistory(replacementId, 'disk-child');
    expect(replacementTarget).toBeDefined();
    const replacementHistory = await harness.recorder.read(replacementId, replacementTarget!.historyId);
    expect(replacementHistory?.points.map((point) => point.source)).toEqual([null]);
    expect(await treeFile(outside, replacementHistory!.points[0].observations[replacementTarget!.checkoutId])).toBe('drained on replacement\n');
  }, 30_000);

  it('records startup child and root turns under the session selected by replacement setup', async () => {
    const root = await initRepo('replacement-root');
    const outside = await initRepo('replacement-child');
    const saved = SessionManager.create(root, join(directory, 'saved-conversations'));
    saved.appendMessage({ role: 'user', content: 'Earlier conversation', timestamp: Date.now() });
    saved.appendMessage(fauxAssistantMessage('Earlier answer.'));
    saved.appendCustomEntry('conversation-idle', {});
    const savedFile = saved.getSessionFile()!;
    const savedId = saved.getSessionId();
    const provider = createProvider();
    const extension: ExtensionFactory = (pi) => {
      pi.on('session_start', async (_event, ctx) => {
        if (ctx.sessionManager.getSessionId() !== savedId) {
          return;
        }
        registerProvider(pi, provider.provider);
        await provider.start({ conversationId: 'replacement-child', cwd: outside });
        await writeFile(join(root, 'file.txt'), 'startup root edit\n');
        await writeFile(join(outside, 'file.txt'), 'startup child edit\n');
        await provider.end({ conversationId: 'replacement-child', cwd: outside, messageEntryId: 'child-end' });
      });
    };
    const harness = await createHarness({ extension });
    const initialId = await harness.manager.openConversation(root);
    const slot = harness.manager.getSlot(initialId)!;
    let provisionalId = '';
    await slot.runtime.newSession({
      setup(sessionManager) {
        provisionalId = sessionManager.getSessionId();
        sessionManager.setSessionFile(savedFile);
      },
    });
    expect(provisionalId).not.toBe(savedId);
    expect(slot.session.sessionId).toBe(savedId);
    expect(await harness.recorder.read(provisionalId)).toBeUndefined();
    const target = await harness.recorder.resolveChildHistory(savedId, 'replacement-child');
    expect(target).toBeDefined();
    expect((await harness.recorder.read(savedId, target!.historyId))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual([null, 'child-end']);
    await slot.session.setModel(harness.faux.getModel());
    harness.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: join(root, 'file.txt'), content: 'root turn edit\n' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done.'),
    ]);
    await slot.session.prompt('Continue.');
    const history = await harness.recorder.read(savedId);
    expect(history?.points).toHaveLength(3);
    expect(history?.points.at(-1)?.source).toMatchObject({ conversationId: savedId, sessionFile: savedFile });
  }, 30_000);

  it('forks a saved answer without interrupting a later tool call or copying a partial turn', async () => {
    const root = await initRepo('root');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { manager, faux } = await createHarness({
      extension: (pi) => {
        pi.on('tool_call', async () => {
          entered.resolve();
          await release.promise;
        });
      },
    });
    const slot = manager.getSlot(await manager.openConversation(root))!;
    await slot.session.setModel(faux.getModel());
    faux.setResponses([
      fauxAssistantMessage('First answer.'),
      fauxAssistantMessage(fauxToolCall('read', { path: join(root, 'file.txt') }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Finished reading.'),
    ]);
    const source = slot.session.sessionManager;
    const messages = (session: SessionManager) => session.getBranch().filter((entry) => entry.type === 'message');
    await slot.session.prompt('First prompt.');
    const first = messages(source);
    const run = slot.session.prompt('Read the file.');
    try {
      await Promise.race([entered.promise, run]);
      expect(slot.session.isStreaming).toBe(true);
      const call = messages(source).at(-1)!;
      await expect(manager.forkConversation(slot, call.id, root)).rejects.toThrow(/tool results/);
      const fork = await manager.forkConversation(slot, first.at(-1)!.id, root);
      if (fork.cancelled) {
        throw new Error('Fork cancelled');
      }
      const copy = manager.getSlot(fork.conversationId)!.session;
      expect(messages(copy.sessionManager)).toEqual(first);
      expect(copy.isIdle).toBe(true);
      expect(slot.session.isStreaming).toBe(true);
    } finally {
      release.resolve();
      await run;
    }

    const finished = messages(source);
    expect(finished.at(-1)?.message).toMatchObject({ role: 'assistant', content: [{ text: 'Finished reading.' }] });
    const call = finished.find((entry) => entry.message.role === 'assistant' && entry.message.content.some((block) => block.type === 'toolCall'))!;
    const toolFork = await manager.forkConversation(slot, call.id, root);
    if (toolFork.cancelled) {
      throw new Error('Fork cancelled');
    }
    const copied = messages(manager.getSlot(toolFork.conversationId)!.session.sessionManager);
    expect(copied.at(-1)?.message.role).toBe('toolResult');
    expect(copied).toEqual(finished.slice(0, -1));
  }, 30_000);

  it('keeps history through tree navigation and starts a separate fork history', async () => {
    const root = await initRepo('root');
    const harness = await createHarness();
    const id = await harness.manager.openConversation(root);
    const slot = harness.manager.getSlot(id)!;
    await slot.session.setModel(harness.faux.getModel());
    const target = await initRepo('fork-target');
    harness.faux.setResponses(
      [
        [root, 'First.'],
        [root, 'Second.'],
        [target, 'Fork.'],
      ].flatMap(([cwd, text]) => [
        fauxAssistantMessage(fauxToolCall('write', { path: join(cwd, 'file.txt'), content: text }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(text),
      ]),
    );
    await slot.session.prompt('First prompt.');
    const userId = slot.session.getUserMessagesForForking()[0].entryId;
    await slot.session.navigateTree(userId, { summarize: false });
    await harness.manager.applyConversationReset(slot);
    await slot.session.prompt('Another branch.');
    const original = await harness.recorder.read(id);
    expect(original?.points).toHaveLength(3);
    const branch = slot.session.sessionManager.getBranch();
    const answer = branch.findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant')!;
    const fork = await harness.manager.forkConversation(slot, answer.id, target);
    if (fork.cancelled) {
      throw new Error('Fork cancelled');
    }
    const forkId = fork.conversationId;
    const forkSlot = harness.manager.getSlot(forkId)!;

    expect(forkId).not.toBe(id);
    expect(harness.manager.getSlot(id)?.session.sessionManager.getBranch()).toEqual(branch);
    expect(forkSlot.session.sessionManager.getHeader()).toMatchObject({ cwd: target, parentSession: slot.session.sessionFile });
    expect(
      forkSlot.session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === 'message')
        .at(-1)?.id,
    ).toBe(answer.id);
    expect(forkSlot.session.isIdle).toBe(true);
    expect(await harness.recorder.read(forkId)).toBeUndefined();
    await forkSlot.session.setModel(harness.faux.getModel());
    await forkSlot.session.prompt('Fork prompt.');
    expect((await harness.recorder.read(forkId))?.points).toHaveLength(2);
    expect((await harness.recorder.read(id))?.points.map((point) => point.source?.messageEntryId ?? null)).toEqual(
      original?.points.map((point) => point.source?.messageEntryId ?? null),
    );
  }, 30_000);
});
