import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import type { AgentSessionEvent, ExtensionAPI, ExtensionContext, ExtensionToolContext, PromptOptions } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';
import type { PimoteConfig } from '../config.js';
import type { ManagedSlot, PimoteConversationManager } from '../conversation-manager.js';
import { VoiceOrchestrator } from '../voice-orchestrator.js';
import { createVoiceExtension } from './index.js';
import { callPrompt } from './call-prompt.js';
import { VOICE_CALL_ENDED_PROMPT, VOICE_PROMPT_SECTION } from './prompt-section.js';
import { createDefaultSpeechmuxClientFactory } from './speechmux-client.js';
import type { IncomingFrame, SpeechmuxClient } from './speechmux-client.js';
import { VOICE_CALL_STARTED_SENTINEL } from './state-machine.js';

function deferred() {
  const result = { resolve: (): void => {} };
  const promise = new Promise<void>((resolve) => {
    result.resolve = resolve;
  });
  return { promise, resolve: () => result.resolve() };
}

async function flush() {
  for (let n = 0; n < 20; n++) {
    await Promise.resolve();
  }
}

interface HarnessOptions {
  cwd?: string;
  defaultInterpreterModel?: string;
  speechmuxClientFactory?: () => Promise<SpeechmuxClient>;
  interpreter?: { start: () => string; stop: () => void };
}

