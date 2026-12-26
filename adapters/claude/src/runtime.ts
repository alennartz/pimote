import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { TransformStream } from 'node:stream/web';
import { forkSession, getSessionInfo, query } from '@anthropic-ai/claude-agent-sdk';
import type { Query, SDKControlInterruptResponse, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalCompactionResult, ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalImage, ExternalPromptContext, ExternalTurnOutcome } from '@pimote/sdk/pimote';
import { ClaudeTurn } from './events.js';
import { createQueryOptions } from './options.js';
import type { SessionConfig } from './options.js';
import { userMessage } from './prompt.js';
import { reserveConversation } from './reservation.js';
import { changesConversation, createSettings } from './settings.js';
import type { ClaudeSettings } from './settings.js';

interface SessionState {
  settings?: ClaudeSettings;
  title?: string | null;
  closing?: Promise<void>;
  turn?: ActiveTurn;
  forking?: boolean;
}

// SDK 0.3.353 accepts { cancelQueued: true } on interrupt() to drop queued user messages alongside abort.
type InterruptQuery = Query & {
  interrupt(options?: { cancelQueued?: boolean }): Promise<SDKControlInterruptResponse | undefined>;
};

interface ActiveTurn {
  uuids: Set<string>;
  pending: Set<string>;
  events: ClaudeTurn;
  result: PromiseWithResolvers<ExternalTurnOutcome>;
  ready: boolean;
  finished: boolean;
  compacting?: boolean;
  cancellation?: NodeJS.Timeout;
  interrupt?: Promise<void>;
}

