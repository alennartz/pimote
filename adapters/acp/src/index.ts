import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable';
import type { ContentBlock, InitializeResponse, NewSessionRequest, SessionConfigOption, StopReason } from '@agentclientprotocol/sdk/unstable';
import type { ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalImage, ExternalPromptCommand, ExternalTurnOutcome } from '@pimote/sdk/pimote';
import { readPromptCommands, samePromptCommands } from './commands.js';
import { liveEvent, turnUsageEvent } from './events.js';
import { cancelledPermission, selectPermission } from './permission.js';
import type { SelectCategory, SessionSettings } from './settings.js';
import { readSettings, sameSelection } from './settings.js';

export interface AcpLaunchOptions {
  executable: string;
  args: ReadonlyArray<string>;
  /** Select an advertised method after an ACP authentication requirement. */
  selectAuthMethod?(methodIds: ReadonlyArray<string>): string | undefined;
  /** Optional vendor-specific session _meta derived from initialize capabilities. */
  sessionMeta?(init: InitializeResponse, options: ExternalHarnessOpenOptions): NewSessionRequest['_meta'];
}

type Turn = { permissions: AbortController; cancellation?: Promise<void> };
type SessionState = {
  sessionId?: string;
  turn?: Turn;
  forking: boolean;
  settings: SessionSettings;
  promptCommands: ReadonlyArray<ExternalPromptCommand>;
  title?: string | null;
  openingMetadata?: Map<string, OpeningMetadata>;
  stopping: boolean;
};
type OpeningMetadata = Partial<Pick<SessionState, 'promptCommands' | 'title'>>;

const useProcessGroup = process.platform !== 'win32';
const authRequired = RequestError.authRequired().code;

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) {
    return;
  }
  if (!useProcessGroup) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
      throw error;
    }
  }
}

function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0;
}

function turnOutcome(reason: StopReason): ExternalTurnOutcome {
  switch (reason) {
    case 'end_turn':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'max_tokens':
      return { failure: 'token_limit' };
    case 'max_turn_requests':
      return { failure: 'request_limit' };
    case 'refusal':
      return { failure: 'refused' };
    default:
      return 'failed';
  }
}

function messageBlocks(text: string, images: ReadonlyArray<ExternalImage> = []): Array<ContentBlock> {
  return [{ type: 'text', text }, ...images.map(({ mimeType, data }): ContentBlock => ({ type: 'image', mimeType, data }))];
}

function safeSessionEnv(env?: Readonly<Record<string, string>>): Record<string, string> | undefined {
  if (!env) {
    return undefined;
  }
  const allowed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^AGENT_BROWSER_[A-Z0-9_]+$/.test(key) && typeof value === 'string') {
      allowed[key] = value;
    }
  }
  return Object.keys(allowed).length ? allowed : undefined;
}

