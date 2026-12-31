import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, win32 } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/dist/index.js';
import { sameOrigin } from './browser/sockets.js';
import { localConversationId, originOf } from './federation/identity.js';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function reply(res: ServerResponse, status: number, body: { error: string } | { path: string }): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
  return true;
}

export function rejectInvalidAttachment(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.headers.origin !== undefined && !sameOrigin(req)) {
    return reply(res, 403, { error: 'invalid_origin' });
  }
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream') {
    return reply(res, 415, { error: 'octet_stream_required' });
  }
  if (Number(req.headers['content-length']) > MAX_ATTACHMENT_BYTES) {
    return reply(res, 413, { error: 'attachment_too_large' });
  }
  return false;
}

function safeName(name: string): string {
  const base = win32
    .basename(name)
    .trim()
    .replaceAll(/[^\p{L}\p{M}\p{N} ._-]/gu, '_');
  if (!base || base === '.' || base === '..') {
    return '';
  }
  if (Buffer.byteLength(base) <= 255) {
    return base;
  }
  const suffix = extname(base);
  const prefix = base.slice(0, 64).replace(/\p{Surrogate}$/u, '');
  return prefix + (Buffer.byteLength(suffix) <= 63 ? suffix : '');
}

async function prune(root: string, cutoff: number) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (entry.isDirectory() && match && Number(match[1]) < cutoff) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

const TOO_LARGE = new Error('attachment_too_large');

async function* boundedBody(req: IncomingMessage) {
  // Leave the HTTP socket open on overflow so the client still receives the 413.
  const chunks: AsyncIterable<Buffer> = req.iterator({ destroyOnReturn: false });
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw TOO_LARGE;
    }
    yield chunk;
  }
}

async function store(req: IncomingMessage, name: string): Promise<string> {
  const cache = process.env.XDG_CACHE_HOME;
  const root = join(cache && isAbsolute(cache) ? cache : join(homedir(), '.cache'), 'pimote', 'attachments');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const now = Date.now();
  void prune(root, now - RETENTION_MS).catch((error: unknown) => console.warn('[pimote] Attachment cleanup failed:', error));
  const dir = await mkdtemp(join(root, `${now}-`));
  const path = join(dir, name);
  try {
    await writeFile(path, boundedBody(req), { flag: 'wx', mode: 0o600 });
    return path;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function handleAttachmentHttpRoute(req: IncomingMessage, res: ServerResponse, localId: string): Promise<boolean> {
  if (req.url?.split('?', 1)[0] !== '/api/attachments') {
    return false;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return true;
  }
  if (rejectInvalidAttachment(req, res)) {
    return true;
  }
  const query = new URL(req.url, 'http://localhost').searchParams;
  const conversationId = query.get('conversationId');
  if (conversationId !== null) {
    const origin = originOf(conversationId);
    if (origin && origin !== localId) {
      return reply(res, 503, { error: 'attachment_origin_unavailable' });
    }
    try {
      localConversationId(localId, conversationId);
    } catch {
      return reply(res, 400, { error: 'invalid_conversation_id' });
    }
  }
  const name = safeName(query.get('name') ?? '');
  if (!name) {
    return reply(res, 400, { error: 'invalid_attachment_name' });
  }
  try {
    return reply(res, 201, { path: await store(req, name) });
  } catch (error) {
    if (error === TOO_LARGE) {
      return reply(res, 413, { error: 'attachment_too_large' });
    }
    if (!req.destroyed || req.complete) {
      console.error('[pimote] Attachment upload failed:', error);
    }
    return reply(res, 500, { error: 'attachment_store_failed' });
  }
}
