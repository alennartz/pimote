import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { NewSessionRequest, StopReason } from '@agentclientprotocol/sdk';
import type { ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalTurnOutcome } from '@pimote/sdk/pimote';
import { liveEvent } from './events.js';
import { cancelledPermission, selectPermission } from './permission.js';

export interface AcpLaunchOptions {
  executable: string;
  args: ReadonlyArray<string>;
  /** Select an advertised method after an ACP authentication requirement. */
  selectAuthMethod?(methodIds: ReadonlyArray<string>): string | undefined;
}

type Turn = { permissions: AbortController; cancellation?: Promise<void> };
type SessionState = { sessionId?: string; turn?: Turn; stopping: boolean };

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
  if (reason === 'end_turn') {
    return 'completed';
  }
  return reason === 'cancelled' ? 'cancelled' : 'failed';
}

/** Open one ACP v1 stdio process for a new or existing Pimote conversation. */
export async function openAcpSession(launch: AcpLaunchOptions, options: ExternalHarnessOpenOptions): Promise<ExternalHarnessSession> {
  options.signal.throwIfAborted();
  const externalId = options.externalId;
  if (externalId !== undefined && !isSessionId(externalId)) {
    throw new Error('Invalid ACP session ID');
  }

  const cwd = resolve(options.cwd);
  const child = spawn(launch.executable, launch.args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], detached: useProcessGroup });
  const closed = new Promise<void>((done) => {
    child.once('close', () => done());
  });
  const state: SessionState = { stopping: false };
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
      if (!state.turn || state.stopping || sessionId !== state.sessionId) {
        return;
      }
      const event = liveEvent(update);
      if (event) {
        options.emit(event);
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input));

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
    if (externalId !== undefined && init.agentCapabilities?.loadSession !== true) {
      throw new Error('Agent does not advertise ACP session/load support');
    }

    const config: NewSessionRequest = {
      cwd,
      mcpServers: options.mcpServers.map(({ name, url, headers }) => ({ type: 'http', name, url, headers: [...headers] })),
    };
    async function openConversation(): Promise<string> {
      if (externalId === undefined) {
        const { sessionId } = await agent.request('session/new', config);
        if (!isSessionId(sessionId)) {
          throw new Error('Agent returned an invalid ACP session ID');
        }
        return sessionId;
      }
      const loaded = await agent.request('session/load', { ...config, sessionId: externalId });
      if (loaded && typeof loaded === 'object' && 'sessionId' in loaded && loaded.sessionId !== externalId) {
        throw new Error('Agent returned a different ACP session ID');
      }
      return externalId;
    }

    const sessionId = await openConversation().catch(async (error: unknown) => {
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

    state.sessionId = sessionId;
    return {
      externalId: sessionId,
      async prompt(text) {
        if (state.stopping) {
          throw new Error('ACP session closed');
        }
        if (state.turn) {
          throw new Error('ACP turn already in progress');
        }
        const turn = { permissions: new AbortController() };
        state.turn = turn;
        try {
          const response = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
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
  } catch (error) {
    await stop(new Error('ACP startup failed'));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
