import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { reconcileUserSessions, ConnectionStore } from './connection.svelte.js';
import { createFakeWebSocket } from '../../test/fake-websocket.js';
import { createMockStorage } from '../../test/storage-fixtures.js';

const local = {
  held: { sessionId: 'held', workspacePath: '/repos/held' },
  stale: { sessionId: 'stale', workspacePath: '/repos/stale' },
};
const server = {
  held: { sessionId: 'held', workspacePath: '/repos/held' },
  fresh: { sessionId: 'fresh', workspacePath: '/repos/fresh' },
};

describe('reconcileUserSessions', () => {
  it('a fresh profile adopts the whole local seed and drops nothing', () => {
    const plan = reconcileUserSessions([local.held, local.stale], [], true);

    expect(plan.toOpen).toEqual([local.held, local.stale]);
    expect(plan.toDrop).toEqual([]);
  });

  it('a stale local seed against an existing profile drops local-only entries without opening them', () => {
    const plan = reconcileUserSessions([local.stale], [server.held], false);

    expect(plan.toOpen).toEqual([server.held]);
    expect(plan.toDrop).toEqual(['stale']);
  });

  it('server-only entries are opened against an existing profile', () => {
    const plan = reconcileUserSessions([local.held], [server.held, server.fresh], false);

    expect(plan.toOpen).toEqual([server.fresh]);
    expect(plan.toDrop).toEqual([]);
  });

  it('mixed overlap partitions exactly under a fresh profile', () => {
    const current = [local.held, local.stale];
    const truth = [server.held, server.fresh];

    const plan = reconcileUserSessions(current, truth, true);

    // The union of both sets, each session exactly once.
    expect(plan.toOpen.map((s) => s.sessionId).sort()).toEqual(['fresh', 'held', 'stale']);
    expect(plan.toDrop).toEqual([]);
  });

  it('mixed overlap partitions exactly against an existing profile', () => {
    const current = [local.held, local.stale];
    const truth = [server.held, server.fresh];

    const plan = reconcileUserSessions(current, truth, false);

    expect(plan.toOpen).toEqual([server.fresh]);
    expect(plan.toDrop).toEqual(['stale']);
  });
});

const FakeWebSocket = createFakeWebSocket();
const { instances } = FakeWebSocket;

beforeEach(() => {
  instances.length = 0;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('localStorage', createMockStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('user_sessions_changed — one-time local mirror clear', () => {
  // Runs alone in this file: the module-level clear flag is one-shot per page.
  it('clears pimote:activeSessions on the first event and never touches it again', () => {
    const remote = { sessionId: 'office~held', workspacePath: '/.pimote/office/repos/held' };
    localStorage.setItem('pimote:activeSessions', JSON.stringify([local.held, remote]));

    const c = new ConnectionStore();
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({ data: JSON.stringify({ type: 'server_capabilities', serverId: 'home', voice: false, tagSnippets: [] }) });
    ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions: [], fresh: true }) });
    expect([...c.subscribedSessions.keys()]).toEqual(['home~held', 'office~held']);
    expect(localStorage.getItem('pimote:activeSessions')).toBeNull();

    // A value written after the clear survives the next event: no re-read,
    // no re-write.
    localStorage.setItem('pimote:activeSessions', 'kept');
    ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions: [], fresh: false }) });
    expect(localStorage.getItem('pimote:activeSessions')).toBe('kept');

    c.disconnect();
  });
});

describe('user_sessions_changed — user session facts', () => {
  it('hands the order, the selection and the epoch to the facts consumer', () => {
    const c = new ConnectionStore();
    const seen: Array<{ order: ReadonlyArray<string>; selectedSessionId: string | null; orderVersion: number }> = [];
    c.onUserSessionFacts = (facts) => seen.push({ ...facts });
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({
      data: JSON.stringify({
        type: 'user_sessions_changed',
        sessions: [server.fresh, server.held],
        order: [server.held.sessionId, server.fresh.sessionId],
        selectedSessionId: server.fresh.sessionId,
        orderVersion: 6,
        fresh: false,
      }),
    });

    expect(seen).toEqual([{ order: ['held', 'fresh'], selectedSessionId: 'fresh', orderVersion: 6 }]);
    c.disconnect();
  });

  it('delivers the facts after the reconcile adopted the sessions they name', () => {
    const c = new ConnectionStore();
    let subscribedAtDelivery: Array<string> = [];
    c.onUserSessionFacts = () => {
      subscribedAtDelivery = [...c.subscribedSessions.keys()];
    };
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({
      data: JSON.stringify({
        type: 'user_sessions_changed',
        sessions: [server.fresh],
        order: [server.fresh.sessionId],
        selectedSessionId: server.fresh.sessionId,
        orderVersion: 1,
        fresh: false,
      }),
    });

    expect(subscribedAtDelivery).toEqual(['fresh']);
    c.disconnect();
  });

  it('tolerates an event from a server that carries no order or selection', () => {
    const c = new ConnectionStore();
    const seen: Array<unknown> = [];
    c.onUserSessionFacts = (facts) => seen.push({ ...facts });
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions: [server.held], fresh: false }) });

    expect(seen).toEqual([{ order: [], selectedSessionId: null, orderVersion: 0 }]);
    c.disconnect();
  });
});
