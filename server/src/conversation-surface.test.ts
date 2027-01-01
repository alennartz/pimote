import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { AgentSessionEvent, SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type { BorrowedAgentSession, SubagentJsonValue, SubagentPresentation, SubagentPresenters, SubagentToolCallInput } from '@pimote/sdk/subagents';
import type { PimoteAgentMessage, PimoteConversationEvent, PimoteSurfaceEvent, PimoteTreeNode, PresentationPatchOp } from '../../shared/dist/index.js';
import { sendFullResync, ConversationEventGate } from './conversation-resync.js';
import { createConversationSurface } from './conversation-surface.js';
import type { ConversationSurfaceCapabilities, ConversationSurfaceCommand } from './conversation-surface.js';

function message(role: 'user' | 'assistant', text: string): AgentMessage {
  return role === 'assistant' ? assistantMessage([{ type: 'text', text }]) : { role: 'user', content: [{ type: 'text', text }], timestamp: 1 };
}

function assistantMessage(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'model-a',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 1,
  };
}

function entry(id: string, parentId: string | null, text: string): SessionMessageEntry {
  return { type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00.000Z', message: message('user', text) };
}

function model(id: string, name: string): Model<any> {
  return {
    id,
    name,
    api: 'openai-completions',
    provider: 'test',
    baseUrl: '',
    input: ['text'],
    reasoning: false,
    contextWindow: 100_000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function fixture(baseCursor?: number) {
  const old = entry('old', null, 'Before compaction');
  const recent = entry('recent', 'old', 'After compaction');
  const compacted: SessionEntry = {
    type: 'compaction',
    id: 'compaction',
    parentId: 'recent',
    timestamp: '2026-01-01T00:00:00.000Z',
    summary: 'Earlier discussion',
    firstKeptEntryId: 'recent',
    tokensBefore: 1000,
  };
  const saved: Array<SessionEntry> = [old, recent, compacted];
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  interface ConversationFixtureData {
    model: Model<any>;
    thinkingLevel: ThinkingLevel;
    autoCompactionEnabled: boolean;
    streaming: boolean;
    leaf: string;
    label: string | undefined;
    snapshotEvent: AgentSessionEvent | undefined;
    steering: Array<string>;
    followUp: Array<string>;
    branch: Array<SessionEntry>;
    messages: Array<AgentMessage>;
    cwd: string;
  }
  const data: ConversationFixtureData = {
    model: model('model-a', 'Model A'),
    thinkingLevel: 'off',
    autoCompactionEnabled: true,
    streaming: false,
    leaf: 'compaction',
    label: undefined,
    snapshotEvent: undefined,
    steering: [],
    followUp: [],
    branch: saved,
    messages: [recent.message],
    cwd: '/workspace/child',
  };
  const publish = (event: AgentSessionEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const snapshotRead = () => {
    if (data.snapshotEvent) {
      const event = data.snapshotEvent;
      data.snapshotEvent = undefined;
      publish(event);
    }
  };
  const native = {
    sessionId: 'child-session',
    sessionFile: '/saved/child.jsonl',
    get messages() {
      snapshotRead();
      return data.messages;
    },
    get model() {
      return data.model;
    },
    get thinkingLevel() {
      return data.thinkingLevel;
    },
    get isStreaming() {
      return data.streaming;
    },
    get isIdle() {
      return !data.streaming;
    },
    isCompacting: false,
    state: {
      streamingMessage: undefined,
      pendingToolCalls: new Set<string>(),
      errorMessage: undefined,
    },
    subscribe(listener: (event: AgentSessionEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(text: string, options?: { streamingBehavior?: 'steer' | 'followUp'; preflightResult?: (value: 'started' | 'queued') => void }) {
      if (data.streaming && options?.streamingBehavior) {
        (options.streamingBehavior === 'steer' ? data.steering : data.followUp).push(text);
        publish({ type: 'queue_update', steering: data.steering, followUp: data.followUp });
        options.preflightResult?.('queued');
        return;
      }
      options?.preflightResult?.('started');
      const next = entry('prompt', data.leaf, text);
      data.branch = [...data.branch, next];
      data.leaf = next.id;
      data.streaming = true;
      publish({ type: 'message_end', message: next.message });
    },
    async steer(text: string) {
      data.steering.push(text);
      publish({ type: 'queue_update', steering: data.steering, followUp: data.followUp });
      return 'queued';
    },
    async followUp(text: string) {
      data.followUp.push(text);
      publish({ type: 'queue_update', steering: data.steering, followUp: data.followUp });
      return 'queued';
    },
    getSteeringMessages: () => [...data.steering],
    clearQueue() {
      const drained = { steering: data.steering, followUp: data.followUp };
      data.steering = [];
      data.followUp = [];
      publish({ type: 'queue_update', steering: data.steering, followUp: data.followUp });
      return drained;
    },
    async abort() {
      data.streaming = false;
    },
    async setModel(model: typeof data.model) {
      data.model = model;
    },
    async cycleModel() {
      data.model = { provider: 'test', id: 'model-c', name: 'Model C' };
      return { model: data.model, thinkingLevel: data.thinkingLevel, isScoped: false };
    },
    setThinkingLevel(level: string) {
      data.thinkingLevel = level;
    },
    cycleThinkingLevel() {
      data.thinkingLevel = 'off';
      return data.thinkingLevel;
    },
    setAutoCompactionEnabled(enabled: boolean) {
      data.autoCompactionEnabled = enabled;
    },
    async compact(instructions?: string) {
      return { summary: `Summary: ${instructions}` };
    },
    async navigateTree(targetId: string) {
      data.leaf = targetId;
      return { cancelled: false };
    },
    getContextUsage: () => null,
    getSessionStats: () => ({ cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
    sessionManager: {
      getCwd: () => data.cwd,
      getEntries() {
        const result = data.branch;
        snapshotRead();
        return result;
      },
      getBranch() {
        const result = data.branch;
        snapshotRead();
        return result;
      },
      buildContextEntries: () => data.branch,
      getTree: () => [{ entry: old, label: data.label, children: [{ entry: recent, children: [] }] }],
      getLeafId: () => data.leaf,
      appendLabelChange: (_id: string, label?: string) => {
        data.label = label;
      },
    },
  } as unknown as BorrowedAgentSession;
  const capabilities: ConversationSurfaceCapabilities = {
    operations: [
      'prompt',
      'steer',
      'follow_up',
      'stop',
      'bash',
      'abort_bash',
      'set_model',
      'cycle_model',
      'set_thinking_level',
      'cycle_thinking_level',
      'set_auto_compaction',
      'compact',
      'tree',
      'completion',
      'state',
      'meta',
    ],
    resolveModel: async (provider, id) =>
      provider === 'test' && id === 'model-b'
        ? ({ provider: 'test', id: 'model-b', name: 'Model B' } as Awaited<ReturnType<ConversationSurfaceCapabilities['resolveModel']>>)
        : undefined,
    getSettings: () => ({ availableThinkingLevels: ['off', 'high'], autoCompactionEnabled: data.autoCompactionEnabled }),
    getCommands: async () => [{ name: 'tree', description: 'Navigate history', hasArgCompletions: true }],
    completeArgs: async () => [{ value: 'src', label: 'src' }],
    completeFileRefs: async () => [{ value: '@src/main.ts', label: 'src/main.ts' }],
    executeBash: async (command) => ({ output: `ran ${command}` }),
    getGitBranch: () => null,
  };
  const stop = async () => native.abort();
  const surface = createConversationSurface({
    conversationId: 'child-session',
    session: native,
    kind: 'child',
    capabilities,
    baseCursor,
    path: ['worker'],
    incarnation: 'inc',
    stop,
  });
  return { surface, data, publish, native, capabilities };
}

function assistantEnd(text: string): AgentSessionEvent {
  return { type: 'message_end', message: message('assistant', text) };
}

describe('ConversationSurface', () => {
  it('serves concurrent child metadata without accepting a stale working directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'child-git-concurrent-'));
    const firstCwd = join(root, 'first');
    const nextCwd = join(root, 'next');
    const git = promisify(execFile);
    const f = fixture();
    try {
      await Promise.all([mkdir(firstCwd), mkdir(nextCwd)]);
      await git('git', ['-c', 'init.defaultBranch=first-branch', 'init'], { cwd: firstCwd });
      await git('git', ['-c', 'init.defaultBranch=next-branch', 'init'], { cwd: nextCwd });
      f.data.cwd = firstCwd;
      const [first, second] = await Promise.all([f.surface.getMeta(), f.surface.getMeta()]);
      expect(first).toMatchObject({ gitBranch: 'first-branch', gitScope: 'checkout' });
      expect(second).toMatchObject({ gitBranch: 'first-branch', gitScope: 'checkout' });

      const staleRead = f.surface.getMeta();
      f.data.cwd = nextCwd;
      const nextRead = f.surface.getMeta();
      const [stale, next] = await Promise.all([staleRead, nextRead]);
      expect(next).toMatchObject({ gitBranch: 'next-branch', gitScope: 'checkout' });
      if (stale.gitBranch === null) {
        expect(stale.gitScope).toBe('unavailable');
      } else {
        expect(stale).toMatchObject({ gitBranch: 'next-branch', gitScope: 'checkout' });
      }
    } finally {
      f.surface.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports Git metadata from the child runtime checkout', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'child-git-meta-'));
    const git = promisify(execFile);
    try {
      await git('git', ['-c', 'init.defaultBranch=child-branch', 'init'], { cwd });
      await git('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'initial'], { cwd });
      const f = fixture();
      f.data.cwd = cwd;
      expect(await f.surface.getMeta()).toMatchObject({ gitBranch: 'child-branch', gitScope: 'checkout' });
      await git('git', ['checkout', '--detach'], { cwd });
      expect(await f.surface.getMeta()).toMatchObject({ gitBranch: null, gitScope: 'detached' });
      f.surface.close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each(['root', 'child'] as const)('reports the runtime working directory in %s state and replay', async (kind) => {
    const f = fixture();
    f.data.cwd = `/runtime/${kind}`;
    const surface = createConversationSurface({ conversationId: f.native.sessionId, session: f.native, kind, capabilities: f.capabilities });
    const snapshot = await surface.initialize();
    expect(snapshot.state.cwd).toBe(`/runtime/${kind}`);

    f.data.cwd = `/runtime/${kind}-reopened`;
    const replay = surface.sync(snapshot.cursor, snapshot.replayId);
    expect(replay.events).toBeDefined();
    expect(replay.state.cwd).toBe(`/runtime/${kind}-reopened`);
    await expect(surface.dispatch({ type: 'get_state' })).resolves.toMatchObject({ state: { cwd: `/runtime/${kind}-reopened` } });
    surface.close();
  });

  it('requires the matching buffer identity for a reconnect, even when cursor numbers collide', async () => {
    const first = fixture(500);
    const oldSnapshot = await first.surface.initialize();
    first.publish({ type: 'agent_start' });
    const previousCursor = first.surface.currentCursor;

    const recreated = fixture(500);
    const snapshot = await recreated.surface.initialize();
    recreated.publish({ type: 'agent_start' });
    expect(recreated.surface.currentCursor).toBe(previousCursor);

    const frames: Array<PimoteSurfaceEvent> = [];
    const gate = new ConversationEventGate((event) => frames.push(event) > 0);
    expect(gate.synchronize(recreated.surface, 'legacy', previousCursor).mode).toBe('full_resync_cursor_stale');
    expect(frames).toContainEqual(expect.objectContaining({ type: 'full_resync', replayId: snapshot.replayId }));
    expect(frames).toContainEqual(expect.objectContaining({ type: 'connection_restored', replayId: snapshot.replayId }));
    expect(recreated.surface.sync(previousCursor, oldSnapshot.replayId).snapshot).toBeDefined();

    recreated.publish({ type: 'turn_start' });
    const replayed: Array<PimoteSurfaceEvent> = [];
    const replayGate = new ConversationEventGate((event) => replayed.push(event) > 0);
    expect(replayGate.synchronize(recreated.surface, 'updated', previousCursor, undefined, snapshot.replayId).mode).toBe('incremental_replay');
    expect(replayed).toContainEqual(expect.objectContaining({ type: 'buffered_events', events: [expect.objectContaining({ type: 'turn_start' })] }));
  });

  it('carries the display flag of a streaming custom message into the snapshot', async () => {
    const f = fixture();
    f.data.streaming = true;
    f.native.state.streamingMessage = {
      role: 'custom',
      customType: 'conversation-resumed',
      display: false,
      content: [{ type: 'text', text: '[conversation resumed]' }],
    } as never;
    const surface = createConversationSurface({
      conversationId: 'plain-session',
      session: f.native,
      kind: 'root',
      capabilities: f.capabilities,
    });
    const snapshot = await surface.initialize();

    expect(snapshot.streamingMessage).toMatchObject({ role: 'custom', customType: 'conversation-resumed', display: false });
  });

  it('delivers a native event injected during the initial snapshot and streams later events', async () => {
    const f = fixture();
    f.data.snapshotEvent = assistantEnd('At snapshot boundary');
    const live: Array<PimoteConversationEvent> = [];
    f.surface.subscribe((event) => live.push(event));
    const snapshot = await f.surface.initialize();
    const catchup = f.surface.replay(snapshot.cursor);
    const knownMessages = [
      ...snapshot.messages,
      ...live.flatMap((event) => (event.type === 'message_end' ? [event.message] : [])),
      ...(catchup.kind === 'events' ? catchup.events.flatMap((event) => (event.type === 'message_end' ? [event.message] : [])) : []),
    ];
    expect(knownMessages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([expect.objectContaining({ text: 'At snapshot boundary' })]),
      }),
    );

    f.publish({ type: 'message_start', message: message('assistant', '') });
    f.publish({
      type: 'message_update',
      message: message('assistant', 'Later'),
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'Later',
      },
    } as AgentSessionEvent);
    expect(live).toContainEqual(expect.objectContaining({ type: 'message_update', content: expect.objectContaining({ text: 'Later' }) }));
  });

  it.each(['root', 'child'] as const)('includes metadata-only native branch IDs in %s snapshots', async (kind) => {
    const f = fixture();
    const branch = f.native.sessionManager.getBranch();
    f.native.sessionManager.getBranch = () => [
      ...branch,
      {
        type: 'thinking_level_change',
        id: 'hidden-metadata',
        parentId: 'compaction',
        timestamp: '2026-01-01T00:00:00.000Z',
        thinkingLevel: 'off',
      },
    ];
    const surface = kind === 'child' ? f.surface : createConversationSurface({ conversationId: 'child-session', session: f.native, kind, capabilities: f.capabilities });
    const snapshot = await surface.initialize();

    expect(snapshot).toMatchObject({ branchEntryIds: ['old', 'recent', 'compaction', 'hidden-metadata'] });
    expect(snapshot.messages.some((message) => message.entryId === 'hidden-metadata')).toBe(false);
  });

  it('hides persisted custom entries when the runner lacks an entry-renderer lookup', async () => {
    const f = fixture();
    (f.native as unknown as { extensionRunner: unknown }).extensionRunner = {};
    f.data.branch = [
      ...f.data.branch,
      {
        type: 'custom',
        id: 'idle-1',
        parentId: 'compaction',
        timestamp: '2026-01-01T00:00:00.000Z',
        customType: 'conversation-idle',
        data: { at: '2026-04-05T01:11:44.135Z' },
      },
    ] as unknown as typeof f.data.branch;
    const snapshot = await f.surface.initialize();
    expect(snapshot.messages.some((message) => message.role === 'custom' && message.customType === 'conversation-idle')).toBe(false);
  });

  it('shows persisted custom entries only when a renderer is registered', async () => {
    const f = fixture();
    (f.native as unknown as { extensionRunner: unknown }).extensionRunner = { getEntryRenderer: (customType: string) => (customType === 'print-prompt' ? {} : undefined) };
    f.data.branch = [
      ...f.data.branch,
      {
        type: 'custom',
        id: 'idle-1',
        parentId: 'compaction',
        timestamp: '2026-01-01T00:00:00.000Z',
        customType: 'conversation-idle',
        data: { at: '2026-04-05T01:11:44.135Z' },
      },
      {
        type: 'custom',
        id: 'prompt-1',
        parentId: 'compaction',
        timestamp: '2026-01-01T00:00:00.000Z',
        customType: 'print-prompt',
        data: { text: 'the prompt' },
      },
    ] as unknown as typeof f.data.branch;
    const snapshot = await f.surface.initialize();
    expect(snapshot.messages.some((message) => message.role === 'custom' && message.customType === 'conversation-idle')).toBe(false);
    expect(snapshot.messages).toContainEqual(expect.objectContaining({ role: 'custom', customType: 'print-prompt', entryId: 'prompt-1' }));
  });

  it.each(['root', 'child'] as const)('uses the native compacted context for the %s transcript', async (kind) => {
    const f = fixture();
    f.native.sessionManager.buildContextEntries = () => [f.data.branch[2], f.data.branch[1]] as never;
    const surface = createConversationSurface({ conversationId: f.native.sessionId, session: f.native, kind, capabilities: f.capabilities });
    const snapshot = await surface.initialize();
    const texts = snapshot.messages.flatMap((message) => message.content.map((content) => content.text));
    expect(texts).toContain('After compaction');
    expect(texts).not.toContain('Before compaction');
    const saved = await surface.getMessages();
    expect(saved.flatMap((message) => message.content.map((content) => content.text))).toEqual(texts);
  });

  it('reads independent replay positions from the shared surface', async () => {
    const f = fixture();
    await f.surface.initialize();
    const first = f.surface.sync();
    f.publish(assistantEnd('One'));
    const second = f.surface.sync(first.cursor, first.replayId);
    expect(second.events).toContainEqual(
      expect.objectContaining({
        type: 'message_end',
        message: expect.objectContaining({
          content: expect.arrayContaining([expect.objectContaining({ text: 'One' })]),
        }),
      }),
    );
    f.publish(assistantEnd('Two'));
    const replay = f.surface.replay(second.cursor);
    expect(replay.kind).toBe('events');
    if (replay.kind === 'events') {
      expect(replay.events).toContainEqual(
        expect.objectContaining({
          type: 'message_end',
          message: expect.objectContaining({
            content: expect.arrayContaining([expect.objectContaining({ text: 'Two' })]),
          }),
        }),
      );
    }
  });

  it('routes root steer and follow-up through prompt preflight', async () => {
    const f = fixture();
    const root = createConversationSurface({ conversationId: 'root-session', session: f.native, kind: 'root', capabilities: f.capabilities });
    await root.initialize();
    await expect(root.dispatch({ type: 'steer', message: 'Start a root run' })).resolves.toMatchObject({ outcome: 'started' });
    f.data.streaming = false;
    await expect(root.dispatch({ type: 'follow_up', message: 'Continue the root run' })).resolves.toMatchObject({ outcome: 'started' });
    expect(f.data.steering).toEqual([]);
    expect(f.data.followUp).toEqual([]);
    expect(f.data.branch.filter((saved) => 'message' in saved).map((saved) => (saved as { message: { content: unknown } }).message.content)).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ text: 'Start a root run' })]),
        expect.arrayContaining([expect.objectContaining({ text: 'Continue the root run' })]),
      ]),
    );
  });

  it('supports chat and Stop on the same child conversation', async () => {
    const f = fixture();
    await f.surface.initialize();
    const live: Array<PimoteConversationEvent> = [];
    f.surface.subscribe((event) => live.push(event));
    await expect(f.surface.dispatch({ type: 'prompt', message: 'Inspect the callback', clientMessageId: 'message-1' })).resolves.toMatchObject({ outcome: 'started' });
    expect(live).toContainEqual(expect.objectContaining({ type: 'message_end', clientMessageId: 'message-1' }));
    expect(await f.surface.getState()).toMatchObject({ conversationId: 'child-session', isStreaming: true });
    await f.surface.dispatch({ type: 'steer', message: 'Check ownership' });
    await f.surface.dispatch({ type: 'follow_up', message: 'Report findings' });
    expect(await f.surface.getMessages()).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ text: 'Inspect the callback' })]) })]),
    );
    expect(live).toContainEqual(
      expect.objectContaining({
        type: 'queue_update',
        steering: ['Check ownership'],
        followUp: ['Report findings'],
      }),
    );
    await f.surface.dispatch({ type: 'abort' });
    expect(await f.surface.getState()).toMatchObject({ conversationId: 'child-session', isStreaming: false });
  });

  it('applies model, thinking, compaction, and tree changes without replacing the child', async () => {
    const f = fixture();
    await f.surface.initialize();
    await f.surface.dispatch({ type: 'set_model', provider: 'test', modelId: 'model-b' });
    await f.surface.dispatch({ type: 'set_thinking_level', level: 'high' });
    await f.surface.dispatch({ type: 'set_auto_compaction', enabled: false });
    expect(await f.surface.getState()).toMatchObject({
      conversationId: 'child-session',
      model: { provider: 'test', id: 'model-b' },
      thinkingLevel: 'high',
      autoCompactionEnabled: false,
    });
    await f.surface.dispatch({ type: 'cycle_model' });
    await f.surface.dispatch({ type: 'cycle_thinking_level' });
    expect(await f.surface.getState()).toMatchObject({ model: { id: 'model-c' }, thinkingLevel: 'off' });
    await expect(f.surface.dispatch({ type: 'compact', customInstructions: 'Keep decisions' })).resolves.toMatchObject({ result: { summary: 'Summary: Keep decisions' } });
    await f.surface.dispatch({ type: 'navigate_tree', targetId: 'old' });
    await f.surface.dispatch({ type: 'set_tree_label', entryId: 'old', label: 'checkpoint' });
    await expect(f.surface.dispatch({ type: 'get_tree' })).resolves.toMatchObject({
      currentLeafId: 'old',
      tree: expect.arrayContaining([expect.objectContaining({ label: 'checkpoint' })]),
    });
    expect(await f.surface.getState()).toMatchObject({ conversationId: 'child-session' });
  });

  it.each(['root', 'child'] as const)('returns complete deep trees through the %s surface', async (kind) => {
    const f = fixture();
    const tree: ReturnType<BorrowedAgentSession['sessionManager']['getTree']> = [];
    let children = tree;
    for (let index = 0; index < 10_000; index += 1) {
      const node: (typeof tree)[number] = { entry: entry(`entry-${index}`, index === 0 ? null : `entry-${index - 1}`, `node ${index}`), children: [] };
      children.push(node);
      children = node.children;
    }
    f.native.sessionManager.getTree = () => tree;
    f.native.sessionManager.getLeafId = () => 'entry-9999';
    const surface = createConversationSurface({ conversationId: f.native.sessionId, session: f.native, kind, capabilities: f.capabilities });
    const result = (await surface.dispatch({ type: 'get_tree' })) as { tree: Array<PimoteTreeNode>; currentLeafId: string };

    expect(result.currentLeafId).toBe('entry-9999');
    let node = result.tree[0];
    for (let index = 1; index < 10_000; index += 1) {
      node = node.children[0];
    }
    expect(node.id).toBe('entry-9999');
    expect(node.conversationText).toBe('node 9999');
    expect(node.children).toEqual([]);
    surface.close();
  });

  it('invalidates the old replay position when a transcript snapshot is refreshed', async () => {
    const f = fixture();
    await f.surface.initialize();
    f.publish(assistantEnd('Before navigation'));
    const before = f.surface.currentCursor;
    const snapshot = f.surface.refreshSnapshot();
    expect(snapshot.cursor).toBeGreaterThan(before);
    expect(f.surface.replay(before)).toMatchObject({ kind: 'snapshot_required' });
    expect(f.surface.sync(before, snapshot.replayId).snapshot).toBeDefined();
    expect(snapshot.messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ text: 'Before compaction' })]) })]),
    );
  });

  it('serves conversation-local metadata and completion results', async () => {
    const f = fixture();
    await f.surface.initialize();
    await expect(f.surface.getMeta()).resolves.toMatchObject({ lifetimeCostUsd: 0 });
    await expect(f.surface.getCommands()).resolves.toContainEqual(expect.objectContaining({ name: 'tree' }));
    await expect(f.surface.completeArgs('tree', 's')).resolves.toContainEqual(expect.objectContaining({ value: 'src' }));
    await expect(f.surface.completeFileRefs('@src')).resolves.toContainEqual(expect.objectContaining({ value: '@src/main.ts' }));
    await expect(f.surface.dispatch({ type: 'bash', command: 'pwd' })).resolves.toMatchObject({ result: { output: 'ran pwd' } });
  });

  it.each([
    'new_conversation',
    'open_conversation',
    'resume',
    'switch_conversation',
    'fork',
    'reload',
    'archive_conversation',
    'delete_conversation',
    'set_profile',
    'call_bind',
    'call_end',
    'teardown',
  ])('rejects the forbidden %s command at runtime', async (type) => {
    const f = fixture();
    await f.surface.initialize();
    await expect(f.surface.dispatch({ type } as ConversationSurfaceCommand)).rejects.toThrow();
    expect(await f.surface.getState()).toMatchObject({ conversationId: 'child-session' });
  });
});

