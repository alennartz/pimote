import { setImmediate as nextTick } from 'node:timers/promises';
import { Agent } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import { AgentSession, createEventBus, createExtensionRuntime, createSyntheticSourceInfo, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentSessionConfig, Extension, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceExtension } from './index.js';
import type { IncomingFrame, OutgoingFrame } from './speechmux-client.js';

const model: Model<'openai-completions'> = {
  id: 'voice-test',
  name: 'Voice test',
  api: 'openai-completions',
  provider: 'test',
  baseUrl: '',
  input: ['text'],
  reasoning: false,
  contextWindow: 100_000,
  maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function harness(options: { delayInput?: boolean; failInput?: boolean; voiceModel?: string } = {}) {
  const fast = { ...model, id: 'fast', reasoning: true };
  const requests: Array<{ id: string; effort?: string }> = [];
  const streams: Array<{ finish: (reason: 'stop' | 'aborted') => void; aborted: boolean }> = [];
  const errors: Array<unknown> = [];
  const frames: Array<OutgoingFrame> = [];
  const gate = { release: (): void => {}, blocked: Boolean(options.delayInput), fail: Boolean(options.failInput) };
  const inputGate = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  const bus = createEventBus();
  const incoming = new Set<(frame: IncomingFrame) => void>();
  const cancel = () => bus.emit('pimote:voice:cancel-pending', undefined);
  const queue = {
    submit(text: string) {
      for (const listener of incoming) {
        listener({ type: 'user', text });
      }
    },
    beforeAbort: cancel,
    cancelPending: cancel,
    endCall() {
      bus.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', conversationId: 'pi' });
    },
  };
  const runtime = createExtensionRuntime();
  const extension: Extension = {
    path: '<voice-test>',
    resolvedPath: '<voice-test>',
    sourceInfo: createSyntheticSourceInfo('<voice-test>', { source: 'voice-test' }),
    handlers: new Map([
      [
        'input',
        [
          async (event: any) => {
            if (event.text !== 'first') {
              return;
            }
            if (gate.blocked) {
              await inputGate;
            }
          },
        ],
      ],
    ]),
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };
  const agent = new Agent({
    initialState: { model },
    streamFn: (requested, _context, streamOptions) => {
      requests.push({ id: requested.id, effort: streamOptions?.reasoning });
      const stream = createAssistantMessageEventStream();
      const state = { finished: false };
      const entry = {
        aborted: false,
        finish: (reason: 'stop' | 'aborted') => {
          if (state.finished) {
            return;
          }
          state.finished = true;
          const message: AssistantMessage = {
            role: 'assistant',
            content: reason === 'stop' ? [{ type: 'text', text: 'Reply' }] : [],
            api: model.api,
            provider: model.provider,
            model: requested.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: reason,
            timestamp: Date.now(),
          };
          stream.push(reason === 'aborted' ? { type: 'error', reason, error: message } : { type: 'done', reason, message });
          stream.end(message);
        },
      };
      streamOptions?.signal?.addEventListener(
        'abort',
        () => {
          entry.aborted = true;
        },
        { once: true },
      );
      entry.aborted = Boolean(streamOptions?.signal?.aborted);
      streams.push(entry);
      return stream;
    },
  });
  const session = new AgentSession({
    agent,
    sessionManager: SessionManager.inMemory('/tmp'),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    cwd: '/tmp',
    modelRuntime: {
      getModel: (_provider: string, id: string) => [model, fast].find((item) => item.id === id),
      getAllAvailable: async () => [model, fast],
      getAuth: async () => ({ auth: { apiKey: 'fixture' } }),
      hasConfiguredAuth: () => true,
    } as unknown as AgentSessionConfig['modelRuntime'],
    initialActiveToolNames: [],
    resourceLoader: {
      getExtensions: () => ({ extensions: [extension], errors: [], runtime }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => undefined,
      getAppendSystemPrompt: () => [],
      getSystemPromptSource: () => undefined,
      getAppendSystemPromptSources: () => [],
      reload: async () => {},
      extendResources: () => {},
    },
  });
  const pi = {
    events: bus,
    on(name: string, handler: (...args: Array<unknown>) => void) {
      extension.handlers.set(name, [...(extension.handlers.get(name) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;
  await createVoiceExtension({
    getConversation: () => session,
    speechmuxClientFactory: async () => ({
      send(frame) {
        frames.push(frame);
      },
      onFrame(listener) {
        incoming.add(listener);
        return () => incoming.delete(listener);
      },
      onDisconnect: () => () => {},
      close() {},
    }),
  })(pi);
  await session.bindExtensions({});
  bus.on('pimote:voice:deactivate', (message) => errors.push(message));
  bus.emit('pimote:voice:activate', {
    type: 'pimote:voice:activate',
    conversationId: 'pi',
    speechmuxWsUrl: 'ws://test',
    username: 'sam',
    ...(options.voiceModel && { voiceModel: options.voiceModel }),
  });
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  streams.shift()!.finish('stop');
  await session.waitForIdle();
  expect(frames.map((frame) => frame.type)).toEqual(['token', 'end', 'floor_released']);
  frames.length = 0;
  if (gate.fail) {
    vi.spyOn(session, 'prompt').mockImplementationOnce(async () => {
      await inputGate;
      throw new Error('prompt preflight rejected');
    });
  }
  return {
    queue,
    requests,
    session,
    streams,
    errors,
    gate,
    frames,
    userTexts: () =>
      session.messages
        .filter((message) => message.role === 'user')
        .slice(1)
        .map((message) => message.content),
  };
}

describe('voice queue against the installed session interface', () => {
  it('routes greeting and speech to the voice model without changing the resumed or post-hangup selection', async () => {
    const h = await harness({ voiceModel: 'test/fast:low' });
    try {
      expect(h.requests).toEqual([{ id: 'fast', effort: 'low' }]);
      expect(h.session.sessionManager.buildSessionContext().model?.modelId).toBe(model.id);
      h.queue.submit('first');
      await vi.waitFor(() => expect(h.streams).toHaveLength(1));
      await h.session.steer('typed follow-up');
      h.queue.endCall();
      h.streams[0].finish('stop');
      await vi.waitFor(() => expect(h.streams).toHaveLength(2));
      h.streams[1].finish('stop');
      await h.session.waitForIdle();
      expect(h.requests.slice(1)).toEqual([
        { id: 'fast', effort: 'low' },
        { id: model.id, effort: undefined },
      ]);
      expect(h.session.thinkingLevel).toBe('off');
    } finally {
      h.session.dispose();
    }
  });

  it('keeps the call usable when the configured voice model is missing', async () => {
    const h = await harness({ voiceModel: 'test/not-installed' });
    try {
      expect(h.requests).toEqual([{ id: model.id, effort: undefined }]);
    } finally {
      h.queue.endCall();
      h.session.dispose();
    }
  });

  it('steers an existing run in FIFO order without aborting it', async () => {
    const h = await harness();
    try {
      const original = h.session.prompt('original');
      await vi.waitFor(() => expect(h.streams).toHaveLength(1));
      h.queue.submit('first');
      h.queue.submit('second');
      await vi.waitFor(() => expect(h.session.getSteeringMessages()).toEqual(['first', 'second']));
      expect(h.streams[0].aborted).toBe(false);
      h.streams[0].finish('stop');
      await vi.waitFor(() => expect(h.streams).toHaveLength(2));
      expect(h.frames).toEqual([]);
      h.streams[1].finish('stop');
      await vi.waitFor(() => expect(h.streams).toHaveLength(3));
      expect(h.frames).toEqual([]);
      h.streams[2].finish('stop');
      await original;
      expect(h.frames.map((frame) => frame.type)).toEqual(['token', 'end', 'floor_released']);
      expect(h.userTexts()).toEqual(['original', 'first', 'second'].map((text) => [{ type: 'text', text }]));
      expect(h.errors).toEqual([]);
    } finally {
      h.queue.endCall();
      h.session.dispose();
    }
  });

  it('recalls only undelivered voice steers, even when a text steer is identical', async () => {
    const h = await harness();
    try {
      h.queue.submit('first');
      await vi.waitFor(() => expect(h.streams).toHaveLength(1));
      h.queue.submit('second');
      await vi.waitFor(() => expect(h.session.pendingMessageCount).toBe(1));
      await h.session.steer('second');
      h.queue.endCall();
      expect(h.session.getSteeringMessages()).toEqual(['second']);
      expect(h.session.getQueuedUserMessageIds()).toEqual([]);
      expect(h.streams[0].aborted).toBe(false);
      h.streams[0].finish('stop');
      await vi.waitFor(() => expect(h.streams).toHaveLength(2));
      h.streams[1].finish('stop');
      await h.session.waitForIdle();
      expect(h.frames).toEqual([]);
    } finally {
      h.session.dispose();
    }
  });

  it('keeps the next utterance when the caller explicitly aborts and speaks during teardown', async () => {
    const h = await harness();
    try {
      h.queue.submit('first');
      await vi.waitFor(() => expect(h.streams).toHaveLength(1));
      h.queue.submit('discard');
      await vi.waitFor(() => expect(h.session.pendingMessageCount).toBe(1));
      h.queue.beforeAbort();
      const abort = h.session.abort();
      h.queue.submit('new request');
      await nextTick();
      expect(h.session.pendingMessageCount).toBe(0);
      h.streams[0].finish('aborted');
      await abort;
      await vi.waitFor(() => expect(h.streams).toHaveLength(2));
      h.streams[1].finish('stop');
      await h.session.waitForIdle();
      expect(h.userTexts()).toEqual(['first', 'new request'].map((text) => [{ type: 'text', text }]));
      expect(h.errors).toEqual([]);
    } finally {
      h.queue.endCall();
      h.session.dispose();
    }
  });

  it('serializes async preflight but steers the next utterance before the first run settles', async () => {
    const h = await harness({ delayInput: true });
    try {
      h.queue.submit('first');
      h.queue.submit('second');
      await nextTick();
      expect(h.streams).toEqual([]);
      h.gate.release();
      await vi.waitFor(() => expect(h.session.getSteeringMessages()).toEqual(['second']));
      expect(h.streams[0].aborted).toBe(false);
      h.streams[0].finish('stop');
      await vi.waitFor(() => expect(h.streams).toHaveLength(2));
      h.streams[1].finish('stop');
      await h.session.waitForIdle();
      expect(h.userTexts()).toEqual(['first', 'second'].map((text) => [{ type: 'text', text }]));
      expect(h.errors).toEqual([]);
    } finally {
      h.queue.endCall();
      h.session.dispose();
    }
  });

  it('ends the call on preflight failure without leaking its backlog', async () => {
    const h = await harness({ failInput: true });
    try {
      h.queue.submit('first');
      h.queue.submit('second');
      h.gate.release();
      await vi.waitFor(() => expect(h.errors).toHaveLength(1));
      expect(h.streams).toEqual([]);
      expect(h.userTexts()).toEqual([]);
    } finally {
      h.queue.endCall();
      h.session.dispose();
    }
  });

  it('aborts a cancelled preflight as soon as it reaches agent_start and never submits its backlog', async () => {
    const h = await harness({ delayInput: true });
    try {
      h.queue.submit('first');
      h.queue.submit('second');
      await nextTick();
      h.queue.cancelPending();
      h.gate.release();
      await vi.waitFor(() => expect(h.streams).toHaveLength(1));
      expect(h.streams[0].aborted).toBe(true);
      h.streams[0].finish('aborted');
      await h.session.waitForIdle();
      expect(h.userTexts()).toEqual([[{ type: 'text', text: 'first' }]]);
      expect(h.session.pendingMessageCount).toBe(0);
      expect(h.streams).toHaveLength(1);
    } finally {
      h.queue.cancelPending();
      h.session.dispose();
    }
  });
});