/** Open one ACP v1 stdio process for a new or existing Pimote conversation. */
export async function openAcpSession(launch: AcpLaunchOptions, options: ExternalHarnessOpenOptions): Promise<ExternalHarnessSession> {
  options.signal.throwIfAborted();
  const externalId = options.externalId;
  if (externalId !== undefined && !isSessionId(externalId)) {
    throw new Error('Invalid ACP session ID');
  }

  const cwd = resolve(options.cwd);
  const extraEnv = safeSessionEnv(options.env);
  const child = spawn(launch.executable, launch.args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: useProcessGroup,
  });
  const closed = new Promise<void>((done) => {
    child.once('close', () => done());
  });
  const state: SessionState = { settings: {}, promptCommands: [], forking: false, stopping: false };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node stdout carries bytes.
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const connection = client()
    .onRequest('session/request_permission', async ({ params, signal }) => {
      const turn = state.turn;
      if (!turn || state.stopping || params.sessionId !== state.sessionId) {
        return { outcome: cancelledPermission };
      }
      return { outcome: await selectPermission(params, (request) => options.requestPermission(request), AbortSignal.any([signal, turn.permissions.signal])) };
    })
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      if (state.stopping || (sessionId !== state.sessionId && !state.openingMetadata)) {
        return;
      }
      if (update.sessionUpdate === 'available_commands_update') {
        const commands = readPromptCommands(update.availableCommands);
        if (sessionId !== state.sessionId) {
          saveOpeningMetadata(sessionId, { promptCommands: commands });
        } else if (!samePromptCommands(state.promptCommands, commands)) {
          state.promptCommands = commands;
          options.emit({ type: 'commands_changed' });
        }
        return;
      }
      if (update.sessionUpdate === 'session_info_update') {
        const title = typeof update.title === 'string' ? update.title.trim() || undefined : update.title;
        if (typeof title !== 'string' && title !== null) {
          return;
        }
        if (sessionId !== state.sessionId) {
          saveOpeningMetadata(sessionId, { title });
        } else if (state.title !== title) {
          state.title = title;
          options.emit({ type: 'title_changed' });
        }
        return;
      }
      if (sessionId !== state.sessionId) {
        return;
      }
      if (update.sessionUpdate === 'config_option_update') {
        replaceSettings(update.configOptions);
        return;
      }
      if (!state.turn && update.sessionUpdate !== 'usage_update') {
        return;
      }
      const event = liveEvent(update);
      if (event) {
        options.emit(event);
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input));

  function saveOpeningMetadata(id: string, patch: OpeningMetadata): void {
    const opening = state.openingMetadata;
    opening?.set(id, { ...opening.get(id), ...patch });
  }

  function replaceSettings(configOptions: ReadonlyArray<SessionConfigOption>): SessionSettings {
    const previous = state.settings;
    const current = readSettings(configOptions);
    state.settings = current;
    const modelsChanged = !sameSelection(previous.model?.selection, current.model?.selection);
    if (modelsChanged) {
      options.emit({ type: 'models_changed' });
    } else if (!sameSelection(previous.thought_level?.selection, current.thought_level?.selection)) {
      options.emit({ type: 'settings_changed' });
    }
    return current;
  }

  function stop(error: Error): Promise<void> {
    if (!state.stopping) {
      state.stopping = true;
      state.turn?.permissions.abort();
      options.signal.removeEventListener('abort', abort);
      connection.close(error);
      signalProcess(child, 'SIGTERM');
      const timer = setTimeout(() => signalProcess(child, 'SIGKILL'), 1000);
      timer.unref();
      void closed.then(() => {
        clearTimeout(timer);
        if (useProcessGroup) {
          signalProcess(child, 'SIGKILL');
        }
      });
    }
    return closed;
  }

  function abort(): void {
    void stop(new Error('ACP session aborted'));
  }

  function disconnected(error: Error): void {
    if (!state.stopping) {
      void stop(error);
      if (state.sessionId) {
        options.onExit(error.message);
      }
    }
  }

  child.once('error', disconnected);
  void connection.closed.then(() => disconnected(new Error('ACP connection closed')));
  options.signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => void stop(new Error('ACP startup timed out')), 30_000);
  timeout.unref();

  try {
    const agent = connection.agent;
    const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP version: ${init.protocolVersion}`);
    }
    if (options.mcpServers.length && init.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new Error('Agent does not advertise HTTP MCP support');
    }
    if (init.agentCapabilities?.loadSession !== true) {
      throw new Error('Agent does not advertise ACP session/load support');
    }

    const instructions = options.instructions?.trim();
    const systemPromptCapability = init.agentCapabilities?.sessionCapabilities?.systemPrompt;
    const supportsStandardSystemPrompt = typeof systemPromptCapability === 'object' && systemPromptCapability !== null && !Array.isArray(systemPromptCapability);
    const vendorMeta = !supportsStandardSystemPrompt ? launch.sessionMeta?.(init, options) : undefined;
    const config: NewSessionRequest = {
      cwd,
      mcpServers: options.mcpServers.map(({ name, url, headers }) => ({ type: 'http', name, url, headers: [...headers] })),
    };
    if (instructions && supportsStandardSystemPrompt) {
      config.systemPrompt = { mode: 'append', content: [{ type: 'text', text: instructions }] };
    }
    if (vendorMeta && Object.keys(vendorMeta).length) {
      config._meta = vendorMeta;
    }
    async function openConversation() {
      state.openingMetadata = new Map();
      if (externalId === undefined) {
        const created = await agent.request('session/new', config);
        if (!isSessionId(created.sessionId)) {
          throw new Error('Agent returned an invalid ACP session ID');
        }
        return created;
      }
      const loaded = await agent.request('session/load', { ...config, sessionId: externalId });
      if (loaded && typeof loaded === 'object' && 'sessionId' in loaded && loaded.sessionId !== externalId) {
        throw new Error('Agent returned a different ACP session ID');
      }
      return { ...loaded, sessionId: externalId };
    }

    const { sessionId, configOptions } = await openConversation().catch(async (error: unknown) => {
      if (!(error instanceof RequestError) || error.code !== authRequired || !launch.selectAuthMethod) {
        throw error;
      }
      const advertised = init.authMethods?.map((method) => method.id) ?? [];
      const methodId = launch.selectAuthMethod(advertised);
      if (!methodId) {
        throw error;
      }
      if (!advertised.includes(methodId)) {
        throw new Error(`Agent does not advertise ACP authentication method: ${methodId}`);
      }
      await agent.request('authenticate', { methodId });
      return openConversation();
    });
    if (state.stopping) {
      throw new Error('ACP session closed during startup');
    }

    const opening = state.openingMetadata?.get(sessionId);
    state.settings = readSettings(configOptions);
    state.promptCommands = opening?.promptCommands ?? [];
    state.title = opening?.title;
    state.openingMetadata = undefined;
    state.sessionId = sessionId;

    function selectionControl(category: SelectCategory, label: string) {
      return {
        snapshot: () => state.settings[category]?.selection,
        async select(value: string) {
          if (state.stopping) {
            throw new Error('ACP session closed');
          }
          const config = state.settings[category];
          if (!config) {
            throw new Error(`Agent does not advertise ACP ${label} selection`);
          }
          if (!config.selection.available.some(({ id }) => id === value)) {
            throw new Error(`Unknown ACP ${label}: ${value}`);
          }
          const response = await agent.request(
            'session/set_config_option',
            { sessionId, configId: config.configId, value },
            { cancellationSignal: AbortSignal.timeout(15_000), stopWaitingOnCancel: true },
          );
          if (state.stopping) {
            throw new Error('ACP session closed');
          }
          if (!Array.isArray(response?.configOptions)) {
            throw new Error('Agent did not return ACP configuration options');
          }
          const canonical = replaceSettings(response.configOptions);
          if (canonical[category]?.selection.current.id !== value) {
            throw new Error(`Agent did not select ACP ${label}: ${value}`);
          }
        },
      };
    }

    async function forkConversation(): Promise<string> {
      if (state.stopping) {
        throw new Error('ACP session closed');
      }
      if (state.turn || state.forking) {
        throw new Error('ACP conversation must be idle to fork');
      }
      state.forking = true;
      const cancellation = new AbortController();
      const timer = setTimeout(() => cancellation.abort(RequestError.requestCancelled(undefined, 'ACP fork timed out')), 15_000);
      timer.unref();
      try {
        const fork = await agent.request('session/fork', { sessionId, cwd, mcpServers: [] }, { cancellationSignal: cancellation.signal, stopWaitingOnCancel: true });
        if (state.stopping) {
          throw new Error('ACP session closed');
        }
        const forkId = fork?.sessionId;
        if (!isSessionId(forkId) || forkId === sessionId) {
          throw new Error('Agent returned an invalid or identical ACP fork session ID');
        }
        return forkId;
      } finally {
        clearTimeout(timer);
        state.forking = false;
      }
    }

    const models = selectionControl('model', 'model');
    const thinking = selectionControl('thought_level', 'thinking level');
    const acceptsImages = init.agentCapabilities?.promptCapabilities?.image === true;
    const session: ExternalHarnessSession = {
      externalId: sessionId,
      get models() {
        return state.settings.model ? models : undefined;
      },
      get thinking() {
        return state.settings.thought_level ? thinking : undefined;
      },
      get promptCommands() {
        return state.promptCommands;
      },
      get title() {
        return state.title;
      },
      acceptsImages,
      acceptsPromptContext: true,
      async prompt(text, images, context = []) {
        if (state.stopping) {
          throw new Error('ACP session closed');
        }
        if (state.turn) {
          throw new Error('ACP turn already in progress');
        }
        if (state.forking) {
          throw new Error('ACP fork already in progress');
        }
        if (!acceptsImages && (images?.length || context.some((post) => post.images?.length))) {
          throw new Error('Agent does not advertise ACP image support');
        }
        const prompt = [...context.flatMap((post) => messageBlocks(`From ${JSON.stringify(post.username)}:\n${post.text}`, post.images)), ...messageBlocks(text, images)];
        const turn = { permissions: new AbortController() };
        state.turn = turn;
        try {
          const response = await agent.request('session/prompt', { sessionId, prompt });
          if (!state.stopping && state.turn === turn) {
            const usage = turnUsageEvent(response.usage);
            if (usage) {
              options.emit(usage);
            }
          }
          return turnOutcome(response.stopReason);
        } catch {
          return 'failed';
        } finally {
          turn.permissions.abort();
          state.turn = undefined;
        }
      },
      async cancel() {
        const turn = state.turn;
        if (state.stopping || !turn) {
          return;
        }
        turn.cancellation ??= agent.notify('session/cancel', { sessionId });
        turn.permissions.abort();
        await turn.cancellation;
      },
      dispose: () => stop(new Error('ACP session disposed')),
    };
    const forkCapability = init.agentCapabilities?.sessionCapabilities?.fork;
    if (typeof forkCapability === 'object' && forkCapability !== null && !Array.isArray(forkCapability)) {
      session.forkConversation = forkConversation;
    }
    return session;
  } catch (error) {
    await stop(new Error('ACP startup failed'));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
