import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { startWebSocketHeartbeat } from '../ws-heartbeat.js';
import type { ClientRegistry } from '../ws-handler.js';
import { attachBrowser } from './bridge.js';
import type { SecurityKeys } from './security-key/index.js';
import { browserNamespace, isBrowserName } from './runtime.js';

export function sameOrigin(request: IncomingMessage): boolean {
  const { origin, host } = request.headers;
  if (!host || !origin || !URL.canParse(origin)) {
    return false;
  }
  const parsed = new URL(origin);
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host.toLowerCase();
}

/** The normal Pimote socket owns the conversation attachment. Keep pixel traffic on
 * a second socket so a slow frame cannot hold up chat or control messages. */
export function browserSockets(clients: ClientRegistry, keys?: SecurityKeys) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 65_536 });
  const heartbeat = startWebSocketHeartbeat(server, 20_000);
  return {
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, query: URLSearchParams) {
      const conversationId = query.get('conversationId');
      const name = query.get('name');
      const client = clients.get(query.get('clientId') ?? '');
      const key = request.headers['sec-websocket-protocol'];
      if (!conversationId || !isBrowserName(name) || !sameOrigin(request) || !client?.canViewBrowser(conversationId, key)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      server.handleUpgrade(request, socket, head, (ws) => {
        heartbeat.track(ws);
        const check = () => {
          if (!client.canViewBrowser(conversationId, key)) {
            ws.terminate();
          }
        };
        const timer = setInterval(check, 2000);
        ws.once('close', () => clearInterval(timer));
        attachBrowser(ws, browserNamespace(conversationId), name, query.get('mode') === 'preview', query.get('mode') === 'viewer' ? keys : undefined);
      });
    },
    close() {
      heartbeat.stop();
      for (const socket of server.clients) {
        socket.terminate();
      }
      server.close();
    },
  };
}