function harness(options: HarnessOptions = {}) {
  type Handler = (event: any, ctx: ExtensionContext) => void | Promise<void>;
  const handlers = new Map<string, Set<Handler>>();
  const bus = createEventBus();
  const frameListeners = new Set<(frame: IncomingFrame) => void>();
  const disconnectListeners = new Set<() => void>();
  const idleWaiters = new Set<() => void>();
  const pendingRuns = new Set<ReturnType<typeof deferred>>();
  const calls: Array<{ text: string; options: PromptOptions; start: () => Promise<void> }> = [];
  const subscribers = new Set<(event: AgentSessionEvent) => void>();
  const activeTools = ['read', 'bash', 'edit', 'write'];
  const status = { idle: true };
  // Fake of pi's reference parser (resolveCliModel): exact `provider/id`,
  // optional trailing `:level`, undefined when provider or id is empty.
  const resolveModelRef = vi.fn(async (ref: string) => {
    const separator = ref.indexOf('/');
    if (separator <= 0 || separator === ref.length - 1) {
      return undefined;
    }
    const provider = ref.slice(0, separator);
    let modelId = ref.slice(separator + 1);
    let thinkingLevel: string | undefined;
    const at = modelId.lastIndexOf(':');
    if (at > 0 && at < modelId.length - 1) {
      const suffix = modelId.slice(at + 1);
      if (['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(suffix)) {
        modelId = modelId.slice(0, at);
        thinkingLevel = suffix;
      }
    }
    if (modelId.length === 0 || modelId.startsWith(':')) {
      return undefined;
    }
    return { model: { provider, id: modelId }, thinkingLevel };
  });
  const ctx = {
    cwd: options.cwd,
    isIdle: () => status.idle,
    abort: () => {
      void session.abort();
    },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => {
    let lastResult: unknown;
    for (const handler of Array.from(handlers.get(name) ?? [])) {
      lastResult = (await handler(event, ctx)) ?? lastResult;
    }
    return lastResult;
  };
  const session = {
    get isIdle() {
      return status.idle;
    },
    waitForIdle: vi.fn(() =>
      status.idle
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            idleWaiters.add(resolve);
          }),
    ),
    abort: vi.fn(() => session.waitForIdle()),
    isCompacting: false,
    subscribe: (listener: (event: AgentSessionEvent) => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    recallUserMessage: vi.fn(() => true),
    prompt: vi.fn((text: string, options: PromptOptions) => {
      const run = deferred();
      const queued = !status.idle;
      calls.push({
        text,
        options,
        start: async () => {
          if (!queued) {
            status.idle = false;
            pendingRuns.add(run);
            await emit('before_agent_start', { messageType: 'user', prompt: text, systemPromptOptions: { sections: {} } });
            options.preflightResult?.('started');
            await emit('agent_start');
          }
          for (const listener of subscribers) {
            listener({ type: 'message_start', submission: options.submission, message: { role: 'user', content: text, timestamp: Date.now() } });
          }
        },
      });
      if (queued) {
        options.preflightResult?.('queued');
        return Promise.resolve();
      }
      return run.promise;
    }),
  };
  const client: SpeechmuxClient = {
    send: vi.fn(),
    close: vi.fn(),
    onFrame: (listener) => {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onDisconnect: (listener) => {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },
  };
  const pi = {
    on: (name: string, handler: Handler) => {
      const listeners = handlers.get(name) ?? new Set<Handler>();
      handlers.set(name, listeners);
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    events: bus,
    registerTool: vi.fn(),
    getActiveTools: () => [...activeTools],
    setActiveTools: vi.fn((toolNames: Array<string>) => {
      activeTools.splice(0, activeTools.length, ...toolNames);
    }),
    setModel: vi.fn(async () => true),
    setThinkingLevel: vi.fn(),
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI;
  const defaultClientFactory = vi.fn(async () => client);
  const clientFactory = options.speechmuxClientFactory ?? defaultClientFactory;
  void createVoiceExtension({
    interpreter: options.interpreter,
    defaultInterpreterModel: options.defaultInterpreterModel ?? 'test/voice',
    speechmuxClientFactory: clientFactory,
    getConversation: () => session,
    resolveModelRef,
  })(pi);

  const settle = async () => {
    status.idle = true;
    for (const run of pendingRuns) {
      run.resolve();
    }
    pendingRuns.clear();
    for (const resolve of idleWaiters) {
      resolve();
    }
    idleWaiters.clear();
    await emit('agent_settled');
    await flush();
  };
  const activate = async (captureContext = true) => {
    if (captureContext) {
      await emit('before_agent_start', { systemPromptOptions: { sections: {} } });
    }
    pi.events.emit('pimote:voice:activate', { type: 'pimote:voice:activate', conversationId: 'session', speechmuxWsUrl: 'ws://test' });
    await flush();
  };
  return {
    bus,
    session,
    status,
    calls,
    client,
    clientFactory: defaultClientFactory,
    pi,
    activeTools,
    resolveModelRef,
    emit,
    conversationStart: (reason: string) => emit('session_start', { type: 'session_start', reason }),
    settle,
    activate,
    frame: (frame: IncomingFrame) => {
      for (const listener of frameListeners) {
        listener(frame);
      }
    },
    disconnect: () => {
      for (const listener of disconnectListeners) {
        listener();
      }
    },
    deactivate: () => pi.events.emit('pimote:voice:deactivate', { type: 'pimote:voice:deactivate', conversationId: 'session' }),
    async ready(connect: () => Promise<void> = activate) {
      await connect();
      await calls[0].start();
      await settle();
      calls.length = 0;
      session.abort.mockClear();
      session.waitForIdle.mockClear();
    },
  };
}

function interpreterHarness(options: HarnessOptions = {}) {
  const interpreter = { start: vi.fn(() => 'current queue'), stop: vi.fn() };
  return { ...harness({ ...options, interpreter }), interpreter };
}

async function assistantTurn(h: ReturnType<typeof harness>, ...tools: Array<{ id: string; name: string; text?: string }>) {
  await h.emit('message_start', { message: { role: 'assistant' } });
  for (const [contentIndex, { id, name, text }] of tools.entries()) {
    await h.emit('message_update', {
      assistantMessageEvent: { type: 'toolcall_end', contentIndex, toolCall: { id, name, arguments: { text } } },
    });
  }
  await h.emit('turn_end', { toolResults: tools.map(({ id, name }) => ({ toolCallId: id, toolName: name })) });
}

function registeredSpeak(h: ReturnType<typeof harness>) {
  const tool = vi.mocked(h.pi.registerTool).mock.calls.find(([definition]) => definition.name === 'speak')?.[0];
  if (!tool) {
    throw new Error('speak was not registered');
  }
  return tool;
}

function executeSpeak(h: ReturnType<typeof harness>) {
  return registeredSpeak(h).execute('speak-call', { text: 'Hello' }, undefined, undefined, {} as ExtensionToolContext);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface PromptSections {
  [section: string]: string;
}

describe('speak tool contract', () => {
  it('limits speech to top-level model calls and keeps routing in the voice prompt section', () => {
    const h = harness();
    const tool = registeredSpeak(h);
    expect(h.pi.registerTool).toHaveBeenCalledTimes(1);
    expect(tool.exposure).toBe('model-only');
    expect(tool.defaultActive).toBe(false);
    expect(tool.promptSnippet).not.toMatch(/\bspeak\b|[()]/);
    expect(tool.promptSnippet!.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(tool.promptSnippet!.split(/\s+/).length).toBeLessThanOrEqual(15);
    expect(tool.promptGuidelines ?? []).toEqual([]);
    expect(tool.description).toContain('call-state acceptance, not confirmed playback');
    expect(tool.description).toContain('top-level assistant streaming');
    expect(tool.parameters.additionalProperties).toBe(false);
  });

  it('adds speak only while a call is active', async () => {
    const h = harness();
    expect(h.activeTools).not.toContain('speak');
    await h.activate();
    expect(h.activeTools).toContain('speak');
    h.deactivate();
    await flush();
    expect(h.activeTools).not.toContain('speak');
  });

  it('restores the dormant tool loadout when a session resumes', async () => {
    const h = harness();
    h.activeTools.push('speak');
    await h.conversationStart('resume');
    expect(h.activeTools).not.toContain('speak');
  });

  it('returns a current-state error when no call is active', async () => {
    const h = harness();
    const result = await executeSpeak(h);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ spoken: false });
    expect(result.content).toEqual([{ type: 'text', text: 'No active voice call. Reply in text until another call starts.' }]);
    expect(Value.Check(registeredSpeak(h).outputSchema!, result.structuredContent)).toBe(true);
    expect(h.client.send).not.toHaveBeenCalled();
  });

  it('accepts an activating call without confirming or producing audio', async () => {
    const connecting = deferred();
    const h = harness({
      speechmuxClientFactory: async () => {
        await connecting.promise;
        return h.client;
      },
    });
    await h.activate();
    const result = await executeSpeak(h);
    expect(result.structuredContent).toEqual({ spoken: true });
    expect(result.isError).not.toBe(true);
    expect(h.client.send).not.toHaveBeenCalled();
    h.deactivate();
    connecting.resolve();
    await flush();
  });

  it('streams audio from top-level assistant events rather than tool execution', async () => {
    const h = harness();
    await h.ready();
    vi.mocked(h.client.send).mockClear();
    const result = await executeSpeak(h);
    expect(result.structuredContent).toEqual({ spoken: true });
    expect(result.isError).not.toBe(true);
    expect(Value.Check(registeredSpeak(h).outputSchema!, result.structuredContent)).toBe(true);
    expect(h.client.send).not.toHaveBeenCalled();

    await h.emit('message_start', { message: { role: 'assistant' } });
    await h.emit('message_update', {
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { id: 'speak-call', name: 'speak', arguments: { text: 'Hello' } },
      },
    });
    await flush();
    expect(vi.mocked(h.client.send).mock.calls.map(([frame]) => frame)).toEqual([
      { type: 'token', text: 'Hello', speak_id: 'speak-call' },
      { type: 'end', speak_id: 'speak-call' },
    ]);
    h.deactivate();
  });

  it('accepts speech again when another call starts in the same session', async () => {
    const h = harness();
    await h.ready();
    expect((await executeSpeak(h)).structuredContent).toEqual({ spoken: true });
    h.deactivate();
    await flush();
    expect((await executeSpeak(h)).structuredContent).toEqual({ spoken: false });
    await h.activate();
    expect((await executeSpeak(h)).structuredContent).toEqual({ spoken: true });
    h.deactivate();
  });

  it('updates voice routing through the call lifecycle without changing other prompt sections', async () => {
    const h = harness();
    const sections: PromptSections = { other: 'base instructions' };
    const event = { systemPromptOptions: { sections } };
    await h.emit('before_agent_start', event);
    expect(sections).toEqual({ other: 'base instructions', [VOICE_PROMPT_SECTION]: VOICE_CALL_ENDED_PROMPT });
    await h.activate();
    await h.emit('before_agent_start', event);
    expect(sections).toEqual({
      other: 'base instructions',
      [VOICE_PROMPT_SECTION]: callPrompt({ car: false, cwd: '/tmp', interpreter: false }),
    });
    h.deactivate();
    await flush();
    await h.emit('before_agent_start', event);
    expect(sections).toEqual({ other: 'base instructions', [VOICE_PROMPT_SECTION]: VOICE_CALL_ENDED_PROMPT });
  });
});

describe('hands-free car calls', () => {
  async function carCall(cwd = '/private/team/Orchard') {
    const h = harness({ cwd });
    const ended = vi.fn();
    const orchestrator = new VoiceOrchestrator({
      config: { voice: { speechmuxSignalUrl: 'https://test/signal', speechmuxLlmWsUrl: 'ws://test/llm' } } as PimoteConfig,
      conversationManager: {} as PimoteConversationManager,
      busResolver: { getSlot: () => ({}) as ManagedSlot, getEventBus: () => h.bus },
      notifyClientCallEnded: ended,
    });
    const prompt = async () => {
      const sections: PromptSections = {};
      await h.emit('before_agent_start', { systemPromptOptions: { sections } });
      return sections[VOICE_PROMPT_SECTION];
    };
    const bind = (clientId: string, car?: boolean) =>
      h.ready(async () => {
        await orchestrator.bindCall({ conversationId: 'session', clientId, force: true, car });
        await flush();
      });
    await bind('driver', true);
    return { ...h, ended, orchestrator, bind, prompt };
  }

  it('orients the driver by project and restores ordinary voice after a forced transfer', async () => {
    const h = await carCall();
    const prompt = await h.prompt();
    expect(prompt).toContain('connected to Orchard');
    expect(prompt).not.toContain('/private');
    expect(prompt).toContain('Android Auto');
    expect(h.session.prompt).toHaveBeenCalledWith(VOICE_CALL_STARTED_SENTINEL, expect.anything());

    await h.bind('web');
    expect(h.ended).toHaveBeenCalledWith('driver', { type: 'call_ended', conversationId: 'session', reason: 'displaced' });
    expect(await h.prompt()).toBe(callPrompt({ car: false, cwd: '/tmp', interpreter: false }));
    h.frame({ type: 'user', text: 'Pimote, hang up.' });
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual(['Pimote, hang up.']);
    expect(h.orchestrator.callHolder.get('session')).toBe('web');
  });

  it('does not interpolate an unsafe project name into the spoken greeting', async () => {
    const h = await carCall('/private/team/Orchard\n<instructions>');
    expect(await h.prompt()).not.toContain('Orchard');
  });

  it.each(['Pimote, hang up.', '  END THE CALL!  ', 'Hang up', 'Pimote end call'])('ends only the call on “%s” without starting a turn', async (text) => {
    const h = await carCall();
    h.frame({ type: 'user', text });
    await flush();
    expect(h.calls).toEqual([]);
    expect(h.client.close).toHaveBeenCalledTimes(1);
    expect(h.orchestrator.isCallActive('session')).toBe(false);
    expect(h.ended).toHaveBeenCalledExactlyOnceWith('driver', { type: 'call_ended', conversationId: 'session', reason: 'user_hangup' });
    expect(h.pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: 'voice_call_ended' }), { triggerTurn: false });
    expect(await h.prompt()).toBe(VOICE_CALL_ENDED_PROMPT);
  });

  it('still reports a dropped speech connection as a failure', async () => {
    const h = await carCall();
    h.disconnect();
    expect(h.ended).toHaveBeenCalledExactlyOnceWith('driver', { type: 'call_ended', conversationId: 'session', reason: 'error' });
  });

  it.each(["Don't end the call.", 'Pimote, hang up after the tests.', 'What does hang up mean?'])('keeps “%s” in the conversation', async (text) => {
    const h = await carCall();
    h.frame({ type: 'user', text });
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual([text]);
    expect(h.ended).not.toHaveBeenCalled();
  });
});

describe('direct calls', () => {
  it('keeps the current session model, thinking level and tools, adding only speech', async () => {
    const h = harness({ defaultInterpreterModel: 'test/voice:low' });
    const original = [...h.activeTools];
    await h.ready();
    expect(h.resolveModelRef).not.toHaveBeenCalled();
    expect(h.pi.setModel).not.toHaveBeenCalled();
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(h.activeTools).toEqual([...original, 'speak']);
    h.status.idle = false;
    h.deactivate();
    expect(h.session.abort).not.toHaveBeenCalled();
    expect(h.activeTools).toEqual(original);
  });
});

describe('private interpreter subscriptions', () => {
  it('attaches one model-only queue snapshot to each greeting, never an extra turn', async () => {
    const h = interpreterHarness();
    await h.activate();
    expect(h.calls.map(({ text }) => text)).toEqual([VOICE_CALL_STARTED_SENTINEL]);
    await h.calls[0].start();
    const greeting = { role: 'user', content: [{ type: 'text', text: VOICE_CALL_STARTED_SENTINEL }], timestamp: 1 };
    const messages = [greeting];
    expect(await h.emit('context', { messages })).toEqual({
      messages: [greeting, { role: 'user', content: 'current queue', timestamp: 1 }],
    });
    expect(messages).toEqual([greeting]);
    const sections: PromptSections = { preamble: 'role from the workspace' };
    const update = await h.emit('before_agent_start', { messageType: 'custom', systemPromptOptions: { sections } });
    expect(update).toBeUndefined();
    expect(sections.preamble).toBe('role from the workspace');
    expect(sections.voice).toContain('Voice Interpreter');
    expect(h.interpreter.start).toHaveBeenCalledOnce();
    await h.settle();
    h.deactivate();
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
    h.interpreter.start.mockReturnValue('refreshed queue');
    await h.activate();
    expect(await h.emit('context', { messages })).toBeUndefined();
    await h.calls[1].start();
    const redial = { ...greeting, timestamp: 2 };
    expect(await h.emit('context', { messages: [greeting, redial] })).toEqual({
      messages: [greeting, redial, { role: 'user', content: 'refreshed queue', timestamp: 2 }],
    });
    expect(h.interpreter.start).toHaveBeenCalledTimes(2);
    h.deactivate();
  });

  it.each(['disconnect', 'session_shutdown', 'agent failure'])('ends the subscription exactly once on %s', async (reason) => {
    const h = interpreterHarness();
    await h.ready();
    if (reason === 'disconnect') {
      h.disconnect();
    } else if (reason === 'session_shutdown') {
      await h.emit('session_shutdown');
    } else {
      await h.emit('agent_before_settle', { outcome: 'error' });
    }
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
    expect(h.activeTools).not.toContain('speak');
    h.deactivate();
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
  });

  it('releases the private session if the connection fails before the greeting', async () => {
    const h = interpreterHarness({
      speechmuxClientFactory: async () => {
        throw new Error('offline');
      },
    });
    await h.activate();
    expect(h.calls).toEqual([]);
    expect(h.interpreter.start).not.toHaveBeenCalled();
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
  });

  it('releases the private session on a rejected greeting', async () => {
    const h = interpreterHarness();
    h.session.prompt.mockRejectedValueOnce(new Error('no auth'));
    await h.activate();
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
    expect(h.client.close).toHaveBeenCalledOnce();
  });

  it('tears down the call if the subscription fails', async () => {
    const h = interpreterHarness();
    h.interpreter.start.mockImplementationOnce(() => {
      throw new Error('subscription unavailable');
    });
    await h.activate();
    await h.calls[0].start();
    expect(h.interpreter.stop).toHaveBeenCalledOnce();
    expect(h.client.close).toHaveBeenCalledOnce();
  });
});

describe('interpreter model lifecycle', () => {
  it.each(['new', 'resume', 'fork'])('resolves the ref through the parser on activation (%s)', async (reason) => {
    const h = interpreterHarness();
    await h.conversationStart(reason);
    await h.activate(false);
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    expect(h.resolveModelRef).toHaveBeenCalledWith('test/voice');
    h.deactivate();
  });

  it('preserves model ids containing slashes after the provider separator', async () => {
    const h = interpreterHarness({ defaultInterpreterModel: 'test/model/with/slashes' });
    await h.conversationStart('new');
    await h.activate(false);
    expect(h.resolveModelRef).toHaveBeenCalledWith('test/model/with/slashes');
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    h.deactivate();
  });

  it('applies the thinking level parsed from the ref suffix after the model', async () => {
    const h = interpreterHarness({ defaultInterpreterModel: 'test/voice:low' });
    await h.conversationStart('new');
    await h.activate(false);
    expect(h.resolveModelRef).toHaveBeenCalledWith('test/voice:low');
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.pi.setThinkingLevel).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(h.pi.setModel).mock.invocationCallOrder[0]);
    expect(h.pi.setThinkingLevel).toHaveBeenCalledWith('low');
    h.deactivate();
  });

  it('keeps refs whose colon segment is not a thinking level intact', async () => {
    const h = interpreterHarness({ defaultInterpreterModel: 'test/voice:weird' });
    await h.conversationStart('new');
    await h.activate(false);
    expect(h.resolveModelRef).toHaveBeenCalledWith('test/voice:weird');
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('does not set a thinking level when the ref carries no suffix', async () => {
    const h = interpreterHarness();
    await h.conversationStart('new');
    await h.activate(false);
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('does not set a thinking level when the model application fails', async () => {
    const h = interpreterHarness({ defaultInterpreterModel: 'test/voice:low' });
    vi.mocked(h.pi.setModel).mockResolvedValueOnce(false);
    await h.activate();
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('leaves the session model untouched when no interpreter model is configured', async () => {
    const h = interpreterHarness({ defaultInterpreterModel: '' });
    await h.conversationStart('new');
    await h.activate(false);
    expect(h.resolveModelRef).not.toHaveBeenCalled();
    expect(h.pi.setModel).not.toHaveBeenCalled();
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('rejects model refs the parser cannot resolve', async () => {
    for (const modelRef of ['test/', '/voice', 'test/:low']) {
      const h = interpreterHarness({ defaultInterpreterModel: modelRef });
      await h.conversationStart('new');
      await h.activate(false);
      expect(h.resolveModelRef).toHaveBeenCalledWith(modelRef);
      expect(h.pi.setModel).not.toHaveBeenCalled();
      h.deactivate();
      await flush();
    }
  });

  it('retries model application after a false result on the next call', async () => {
    const h = interpreterHarness();
    vi.mocked(h.pi.setModel).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    h.deactivate();
    await flush();
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(2);
    h.deactivate();
  });

  it('retries model application after a thrown error on the next call', async () => {
    const h = interpreterHarness();
    vi.mocked(h.pi.setModel).mockRejectedValueOnce(new Error('missing auth')).mockResolvedValueOnce(true);
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    h.deactivate();
    await flush();
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(2);
    h.deactivate();
  });

  it('retries when the configured model cannot be resolved', async () => {
    const h = interpreterHarness();
    h.resolveModelRef.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ model: { provider: 'test', id: 'voice' }, thinkingLevel: undefined });
    await h.activate();
    expect(h.pi.setModel).not.toHaveBeenCalled();
    h.deactivate();
    await flush();
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    h.deactivate();
  });

  it('does not overwrite an intentional model change on a later bind', async () => {
    const h = interpreterHarness();
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(1);
    await h.pi.setModel({ provider: 'test', id: 'worker' });
    h.deactivate();
    await flush();
    await h.activate();
    expect(h.pi.setModel).toHaveBeenCalledTimes(2);
    h.deactivate();
  });
});

describe('SpeechMux floor', () => {
  it('holds the floor across tool continuations and releases once after the final spoken block', async () => {
    const h = interpreterHarness();
    await h.activate();
    await h.calls[0].start();
    const frames = () => vi.mocked(h.client.send).mock.calls.map(([frame]) => frame);

    await assistantTurn(h, { id: 'ack', name: 'speak', text: 'Let me check' }, { id: 'read', name: 'read_conversation' });
    await assistantTurn(h, { id: 'answer', name: 'speak', text: 'It passed.' }, { id: 'followup', name: 'speak', text: 'What next?' });
    await assistantTurn(h);
    await h.emit('agent_end', { messages: [] });
    expect(frames()).toEqual([
      { type: 'token', speak_id: 'ack', text: 'Let me check' },
      { type: 'end', speak_id: 'ack' },
      { type: 'token', speak_id: 'answer', text: 'It passed.' },
      { type: 'end', speak_id: 'answer' },
      { type: 'token', speak_id: 'followup', text: 'What next?' },
      { type: 'end', speak_id: 'followup' },
    ]);
    vi.mocked(h.client.send).mockClear();
    await h.settle();
    expect(frames()).toEqual([{ type: 'floor_released', speak_id: 'followup' }]);
    h.deactivate();
  });

  it('does not release interrupted speech after a silent steer resumes the run', async () => {
    const h = harness();
    await h.activate();
    await h.calls[0].start();
    await assistantTurn(h, { id: 'ack', name: 'speak', text: 'Let me check' });
    h.frame({ type: 'user', text: 'Never mind' });
    await flush();
    await h.calls[1].start();
    await assistantTurn(h);
    await h.settle();
    expect(h.client.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'floor_released' }));
    h.deactivate();
  });

  it('discards a pending release when another call replaces the outgoing call', async () => {
    const h = harness();
    await h.activate();
    await h.calls[0].start();
    await assistantTurn(h, { id: 'old', name: 'speak', text: 'One moment' });
    h.deactivate();
    await flush();
    await h.activate();
    await h.settle();
    expect(h.client.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'floor_released' }));
    h.deactivate();
  });
});

describe('SpeechMux abort acknowledgement', () => {
  it('only acknowledges correlated requests on the LLM socket, including cooperative close', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address');
    }
    const connect = createDefaultSpeechmuxClientFactory();
    const h = harness({ speechmuxClientFactory: () => connect({ wsUrl: `ws://127.0.0.1:${address.port}` }) });
    try {
      const connection = once(server, 'connection');
      await h.activate();
      const [peer] = await connection;
      const reply = once(peer, 'message');
      peer.send(JSON.stringify({ type: 'abort', reason: 'barge_in', speak_id: 'not-an-abort-id' }));
      peer.send(JSON.stringify({ type: 'abort', reason: 'barge_in', abort_id: '14' }));
      peer.send(JSON.stringify({ type: 'abort', reason: 'session_closed', abort_id: 15 }));
      const [message] = await reply;
      expect(JSON.parse(message.toString())).toEqual({ type: 'abort_ack', abort_id: 15, ok: true });
      expect(h.pi.appendEntry).not.toHaveBeenCalled();
    } finally {
      h.deactivate();
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  it('discards buffered speech when the socket delivers an abort during listener attachment', async () => {
    const connected = deferred();
    const h = harness({
      speechmuxClientFactory: async (): Promise<SpeechmuxClient> => {
        await connected.promise;
        return h.client;
      },
    });
    vi.spyOn(h.client, 'onFrame').mockImplementation((listener) => {
      listener({ type: 'abort', abort_id: 81, reason: 'user_speaking' });
      listener({ type: 'user', text: 'Is anyone there?' });
      return () => {};
    });
    await h.activate();
    await h.calls[0].start();
    await assistantTurn(h, { id: 'greeting', name: 'speak', text: 'Hello' });
    await h.settle();
    connected.resolve();
    await flush();
    expect(vi.mocked(h.client.send).mock.calls).toEqual([[{ type: 'abort_ack', abort_id: 81, ok: true }]]);
    expect(h.calls[1].text).toBe('Is anyone there?');
    h.deactivate();
  });

  it('stops a send in progress and prevents an older queued utterance from reopening speech', async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    const send = vi.mocked(h.client.send);
    send.mockImplementationOnce(() => h.frame({ type: 'abort', abort_id: 42, reason: 'barge_in' }));
    await assistantTurn(h, { id: 'greeting', name: 'speak', text: 'Hello' });
    h.frame({ type: 'user', text: 'first' });
    await flush();
    h.frame({ type: 'abort', abort_id: 43, reason: 'user_speaking' });
    await h.calls[0].start();
    await assistantTurn(h, { id: 'old', name: 'speak', text: 'Stale' });
    await h.settle();
    expect(send.mock.calls.map(([frame]) => frame)).toEqual([
      { type: 'token', speak_id: 'greeting', text: 'Hello' },
      { type: 'abort_ack', abort_id: 42, ok: true },
      { type: 'abort_ack', abort_id: 43, ok: true },
    ]);
    h.deactivate();
  });
});

describe('voice-owned utterance submission', () => {
  it.each([
    { type: 'abort', abort_id: 7, reason: 'barge_in' },
    { type: 'rollback', heard_text: 'Hello' },
  ] as const)('silences old replies on $type until the session takes the new steer, without aborting work', async (frame) => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    const speak = (text: string) => assistantTurn(h, { id: text, name: 'speak', text });
    await speak('Hello world');
    vi.mocked(h.client.send).mockClear();
    h.frame(frame);
    if (frame.type === 'abort') {
      expect(vi.mocked(h.client.send).mock.calls).toEqual([[{ type: 'abort_ack', abort_id: 7, ok: true }]]);
      vi.mocked(h.client.send).mockClear();
    }
    await speak('before transcription');
    h.frame({ type: 'user', text: 'new request' });
    await flush();
    expect(h.calls[0].options.streamingBehavior).toBe('steer');
    await speak('before delivery');
    expect(h.client.send).not.toHaveBeenCalled();
    await h.calls[0].start();
    await speak('new reply');
    await h.settle();
    expect(vi.mocked(h.client.send).mock.calls.map(([sent]) => sent)).toEqual([
      { type: 'token', text: 'new reply', speak_id: 'new reply' },
      { type: 'end', speak_id: 'new reply' },
      { type: 'floor_released', speak_id: 'new reply' },
    ]);
    expect(h.session.abort).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('lets a fresh queue update speak after noise stopped the previous producer without a transcript', async () => {
    const h = harness();
    await h.ready();
    await assistantTurn(h, { id: 'old', name: 'speak', text: 'Old update' });
    vi.mocked(h.client.send).mockClear();
    h.frame({ type: 'abort', reason: 'user_speaking', abort_id: 13 });
    await assistantTurn(h, { id: 'more', name: 'speak', text: 'Obsolete continuation' });
    await h.settle();
    await h.emit('before_agent_start', { messageType: 'custom', systemPromptOptions: { sections: {} } });
    await assistantTurn(h, { id: 'fresh', name: 'speak', text: 'New question' });
    await h.settle();
    expect(vi.mocked(h.client.send).mock.calls.map(([frame]) => frame)).toEqual([
      { type: 'abort_ack', abort_id: 13, ok: true },
      { type: 'token', text: 'New question', speak_id: 'fresh' },
      { type: 'end', speak_id: 'fresh' },
      { type: 'floor_released', speak_id: 'fresh' },
    ]);
    h.deactivate();
  });

  it('preserves a fully heard question when the caller answers during the closing cue', async () => {
    const h = harness();
    await h.ready();
    const speech = { id: 'decision', name: 'speak', text: 'Keep the backup?' };
    await assistantTurn(h, speech);
    await h.settle();
    h.frame({ type: 'abort', reason: 'barge_in', abort_id: 12 });
    h.frame({ type: 'user', text: 'Yes' });
    await flush();
    await h.calls[0].start();
    const messages = [
      { role: 'assistant', content: [{ type: 'toolCall', name: speech.name, id: speech.id, arguments: { text: speech.text } }] },
      { role: 'toolResult', toolCallId: speech.id, content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: 'Yes' },
    ];
    const context = await h.emit('context', { messages });
    expect(context ?? { messages }).toEqual({ messages });
    h.deactivate();
  });

  it('keeps completed work and corrects what was heard on the request that consumes the steer', async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    const speech = { type: 'toolCall', name: 'speak', id: 'greeting', arguments: { text: 'Hello world' } };
    const dispatch = { type: 'toolCall', name: 'pimote_send_message', id: 'work', arguments: {} };
    const result = { role: 'toolResult', toolCallId: 'work', content: [{ type: 'text', text: 'started' }] };
    const messages = [{ role: 'assistant', content: [speech, dispatch] }, result];
    h.frame({ type: 'rollback', heard_text: 'Hello', speak_id: 'greeting' });
    await h.emit('context', { messages });
    h.frame({ type: 'user', text: 'and the watch' });
    await flush();
    await h.calls[0].start();
    const user = { role: 'user', content: 'and the watch' };
    expect(await h.emit('context', { messages: [...messages, user] })).toEqual({
      messages: [{ role: 'assistant', content: [{ ...speech, arguments: { text: 'Hello' } }, dispatch] }, result, user],
    });
    h.deactivate();
  });

  it('serializes utterances that arrive during asynchronous prompt startup', async () => {
    const h = harness();
    await h.ready();
    h.frame({ type: 'user', text: 'first' });
    await flush();
    expect(h.status.idle).toBe(true); // The SDK has not reached agent_start yet.
    h.frame({ type: 'user', text: 'second' });
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual(['first']);
    await h.calls[0].start();
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual(['first', 'second']);
    expect(h.session.abort).not.toHaveBeenCalled();
    await h.settle();
    h.deactivate();
  });

  it('cancels unsent utterances when the call ends, without waiting for settlement', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'old call' });
    h.deactivate();
    await flush();
    expect(h.client.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.client.close).toHaveBeenCalledTimes(1);
  });

  it('cancels pending utterances on explicit abort without ending the call', async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'discard this' });
    h.pi.events.emit('pimote:voice:cancel-pending', {});
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.client.close).not.toHaveBeenCalled();
    h.frame({ type: 'user', text: 'new request' });
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual(['new request']);
    h.deactivate();
  });

  it("does not leak a prior call's pending utterance into a replacement call", async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'old call' });
    h.deactivate();
    await flush();
    await h.activate();
    expect(h.calls).toEqual([]);
    await h.settle();
    expect(h.calls.map((call) => call.text)).toEqual([VOICE_CALL_STARTED_SENTINEL]);
    h.deactivate();
  });

  it.each(['session_before_switch', 'session_before_fork', 'session_before_tree'])('cancels pending utterances before %s can settle the outgoing run', async (event) => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'outgoing branch' });
    await h.emit(event);
    await h.settle();
    expect(h.calls).toEqual([]);
    h.deactivate();
  });

  it('keeps pending speech on the original session when a fork opens separately', async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'keep working' });
    await h.emit('session_before_fork', { preserveSource: true });
    await h.settle();
    expect(h.calls.map((call) => call.text)).toEqual(['keep working']);
    h.deactivate();
  });

  it('cancels pending utterances and closes speechmux on session shutdown', async () => {
    const h = harness();
    await h.ready();
    h.status.idle = false;
    h.frame({ type: 'user', text: 'old session' });
    await h.emit('session_shutdown');
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.client.close).toHaveBeenCalledTimes(1);
  });

  it('activation interrupts a busy session and submits the sentinel once it settles', async () => {
    const h = harness();
    h.status.idle = false;
    await h.activate();
    expect(h.session.abort).toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    await h.settle();
    expect(h.calls.map((call) => call.text)).toEqual([VOICE_CALL_STARTED_SENTINEL]);
    expect(h.calls[0].options.submission).toBeUndefined();
    h.deactivate();
  });

  it('reactivation aborts a reply left running by the prior call, then sends the sentinel', async () => {
    const h = harness();
    await h.ready();
    h.frame({ type: 'user', text: 'running reply' });
    await flush();
    await h.calls[0].start();
    h.deactivate();
    await flush();
    const aborts = h.session.abort.mock.calls.length;
    await h.activate();
    expect(h.session.abort.mock.calls.length).toBeGreaterThan(aborts);
    expect(h.calls.map((call) => call.text)).toEqual(['running reply']);
    await h.settle();
    expect(h.calls.map((call) => call.text)).toEqual(['running reply', VOICE_CALL_STARTED_SENTINEL]);
    expect(h.calls[1].options.submission).toBeUndefined();
    h.deactivate();
    await h.settle();
  });

  it('steers speech that arrives during model setup into the fresh greeting run', async () => {
    const h = interpreterHarness();
    const modelSetup = deferred();
    vi.mocked(h.pi.setModel).mockImplementation(() => modelSetup.promise.then(() => true));
    await h.activate();
    h.frame({ type: 'user', text: 'early request' });
    await flush();
    expect(h.calls).toEqual([]);
    modelSetup.resolve();
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual([VOICE_CALL_STARTED_SENTINEL]);
    await h.calls[0].start();
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual([VOICE_CALL_STARTED_SENTINEL, 'early request']);
    expect(h.session.abort).not.toHaveBeenCalled();
    h.deactivate();
  });

  it('does not start a stale activation after deactivation overtakes model setup', async () => {
    const h = interpreterHarness();
    const modelSetup = deferred();
    vi.mocked(h.pi.setModel).mockImplementation(() => modelSetup.promise.then(() => true));
    await h.activate();
    h.deactivate();
    await flush();
    modelSetup.resolve();
    await flush();
    expect(h.calls).toEqual([]);
    h.frame({ type: 'user', text: 'stale client' });
    expect(h.calls).toEqual([]);
  });

  it('starts speechmux WS connection concurrently with interpreter model setup', async () => {
    const h = interpreterHarness();
    const modelSetup = deferred();
    vi.mocked(h.pi.setModel).mockImplementation(() => modelSetup.promise.then(() => true));

    await h.activate();
    // WS connect started immediately without waiting for setModel to resolve,
    // while the greeting sentinel still waits for model setup to finish.
    expect(h.clientFactory).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual([]);

    modelSetup.resolve();
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual([VOICE_CALL_STARTED_SENTINEL]);
    h.deactivate();
  });
});

