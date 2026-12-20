import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { attachBrowser } from './bridge.js';

async function listen() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  onTestFinished(() => {
    for (const client of server.clients) {
      client.terminate();
    }
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) {
    throw new Error('No port');
  }
  return { server, port: address.port };
}

async function setup(preview = false) {
  const stream = await listen();
  const bridge = await listen();
  const bin = await mkdtemp(join(tmpdir(), 'pimote-test-browser-'));
  const log = join(bin, 'actions');
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(bin, { recursive: true, force: true });
  });
  await writeFile(
    join(bin, 'agent-browser'),
    `#!/bin/sh
if [ "$1" = '--version' ]; then echo 'agent-browser 0.45.0'; exit; fi
[ "$AGENT_BROWSER_NAMESPACE" = 'owner' ] || exit 1
if [ "$1" = session ]; then echo '{"success":true,"data":{"sessions":["work"]}}'; exit; fi
echo "$@" >> '${log}'
case "$*" in
  '--session work --json stream status') echo '{"success":true,"data":{"enabled":true,"connected":true,"port":${stream.port}}}' ;;
  '--session work --json get cdp-url') echo '{"success":true,"data":{"cdpUrl":"ws://example.org:9222/devtools/browser/private"}}' ;;
  *) echo '{"success":true,"data":{}}' ;;
esac
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  bridge.server.on('connection', (ws, req) => attachBrowser(ws, 'owner', req.url?.slice(1) ?? '', preview));
  return {
    viewer: (name: string) => new WebSocket(`ws://127.0.0.1:${bridge.port}/${name}`),
    upstream: new Promise<WebSocket>((resolve) => {
      stream.server.once('connection', (ws, req) => {
        expect(req.url).toContain('pacing=ack');
        if (preview) {
          expect(req.url).toContain('maxFps=2');
        }
        resolve(ws);
      });
    }),
    actions: () => readFile(log, 'utf8'),
  };
}

function next(socket: WebSocket) {
  return new Promise<unknown>((resolve) => {
    socket.once('message', (data) => resolve(JSON.parse(data.toString())));
  });
}

it('keeps the preview read-only and lets it change only between thumbnail and hover rates', async () => {
  const { viewer, upstream, actions } = await setup(true);
  const client = viewer('work');
  const stream = await upstream;
  const frame = { type: 'frame', seq: 7, data: 'image', metadata: { deviceWidth: 1280, deviceHeight: 800 } };
  stream.send(JSON.stringify(frame));
  expect(await next(client)).toEqual(frame);
  for (const request of [
    { type: 'ack', seq: 7 },
    { type: 'config', maxFps: 5 },
    { type: 'config', maxFps: 2 },
  ]) {
    client.send(JSON.stringify({ ...request, pacing: 'push' }));
    expect(await next(stream)).toEqual(request);
  }
  for (const request of [
    { type: 'security_key', enabled: true },
    { type: 'config', maxFps: 0 },
    { type: 'input_mouse', eventType: 'mousePressed', x: 20, y: 40 },
    { type: 'viewport', width: 126, height: 126 },
    { type: 'reload' },
  ]) {
    client.send(JSON.stringify(request));
    expect(await next(client)).toMatchObject({ type: 'error' });
  }
  expect((await actions()).trim()).toBe('--session work --json stream status');
  client.close();
  await once(stream, 'close');
});

it('does not run named commands for a missing browser', async () => {
  const { viewer, actions } = await setup();
  await once(viewer('missing'), 'close');
  await expect(actions()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('bridges paced frames and input, not dashboard data, arbitrary commands or remote inspection endpoints', async () => {
  const { viewer, upstream, actions } = await setup();
  const client = viewer('work');
  const stream = await upstream;
  const frame = { type: 'frame', seq: 42, data: 'image', metadata: { deviceWidth: 900, deviceHeight: 600 } };
  stream.send(JSON.stringify({ type: 'command', command: 'private' }));
  stream.send(JSON.stringify({ ...frame, token: 'private' }));
  expect(await next(client)).toEqual(frame);
  client.send(JSON.stringify({ type: 'ack', seq: 42 }));
  expect(await next(stream)).toEqual({ type: 'ack', seq: 42 });
  const tab = { tabId: 't1', active: true, url: 'about:blank', title: '' };
  stream.send(JSON.stringify({ type: 'tabs', tabs: [{ ...tab, targetId: 'ABCD' }] }));
  expect(await next(client)).toEqual({ type: 'tabs', tabs: [tab] });
  for (const request of [
    { type: 'security_key', enabled: true },
    { type: 'cdp', method: 'Runtime.evaluate' },
    { type: 'navigate', url: 'file:///tmp' },
    { type: 'switch_tab', tabId: 't2' },
    { type: 'viewport', width: 100_000, height: 300 },
    { type: 'inspect', id: 1, x: 20, y: 40 },
  ]) {
    client.send(JSON.stringify(request));
    expect(await next(client)).toMatchObject({ type: 'error' });
  }
  const click = { type: 'input_mouse', eventType: 'mousePressed', x: 20, y: 40 };
  client.send(JSON.stringify({ ...click, method: 'Runtime.evaluate' }));
  expect(await next(stream)).toEqual(click);
  client.send(JSON.stringify({ type: 'viewport', width: 900, height: 600 }));
  await vi.waitFor(async () =>
    expect((await actions()).trim().split('\n')).toEqual([
      '--session work --json stream status',
      '--session work --json get cdp-url',
      '--session work --json set viewport 900 600',
    ]),
  );
  client.close();
  await once(stream, 'close');
});
