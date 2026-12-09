import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { StopReason } from '@agentclientprotocol/sdk';
import type { HttpMcpServer } from './pimote-mcp.js';

export interface AntigravitySessionOptions {
  cwd: string;
  mcpServers: Array<HttpMcpServer>;
  onText: (text: string) => void;
  onTool?: (tool: { id: string; title?: string; status?: string }) => void;
  onExit?: (message: string) => void;
  requestPermission?: (request: { title: string; details: string }) => Promise<boolean>;
  executable?: string;
  signal?: AbortSignal;
  /** Only when cached login fails. Antigravity remembers this choice. */
  authMethod?: 'gemini-api-key';
}

export interface AntigravitySession {
  readonly sessionId: string;
  prompt(text: string): Promise<StopReason>;
  dispose(): Promise<void>;
}

const useProcessGroup = process.platform !== 'win32';

function signalAgent(child: ChildProcess, signal: NodeJS.Signals): void {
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

export async function startAntigravitySession(options: AntigravitySessionOptions): Promise<AntigravitySession> {
  options.signal?.throwIfAborted();
  const cwd = resolve(options.cwd);
  const child = spawn(options.executable ?? 'agy', ['acp', '--process-per-session'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: useProcessGroup,
  });
  const closed = new Promise<void>((done) => {
    child.once('close', () => done());
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node's stdout carries bytes. Node and DOM declarations disagree on pipeThrough overloads.
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const state = { sessionId: '', turn: undefined as symbol | undefined, stopping: false };
  const connection = client()
    .onRequest('session/request_permission', async ({ params, signal }) => {
      const cancelled = { outcome: { outcome: 'cancelled' as const } };
      const allowOnce = params.options.find((option) => option.kind === 'allow_once');
      const turn = state.turn;
      if (!turn || state.stopping || params.sessionId !== state.sessionId || !options.requestPermission || !allowOnce || signal.aborted) {
        return cancelled;
      }
      const { title, rawInput } = params.toolCall;
      if (!title && (rawInput === null || rawInput === undefined)) {
        return cancelled;
      }
      try {
        const approved = await options.requestPermission({ title: title ?? 'Antigravity tool request', details: JSON.stringify(rawInput ?? null, null, 2) });
        if (approved === true && !signal.aborted && !state.stopping && turn === state.turn) {
          return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
        }
      } catch {
        return cancelled;
      }
      return cancelled;
    })
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      if (state.stopping || state.sessionId !== sessionId) {
        return;
      }
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        options.onText(update.content.text);
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        options.onTool?.({ id: update.toolCallId, title: update.title ?? undefined, status: update.status ?? undefined });
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input));

  function stop(error: Error): Promise<void> {
    if (!state.stopping) {
      state.stopping = true;
      options.signal?.removeEventListener('abort', abort);
      connection.close(error);
      signalAgent(child, 'SIGTERM');
      const kill = setTimeout(() => signalAgent(child, 'SIGKILL'), 1000);
      kill.unref();
      void closed.then(() => {
        clearTimeout(kill);
        if (useProcessGroup) {
          signalAgent(child, 'SIGKILL');
        }
      });
    }
    return closed;
  }

  function abort(): void {
    void stop(new Error('Antigravity session aborted'));
  }
  function disconnected(error: Error): void {
    if (state.stopping) {
      return;
    }
    void stop(error);
    if (state.sessionId) {
      options.onExit?.(error.message);
    }
  }
  child.once('error', disconnected);
  void connection.closed.then(() => disconnected(new Error('Antigravity ACP connection closed')));
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => void stop(new Error('Antigravity ACP startup timed out')), 30_000);
  timeout.unref();

  try {
    const agent = connection.agent;
    const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported Antigravity ACP version: ${init.protocolVersion}`);
    }
    if (options.mcpServers.length > 0 && !init.agentCapabilities?.mcpCapabilities?.http) {
      throw new Error('Antigravity does not advertise support for HTTP MCP servers.');
    }
    const create = () => agent.request('session/new', { cwd, mcpServers: options.mcpServers });
    const { sessionId } = await create().catch(async (error: unknown) => {
      if (!(error instanceof RequestError) || error.code !== -32_000 || options.authMethod !== 'gemini-api-key') {
        throw error;
      }
      if (!process.env.GEMINI_API_KEY || !init.authMethods?.some((method) => method.id === options.authMethod)) {
        throw new Error('Antigravity needs the gemini-api-key authentication method and GEMINI_API_KEY');
      }
      await agent.request('authenticate', { methodId: options.authMethod });
      return create();
    });
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('Antigravity returned no ACP session ID');
    }
    if (state.stopping) {
      throw new Error('Antigravity ACP session closed during startup');
    }
    state.sessionId = sessionId;
    return {
      sessionId,
      async prompt(text) {
        if (state.stopping) {
          throw new Error('Antigravity session closed');
        }
        if (state.turn) {
          throw new Error('Antigravity prompt already in progress');
        }
        state.turn = Symbol();
        try {
          const response = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
          return response.stopReason;
        } finally {
          state.turn = undefined;
        }
      },
      dispose: () => stop(new Error('Antigravity session disposed')),
    };
  } catch (error) {
    await stop(new Error('Antigravity ACP startup failed'));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