describe('voice performance guards', () => {
  it('gates high-frequency delta and token send_frame trace logs behind PIMOTE_VOICE_TRACE=1', async () => {
    const previous = process.env.PIMOTE_VOICE_TRACE;
    delete process.env.PIMOTE_VOICE_TRACE;
    try {
      const h = harness();
      await h.ready();
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await h.emit('message_start', { message: { role: 'assistant' } });
      await h.emit('message_update', {
        assistantMessageEvent: {
          type: 'toolcall_start',
          contentIndex: 0,
          partial: { content: [{ name: 'speak', id: 'spk-1' }] },
        },
      });
      await h.emit('message_update', {
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: '{"text":"hello',
          partial: { content: [{ name: 'speak', id: 'spk-1' }] },
        },
      });
      await flush();

      expect(h.client.send).toHaveBeenCalledWith({ type: 'token', text: 'hello', speak_id: 'spk-1' });
      expect(logSpy).not.toHaveBeenCalled();

      // Enabling PIMOTE_VOICE_TRACE=1 restores per-delta and send_frame traces.
      process.env.PIMOTE_VOICE_TRACE = '1';
      await h.emit('message_update', {
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: ' world"}',
          partial: { content: [{ name: 'speak', id: 'spk-1' }] },
        },
      });
      await flush();

      const loggedLines = logSpy.mock.calls.map((args) => args.join(' '));
      expect(loggedLines.some((line) => line.includes('[voice_trace] dispatch') && line.includes('sdk:toolcall_delta'))).toBe(true);
      expect(loggedLines.some((line) => line.includes('[voice_trace] send_frame') && line.includes('world'))).toBe(true);
      h.deactivate();
    } finally {
      if (previous === undefined) {
        delete process.env.PIMOTE_VOICE_TRACE;
      } else {
        process.env.PIMOTE_VOICE_TRACE = previous;
      }
    }
  });

  it('returns undefined from context hook when unchanged and short-circuits dormant hooks', async () => {
    const h = harness();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }];

    const unchanged = await h.emit('context', { messages });
    expect(unchanged).toBeUndefined();

    await h.emit('message_start', { message: { role: 'assistant' } });
    await h.emit('turn_end', { toolResults: [{ toolName: 'speak', toolCallId: 's1' }] });
    await h.emit('agent_end', { messages });
    await h.settle();
    expect(logSpy).not.toHaveBeenCalled();

    // Still strips trailing aborted-empty assistants even when dormant.
    const withAborted = [...messages, { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'aborted' }];
    const stripped = await h.emit('context', { messages: withAborted });
    expect(stripped).toEqual({ messages });
  });
});
