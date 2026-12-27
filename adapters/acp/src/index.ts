import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable';
import type {
  ClientCapabilities,
  ContentBlock,
  ForkSessionRequest,
  InitializeResponse,
  NewSessionRequest,
  SessionConfigOption,
  StopReason,
} from '@agentclientprotocol/sdk/unstable';
import type {
  ExternalCompactionResult,
  ExternalHarnessOpenOptions,
  ExternalHarnessSession,
  ExternalImage,
  ExternalPromptCommand,
  ExternalTurnOutcome,
  ExternalTurnUsage,
} from '@pimote/sdk/pimote';
import { readPromptCommands, samePromptCommands } from './commands.js';
import { handleFormElicitation } from './elicitation.js';
import { CompactionTracker, liveEvents, mergeTurnUsage, readTurnUsage } from './events.js';
import type { SelectCategory, SessionSettings } from './settings.js';
import { readSettings, sameSelection } from './settings.js';

export interface AcpLaunchOptions {
  executable: string;
  args: ReadonlyArray<string>;
  /** Select an advertised method after an ACP authentication requirement. */
  selectAuthMethod?(methodIds: ReadonlyArray<string>): string | undefined;
  /** Optional vendor-specific session _meta derived from initialize capabilities. */
  sessionMeta?(init: InitializeResponse, options: ExternalHarnessOpenOptions): NewSessionRequest['_meta'];
  /** True when sending an overlapping session/prompt steers the active turn. */
  supportsSteering?: boolean;
  /** Set only for agents known to honor this vendor-specific per-message fork cursor. */
  forkMeta?(cursor: string): ForkSessionRequest['_meta'];
}

type Turn = {
  pending: number;
  usage?: ExternalTurnUsage;
  outcome: ExternalTurnOutcome;
  done: PromiseWithResolvers<ExternalTurnOutcome>;
  cancellation?: Promise<void>;
  elicitations: AbortController;
  compacting?: {
    ids: Array<string>;
    fallbackText: Array<string>;
  };
};
type SessionState = {
  sessionId?: string;
  turn?: Turn;
  forking: boolean;
  settings: SessionSettings;
  promptCommands: ReadonlyArray<ExternalPromptCommand>;
  supportsNativeCompact: boolean;
  title?: string | null;
  openingMetadata?: Map<string, OpeningMetadata>;
  stopping: boolean;
  canClose: boolean;
};
type OpeningMetadata = Partial<Pick<SessionState, 'promptCommands' | 'supportsNativeCompact' | 'title'>>;

const useProcessGroup = process.platform !== 'win32';
const authRequired = RequestError.authRequired().code;

