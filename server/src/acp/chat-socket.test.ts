import { createServer } from 'node:http';
import { once, on } from 'node:events';
import { realpath } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { afterEach, expect, it } from 'vitest';
import type { AntigravityServerFrame } from '../../../shared/dist/antigravity.js';
import { createAntigravityChats } from './chat-socket.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function listen(start: NonNullable<Parameters<typeof createAntigravityChats>[3]>) {
  const folder = await realpath(process.cwd());
  const server = createServer();
  const chats = createAntigravityChats(
    '/opt/agy',
    async () => [{ path: folder, missing: false }],
    () => ({ type: 'http', name: 'pimote', url: 'http://127.0.0.1/mcp', headers: [] }),
    start,
  );
  server.on('upgrade', (req, socket, head) => chats.upgrade(req, socket, head, new URL(req.url!, 'http://localhost').searchParams.get('folder')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP address');
  }
  const host = `127.0.0.1:${address.port}`;
  cleanup.push(async () => {
    await chats.close();
    await server[Symbol.asyncDispose]();
  });
  return (path = folder, origin = `http://${host}`) => {
    const ws = new WebSocket(`ws://${host}/ws/antigravity?folder=${encodeURIComponent(path)}`, { origin });
    const frames = on(ws, 'message');
    return { ws, next: async (): Promise<AntigravityServerFrame> => JSON.parse((await frames.next()).value![0].toString()) };
  };
}

it('streams two turns over one conversation, then releases it on disconnect', async () => {
  const disposed = Promise.withResolvers<void>();
  const connect = await listen(async ({ onText, onTool }) => {
    const history: Array<string> = [];
    return {
      sessionId: 'sample',
      async prompt(text) {
        history.push(text);
        onTool?.({ id: 'docs', title: 'pimote_docs', status: 'completed' });
        onText(history.join(', '));
        return 'end_turn';
      },
      async dispose() {
        disposed.resolve();
      },
    };
  });
  const { ws, next } = connect();
  expect(await next()).toEqual({ type: 'ready', sessionId: 'sample' });
  for (const [prompt, text] of [
    ['one', 'one'],
    ['two', 'one, two'],
  ]) {
    ws.send(JSON.stringify({ type: 'prompt', text: prompt }));
    expect(await next()).toMatchObject({ type: 'tool', title: 'pimote_docs' });
    expect(await next()).toEqual({ type: 'text', text });
    expect(await next()).toEqual({ type: 'done', reason: 'end_turn' });
  }
  ws.close();
  await disposed.promise;
});

it('binds an approval to its request and denies outstanding requests on disconnect', async () => {
  const disconnected = Promise.withResolvers<boolean>();
  const connect = await listen(async ({ requestPermission }) => ({
    sessionId: 'approvals',
    async prompt() {
      const ask = () => requestPermission!({ title: 'Read guide', details: 'sessions.md' });
      if (!(await ask())) {
        throw new Error('Not allowed');
      }
      disconnected.resolve(await ask());
      return 'end_turn';
    },
    async dispose() {},
  }));
  const { ws, next } = connect();
  await next();
  ws.send(JSON.stringify({ type: 'prompt', text: 'Read two guides' }));
  const first = await next();
  if (first.type !== 'permission') {
    throw new Error('Expected an approval request');
  }
  ws.send(JSON.stringify({ type: 'permission', id: first.id, allow: true }));
  expect(await next()).toMatchObject({ type: 'permission', title: 'Read guide' });
  ws.send(JSON.stringify({ type: 'permission', id: first.id, allow: true }));
  ws.close();
  expect(await disconnected.promise).toBe(false);
});

it('refuses a folder not present in the listing', async () => {
  const connect = await listen(async () => {
    throw new Error('Unexpected session');
  });
  const { next } = connect('/not-a-listed-folder');
  expect(await next()).toEqual({ type: 'error', message: 'Choose an existing folder from the Pimote folder list.' });
});

it('does not upgrade a request from another browser origin', async () => {
  const connect = await listen(async () => {
    throw new Error('Unexpected session');
  });
  const { ws } = connect(undefined, 'https://example.invalid');
  await expect(once(ws, 'open')).rejects.toThrow();
});