const AT = '2026-01-01T00:00:00.000Z';

type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };

function callMessage(calls: ReadonlyArray<ToolCall>, stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
  return { ...assistantMessage(calls.map((call) => ({ type: 'toolCall' as const, ...call }))), stopReason };
}

function callEntry(id: string, parentId: string | null, calls: ReadonlyArray<ToolCall>, stopReason?: AssistantMessage['stopReason']): SessionEntry {
  return { type: 'message', id, parentId, timestamp: AT, message: callMessage(calls, stopReason) };
}

function resultMessage(toolCallId: string, toolName: string, text: string, details?: unknown, isError = false): AgentMessage {
  return { role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }], details, isError, timestamp: 1 } as AgentMessage;
}

function resultEntry(id: string, parentId: string, toolCallId: string, toolName: string, text: string, details?: unknown): SessionEntry {
  return { type: 'message', id, parentId, timestamp: AT, message: resultMessage(toolCallId, toolName, text, details) };
}

function customRow(id: string, parentId: string, customType: string, content: string, details?: unknown): SessionEntry {
  return { type: 'custom_message', id, parentId, timestamp: AT, customType, content, details, display: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type SendResultDraft = { phase: 'sending' | 'complete'; response?: string };

/** Presents `send` calls and `subagents` rows from exactly the input they receive. */
function presentSend(input: SubagentToolCallInput): SubagentPresentation {
  const execution = input.execution;
  const state = execution.state === 'pending' || execution.state === 'running' ? 'active' : execution.state;
  const source = execution.state === 'running' ? execution.progress : execution.state === 'complete' || execution.state === 'error' ? execution.details : undefined;
  const result: SendResultDraft = { phase: execution.state === 'complete' ? 'complete' : 'sending' };
  if (isRecord(source) && typeof source.response === 'string') {
    result.response = source.response;
  }
  return {
    kind: 'send',
    state,
    path: input.ownerPath,
    data: {
      operation: 'send',
      parameters: { to: String(input.args.to ?? ''), message: String(input.args.message ?? ''), expectResponse: true },
      result,
    },
  };
}

function presenters(overrides: Partial<SubagentPresenters> = {}): SubagentPresenters {
  return {
    toolNames: ['send'],
    customTypes: ['subagents'],
    presentToolCall: presentSend,
    presentMessage: (input) => [
      {
        kind: 'completion',
        state: 'complete',
        path: input.ownerPath,
        data: { operation: 'completion', parameters: {}, result: { path: ['worker', 'scout'], state: 'idle', output: input.content } },
      },
    ],
    runningToolProgress: () => undefined,
    ...overrides,
  };
}

function presentedSurface(f: ReturnType<typeof fixture>, withPresenters: SubagentPresenters | undefined = presenters()) {
  return createConversationSurface({
    conversationId: 'child-session',
    session: f.native,
    kind: 'child',
    capabilities: f.capabilities,
    path: ['worker'],
    presenters: withPresenters,
  });
}

function toolCallBlock(messages: ReadonlyArray<PimoteAgentMessage>, toolCallId: string) {
  return messages.flatMap((message) => message.content).find((block) => block.type === 'tool_call' && block.toolCallId === toolCallId);
}

function applyOps(value: SubagentPresentation, ops: ReadonlyArray<PresentationPatchOp>): SubagentPresentation {
  const copy: unknown = structuredClone(value);
  for (const op of ops) {
    let parent = copy as Record<string | number, unknown>;
    for (const segment of op.path.slice(0, -1)) {
      parent = parent[segment] as Record<string | number, unknown>;
    }
    const last = op.path.at(-1)!;
    parent[last] = op.op === 'set' ? op.value : `${String(parent[last])}${op.text}`;
  }
  return copy as SubagentPresentation;
}

/** The presentation an observer holds for one call after applying committed blocks and updates in order. */
function heldPresentation(events: ReadonlyArray<PimoteSurfaceEvent>, toolCallId: string): SubagentPresentation | undefined {
  let held: SubagentPresentation | undefined;
  for (const event of events) {
    if (event.type === 'message_end') {
      const block = toolCallBlock([event.message], toolCallId);
      if (block?.type === 'tool_call' && block.presentation) {
        held = block.presentation;
      }
      if (event.toolCallPresentation !== undefined && event.message.content.some((part) => part.type === 'tool_result' && part.toolCallId === toolCallId)) {
        held = event.toolCallPresentation ?? undefined;
      }
      continue;
    }
    if (event.type !== 'presentation_update' || event.toolCallId !== toolCallId) {
      continue;
    }
    if (event.presentation) {
      held = event.presentation;
    } else if (event.ops && held) {
      held = applyOps(held, event.ops);
    } else {
      held = undefined;
    }
  }
  return held;
}

function streamArgs(f: ReturnType<typeof fixture>, type: 'toolcall_start' | 'toolcall_delta', args: Record<string, unknown>) {
  const partial = callMessage([{ id: 'call-1', name: 'send', arguments: args }]);
  f.publish({ type: 'message_update', message: partial, assistantMessageEvent: { type, contentIndex: 0, delta: '', partial } });
}

describe('ConversationSurface codemode', () => {
  const parent = { id: 'script-1', name: 'codemode', arguments: { code: 'await tools.bash({ command: "ls" });' } };
  const parentToolCallId = parent.id;

  it('streams concurrent calls and replaces partial tool output before reconnect', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    f.data.streaming = true;
    const events: Array<PimoteSurfaceEvent> = [];
    f.surface.subscribe((event) => events.push(event));
    const before = await f.surface.initialize();
    f.publish({ type: 'tool_execution_start', toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    const bash = { parentToolCallId, toolCallId: `${parent.id}/1`, toolName: 'bash', args: { command: 'ls\n pwd', timeout: 10 } };
    const edit = {
      parentToolCallId,
      toolCallId: `${parent.id}/2`,
      toolName: 'edit',
      args: { path: 'README.md', edits: [{ oldText: 'Draft', newText: 'Published' }] },
    };
    f.publish({ type: 'tool_execution_start', ...bash });
    f.publish({ type: 'tool_execution_start', ...edit });
    for (const text of ['one', 'one\ntwo']) {
      f.publish({ type: 'tool_execution_update', ...bash, partialResult: { content: [{ type: 'text', text }] } });
    }
    f.publish({
      type: 'tool_execution_end',
      parentToolCallId,
      toolCallId: edit.toolCallId,
      toolName: edit.toolName,
      durationMs: 34,
      isError: false,
      result: { content: [{ type: 'text', text: 'Edited README.md' }] },
    });

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'codemode_call_update', parentToolCallId, call: expect.objectContaining({ id: bash.toolCallId, status: 'running' }) }),
    );
    expect(events.some((event) => event.type === 'tool_execution_start' && event.toolCallId === bash.toolCallId)).toBe(false);
    expect(f.surface.sync(before.cursor, before.replayId).snapshot?.codemodeExecutions).toMatchObject([
      {
        toolCallId: parent.id,
        calls: [
          { id: bash.toolCallId, name: 'bash', status: 'running', argsPreview: 'ls pwd', details: { args: bash.args, result: 'one\ntwo' } },
          { id: edit.toolCallId, status: 'ok', durationMs: 34, details: { args: edit.args, result: 'Edited README.md' } },
        ],
      },
    ]);
  });

  it('recovers live results only from the surface that observed them', async () => {
    const f = fixture();
    const assistant = callEntry('assistant', null, [parent]);
    f.data.branch = [assistant];
    const snapshot = await f.surface.initialize();
    f.publish({ type: 'tool_execution_start', toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    const args = { path: 'README.md' };
    const toolCallId = `${parent.id}/1`;
    const rawOutput = 'An individual result the script did not print';
    f.publish({ type: 'tool_execution_start', parentToolCallId, toolCallId, toolName: 'read', args });
    f.publish({ type: 'tool_execution_end', parentToolCallId, toolCallId, toolName: 'read', result: { content: [{ type: 'text', text: rawOutput }] }, isError: false });
    const saved = { calls: [{ id: toolCallId, name: 'read', args: JSON.stringify(args), status: 'ok', durationMs: 12 }] };
    const output = 'An explicit script result';
    f.publish({ type: 'tool_execution_end', toolCallId: parent.id, toolName: parent.name, result: { content: [{ type: 'text', text: output }], details: saved }, isError: false });
    const result = resultEntry('result', 'assistant', parent.id, 'codemode', output, saved);
    f.data.branch = [assistant, result];

    const reconnected = f.surface.sync(snapshot.cursor, snapshot.replayId).snapshot;
    expect(reconnected?.codemodeExecutions?.[0].calls[0].details?.result).toBe(rawOutput);
    expect(reconnected?.messages.at(-1)?.content[0]).toMatchObject({ result: output, data: saved });

    const reopened = fixture();
    reopened.data.branch = [assistant, result];
    const restored = await reopened.surface.initialize();
    expect(restored.codemodeExecutions).toBeUndefined();
    expect(restored.messages.at(-1)?.content[0]).toMatchObject({ result: output, data: saved });
    expect(JSON.stringify(restored)).not.toContain(rawOutput);

    f.data.branch = [callEntry('another-assistant', null, [parent])];
    expect(f.surface.refreshSnapshot().codemodeExecutions).toBeUndefined();
  });

  it('shows concurrent namespace calls before dispatch and keeps one row per call', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    const events: Array<PimoteSurfaceEvent> = [];
    f.surface.subscribe((event) => events.push(event));
    await f.surface.initialize();
    const script = { toolCallId: parent.id, toolName: parent.name };
    f.publish({ type: 'tool_execution_start', ...script, args: parent.arguments });
    const waiting = [1, 2].map((index) => ({ id: `${parent.id}/pending/${index}`, name: 'docs__Search', args: '{"query":"notes"}', status: 'running' }));
    const reply = (calls: typeof waiting) => ({ content: [], details: { calls } });
    f.publish({ type: 'tool_execution_update', ...script, args: parent.arguments, partialResult: reply(waiting) });

    const rows = () => f.surface.snapshot().codemodeExecutions?.[0]?.calls;
    expect(events.flatMap((event) => (event.type === 'codemode_call_update' ? [event.call.status] : []))).toEqual(['running', 'running']);
    expect(rows()?.map(({ status }) => status)).toEqual(['running', 'running']);

    const child = { parentToolCallId, toolCallId: waiting[1].id, toolName: 'docs__search' };
    f.publish({ type: 'tool_execution_start', ...child, args: { query: 'notes' } });
    f.publish({ type: 'tool_execution_end', ...child, isError: false, result: { content: [{ type: 'text', text: 'Found a note' }] } });
    const finished = [
      { ...waiting[0], status: 'error' },
      { ...waiting[1], name: child.toolName, status: 'ok' },
    ];
    f.publish({ type: 'tool_execution_update', ...script, args: parent.arguments, partialResult: reply(finished) });
    expect(rows()?.map(({ status }) => status)).toEqual(['error', 'ok']);

    f.publish({ type: 'tool_execution_end', ...script, isError: false, result: reply(finished) });
    expect(rows()?.map(({ status, details }) => [status, details?.result])).toEqual([
      ['error', undefined],
      ['ok', 'Found a note'],
    ]);
  });

  it('observes model calls as summaries and marks unfinished calls cancelled', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    await f.surface.initialize();
    f.publish({ type: 'tool_execution_start', toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    const model = { id: `${parent.id}/models.classify/1`, name: 'models.classify', args: 'test/classifier', status: 'running' };
    f.publish({ type: 'tool_execution_update', toolCallId: parent.id, toolName: parent.name, args: parent.arguments, partialResult: { details: { calls: [model] } } });
    const liveModel = f.surface.snapshot().codemodeExecutions?.[0].calls[0];
    expect(liveModel).toMatchObject({ name: model.name, argsPreview: model.args, status: 'running' });
    expect(liveModel).not.toHaveProperty('details');

    f.publish({ type: 'agent_end', messages: [], willRetry: false });
    expect(f.surface.snapshot().codemodeExecutions?.[0].calls[0].status).toBe('cancelled');
  });

  it('preserves a nested result when a child surface attaches after the call started', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    f.native.state.pendingToolCalls.add(parent.id);
    await f.surface.initialize();
    f.publish({
      type: 'tool_execution_end',
      parentToolCallId,
      toolCallId: `${parent.id}/1`,
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'File contents' }] },
      isError: false,
    });
    expect(f.surface.snapshot().codemodeExecutions?.[0].calls).toMatchObject([{ name: 'read', status: 'ok', details: { result: 'File contents' } }]);
  });

  it('carries the registered presentation on the live nested call', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    const surface = presentedSurface(f);
    await surface.initialize();
    f.publish({ type: 'tool_execution_start', toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    const args = { to: 'scout', message: 'Check' };
    const toolCallId = `${parent.id}/1`;
    f.publish({ type: 'tool_execution_start', parentToolCallId, toolCallId, toolName: 'send', args });
    f.publish({ type: 'tool_execution_update', parentToolCallId, toolCallId, toolName: 'send', args, partialResult: { details: { response: 'Working' } } });
    expect(surface.snapshot().codemodeExecutions?.[0].calls[0].details?.presentation).toMatchObject({
      kind: 'send',
      state: 'active',
      data: { result: { response: 'Working' } },
    });

    f.publish({
      type: 'tool_execution_end',
      parentToolCallId,
      toolCallId,
      toolName: 'send',
      result: { content: [{ type: 'text', text: 'sent' }], details: { response: 'Done' } },
      isError: false,
    });

    expect(surface.snapshot().codemodeExecutions?.[0].calls[0].details?.presentation).toMatchObject({
      kind: 'send',
      state: 'complete',
      data: { parameters: { message: 'Check' }, result: { response: 'Done' } },
    });
    surface.close();
  });

  it('reconnects to large live codemode details through chunked resync', async () => {
    const f = fixture();
    f.data.branch = [callEntry('assistant', null, [parent])];
    await f.surface.initialize();
    f.publish({ type: 'tool_execution_start', toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    const args = { path: 'large.txt', content: 'text with an emoji 👋 and a quote "\n'.repeat(9000) };
    f.publish({ type: 'tool_execution_start', parentToolCallId, toolCallId: `${parent.id}/1`, toolName: 'write', args });
    const frames: Array<PimoteSurfaceEvent> = [];
    const snapshot = f.surface.snapshot();
    expect(sendFullResync({ type: 'full_resync', conversationId: f.native.sessionId, ...snapshot }, (event) => frames.push(event) > 0)).toBe(true);

    expect(frames[0]).toMatchObject({ type: 'full_resync_start', hasCodemodeExecutions: true, replayId: snapshot.replayId });
    const details = frames.flatMap((frame) => (frame.type === 'full_resync_data_chunk' && frame.field === 'codemodeExecutions' ? [frame.data] : []));
    expect(JSON.parse(details.join(''))).toMatchObject([{ toolCallId: parent.id, calls: [{ name: 'write', details: { args } }] }]);
  });
});

describe('ConversationSurface presenters', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('presents a committed tool call from its paired result', async () => {
    const f = fixture();
    f.data.branch = [
      callEntry('call', null, [{ id: 'call-1', name: 'send', arguments: { to: 'scout', message: 'Check' } }]),
      resultEntry('result', 'call', 'call-1', 'send', 'sent', { response: 'Done' }),
    ];

    const snapshot = await presentedSurface(f).initialize();

    expect(toolCallBlock(snapshot.messages, 'call-1')).toMatchObject({
      args: { to: 'scout', message: 'Check' },
      presentation: { kind: 'send', state: 'complete', path: ['worker'], data: { parameters: { message: 'Check' }, result: { response: 'Done' } } },
    });
  });

  it('pairs saved results with their own assistant rows when call IDs repeat', async () => {
    const f = fixture();
    f.data.branch = [
      callEntry('first', null, [{ id: 'repeat', name: 'send', arguments: { message: 'First question' } }]),
      resultEntry('first-result', 'first', 'repeat', 'send', 'sent', { response: 'First answer' }),
      callEntry('second', 'first-result', [{ id: 'repeat', name: 'send', arguments: { message: 'Second question' } }]),
      resultEntry('second-result', 'second', 'repeat', 'send', 'sent', { response: 'Second answer' }),
    ];

    const snapshot = await presentedSurface(f).initialize();
    const calls = snapshot.messages.flatMap((message) => message.content.filter((block) => block.type === 'tool_call' && block.toolCallId === 'repeat'));

    expect(calls).toMatchObject([
      { presentation: { data: { parameters: { message: 'First question' }, result: { response: 'First answer' } } } },
      { presentation: { data: { parameters: { message: 'Second question' }, result: { response: 'Second answer' } } } },
    ]);
  });

  it('presents a subagents row as a list of cards', async () => {
    const f = fixture();
    f.data.branch = [customRow('row', 'compaction', 'subagents', 'scout finished', { batch: true })];

    const snapshot = await presentedSurface(f).initialize();

    expect(snapshot.messages).toContainEqual(
      expect.objectContaining({
        role: 'custom',
        customType: 'subagents',
        presentations: [expect.objectContaining({ kind: 'completion', data: expect.objectContaining({ result: expect.objectContaining({ output: 'scout finished' }) }) })],
      }),
    );
  });

  it('presents a call in an aborted assistant message as aborted, saved and live', async () => {
    const f = fixture();
    f.data.streaming = true;
    f.data.branch = [callEntry('call', null, [{ id: 'call-1', name: 'send', arguments: { message: 'Saved' } }], 'aborted')];
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));

    const snapshot = await surface.initialize();
    f.publish({ type: 'message_end', message: callMessage([{ id: 'call-2', name: 'send', arguments: { message: 'Live' } }], 'aborted') });

    expect(toolCallBlock(snapshot.messages, 'call-1')).toMatchObject({ presentation: { state: 'aborted' } });
    const ended = live.find((event) => event.type === 'message_end');
    expect(ended?.type === 'message_end' && toolCallBlock([ended.message], 'call-2')).toMatchObject({ presentation: { state: 'aborted' } });
  });

  it('streams argument progress as one full update, then coalesced patches', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));
    await surface.initialize();
    const updates = () => live.filter((event) => event.type === 'presentation_update');

    streamArgs(f, 'toolcall_start', { to: 'scout', message: 'He' });
    vi.advanceTimersByTime(50);
    expect(updates()).toEqual([expect.objectContaining({ toolCallId: 'call-1', presentation: expect.objectContaining({ kind: 'send' }) })]);

    streamArgs(f, 'toolcall_delta', { to: 'scout', message: 'Hello' });
    streamArgs(f, 'toolcall_delta', { to: 'scout', message: 'Hello world' });
    expect(updates()).toHaveLength(1);
    vi.advanceTimersByTime(50);

    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toMatchObject({ toolCallId: 'call-1', ops: expect.any(Array) });
    expect(updates()[1]).not.toHaveProperty('presentation');
    expect(heldPresentation(live, 'call-1')).toMatchObject({ data: { parameters: { to: 'scout', message: 'Hello world' } } });
  });

  it('streams running progress and the final result of a live call', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));
    await surface.initialize();
    const args = { to: 'scout', message: 'Check' };

    f.publish({ type: 'message_end', message: callMessage([{ id: 'call-1', name: 'send', arguments: args }]) });
    f.publish({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'send', args });
    f.publish({ type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'send', args, partialResult: { content: [], details: { response: 'Work' } } });
    vi.advanceTimersByTime(50);
    expect(heldPresentation(live, 'call-1')).toMatchObject({ state: 'active', data: { result: { response: 'Work' } } });

    f.publish({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'send',
      result: { content: [{ type: 'text', text: 'sent' }], details: { response: 'Work done' } },
      isError: false,
    });

    expect(heldPresentation(live, 'call-1')).toMatchObject({ state: 'complete', data: { result: { response: 'Work done' } } });
  });

  it('replays the final card of a call that ended while the observer was away', async () => {
    const f = fixture();
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));
    await surface.initialize();
    const args = { to: 'scout', message: 'Check' };
    f.data.streaming = true;
    f.publish({ type: 'message_end', message: callMessage([{ id: 'call-1', name: 'send', arguments: args }]) });
    const away = surface.currentCursor;
    f.publish({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'send', args });
    f.publish({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'send',
      result: { content: [{ type: 'text', text: 'sent' }], details: { response: 'Done' } },
      isError: false,
    });
    f.publish({ type: 'message_end', message: resultMessage('call-1', 'send', 'sent', { response: 'Done' }) });
    f.data.streaming = false;
    f.publish({ type: 'agent_settled' } as AgentSessionEvent);

    const replay = surface.sync(away, surface.replayId);

    expect(replay.snapshot).toBeUndefined();
    expect(heldPresentation(replay.events ?? [], 'call-1')).toMatchObject({ state: 'complete', data: { parameters: { message: 'Check' }, result: { response: 'Done' } } });
  });

  it('keeps the arguments of a call that ends on a surface attached after it started', async () => {
    const f = fixture();
    const args = { to: 'scout', message: 'Check' };
    f.data.streaming = true;
    f.data.messages = [callMessage([{ id: 'call-1', name: 'send', arguments: args }])];
    f.data.branch = [callEntry('call', null, [{ id: 'call-1', name: 'send', arguments: args }])];
    f.native.state.pendingToolCalls.add('call-1');
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));
    await surface.initialize();

    f.publish({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'send', result: { content: [{ type: 'text', text: 'failed' }], details: {} }, isError: true });

    expect(heldPresentation(live, 'call-1')).toMatchObject({ state: 'error', data: { parameters: { message: 'Check' } } });
  });

  it('answers a snapshot at the current cursor while a call can still change', async () => {
    const f = fixture();
    const surface = presentedSurface(f);
    await surface.initialize();
    f.data.streaming = true;
    streamArgs(f, 'toolcall_start', { message: 'He' });

    expect(surface.sync(surface.currentCursor, surface.replayId).snapshot).toBeDefined();
  });

  it('flushes pending updates before a snapshot so the snapshot matches what observers hold', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const surface = presentedSurface(f);
    const live: Array<PimoteSurfaceEvent> = [];
    surface.subscribe((event) => live.push(event));
    await surface.initialize();
    f.data.streaming = true;
    streamArgs(f, 'toolcall_start', { message: 'Hel' });
    vi.advanceTimersByTime(50);
    streamArgs(f, 'toolcall_delta', { message: 'Hello' });
    const partial = callMessage([{ id: 'call-1', name: 'send', arguments: { message: 'Hello' } }]);
    f.native.state.streamingMessage = partial as never;

    const snapshot = surface.snapshot();

    expect(toolCallBlock([snapshot.streamingMessage as PimoteAgentMessage], 'call-1')).toMatchObject({ presentation: heldPresentation(live, 'call-1') });
    expect(heldPresentation(live, 'call-1')).toMatchObject({ data: { parameters: { message: 'Hello' } } });
  });

  it('renders native blocks when a presenter throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const f = fixture();
    f.data.branch = [
      callEntry('call', null, [{ id: 'call-1', name: 'send', arguments: { message: 'Check' } }]),
      resultEntry('result', 'call', 'call-1', 'send', 'sent'),
      customRow('row', 'result', 'subagents', 'finished'),
    ];
    const throwing = presenters({
      presentToolCall: () => {
        throw new Error('presenter bug');
      },
      presentMessage: () => {
        throw new Error('presenter bug');
      },
    });

    const snapshot = await presentedSurface(f, throwing).initialize();

    const block = toolCallBlock(snapshot.messages, 'call-1');
    expect(block).toMatchObject({ toolName: 'send', args: { message: 'Check' } });
    expect(block).not.toHaveProperty('presentation');
    expect(snapshot.messages.find((message) => message.customType === 'subagents')).not.toHaveProperty('presentations');
  });

  it('leaves calls the presenters do not cover native', async () => {
    const f = fixture();
    f.data.branch = [
      callEntry('call', null, [
        { id: 'read-1', name: 'read', arguments: { path: 'a.ts' } },
        { id: 'call-1', name: 'send', arguments: { message: 'Check' } },
      ]),
    ];
    const presentToolCall = vi.fn(presentSend);

    const snapshot = await presentedSurface(f, presenters({ presentToolCall })).initialize();

    expect(toolCallBlock(snapshot.messages, 'read-1')).not.toHaveProperty('presentation');
    expect(toolCallBlock(snapshot.messages, 'call-1')).toHaveProperty('presentation');
    expect(presentToolCall).not.toHaveBeenCalledWith(expect.objectContaining({ toolName: 'read' }));
  });

  it('seeds a call that runs when the snapshot is taken from its running progress', async () => {
    const f = fixture();
    f.data.streaming = true;
    f.data.branch = [callEntry('call', null, [{ id: 'call-1', name: 'send', arguments: { message: 'Check' } }])];
    f.native.state.pendingToolCalls.add('call-1');
    const runningToolProgress = (input: { conversationId: string; toolCallId: string }): SubagentJsonValue | undefined =>
      input.conversationId === 'child-session' && input.toolCallId === 'call-1' ? { response: 'Partial answer' } : undefined;

    const snapshot = await presentedSurface(f, presenters({ runningToolProgress })).initialize();

    expect(toolCallBlock(snapshot.messages, 'call-1')).toMatchObject({ presentation: { state: 'active', data: { result: { response: 'Partial answer' } } } });
  });

  it('never inserts or removes rows or blocks', async () => {
    const f = fixture();
    f.data.branch = [
      entry('user', null, 'Delegate'),
      callEntry('call', 'user', [
        { id: 'read-1', name: 'read', arguments: { path: 'a.ts' } },
        { id: 'call-1', name: 'send', arguments: { message: 'Check' } },
        { id: 'call-2', name: 'send', arguments: { message: 'Unanswered' } },
      ]),
      resultEntry('read-result', 'call', 'read-1', 'read', 'contents'),
      resultEntry('send-result', 'read-result', 'call-1', 'send', 'sent', { response: 'Done' }),
      customRow('row', 'send-result', 'subagents', 'finished'),
      customRow('other-row', 'row', 'notes', 'unrelated'),
    ];
    const shape = (messages: ReadonlyArray<PimoteAgentMessage>) =>
      messages.map((message) => ({ entryId: message.entryId, role: message.role, blocks: message.content.map((block) => block.type) }));

    const native = await presentedSurface(f, undefined).initialize();
    const annotated = await presentedSurface(f).initialize();

    expect(shape(annotated.messages)).toEqual(shape(native.messages));
    expect(annotated.branchEntryIds).toEqual(native.branchEntryIds);
  });
});
