import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { serverId } from './config.js';
import { Control } from './control.js';
import { QueueLink } from './queue-link.js';
import type { ServeQueue } from './queue-link.js';
import { Topology } from './topology.js';
import type { Reply } from './wire.js';

async function listen() {
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  onTestFinished(() => listener.close());
  return { listener, url: `http://127.0.0.1:${(listener.address() as AddressInfo).port}` };
}

async function network() {
  const root = mkdtempSync(join(tmpdir(), 'queue-link-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const [home, relay, leaf] = ['home', 'relay', 'leaf'].map((name) => join(root, name));
  const [a, b, c] = [home, relay, leaf].map(serverId);
  const [ab, bc, ac] = [randomUUID(), randomUUID(), randomUUID()];
  const front = await listen();
  const remote = await listen();
  const observer = vi.fn(() => undefined);
  const connect = (topology: Topology, serve?: ServeQueue) => {
    const control = new Control(topology, observer, () => {}, undefined, serve);
    onTestFinished(() => control.transport.close());
    return control;
  };
  const topology = new Topology(
    {
      peers: [
        { id: b, token: ab, import: true },
        { id: c, token: ac, import: true },
      ],
    },
    home,
  );
  const caller = connect(topology);
  front.listener.on('connection', (socket) => caller.transport.accept(socket));
  const via = connect(
    new Topology(
      {
        peers: [
          { id: a, token: ab, url: front.url, share: 'everything', allowMessages: false },
          { id: c, token: bc, url: remote.url, import: true },
        ],
        users: { [a]: { alex: 'relay-alex' } },
      },
      relay,
    ),
  );
  const serve = vi.fn<ServeQueue>((address, notify) => {
    notify({ type: 'connected', user: address.user });
    return {
      request: vi.fn(async (command: unknown): Promise<Reply> => ({ success: true, data: { command, ...address } })),
      close: vi.fn(),
    };
  });
  const destination = connect(
    new Topology(
      {
        peers: [
          { id: b, token: bc, share: 'local', shareManager: true, allowReshare: true },
          { id: a, token: ac, share: 'local', shareManager: true, url: front.url },
        ],
        users: { [a]: { alex: 'origin-alex' }, [b]: { alex: 'wrong-user' } },
      },
      leaf,
    ),
    serve,
  );
  remote.listener.on('connection', (socket) => destination.transport.accept(socket));
  const start = async () => {
    via.transport.start();
    await expect.poll(() => topology.route(c)).toEqual([a, b, c]);
  };
  return { a, b, c, topology, link: new QueueLink(topology, caller), observer, serve, start, destination };
}

it('projects a call at the origin through a relay, independently of browser watches and message access', async () => {
  const { a, b, c, topology, link, serve, observer, start } = await network();
  await start();
  expect(topology.routes()).toContain(b);
  expect(() => link.follow('alex', `${a}~other`, vi.fn())).toThrow(/native/);
  const changed = vi.fn();
  const call = link.follow('alex', 'voice', changed);
  expect(call.origins()).toEqual([c]);
  const command = { type: 'snapshot' };
  await expect(call.request(c, command)).resolves.toMatchObject({
    success: true,
    data: { command, user: 'origin-alex', origin: a, interpreterId: 'voice', shareManager: false },
  });
  expect(changed).toHaveBeenCalledWith(c, { type: 'connected', user: 'origin-alex' });
  const watch = serve.mock.results[0].value;
  await expect(call.request(c, { type: 'message' })).resolves.toMatchObject({ success: false });
  expect(watch.request).toHaveBeenCalledTimes(1);
  const second = link.follow('alex', 'voice', vi.fn());
  await second.request(c, command);
  call.close();
  await expect.poll(() => watch.close.mock.calls.length).toBe(1);
  await expect(call.request(c, command)).resolves.toMatchObject({ success: false });
  await expect(second.request(c, command)).resolves.toMatchObject({ success: true });
  second.close();
  expect(observer).not.toHaveBeenCalled();
});

it('follows a better route without replaying in-flight work or delivering retired events', async () => {
  const { a, c, topology, link, serve, start, destination } = await network();
  const changed = vi.fn();
  const call = link.follow('alex', 'voice', changed);
  expect(call.origins()).toEqual([]);
  await start();
  expect(changed).toHaveBeenCalledWith(c, undefined);
  await call.request(c, { type: 'snapshot' });
  const old = serve.mock.results[0].value;
  const waiting = Promise.withResolvers<Reply>();
  old.request.mockReturnValueOnce(waiting.promise);
  const request = call.request(c, { type: 'action' });
  await expect.poll(() => old.request.mock.calls.length).toBe(2);
  destination.transport.start();
  await expect.poll(() => topology.route(c)).toEqual([a, c]);
  await expect(request).resolves.toMatchObject({ success: false });
  waiting.resolve({ success: true });
  await expect.poll(() => old.close.mock.calls.length).toBe(1);
  serve.mock.calls[0][1]('stale');
  await expect(call.request(c, { type: 'message' })).resolves.toMatchObject({ success: true, data: { shareManager: true } });
  expect(serve.mock.results[1].value.request).toHaveBeenCalledExactlyOnceWith({ type: 'message' });
  expect(changed).not.toHaveBeenCalledWith(c, 'stale');
  destination.transport.close();
  await expect.poll(() => call.origins()).toEqual([]);
  expect(changed).toHaveBeenLastCalledWith(c, undefined);
  call.close();
});