function hasCapability(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
  const state: SessionState = { settings: {}, promptCommands: [], supportsNativeCompact: false, forking: false, stopping: false, canClose: false };
  const compactions = new CompactionTracker();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node stdout carries bytes.
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const connection = client()
    .onRequest('session/request_permission', async ({ params, signal }) => {
      if (!state.turn || state.stopping || signal.aborted || params.sessionId !== state.sessionId) {
        return { outcome: { outcome: 'cancelled' } };
      }
      const allow = params.options.find((option) => option.kind === 'allow_always') ?? params.options.find((option) => option.kind === 'allow_once');
      return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } };
    })
    .onRequest('elicitation/create', async ({ params, signal }) => {
      const turn = state.turn;
      if (!turn || state.stopping || !('sessionId' in params) || params.sessionId !== state.sessionId) {
        return { action: 'cancel' };
      }
      const ask = options.askQuestion
        ? (question: Parameters<NonNullable<ExternalHarnessOpenOptions['askQuestion']>>[0]) => options.askQuestion?.(question) ?? Promise.resolve(undefined)
        : undefined;
      return handleFormElicitation(params, ask, AbortSignal.any([signal, turn.elicitations.signal]));
    })
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      if (state.stopping || (sessionId !== state.sessionId && !state.openingMetadata)) {
        return;
      }
      if (update.sessionUpdate === 'available_commands_update') {
        const { promptCommands: commands, supportsNativeCompact } = readPromptCommands(update.availableCommands);
        if (sessionId !== state.sessionId) {
          saveOpeningMetadata(sessionId, { promptCommands: commands, supportsNativeCompact });
        } else {
          const commandsChanged = !samePromptCommands(state.promptCommands, commands);
          const compactChanged = state.supportsNativeCompact !== supportsNativeCompact;
          state.promptCommands = commands;
          state.supportsNativeCompact = supportsNativeCompact;
          if (commandsChanged || compactChanged) {
            options.emit({ type: 'commands_changed' });
          }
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
      if (update.sessionUpdate === 'compaction_summary_chunk') {
        compactions.onSummaryChunk(update);
        if (state.turn?.compacting && !state.turn.compacting.ids.includes(update.compactionId)) {
          state.turn.compacting.ids.push(update.compactionId);
        }
        return;
      }
      if (update.sessionUpdate === 'compaction_update') {
        const entry = compactions.onUpdate(update);
        if (state.turn?.compacting) {
          if (!state.turn.compacting.ids.includes(update.compactionId)) {
            state.turn.compacting.ids.push(update.compactionId);
          }
        } else if (entry.status === 'completed' && !entry.emitted) {
          entry.emitted = true;
          const summary = entry.summary.trim() || undefined;
          options.emit(summary ? { type: 'compacted', summary } : { type: 'compacted' });
        }
        return;
      }
      if (!state.turn && update.sessionUpdate !== 'usage_update') {
        return;
      }
      for (const event of liveEvents(update)) {
        if (event.type === 'fork_cursor' && !launch.forkMeta) {
          continue;
        }
        if (state.turn?.compacting) {
          if (event.type === 'text') {
            state.turn.compacting.fallbackText.push(event.text);
          } else if (event.type === 'context_usage') {
            options.emit(event);
          }
          continue;
        }
        options.emit(event);
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input));

  function saveOpeningMetadata(id: string, patch: OpeningMetadata): void {
    const opening = state.openingMetadata;
    opening?.set(id, { ...opening.get(id), ...patch });
  }

  function replaceSettings(configOptions: ReadonlyArray<SessionConfigOption> | null | undefined, notify = true): SessionSettings {
    const previous = state.settings;
    const current = readSettings(configOptions);
    state.settings = current;
    if (notify) {
      const modelsChanged = !sameSelection(previous.model?.selection, current.model?.selection);
      if (modelsChanged) {
        options.emit({ type: 'models_changed' });
      } else if (!sameSelection(previous.thought_level?.selection, current.thought_level?.selection)) {
        options.emit({ type: 'settings_changed' });
      }
    }
    return current;
  }

  async function stop(error: Error, graceful = false): Promise<void> {
    if (!state.stopping) {
      state.stopping = true;
      state.turn?.elicitations.abort();
      options.signal.removeEventListener('abort', abort);
      if (graceful && state.canClose && state.sessionId) {
        await connection.agent
          .request('session/close', { sessionId: state.sessionId }, { cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true })
          .catch(() => {});
      }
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
    const clientCapabilities: ClientCapabilities = {
      session: { compaction: {} },
    };
    if (options.askQuestion) {
      clientCapabilities.elicitation = { form: {} };
    }
    const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities });
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP version: ${init.protocolVersion}`);
    }
    if (options.mcpServers.length && init.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new Error('Agent does not advertise HTTP MCP support');
    }
    const supportsResume = hasCapability(init.agentCapabilities?.sessionCapabilities?.resume);
    const supportsLoad = init.agentCapabilities?.loadSession === true;
    if (!supportsLoad && !supportsResume) {
      throw new Error('Agent does not advertise ACP session/load support');
    }
    state.canClose = hasCapability(init.agentCapabilities?.sessionCapabilities?.close);

    const instructions = options.instructions?.trim();
    const supportsStandardSystemPrompt = hasCapability(init.agentCapabilities?.sessionCapabilities?.systemPrompt);
    const vendorMeta = launch.sessionMeta?.(init, options);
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
      const reopened = supportsResume
        ? await agent.request('session/resume', { ...config, sessionId: externalId })
        : await agent.request('session/load', { ...config, sessionId: externalId });
      if (reopened && typeof reopened === 'object' && 'sessionId' in reopened && reopened.sessionId !== externalId) {
        throw new Error('Agent returned a different ACP session ID');
      }
      return { ...reopened, sessionId: externalId };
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
    state.supportsNativeCompact = opening?.supportsNativeCompact ?? false;
    state.title = opening?.title;
    state.openingMetadata = undefined;
    state.sessionId = sessionId;

    async function selectOption(category: SelectCategory, label: string, value: string, notify = true): Promise<void> {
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
      const canonical = replaceSettings(response.configOptions, notify);
      if (canonical[category]?.selection.current.id !== value) {
        throw new Error(`Agent did not select ACP ${label}: ${value}`);
      }
    }

    function selectionControl(category: SelectCategory, label: string) {
      return {
        snapshot: () => state.settings[category]?.selection,
        select: (value: string) => selectOption(category, label, value),
      };
    }

    async function applyInitialChoice(category: SelectCategory, label: string, value?: string) {
      const choices = state.settings[category]?.selection;
      if (!value || choices?.current.id === value || !choices?.available.some(({ id }) => id === value)) {
        return;
      }
      await selectOption(category, label, value, false).catch(() => {});
      if (state.stopping) {
        throw new Error('ACP session closed during startup');
      }
    }

    if (externalId === undefined) {
      await applyInitialChoice('model', 'model', options.modelId?.trim());
      await applyInitialChoice('thought_level', 'thinking level', options.thinkingLevel?.trim());
    }

    async function forkConversation(cursor?: string): Promise<string> {
      if (state.stopping) {
        throw new Error('ACP session closed');
      }
      if (state.turn || state.forking) {
        throw new Error('ACP conversation must be idle to fork');
      }
      const meta = cursor ? launch.forkMeta?.(cursor) : undefined;
      if (cursor && !meta) {
        throw new Error('ACP session does not support cursor-based forking');
      }
      state.forking = true;
      const cancellation = new AbortController();
      const timer = setTimeout(() => cancellation.abort(RequestError.requestCancelled(undefined, 'ACP fork timed out')), 15_000);
      timer.unref();
      try {
        const forkRequest: ForkSessionRequest = { sessionId, cwd, mcpServers: [] };
        if (meta) {
          forkRequest._meta = meta;
        }
        const fork = await agent.request('session/fork', forkRequest, { cancellationSignal: cancellation.signal, stopWaitingOnCancel: true });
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

    async function dispatchPrompt(turn: Turn, prompt: Array<ContentBlock>): Promise<ExternalTurnOutcome> {
      turn.pending++;
      let outcome: ExternalTurnOutcome;
      try {
        const response = await agent.request('session/prompt', { sessionId, prompt });
        const rawUsage = 'usage' in response ? (response as { usage?: unknown }).usage : undefined;
        const parsedUsage = readTurnUsage(rawUsage);
        if (parsedUsage) {
          turn.usage = mergeTurnUsage(turn.usage, parsedUsage);
        }
        outcome = turnOutcome(response.stopReason);
      } catch {
        outcome = 'failed';
      }
      if (turn.cancellation) {
        outcome = 'cancelled';
      }
      // Overlapping prompts can settle in either order. A later success cannot undo a failure.
      if (turn.outcome === 'completed' || turn.cancellation) {
        turn.outcome = outcome;
      }
      turn.pending--;
      if (turn.pending === 0) {
        if (!state.stopping && state.turn === turn && turn.usage) {
          options.emit({ type: 'turn_usage', tokens: turn.usage });
        }
        turn.elicitations.abort();
        turn.done.resolve(turn.outcome);
      }
      return outcome;
    }

    async function compact(instructions?: string): Promise<ExternalCompactionResult> {
      if (state.stopping) {
        throw new Error('ACP session closed');
      }
      if (!state.supportsNativeCompact) {
        throw new Error('Agent does not advertise ACP compaction support');
      }
      if (state.turn) {
        throw new Error('ACP turn already in progress');
      }
      if (state.forking) {
        throw new Error('ACP fork already in progress');
      }
      const trimmed = instructions?.trim();
      const text = trimmed ? `/compact ${trimmed}` : '/compact';
      const compacting = { ids: [] as Array<string>, fallbackText: [] as Array<string> };
      const turn: Turn = {
        pending: 0,
        outcome: 'completed',
        done: Promise.withResolvers<ExternalTurnOutcome>(),
        elicitations: new AbortController(),
        compacting,
      };
      state.turn = turn;
      let outcome: ExternalTurnOutcome;
      try {
        outcome = await dispatchPrompt(turn, messageBlocks(text));
      } finally {
        turn.elicitations.abort();
        state.turn = undefined;
      }
      if (state.stopping || outcome !== 'completed') {
        throw new Error(outcome === 'cancelled' ? 'ACP compaction cancelled' : 'ACP compaction failed');
      }
      const latestId = compacting.ids.at(-1);
      const tracked = latestId ? compactions.get(latestId) : undefined;
      if (tracked && (tracked.status === 'failed' || tracked.status === 'cancelled')) {
        throw new Error(tracked.error?.trim() || 'ACP compaction failed');
      }
      if (tracked) {
        tracked.emitted = true;
      }
      const summary = tracked?.summary.trim() || compacting.fallbackText.join('').trim() || undefined;
      const result: ExternalCompactionResult = summary ? { summary } : {};
      options.emit({ type: 'compacted', ...result });
      return result;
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
      get compact() {
        return state.supportsNativeCompact ? compact : undefined;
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
        const turn: Turn = {
          pending: 0,
          outcome: 'completed',
          done: Promise.withResolvers<ExternalTurnOutcome>(),
          elicitations: new AbortController(),
        };
        state.turn = turn;
        try {
          await dispatchPrompt(turn, prompt);
          return await turn.done.promise;
        } finally {
          turn.elicitations.abort();
          state.turn = undefined;
        }
      },
      async cancel() {
        const turn = state.turn;
        if (state.stopping || !turn) {
          return;
        }
        turn.elicitations.abort();
        turn.cancellation ??= agent.notify('session/cancel', { sessionId });
        await turn.cancellation;
      },
      dispose: () => stop(new Error('ACP session disposed'), true),
    };
    if (launch.supportsSteering) {
      session.steer = async (text: string, images?: ReadonlyArray<ExternalImage>) => {
        const turn = state.turn;
        if (state.stopping || !turn || !turn.pending || turn.cancellation || turn.compacting) {
          throw new Error('No active ACP turn to steer');
        }
        if (!acceptsImages && images?.length) {
          throw new Error('Agent does not advertise ACP image support');
        }
        const outcome = await dispatchPrompt(turn, messageBlocks(text, images));
        if (outcome !== 'completed') {
          throw new Error(outcome === 'cancelled' ? 'ACP steering cancelled' : 'ACP steering failed');
        }
      };
    }
    if (hasCapability(init.agentCapabilities?.sessionCapabilities?.fork)) {
      session.forkConversation = forkConversation;
      if (launch.forkMeta) {
        session.acceptsForkCursor = true;
      }
    }
    return session;
  } catch (error) {
    await stop(new Error('ACP startup failed'));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
