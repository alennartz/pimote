import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import type { AgentSessionEvent, ExtensionAPI, ExtensionContext, PromptOptions } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PimoteConfig } from '../config.js';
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
  speechmuxClientFactory?: () => Promise<SpeechmuxClient>;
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
    sessionManager: { getCwd: () => options.cwd ?? '/tmp' },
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
    speechmuxClientFactory: clientFactory,
    getConversation: () => session,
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
    for (const listener of subscribers) {
      listener({ type: 'agent_settled', aborted: false });
    }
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
    live(event: unknown) {
      for (const listener of subscribers) {
        listener(event as AgentSessionEvent);
      }
    },
    frames: () => vi.mocked(client.send).mock.calls.map(([frame]) => frame),
    calls,
    client,
    clientFactory: defaultClientFactory,
    pi,
    emit,
    sessionStart: (reason: string) => emit('session_start', { type: 'session_start', reason }),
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface PromptSections {
  [section: string]: string;
}

const textBlock = (text: string) => ({ type: 'text', text });
const assistant = (timestamp: number, ...content: Array<unknown>) => ({ role: 'assistant', timestamp, content });

describe('voice on a coding conversation', () => {
  it('keeps the model, instructions and tool loadout while switching in and out of voice', async () => {
    const h = harness();
    await h.activate();
    const event = { systemPromptOptions: { sections: { project: 'base' } } };
    await h.emit('before_agent_start', event);
    expect(event.systemPromptOptions.sections).toMatchObject({ project: 'base', voice: expect.stringContaining(VOICE_CALL_STARTED_SENTINEL) });
    expect(h.pi.registerTool).not.toHaveBeenCalled();
    expect(h.pi.setActiveTools).not.toHaveBeenCalled();
    expect(h.pi.setModel).not.toHaveBeenCalled();
    h.deactivate();
    await h.emit('before_agent_start', event);
    expect(event.systemPromptOptions.sections).toEqual({ project: 'base', voice: VOICE_CALL_ENDED_PROMPT });
  });

  it('streams only live assistant text, closes blocks across tools and releases once at settlement', async () => {
    const h = harness();
    await h.activate();
    await h.calls[0].start();
    const tool = { type: 'toolCall', name: 'read', arguments: { text: 'private' }, id: 'read' };
    const message = assistant(12, { type: 'thinking', thinking: 'hidden' }, textBlock('Checking.'), tool);
    h.live({ type: 'message_start', message });
    h.live({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Check' } });
    const ack = h.frames().find((frame) => frame.type === 'token')?.speak_id;
    expect(ack).toBeTruthy();
    expect(h.frames()).toEqual([{ type: 'token', text: 'Check', speak_id: ack }]);
    h.live({ type: 'message_update', message, assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: 'Checking.' } });
    h.live({ type: 'message_update', message, assistantMessageEvent: { type: 'toolcall_end', contentIndex: 2, toolCall: tool } });
    h.live({ type: 'message_end', message });
    h.live({ type: 'message_end', message: { role: 'toolResult', content: [textBlock('private')] } });
    h.live({ type: 'turn_end', message, toolResults: [] });
    const answer = assistant(13, textBlock('Ready.'));
    h.live({ type: 'message_start', message: answer });
    h.live({ type: 'message_end', message: answer });
    h.live({ type: 'agent_end', messages: [message, answer], willRetry: false });
    const reply = h
      .frames()
      .filter((frame) => frame.type === 'token')
      .at(-1)?.speak_id;
    expect(reply).toBeTruthy();
    expect(reply).not.toBe(ack);
    expect(h.frames()).toEqual([
      { type: 'token', text: 'Check', speak_id: ack },
      { type: 'token', text: 'ing.', speak_id: ack },
      { type: 'end', speak_id: ack },
      { type: 'token', text: 'Ready.', speak_id: reply },
      { type: 'end', speak_id: reply },
    ]);
    h.live({ type: 'agent_settled', aborted: false });
    expect(h.frames().at(-1)).toEqual({ type: 'floor_released', speak_id: reply });
    h.deactivate();
  });

  it('repairs the next context by speech identity across completed messages without mutating shared history', async () => {
    const h = harness();
    await h.activate();
    await h.calls[0].start();
    const work = { type: 'toolCall', name: 'bash', arguments: {}, id: 'work' };
    const result = { role: 'toolResult', toolCallId: 'work', content: [textBlock('success')] };
    const start = assistant(10, textBlock('Hello world'), textBlock('Hello world'), work);
    const tail = assistant(10, textBlock('Hello world'));
    for (const message of [start, result, tail]) {
      h.live({ type: 'message_start', message });
      h.live({ type: 'message_end', message });
    }
    h.live({ type: 'agent_settled', aborted: false });
    const ids = h
      .frames()
      .filter((frame) => frame.type === 'token')
      .map((frame) => frame.speak_id);
    h.frame({ type: 'abort', reason: 'barge_in', abort_id: 3 });
    h.frame({ type: 'rollback', speak_id: ids[1], heard_text: 'Hello' });
    h.frame({ type: 'user', text: 'Wait' });
    await flush();
    await h.calls[1].start();
    const user = { role: 'user', content: 'Wait' };
    const messages = [start, result, tail, user];
    const original = structuredClone(messages);
    expect(await h.emit('context', { messages })).toEqual({ messages: [assistant(10, textBlock('Hello world'), textBlock('Hello'), work), result, user] });
    expect(messages).toEqual(original);
    expect(h.session.abort).not.toHaveBeenCalled();
    h.deactivate();
  });
});

describe('hands-free car calls', () => {
  async function carCall(cwd = '/private/team/Orchard') {
    const h = harness({ cwd });
    const ended = vi.fn();
    const orchestrator = new VoiceOrchestrator({
      config: { voice: { speechmuxSignalUrl: 'https://test/signal', speechmuxLlmWsUrl: 'ws://test/llm' } } as PimoteConfig,
      busResolver: { getEventBus: () => h.bus },
      notifyClientCallEnded: ended,
    });
    const prompt = async () => {
      const sections: PromptSections = {};
      await h.emit('before_agent_start', { systemPromptOptions: { sections } });
      return sections[VOICE_PROMPT_SECTION];
    };
    const bind = (clientId: string, car?: boolean) =>
      h.ready(async () => {
        const target = { conversationId: 'session', clientId, bindId: `bind-${clientId}` };
        await orchestrator.bindCall({ ...target, force: true, car });
        orchestrator.connected(target);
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
    expect(h.ended).toHaveBeenCalledWith('driver', { type: 'call_ended', conversationId: 'session', bindId: 'bind-driver', reason: 'displaced' });
    expect(await h.prompt()).toBe(callPrompt({ car: false, cwd: '/tmp', queue: false }));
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
    expect(h.ended).toHaveBeenCalledExactlyOnceWith('driver', { type: 'call_ended', conversationId: 'session', bindId: 'bind-driver', reason: 'user_hangup' });
    expect(await h.prompt()).toBe(VOICE_CALL_ENDED_PROMPT);
  });

  it('still reports a dropped speech connection as a failure', async () => {
    const h = await carCall();
    h.disconnect();
    expect(h.ended).toHaveBeenCalledExactlyOnceWith('driver', { type: 'call_ended', conversationId: 'session', bindId: 'bind-driver', reason: 'error' });
  });

  it.each(["Don't end the call.", 'Pimote, hang up after the tests.', 'What does hang up mean?'])('keeps “%s” in the conversation', async (text) => {
    const h = await carCall();
    h.frame({ type: 'user', text });
    await flush();
    expect(h.calls.map((call) => call.text)).toEqual([text]);
    expect(h.ended).not.toHaveBeenCalled();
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
});

describe('voice-owned utterance submission', () => {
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
});

describe('voice performance guards', () => {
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
