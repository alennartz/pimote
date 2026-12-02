import type http from 'node:http';
import type { LookupAddress } from 'node:dns';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { MIMEType } from 'node:util';
import { svgScriptPolicy } from '../svg-script-policy.js';
import type { AppInfo } from './types.js';
import { validateAppIcon, validateIconHttpUrl, validateIconResolvedAddress } from './validation.js';

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const OK_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const ROUTE_PREFIX = '/app-icons/';
const APP_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

interface OkCacheEntry {
  state: 'ok';
  iconUrl: string;
  contentType: string;
  bytes: Buffer;
  etag: string;
  fetchedAt: number;
}

interface NegativeCacheEntry {
  state: 'error';
  iconUrl: string;
  fetchedAt: number;
}

type CacheEntry = OkCacheEntry | NegativeCacheEntry;

export interface AppIconSource {
  get(slug: string): AppInfo | undefined;
}

export interface AppIconProxyOptions {
  source: AppIconSource;
  fetchImpl?: typeof fetch;
  lookupHost?: (hostname: string) => Promise<Array<LookupAddress>>;
  getBlockedLocalPorts?: () => ReadonlyMap<number, string>;
  now?: () => number;
  maxBytes?: number;
  timeoutMs?: number;
}

async function lookupWithSignal(hostname: string, signal: AbortSignal, lookupHost: (hostname: string) => Promise<Array<LookupAddress>>): Promise<Array<LookupAddress>> {
  if (signal.aborted) {
    throw new Error('Icon fetch timed out');
  }
  let rejectLookup!: (error: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectLookup = reject;
  });
  const onAbort = () => rejectLookup(new Error('Icon fetch timed out'));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([lookupHost(hostname), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function etagFor(contentType: string, bytes: Buffer): string {
  return `"${createHash('sha256').update(contentType).update('\0').update(bytes).digest('hex')}"`;
}

function replyJson(res: http.ServerResponse, status: number, body: unknown): void {
  const serialized = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(serialized),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(serialized);
}

/**
 * Serves each App's icon from Pimote's own origin at /app-icons/{slug} so the
 * browser never loads cross-origin images. The upstream icon is fetched once,
 * validated (image content type, size cap, timeout), and cached in memory;
 * failures are negatively cached briefly. Clients revalidate with an ETag, so
 * unchanged icons cost a 304 while edited icons refresh on the next load.
 */
export function createAppIconProxy(options: AppIconProxyOptions): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const lookupHost = options.lookupHost ?? ((hostname: string) => lookup(hostname, { all: true }));
  const now = options.now ?? (() => Date.now());
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = new Map<string, CacheEntry>();

  async function load(app: AppInfo): Promise<CacheEntry> {
    const iconUrl = app.icon;
    if (!iconUrl) {
      throw new Error(`App ${app.slug} has no icon URL`);
    }
    const cached = cache.get(app.slug);
    if (cached && cached.iconUrl === iconUrl && now() - cached.fetchedAt < (cached.state === 'ok' ? OK_TTL_MS : NEGATIVE_TTL_MS)) {
      return cached;
    }

    const entry = await fetchIcon(iconUrl);
    cache.set(app.slug, entry);
    return entry;
  }

  async function fetchIcon(iconUrl: string): Promise<CacheEntry> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const initialIcon = validateAppIcon(iconUrl, { blockedLocalPorts: options.getBlockedLocalPorts?.() });
      if (!initialIcon) {
        throw new Error('Missing icon URL');
      }
      let currentUrl = new URL(initialIcon);
      let response: Response | undefined;
      const visited = new Set<string>();
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
        if (visited.has(currentUrl.href)) {
          throw new Error('Icon redirect loop');
        }
        visited.add(currentUrl.href);
        if (currentUrl.protocol !== 'data:' || redirects !== 0) {
          const validationOptions = { blockedLocalPorts: options.getBlockedLocalPorts?.() };
          validateIconHttpUrl(currentUrl, validationOptions);
          const hostname = currentUrl.hostname.replaceAll(/^\[|\]$/g, '');
          if (isIP(hostname) === 0) {
            const addresses = await lookupWithSignal(hostname, controller.signal, lookupHost);
            if (addresses.length === 0) {
              throw new Error('Icon host resolved to no addresses');
            }
            const currentOptions = { blockedLocalPorts: options.getBlockedLocalPorts?.() };
            validateIconHttpUrl(currentUrl, currentOptions);
            for (const { address } of addresses) {
              validateIconResolvedAddress(address, currentUrl, currentOptions);
            }
          }
        }

        response = await fetchImpl(currentUrl, { signal: controller.signal, redirect: 'manual' });
        if (!REDIRECT_STATUSES.has(response.status)) {
          break;
        }
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location || redirects === MAX_REDIRECTS) {
          throw new Error('Invalid icon redirect');
        }
        currentUrl = new URL(location, currentUrl);
      }
      if (!response?.ok) {
        return { state: 'error', iconUrl, fetchedAt: now() };
      }
      const mimeType = new MIMEType(response.headers.get('content-type') ?? '');
      if (mimeType.type !== 'image') {
        return { state: 'error', iconUrl, fetchedAt: now() };
      }
      const contentType = mimeType.essence;
      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        return { state: 'error', iconUrl, fetchedAt: now() };
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes || buffer.length === 0) {
        return { state: 'error', iconUrl, fetchedAt: now() };
      }
      return { state: 'ok', iconUrl, contentType, bytes: buffer, etag: etagFor(contentType, buffer), fetchedAt: now() };
    } catch {
      return { state: 'error', iconUrl, fetchedAt: now() };
    } finally {
      clearTimeout(timer);
    }
  }

  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return false;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return false;
    }
    if (!pathname.startsWith(ROUTE_PREFIX)) {
      return false;
    }

    const slug = pathname.slice(ROUTE_PREFIX.length);
    const app = APP_SLUG_RE.test(slug) ? options.source.get(slug) : undefined;
    if (!app || !app.icon) {
      replyJson(res, 404, { error: 'icon_not_found' });
      return true;
    }

    const entry = await load(app);
    if (entry.state !== 'ok') {
      replyJson(res, 404, { error: 'icon_not_found' });
      return true;
    }

    const svgPolicy = svgScriptPolicy(entry.contentType);
    const svgHeaders = svgPolicy ? { 'Content-Security-Policy': svgPolicy } : {};
    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...svgHeaders });
      res.end();
      return true;
    }

    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Content-Length': entry.bytes.length,
      'Cache-Control': 'no-cache',
      ETag: entry.etag,
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      ...svgHeaders,
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(entry.bytes);
    }
    return true;
  };
}
