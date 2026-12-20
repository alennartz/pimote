import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Type as T } from 'typebox';
import { WebSocket, WebSocketServer } from 'ws';
import { decode } from '../wire.js';
import { approvalPage, approvalScript } from './approval.js';

const bytes = T.String({ pattern: '^[a-zA-Z0-9_-]+$' });
const Request = T.Object({
  challenge: bytes,
  rpId: T.String({ minLength: 1, maxLength: 253 }),
  allowCredentials: T.Array(T.Object({ type: T.Literal('public-key'), id: bytes })),
  userVerification: T.Enum(['required', 'preferred', 'discouraged']),
  timeout: T.Optional(T.Number()),
  extensions: T.Object({ remoteDesktopClientOverride: T.Object({ origin: T.String(), sameOriginWithAncestors: T.Literal(true) }) }),
});
const ClientData = T.Object({ type: T.Literal('webauthn.get'), origin: T.String(), crossOrigin: T.Literal(false), challenge: bytes, topOrigin: T.Optional(T.Never()) });
const Assertion = T.Object({
  id: bytes,
  rawId: bytes,
  type: T.Literal('public-key'),
  authenticatorAttachment: T.Literal('cross-platform'),
  clientExtensionResults: T.Object({}),
  response: T.Object({ clientDataJSON: bytes, authenticatorData: bytes, signature: bytes, userHandle: T.Optional(T.Union([T.Null(), bytes])) }),
});

// Keep the policy-authorized origin on its own listener. Never serve PWA or
// agent content here, even for unknown routes or after a failed upgrade.
export function approvalServer(origin: URL) {
  const tickets = new Map<string, (socket: WebSocket) => void>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65_536 });
  const server = createServer((req, res) => {
    const script = req.url === '/approval.js';
    if (req.headers.host !== origin.host || req.method !== 'GET' || !(script || req.url === '/')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': `${script ? 'text/javascript' : 'text/html'}; charset=utf-8`,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src wss://${origin.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(script ? approvalScript() : approvalPage());
  });
  server.on('upgrade', (req, socket, head) => {
    const ticket = req.headers['sec-websocket-protocol'];
    const accept = ticket && tickets.get(ticket);
    if (!ticket || !accept || req.url !== '/approve' || req.headers.host !== origin.host || req.headers.origin !== origin.origin) {
      socket.destroy();
      return;
    }
    tickets.delete(ticket);
    sockets.handleUpgrade(req, socket, head, accept);
  });
  return {
    async start(port: number) {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return server.address();
    },
    close() {
      tickets.clear();
      for (const ws of sockets.clients) {
        ws.terminate();
      }
      sockets.close();
      server.close();
    },
    request(browser: string, pageOrigin: string, details: string) {
      const options = decode(Request, details);
      if (!options) {
        throw new Error('Unsupported sign-in request');
      }
      const remote = options.extensions.remoteDesktopClientOverride.origin;
      const site = new URL(remote);
      const { rpId } = options;
      if (
        site.protocol !== 'https:' ||
        site.origin !== remote ||
        remote !== pageOrigin ||
        remote === origin.origin ||
        !(site.hostname === rpId || site.hostname.endsWith(`.${rpId}`))
      ) {
        throw new Error('Unexpected sign-in origin');
      }
      const ticket = randomUUID();
      let popup: WebSocket | undefined;
      const response = new Promise<string>((resolve, reject) => {
        const cancel = () => reject(new Error('Approval cancelled'));
        tickets.set(ticket, (ws) => {
          popup = ws;
          ws.on('error', cancel);
          ws.once('close', cancel);
          ws.once('message', (data, binary) => {
            try {
              const reply = !binary && decode(T.Object({ responseJson: T.String() }), data.toString());
              const credential = reply && decode(Assertion, reply.responseJson);
              if (!credential || credential.id !== credential.rawId) {
                return cancel();
              }
              const client = decode(ClientData, Buffer.from(credential.response.clientDataJSON, 'base64url').toString());
              if (!client || client.origin !== remote || client.challenge !== options.challenge) {
                return cancel();
              }
              resolve(JSON.stringify(credential));
            } catch {
              cancel();
            }
          });
          ws.send(JSON.stringify({ origin: remote, rpId, browser, options }));
        });
      });
      return {
        url: `${origin.origin}/#${ticket}`,
        response,
        close(success: boolean) {
          tickets.delete(ticket);
          if (success && popup?.readyState === WebSocket.OPEN) {
            popup.send(JSON.stringify({ complete: true }));
          }
          popup?.close();
        },
      };
    },
  };
}
