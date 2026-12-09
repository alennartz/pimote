import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { realpath } from 'node:fs/promises';
import { WebSocket, WebSocketServer } from 'ws';
import type { AntigravityServerFrame, FolderInfo } from '../../../shared/dist/index.js';
import { startWebSocketHeartbeat } from '../ws-heartbeat.js';
import type { AntigravitySession, AntigravitySessionOptions } from './antigravity.js';
import type { HttpMcpServer } from './pimote-mcp.js';

type RegisterMcp = (signal: AbortSignal) => HttpMcpServer;

async function startChat(options: AntigravitySessionOptions) {
  const { startAntigravitySession } = await import('./antigravity.js');
  const authMethod = process.env.PIMOTE_ANTIGRAVITY_AUTH;
  if (!authMethod) {
    return startAntigravitySession(options);
  }
  if (authMethod !== 'gemini-api-key') {
    throw new Error('PIMOTE_ANTIGRAVITY_AUTH must be gemini-api-key or unset.');
  }
  return startAntigravitySession({ ...options, authMethod });
}

async function serveChat(
  ws: WebSocket,
  folder: string | null,
  executable: string,
  listFolders: () => Promise<Array<Pick<FolderInfo, 'missing' | 'path'>>>,
  registerMcp: RegisterMcp,
  start: typeof startChat,
): Promise<void> {
  const controller = new AbortController();
  const decisions = new Map<string, (allowed: boolean) => void>();
  const denyPending = () => {
    for (const decide of decisions.values()) {
      decide(false);
    }
    decisions.clear();
  };
  controller.signal.addEventListener('abort', denyPending, { once: true });
  const closed = new Promise<void>((resolve) => {
    ws.once('close', () => {
      controller.abort();
      resolve();
    });
  });
  const send = (frame: AntigravityServerFrame) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  };
  const fail = (error: unknown) => {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    ws.close(1011, 'Session ended');
    controller.abort();
  };
  ws.on('error', () => ws.terminate());
  let session: AntigravitySession | undefined;
  let busy = false;
  ws.on('message', (data, isBinary) => {
    try {
      const frame: unknown = isBinary ? undefined : JSON.parse(data.toString());
      if (frame && typeof frame === 'object' && 'type' in frame && frame.type === 'permission') {
        if ('id' in frame && typeof frame.id === 'string' && 'allow' in frame && typeof frame.allow === 'boolean') {
          decisions.get(frame.id)?.(frame.allow);
          decisions.delete(frame.id);
        }
        return;
      }
      if (!frame || typeof frame !== 'object' || !('type' in frame) || frame.type !== 'prompt' || !('text' in frame) || typeof frame.text !== 'string' || !frame.text.trim()) {
        throw new Error('Send a non-empty text prompt.');
      }
      if (!session || busy || controller.signal.aborted) {
        throw new Error('This session is not ready for a prompt.');
      }
      busy = true;
      void session
        .prompt(frame.text)
        .then((reason) => {
          busy = false;
          denyPending();
          send({ type: 'done', reason });
        })
        .catch(fail);
    } catch (error) {
      fail(error);
    }
  });
  try {
    if (!folder || !(await listFolders()).some((row) => !row.missing && row.path === folder) || (await realpath(folder)) !== folder) {
      throw new Error('Choose an existing folder from the Pimote folder list.');
    }
    controller.signal.throwIfAborted();
    session = await start({
      cwd: folder,
      executable,
      mcpServers: [registerMcp(controller.signal)],
      signal: controller.signal,
      onText: (text) => send({ type: 'text', text }),
      onTool: (tool) => send({ type: 'tool', ...tool }),
      requestPermission: (request) => {
        if (!busy || ws.readyState !== WebSocket.OPEN || controller.signal.aborted) {
          return Promise.resolve(false);
        }
        const id = randomUUID();
        return new Promise<boolean>((decide) => {
          decisions.set(id, decide);
          send({ type: 'permission', id, ...request });
        });
      },
      onExit: fail,
    });
    send({ type: 'ready', sessionId: session.sessionId });
    await closed;
  } catch (error) {
    if (!controller.signal.aborted) {
      fail(error);
    }
  } finally {
    controller.abort();
    await session?.dispose();
  }
}

export function createAntigravityChats(executable: string, listFolders: () => Promise<Array<Pick<FolderInfo, 'missing' | 'path'>>>, registerMcp: RegisterMcp, start = startChat) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const heartbeat = startWebSocketHeartbeat(sockets, 20_000);
  const runs = new Set<Promise<void>>();
  return {
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, folder: string | null) {
      const { origin, host } = req.headers;
      if (!host || (origin !== `https://${host}` && origin !== `http://${host}`) || runs.size >= 4) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        heartbeat.track(ws);
        const run = serveChat(ws, folder, executable, listFolders, registerMcp, start).catch((error: unknown) => console.warn('[antigravity] Session cleanup failed:', error));
        runs.add(run);
        void run.finally(() => runs.delete(run));
      });
    },
    async close() {
      heartbeat.stop();
      for (const ws of sockets.clients) {
        ws.terminate();
      }
      sockets.close();
      await Promise.all(runs);
    },
  };
}
