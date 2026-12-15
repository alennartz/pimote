import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { ServerAccess } from './server-access.js';

it('does not signal readiness or restore clients while the Apps catalog is loading', () => {
  const access = new ServerAccess({ publish: vi.fn(), verify: () => false, release: vi.fn() }, false);
  const req = new IncomingMessage(new Socket());
  req.url = '/health';
  const res = new ServerResponse(req);
  expect(access.allowRequest(req, res)).toBe(false);
  expect(res.statusCode).toBe(503);
  expect(access.allowUpgrade(req)).toBe(false);
  access.publish(3000);
  expect(access.allowRequest(req, new ServerResponse(req))).toBe(true);
  expect(access.allowUpgrade(req)).toBe(true);
});

describe('standalone WebSocket admission', () => {
  const access = new ServerAccess({ publish: vi.fn(), verify: () => false, release: vi.fn() }, false);
  access.publish(3000);

  it.each([
    ['localhost:3000', undefined], // Native Android
    ['localhost:5173', 'http://localhost:5173'], // Vite proxy
    ['IDE.example.org', 'https://ide.example.org'], // TLS-terminating proxy
    ['ide.example.org:8443', 'https://ide.example.org:8443'],
    ['[::1]:3000', 'http://[::1]:3000'],
    ['ide.example.org:443', 'https://ide.example.org'],
    ['ide.example.org', 'https://ide.example.org:443'],
    ['ide.example.org:80', 'http://ide.example.org'],
  ])('allows Host %s with Origin %s', (host, origin) => {
    const req = new IncomingMessage(new Socket());
    req.headers = { host, origin };
    expect(access.allowUpgrade(req)).toBe(true);
  });

  it.each([
    ['localhost:3000', 'https://foreign.example'],
    ['localhost:3000', 'http://localhost:5173'],
    ['ide.example.org', 'https://ide.example.org:8443'],
    ['ide.example.org:443', 'http://ide.example.org'],
    ['localhost:3000', 'null'],
    ['localhost:3000', ''],
    ['localhost:3000', 'file://localhost:3000'],
    ['localhost:3000', 'http://foreign.example@localhost:3000'],
    ['localhost:3000', 'http://localhost:3000/path'],
    [undefined, 'http://localhost:3000'],
  ])('denies Host %s with Origin %s', (host, origin) => {
    const req = new IncomingMessage(new Socket());
    req.headers = { host, origin, 'x-forwarded-host': 'foreign.example' };
    expect(access.allowUpgrade(req)).toBe(false);
  });
});
