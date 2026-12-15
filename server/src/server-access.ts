import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServerLease } from './registry.js';

function secret(): string {
  return randomBytes(32).toString('base64url');
}

// Host is the public authority even when Vite or a TLS proxy forwards to a different local port.
function matchesBrowserOrigin({ host, origin }: IncomingMessage['headers']): boolean {
  if (origin === undefined) {
    return true; // Native clients such as Android do not send Origin.
  }
  if (!host || !/^https?:\/\/[^\s/?#@\\]+$/i.test(origin) || /[\s/?#@\\]/.test(host)) {
    return false;
  }
  try {
    const source = new URL(origin);
    return source.host === new URL(`${source.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

/** Only a supervised WebView receives the single-use URL, via its parent's private IPC channel. */
export class ServerAccess {
  private readonly lease: ServerLease;
  readonly embedded: boolean;
  private readonly cookie = `pimote-${secret().slice(0, 12)}=${secret()}`;
  private bootstrap: string | undefined;
  private authority?: string;

  constructor(lease: ServerLease, embedded: boolean) {
    this.lease = lease;
    this.embedded = embedded;
  }

  publish(port: number): string {
    this.authority = `127.0.0.1:${port}`;
    const url = `http://${this.authority}`;
    this.lease.publish({ url, embedded: this.embedded });
    if (!this.embedded) {
      return url;
    }
    this.bootstrap = `/.pimote/bootstrap/${secret()}`;
    return url + this.bootstrap;
  }

  private trusted(req: IncomingMessage, requireOrigin: boolean): boolean {
    return !!this.authority && req.headers.host === this.authority && ((!requireOrigin && req.headers.origin === undefined) || req.headers.origin === `http://${this.authority}`);
  }

  private admitted(req: IncomingMessage): boolean {
    return req.headers.cookie?.split(';').some((entry) => entry.trim() === this.cookie) ?? false;
  }

  allowUpgrade(req: IncomingMessage): boolean {
    return !!this.authority && (this.embedded ? this.trusted(req, true) && this.admitted(req) : matchesBrowserOrigin(req.headers));
  }

  allowRequest(req: IncomingMessage, res: ServerResponse): boolean {
    // We must bind first to reserve a port, but Apps and config may still be loading.
    if (!this.authority) {
      res.writeHead(503, { 'Retry-After': '1', 'Cache-Control': 'no-store' }).end();
      return false;
    }
    if (this.embedded && !this.trusted(req, false)) {
      res.writeHead(403).end();
      return false;
    }
    if (this.lease.verify(req, res)) {
      return false;
    }
    if (!this.embedded) {
      return true;
    }
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (req.url?.startsWith('/.pimote/bootstrap/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET' && req.url === this.bootstrap) {
        this.bootstrap = undefined;
        res.setHeader('Set-Cookie', `${this.cookie}; Path=/; HttpOnly; SameSite=Strict`);
        res.writeHead(303, { Location: '/' }).end();
      } else {
        res.writeHead(403).end();
      }
      return false;
    }
    if (!this.admitted(req)) {
      res.writeHead(403).end();
      return false;
    }
    return true;
  }
}
