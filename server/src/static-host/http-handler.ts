import type http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib';
import { svgScriptPolicy } from '../svg-script-policy.js';
import type { StaticHostRegistration, StaticHostRegistry } from './registry.js';

interface MimeTypeMap {
  [extension: string]: string;
}

const MIME_TYPES: MimeTypeMap = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

// Match `/s/<slug>/<remainder>` — the trailing slash after the slug is
// REQUIRED. Without it, browsers resolve relative asset URLs against `/s/`
// instead of `/s/<slug>/` and every asset 404s. `/s/<slug>` (no slash) is
// handled separately below with a 301 redirect to `/s/<slug>/`.
const PREFIX_RE = /^\/s\/([a-z0-9-]+)\/(.*)$/;
const PREFIX_NO_SLASH_RE = /^\/s\/([a-z0-9-]+)$/;
const COMPRESS_MIN_BYTES = 512;

const realFolderCache = new WeakMap<StaticHostRegistration, { folderPath: string; realFolder: string }>();

async function resolveRealFolder(reg: StaticHostRegistration): Promise<string> {
  const cached = realFolderCache.get(reg);
  if (cached && cached.folderPath === reg.folderPath) {
    return cached.realFolder;
  }
  const realFolder = await realpath(reg.folderPath);
  realFolderCache.set(reg, { folderPath: reg.folderPath, realFolder });
  return realFolder;
}

function isCompressibleMime(mime: string): boolean {
  const base = mime.split(';', 1)[0].trim().toLowerCase();
  return base.startsWith('text/') || base === 'application/javascript' || base === 'application/json' || base === 'image/svg+xml';
}