async function bounded<T>(operation: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  const expiry = Promise.withResolvers<never>();
  const stop = () => expiry.reject(new Error('Claude operation stopped'));
  const timer = setTimeout(stop, ms);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) {
    stop();
  }
  try {
    return await Promise.race([operation, expiry.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

const native = { query, forkSession, getSessionInfo, createQueryOptions };

export async function openClaudeSession(open: ExternalHarnessOpenOptions, config: SessionConfig, sdk = native): Promise<ExternalHarnessSession> {
  try {
    open.signal.throwIfAborted();
    return await connect({ ...open, cwd: realpathSync(open.cwd) }, config, sdk);
  } catch {
    throw new Error(open.externalId === undefined ? 'Could not start Claude' : 'Could not reopen Claude conversation');
  }
}

async function connect(open: ExternalHarnessOpenOptions, config: SessionConfig, sdk: typeof native): Promise<ExternalHarnessSession> {
  const { cwd } = open;
  const options = sdk.createQueryOptions(open, config);
  const ambient = config.mode === 'ambient';
  const binding = ambient ? JSON.stringify([cwd, process.env.HOME, process.env.CLAUDE_CONFIG_DIR]) : cwd;
  const conversation = reserveConversation(config.stateDirectory, binding, open.externalId);
  const { readable, writable } = new TransformStream<SDKUserMessage, SDKUserMessage>(undefined, undefined, { highWaterMark: 16 });
  const input = writable.getWriter();
  const session = sdk.query({
    prompt: readable,
    options: {
      ...options,
      cwd,
      persistSession: true,
      ...(conversation.empty ? { sessionId: conversation.id } : { resume: conversation.id }),
    },
  });
  const { id } = conversation;
  const lifetime = new AbortController();
  const state: SessionState = {};
  let pendingSeedContext = open.externalId === undefined && open.seedContext?.trim() ? open.seedContext.trim() : undefined;
  const closeQuery = async () => session.close();
  const endOutput = async () => session.return();

  function abort(): void {
    void dispose();
  }

  function dispose(): Promise<void> {
    return (state.closing ??= close());
  }

  async function close(): Promise<void> {
    open.signal.removeEventListener('abort', abort);
    lifetime.abort();
    state.turn?.result.resolve('failed');
    void input.close().catch(() => {});
    await bounded(Promise.allSettled([closeQuery(), endOutput(), pump]), 3000).catch(() => {});
  }

  function fail(): void {
    if (!lifetime.signal.aborted) {
      void dispose();
      if (state.settings) {
        open.onExit('Claude exited unexpectedly');
      }
    }
  }

  async function sendInterrupt(): Promise<void> {
    await bounded((session as InterruptQuery).interrupt({ cancelQueued: true }), 10_000, lifetime.signal);
  }

  function interrupt(turn: ActiveTurn): void {
    if (turn.ready && turn.cancellation && !turn.interrupt) {
      turn.interrupt = sendInterrupt().catch(fail);
    }
  }

  function receive(message: SDKMessage): void {
    if (
      lifetime.signal.aborted ||
      ('isReplay' in message && message.isReplay) ||
      ('parent_tool_use_id' in message && message.parent_tool_use_id) ||
      ('agent_id' in message && message.agent_id) ||
      ('resume_reason' in message && message.resume_reason)
    ) {
      return;
    }
    const initializing = message.type === 'system' && message.subtype === 'init';
    if (message.type === 'conversation_reset' || (message.session_id && message.session_id !== id) || (!ambient && initializing && message.apiKeySource !== 'ANTHROPIC_API_KEY')) {
      fail();
      return;
    }
    if (message.type === 'system' && message.subtype === 'commands_changed') {
      state.settings?.receive(message);
      return;
    }
    const turn = state.turn;
    if (!turn || turn.finished) {
      return;
    }
    const stamped =
      'user_message_uuids' in message && message.user_message_uuids?.length
        ? message.user_message_uuids
        : 'user_message_uuid' in message && message.user_message_uuid
          ? [message.user_message_uuid]
          : undefined;
    const matches = stamped ? stamped.some((uuid) => turn.uuids.has(uuid)) : undefined;
    if (matches === false) {
      return;
    }
    if (message.type === 'result') {
      if (!matches || message.session_id !== id) {
        fail();
        return;
      }
      const ordered = [...turn.pending];
      let latest = -1;
      for (const uuid of stamped ?? []) {
        const index = ordered.indexOf(uuid);
        if (index > latest) {
          latest = index;
        }
      }
      for (let i = 0; i <= latest; i++) {
        turn.pending.delete(ordered[i]);
      }
      if (!turn.cancellation && turn.pending.size > 0 && message.subtype === 'success' && !message.is_error) {
        turn.events.finishPartial(message);
        return;
      }
      turn.finished = true;
      clearTimeout(turn.cancellation);
      const outcome = turn.events.finish(message);
      turn.result.resolve(turn.cancellation ? 'cancelled' : outcome);
      return;
    }
    // The CLI can acknowledge an interrupt before it has consumed stdin.
    // Wait for this turn's init or stamped reply, not merely a successful write.
    const compactEvent =
      message.type === 'system' && (message.subtype === 'compact_boundary' || (turn.compacting && (message.subtype === 'local_command_output' || message.subtype === 'status')));
    if (matches || initializing || compactEvent) {
      turn.ready = true;
      interrupt(turn);
    }
    if (turn.ready) {
      state.settings?.receive(message);
      turn.events.receive(message);
    }
  }

  async function consume(): Promise<void> {
    for await (const message of session) {
      receive(message);
    }
  }

  async function title(): Promise<string | null | undefined> {
    const info = await sdk.getSessionInfo(id, { dir: cwd });
    return info ? (info.customTitle ?? null) : undefined;
  }

  const pump = consume().then(fail, fail);
  open.signal.addEventListener('abort', abort, { once: true });
  async function initialize() {
    const init = await session.initializationResult();
    lifetime.signal.throwIfAborted();
    // The per-turn system/init arrives only after the CLI has accepted the prompt.
    const { account } = init;
    if (
      !ambient &&
      (account?.apiProvider !== 'firstParty' ||
        account.apiKeySource !== 'ANTHROPIC_API_KEY' ||
        account.tokenSource !== 'none' ||
        account.subscriptionType !== undefined ||
        account.email !== undefined ||
        account.organization !== undefined)
    ) {
      throw new Error('Claude did not confirm API-key-only access');
    }
    if (!conversation.empty) {
      state.title = await title().catch(() => undefined);
    }
    return createSettings(
      session,
      init,
      (event) => {
        if (!lifetime.signal.aborted) {
          open.emit(event);
        }
      },
      config.mode,
    );
  }
  try {
    open.signal.throwIfAborted();
    state.settings = await bounded(initialize(), 30_000, lifetime.signal);
    lifetime.signal.throwIfAborted();
  } catch {
    await dispose();
    throw new Error('Claude initialization failed');
  }
  const settings = state.settings;

  async function refresh(): Promise<void> {
    const [, nextTitle] = await bounded(Promise.all([settings.refresh(), title().catch(() => undefined)]), 5000, lifetime.signal);
    if (!lifetime.signal.aborted && nextTitle !== undefined && nextTitle !== state.title) {
      state.title = nextTitle;
      open.emit({ type: 'title_changed' });
    }
  }

  function requireIdle(): void {
    if (lifetime.signal.aborted || state.turn || state.forking) {
      throw new Error('Claude conversation is not available');
    }
  }

  function composeUserMessage(text: string, images?: ReadonlyArray<ExternalImage>, context?: ReadonlyArray<ExternalPromptContext>, priority?: SDKUserMessage['priority']) {
    const uuid = randomUUID();
    const message = userMessage(id, uuid, text, images, context, priority);
    const command = /^\s*\/(\S*)/.exec(text)?.[1];
    if (!context?.length && command !== undefined) {
      if (changesConversation(command)) {
        throw new Error('Cannot reset a Claude conversation');
      }
      if (!settings.promptCommands?.some(({ name }) => name === command)) {
        // Absolute paths and unknown commands are ordinary text, not CLI input.
        message.client_composed = true;
      }
    }
    return { uuid, message };
  }

  return {
    externalId: id,
    acceptsImages: true,
    acceptsPromptContext: true,
    readsFolderInstructions: true,
    acceptsFileReferences: true,
    acceptsForkCursor: true,
    get title() {
      return state.title;
    },
    get models() {
      return settings.models;
    },
    get thinking() {
      return settings.thinking;
    },
    get promptCommands() {
      return settings.promptCommands;
    },
    async prompt(text, images, context) {
      requireIdle();
      const rawCommand = !context?.length ? /^\s*\/(\S*)/.exec(text)?.[1] : undefined;
      if (rawCommand !== undefined && changesConversation(rawCommand)) {
        throw new Error('Cannot reset a Claude conversation');
      }
      const effectiveText = pendingSeedContext ? `<prior_conversation_checkpoint>\n${pendingSeedContext}\n</prior_conversation_checkpoint>${text ? `\n\n${text}` : ''}` : text;
      const { uuid, message } = composeUserMessage(effectiveText, images, context);
      const turn: ActiveTurn = {
        uuids: new Set([uuid]),
        pending: new Set([uuid]),
        events: new ClaudeTurn((event) => open.emit(event)),
        result: Promise.withResolvers(),
        ready: false,
        finished: false,
      };
      state.turn = turn;
      try {
        conversation.start();
        pendingSeedContext = undefined;
        void input.write(message).catch(fail);
        const outcome = await turn.result.promise;
        await turn.interrupt;
        if (!lifetime.signal.aborted) {
          await refresh().catch(() => {});
        }
        return outcome;
      } catch {
        fail();
        return 'failed';
      } finally {
        clearTimeout(turn.cancellation);
        state.turn = undefined;
      }
    },
    async steer(text, images) {
      const turn = state.turn;
      if (lifetime.signal.aborted || !turn || turn.finished || turn.cancellation || turn.compacting) {
        throw new Error('No active Claude turn to steer');
      }
      const { uuid, message } = composeUserMessage(text, images, undefined, 'now');
      turn.uuids.add(uuid);
      turn.pending.add(uuid);
      try {
        await bounded(input.write(message), 10_000, lifetime.signal);
      } catch (error) {
        turn.uuids.delete(uuid);
        turn.pending.delete(uuid);
        fail();
        throw error;
      }
    },
    async compact(instructions?: string): Promise<ExternalCompactionResult> {
      requireIdle();
      const trimmed = instructions?.trim();
      const command = trimmed ? `/compact ${trimmed}` : '/compact';
      const uuid = randomUUID();
      const message = userMessage(id, uuid, command);
      const chunks: Array<string> = [];
      const events = new ClaudeTurn((event) => {
        if (event.type === 'text') {
          chunks.push(event.text);
          return;
        }
        if (event.type === 'turn_usage') {
          open.emit(event);
        }
      });
      const turn: ActiveTurn = {
        uuids: new Set([uuid]),
        pending: new Set([uuid]),
        events,
        result: Promise.withResolvers(),
        ready: false,
        finished: false,
        compacting: true,
      };
      state.turn = turn;
      let outcome: ExternalTurnOutcome;
      try {
        conversation.start();
        void input.write(message).catch(fail);
        outcome = await turn.result.promise;
        await turn.interrupt;
      } catch {
        fail();
        throw new Error('Could not compact Claude conversation');
      } finally {
        clearTimeout(turn.cancellation);
        state.turn = undefined;
      }
      if (lifetime.signal.aborted || outcome !== 'completed' || events.compactFailed) {
        throw new Error('Could not compact Claude conversation');
      }
      const summary = chunks.join('').trim() || events.localCommandOutput?.trim() || undefined;
      const result: ExternalCompactionResult = summary ? { summary } : {};
      open.emit({ type: 'compacted', ...result });
      if (!lifetime.signal.aborted) {
        await refresh().catch(() => {});
      }
      return result;
    },
    async cancel() {
      const turn = state.turn;
      if (turn && !turn.finished && !turn.cancellation && !lifetime.signal.aborted) {
        turn.cancellation = setTimeout(fail, 10_000);
        interrupt(turn);
      }
    },
    async forkConversation(cursor?: string) {
      requireIdle();
      if (conversation.empty) {
        throw new Error('Cannot fork an empty Claude conversation');
      }
      state.forking = true;
      try {
        const forkOptions = cursor ? { dir: cwd, upToMessageId: cursor } : { dir: cwd };
        const fork = await bounded(sdk.forkSession(id, forkOptions), 15_000, lifetime.signal);
        conversation.bindFork(fork.sessionId);
        return fork.sessionId;
      } catch {
        throw new Error('Could not fork Claude conversation');
      } finally {
        state.forking = false;
      }
    },
    dispose,
  };
}
