import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { expect, it, onTestFinished } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { Streams } from './streams.js';

type Incoming = (stream: Duplex, path: ReadonlyArray<string>) => void;

async function link(incoming: Incoming, reverse: Incoming = (stream) => stream.destroy()) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const connection = once(server, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await once(client, 'open');
  const [peer] = (await connection) as [WebSocket];
  onTestFinished(() => {
    client.terminate();
    peer.terminate();
    server.close();
  });
  return { client, peer, dialer: new Streams(client, true, reverse), listener: new Streams(peer, false, incoming) };
}

it('carries HTTP and an independent reverse WebSocket upgrade alongside text control messages', async () => {
  const origin = http.createServer((req, res) => req.pipe(res));
  const reverse = http.createServer();
  const sockets = new WebSocketServer({ noServer: true });
  reverse.on('upgrade', (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (body, binary) => ws.send(body, { binary }));
    });
  });
  const { dialer, listener, client, peer } = await link(
    (stream) => origin.emit('connection', stream),
    (stream) => reverse.emit('connection', stream),
  );
  const text = Promise.withResolvers<string>();
  peer.on('message', (raw, binary) => {
    if (!binary) {
      text.resolve(raw.toString());
    }
  });
  const post = http.request({ method: 'POST', createConnection: () => dialer.open(['a', 'b']) });
  const response = once(post, 'response').then(([res]) => buffer(res));
  const body = Buffer.alloc(2 * 1024 * 1024, 0xab);
  post.end(body);
  const ws = new WebSocket('ws://localhost/example', {
    createConnection: () => (listener.open(['b', 'a']) as Socket).setTimeout(2000),
  });
  client.send('control');
  await once(ws, 'open');
  const echo = once(ws, 'message');
  ws.send(body);
  const [bytes, binary] = await echo;
  expect(binary).toBe(true);
  expect(bytes.equals(body)).toBe(true);
  expect((await response).equals(body)).toBe(true);
  expect(await text.promise).toBe('control');
  ws.close(1000);
  const [code] = await once(ws, 'close');
  expect(code).toBe(1000);
});

it('stops a large sender behind an unread stream without blocking siblings, then resumes and half-closes', async () => {
  const slow = Promise.withResolvers<Duplex>();
  const path = ['a', 'b', 'c'];
  const { dialer } = await link((stream, route) => {
    if (route.join('/') === path.join('/')) {
      slow.resolve(stream);
    } else {
      stream.pipe(stream);
    }
  });
  const sender = dialer.open(path);
  const payload = Buffer.alloc(2 * 1024 * 1024, 0xff);
  sender.end(payload);
  const receiver = await slow.promise;
  await once(receiver, 'readable');
  const sibling = dialer.open(['a', 'b']);
  sibling.end(payload);
  expect((await buffer(sibling)).equals(payload)).toBe(true);
  expect(receiver.readableLength).toBeLessThan(payload.length);
  expect(sender.writableFinished).toBe(false);
  expect((await buffer(receiver.iterator({ destroyOnReturn: false }))).equals(payload)).toBe(true);
  receiver.end('done');
  expect((await buffer(sender)).toString()).toBe('done');
});

it('propagates HTTP timeouts to an unresponsive tunnel endpoint', async () => {
  const cancelled = Promise.withResolvers<void>();
  const { dialer } = await link((stream) => stream.once('close', cancelled.resolve));
  const request = http.get({ createConnection: () => dialer.open(['a', 'b']) });
  const failure = once(request, 'error');
  request.setTimeout(50, () => request.destroy(new Error('Peer timed out')));
  const [error] = await failure;
  expect(error.message).toBe('Peer timed out');
  await cancelled.promise;
});

it('cancels blocked writes on reset or link loss and rejects new streams on a dead link', async () => {
  const { dialer, peer } = await link((stream, [action]) => {
    stream.once('readable', () => {
      if (action === 'reset') {
        stream.destroy();
      } else {
        peer.terminate();
      }
    });
  });
  for (const action of ['reset', 'disconnect']) {
    const sender = dialer.open([action]);
    const write = Promise.withResolvers<Error | null | undefined>();
    const failure = once(sender, 'error');
    sender.write(Buffer.alloc(1024 * 1024), write.resolve);
    expect(await write.promise).toBeInstanceOf(Error);
    await failure;
    expect(sender.destroyed).toBe(true);
  }
  expect(() => dialer.open(['offline'])).toThrow(/offline/);
});