function negotiateEncoding(req: http.IncomingMessage): 'br' | 'gzip' | null {
  const header = req.headers['accept-encoding'];
  if (typeof header !== 'string' || !header) {
    return null;
  }
  let brQ = -1;
  let gzipQ = -1;
  for (const part of header.split(',')) {
    const [rawToken, ...params] = part.trim().split(';');
    const token = rawToken.trim().toLowerCase();
    if (token !== 'br' && token !== 'gzip') {
      continue;
    }
    let q = 1;
    for (const param of params) {
      const [key, val] = param.trim().split('=');
      if (key?.trim().toLowerCase() === 'q' && val !== undefined) {
        const parsed = Number.parseFloat(val);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'br' && q > brQ) {
      brQ = q;
    } else if (token === 'gzip' && q > gzipQ) {
      gzipQ = q;
    }
  }
  if (brQ > 0 && brQ >= gzipQ) {
    return 'br';
  }
  if (gzipQ > 0) {
    return 'gzip';
  }
  return null;
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

function etagMatches(ifNoneMatch: string | Array<string> | undefined, etag: string): boolean {
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (!header) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === '*') {
    return true;
  }
  const target = normalizeEtag(etag);
  return trimmed.split(',').some((candidate) => normalizeEtag(candidate) === target);
}

function send404(res: http.ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  res.end('Not Found');
}

/**
 * HTTP handler for the `/s/<slug>/*` route prefix.
 *
 * Behaviour:
 *   - Path does not match `/s/<slug>/...` => returns `false` (caller falls
 *     through to the SPA fallback).
 *   - Slug not in the registry => 404, returns `true` (does NOT fall through).
 *   - Resolved path escapes the registered folder (e.g. `..` traversal) => 404.
 *   - Resolved path is a directory => append `index.html`.
 *   - File missing => 404. File present => 200, content-type by extension,
 *     streamed body, no-cache response headers.
 *
 * Returns `true` if the request was handled (any 2xx/4xx response written),
 * `false` only on prefix mismatch.
 */
export async function serveStaticHostRoute(req: http.IncomingMessage, res: http.ServerResponse, registry: StaticHostRegistry, embedded = false): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  let pathname: string;
  try {
    pathname = new URL(req.url ?? '', 'http://x').pathname;
  } catch {
    return false;
  }

  // `/s/<slug>` (no trailing slash) — redirect to the canonical form so the
  // browser resolves relative asset URLs against `/s/<slug>/`.
  const noSlashMatch = PREFIX_NO_SLASH_RE.exec(pathname);
  if (noSlashMatch) {
    const [, slug] = noSlashMatch;
    if (!registry.lookup(slug)) {
      send404(res);
      return true;
    }
    res.writeHead(301, { Location: `/s/${slug}/`, 'Cache-Control': 'no-cache, no-store, must-revalidate' });
    res.end();
    return true;
  }

  const m = PREFIX_RE.exec(pathname);
  if (!m) {
    return false;
  }
  const [, slug, rawRemainder = ''] = m;

  const reg = registry.lookup(slug);
  if (!reg) {
    send404(res);
    return true;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRemainder);
  } catch {
    send404(res);
    return true;
  }

  // Defence-in-depth: reject any decoded path containing backslash, NUL,
  // or `..` segments before resolving.
  if (decoded.includes('\\') || decoded.includes('\u0000')) {
    send404(res);
    return true;
  }
  const segments = decoded.split('/');
  if (segments.some((s) => s === '..')) {
    send404(res);
    return true;
  }

  const folderPath = reg.folderPath;
  let resolved = path.resolve(folderPath, decoded);
  if (resolved !== folderPath && !resolved.startsWith(folderPath + path.sep)) {
    send404(res);
    return true;
  }

  let st;
  try {
    st = await stat(resolved);
  } catch {
    send404(res);
    return true;
  }

  if (st.isDirectory()) {
    resolved = path.join(resolved, 'index.html');
    try {
      st = await stat(resolved);
    } catch {
      send404(res);
      return true;
    }
  }

  if (!st.isFile()) {
    send404(res);
    return true;
  }

  // Symlink containment: stat()/createReadStream() follow symlinks, so a symlink
  // INSIDE the bundle could point outside it (the `..` and path.resolve checks
  // above are lexical and cannot see this). Resolve symlinks on both the target
  // and the registered folder and require the real target to stay within.
  try {
    const [realTarget, realFolder] = await Promise.all([realpath(resolved), resolveRealFolder(reg)]);
    if (realTarget !== realFolder && !realTarget.startsWith(realFolder + path.sep)) {
      send404(res);
      return true;
    }
  } catch {
    send404(res);
    return true;
  }

  const ext = path.extname(resolved).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const svgPolicy = svgScriptPolicy(mime);
  const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const compressible = isCompressibleMime(mime);
  const encoding = compressible && st.size >= COMPRESS_MIN_BYTES ? negotiateEncoding(req) : null;
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': mime,
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    ETag: etag,
    // The policies intersect. 'self' alone can allow same-origin WebSockets.
    // Embedded reports get an opaque origin and cannot install workers.
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': [
      ...(embedded ? ["sandbox allow-scripts; worker-src 'none'; connect-src 'none'"] : []),
      'connect-src http: https:',
      "default-src 'self' data: blob:; script-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; style-src 'self' data: blob: 'unsafe-inline'; connect-src 'self'; form-action 'self'",
      ...(svgPolicy ? [svgPolicy] : []),
    ],
  };
  if (compressible) {
    headers.Vary = 'Accept-Encoding';
  }

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }

  if (encoding) {
    headers['Content-Encoding'] = encoding;
  } else {
    headers['Content-Length'] = String(st.size);
  }

  res.writeHead(200, headers);

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  // Stream errors AFTER `writeHead(200)` cannot be turned into a 5xx — headers
  // are already on the wire. Destroy the response and resolve cleanly so the
  // rejection does not bubble out of the async request handler as an
  // unhandled rejection.
  await new Promise<void>((resolvePromise) => {
    const stream = createReadStream(resolved);
    const compressor = encoding === 'br' ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }) : encoding === 'gzip' ? createGzip() : null;
    const fail = (err: unknown) => {
      console.warn('[static-host] stream error while serving', resolved, err);
      stream.destroy();
      compressor?.destroy();
      try {
        res.destroy();
      } catch {
        // ignore
      }
      resolvePromise();
    };
    stream.on('error', fail);
    if (compressor) {
      compressor.on('error', fail);
      compressor.on('end', resolvePromise);
    } else {
      stream.on('end', resolvePromise);
    }
    res.on('close', () => {
      stream.destroy();
      compressor?.destroy();
      resolvePromise();
    });
    if (compressor) {
      stream.pipe(compressor).pipe(res);
    } else {
      stream.pipe(res);
    }
  });
  return true;
}
