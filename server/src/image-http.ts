import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type http from 'node:http';
import { fileURLToPath } from 'node:url';
import { MAX_IMAGE_BASE64_LENGTH } from '../../shared/dist/index.js';
import { getRegisteredImage, persistImageRef, registerImage } from './image-registry.js';
import { svgScriptPolicy } from './svg-script-policy.js';

const MAX_IMAGE_BYTES = Math.floor((MAX_IMAGE_BASE64_LENGTH * 3) / 4);
const IMAGE_REF_PATTERN = /^\/i\/([a-f0-9]{64})$/;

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

async function readBoundedBody(req: http.IncomingMessage): Promise<Buffer | null> {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    return null;
  }
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  for await (const value of req) {
    const chunk = Buffer.from(value);
    length += chunk.length;
    if (length > MAX_IMAGE_BYTES) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function imageType(bytes: Buffer): string | undefined {
  const header = bytes.toString('latin1', 0, 16);
  if (header.startsWith('\u0089PNG\r\n\u001a\n')) {
    return 'image/png';
  }
  if (header.startsWith('\u00ff\u00d8\u00ff')) {
    return 'image/jpeg';
  }
  if (/^GIF8[79]a/.test(header)) {
    return 'image/gif';
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (/^ftypavi[fs]$/.test(header.slice(4, 12))) {
    return 'image/avif';
  }
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|\/?>)/.test(bytes.toString('utf8', 0, 4096))) {
    return 'image/svg+xml';
  }
  return undefined;
}

async function readFileImage(url: string) {
  try {
    const path = fileURLToPath(url);
    if (!(await stat(path)).isFile()) {
      return null;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !info.size || info.size > 32 * 1024 * 1024) {
        return null;
      }
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== info.size) {
        return null;
      }
      const mimeType = imageType(buffer);
      return mimeType ? { buffer, mimeType } : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** Handle image upload and retrieval routes. */
export async function handleImageHttpRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  let requestUrl: URL;
  try {
    requestUrl = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return false;
  }

  const { pathname } = requestUrl;
  if (req.method === 'POST' && pathname === '/api/images') {
    const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!contentType.startsWith('image/')) {
      replyJson(res, 415, { error: 'image_content_type_required' });
      return true;
    }
    const body = await readBoundedBody(req);
    if (!body) {
      replyJson(res, 413, { error: 'image_too_large' });
      return true;
    }
    const url = registerImage(contentType, body);
    if (!url) {
      replyJson(res, 400, { error: 'invalid_image' });
      return true;
    }
    try {
      if (!(await persistImageRef(url))) {
        replyJson(res, 500, { error: 'image_store_failed' });
        return true;
      }
    } catch {
      replyJson(res, 500, { error: 'image_store_failed' });
      return true;
    }
    replyJson(res, 201, { url });
    return true;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }
  const fromDisk = pathname === '/api/images/file';
  if (!fromDisk && !pathname.startsWith('/i/')) {
    return false;
  }
  const match = IMAGE_REF_PATTERN.exec(pathname);
  const image = fromDisk ? await readFileImage(requestUrl.searchParams.get('url') ?? '') : match && (await getRegisteredImage(match[1]));
  if (!image) {
    if (req.method === 'HEAD') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end();
    } else {
      replyJson(res, 404, { error: 'image_not_found' });
    }
    return true;
  }
  const svgPolicy = svgScriptPolicy(image.mimeType);
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': image.mimeType,
    'Content-Length': image.buffer.length,
    'Cache-Control': fromDisk ? 'no-store' : 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (svgPolicy) {
    headers['Content-Security-Policy'] = svgPolicy;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(image.buffer);
  }
  return true;
}
