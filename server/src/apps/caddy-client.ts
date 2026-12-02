import { randomUUID } from 'node:crypto';
import type { AppRouteEntry, CaddyGatewayConfig } from './types.js';
import { targetToCaddyDial } from './validation.js';

export interface AppRouteReconciler {
  reconcile(routes: ReadonlyArray<AppRouteEntry>): Promise<void>;
  closeServer(): Promise<void>;
}

export interface CaddyAdminClientOptions {
  caddyAdminUrl: string;
  caddyListen: string;
  caddyServerName: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface CaddyReverseProxyHandler {
  handler: 'reverse_proxy';
  upstreams: Array<{ dial: string }>;
  transport?: {
    protocol: 'http';
    tls: Record<string, never>;
  };
  headers?: {
    request: {
      set: {
        Host: Array<string>;
      };
    };
  };
}

interface CaddyStaticResponseHandler {
  handler: 'static_response';
  status_code: number;
  headers: Record<string, Array<string>>;
  body: string;
}

interface CaddyRoute {
  match?: Array<{ host: Array<string> }>;
  handle: Array<CaddyReverseProxyHandler | CaddyStaticResponseHandler>;
  terminal?: boolean;
}

export interface CaddyHttpServerConfig {
  '@id'?: string;
  listen: Array<string>;
  automatic_https: { disable: true };
  routes: Array<CaddyRoute>;
}

interface CaddyAdminHeaders {
  [headerName: string]: string;
  Origin: string;
}

export function buildCaddyServerConfig(caddyListen: string, routes: ReadonlyArray<AppRouteEntry>): CaddyHttpServerConfig {
  const sorted = [...routes].sort((a, b) => a.slug.localeCompare(b.slug));
  const appRoutes: Array<CaddyRoute> = sorted.map((entry) => {
    const { dial, isHttps } = targetToCaddyDial(entry.target);
    const handler: CaddyReverseProxyHandler = {
      handler: 'reverse_proxy',
      upstreams: [{ dial }],
    };
    if (isHttps) {
      handler.transport = { protocol: 'http', tls: {} };
      handler.headers = {
        request: {
          set: {
            Host: ['{http.reverse_proxy.upstream.hostport}'],
          },
        },
      };
    }

    return {
      match: [{ host: [entry.hostname] }],
      handle: [handler],
      terminal: true,
    };
  });

  appRoutes.push({
    handle: [
      {
        handler: 'static_response',
        status_code: 404,
        headers: { 'Content-Type': ['text/plain; charset=utf-8'] },
        body: 'Unknown Pimote app',
      },
    ],
  });

  return {
    listen: [caddyListen],
    automatic_https: { disable: true },
    routes: appRoutes,
  };
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reconciles Pimote's dedicated HTTP server block in an external Caddy sidecar via its localhost admin API. */
export class CaddyAdminClient implements AppRouteReconciler {
  private readonly adminBase: string;
  private readonly adminOrigin: string;
  private readonly caddyListen: string;
  private readonly caddyServerName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CaddyAdminClientOptions) {
    this.adminBase = options.caddyAdminUrl.replace(/\/+$/, '');
    this.adminOrigin = new URL(this.adminBase).origin;
    this.caddyListen = options.caddyListen;
    this.caddyServerName = options.caddyServerName;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  static fromConfig(config: CaddyGatewayConfig, overrides: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): CaddyAdminClient {
    return new CaddyAdminClient({
      caddyAdminUrl: config.caddyAdminUrl,
      caddyListen: config.caddyListen,
      caddyServerName: config.caddyServerName,
      ...overrides,
    });
  }

  async reconcile(routes: ReadonlyArray<AppRouteEntry>): Promise<void> {
    await this.writeServer({ ...buildCaddyServerConfig(this.caddyListen, routes), '@id': `pimote_${randomUUID()}` });
  }

  async closeServer(): Promise<void> {
    await this.writeServer({ '@id': `pimote_${randomUUID()}`, listen: [], automatic_https: { disable: true }, routes: [] });
  }

  private async writeServer(serverConfig: CaddyHttpServerConfig): Promise<void> {
    const response = await this.request('GET', '/config/');
    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(`Caddy admin GET /config/ failed (${response.status}): ${detail}`);
    }
    const etag = response.headers.get('etag');
    if (!etag) {
      throw new Error('Caddy admin GET /config/ did not return an ETag');
    }
    const root: unknown = await response.json();
    const server = { [this.caddyServerName]: serverConfig };
    if (root === null) {
      await this.postJson('/config/', { apps: { http: { servers: server } } }, etag);
      return;
    }
    if (!isPlainObject(root)) {
      throw new Error('Invalid Caddy root configuration');
    }
    const apps = 'apps' in root ? root.apps : undefined;
    if (apps === undefined || apps === null) {
      await this.postJson('/config/apps', { http: { servers: server } }, etag);
      return;
    }
    if (!isPlainObject(apps)) {
      throw new Error('Invalid Caddy apps configuration');
    }
    const http = 'http' in apps ? apps.http : undefined;
    if (http === undefined || http === null) {
      await this.postJson('/config/apps/http', { servers: server }, etag);
      return;
    }
    if (!isPlainObject(http)) {
      throw new Error('Invalid Caddy HTTP configuration');
    }
    const servers = 'servers' in http ? http.servers : undefined;
    if (servers === undefined || servers === null) {
      await this.postJson('/config/apps/http/servers', server, etag);
      return;
    }
    if (!isPlainObject(servers)) {
      throw new Error('Invalid Caddy HTTP servers configuration');
    }
    await this.postJson(`/config/apps/http/servers/${encodeURIComponent(this.caddyServerName)}`, serverConfig, etag);
  }

  private async postJson(path: string, body: unknown, etag: string): Promise<void> {
    const response = await this.request('POST', path, body, etag);
    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(`Caddy admin POST ${path} failed (${response.status}): ${detail}`);
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown, etag?: string): Promise<Response> {
    const url = `${this.adminBase}${path}`;
    try {
      return await this.fetchImpl(url, {
        method,
        headers: (() => {
          const headers: CaddyAdminHeaders = { Origin: this.adminOrigin };
          if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
          }
          if (etag !== undefined) {
            headers['If-Match'] = etag;
          }
          return headers;
        })(),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to reach Caddy admin API at ${this.adminBase}: ${message}`, { cause: error });
    }
  }
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text || response.statusText || 'unknown error';
  } catch {
    return response.statusText || 'unknown error';
  }
}
