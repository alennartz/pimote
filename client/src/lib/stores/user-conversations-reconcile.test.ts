import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { reconcileUserConversations, ConnectionStore } from './connection.svelte.js';
import { createFakeWebSocket } from '../../test/fake-websocket.js';
import { createMockStorage } from '../../test/storage-fixtures.js';

const local = {
  held: { conversationId: 'held', workspacePath: '/repos/held' },
  stale: { conversationId: 'stale', workspacePath: '/repos/stale' },
};
const server = {
  held: { conversationId: 'held', workspacePath: '/repos/held' },
  fresh: { conversationId: 'fresh', workspacePath: '/repos/fresh' },
};

describe('reconcileUserConversations', () => {
  it('a fresh profile adopts the whole local seed and drops nothing', () => {
    const plan = reconcileUserConversations([local.held, local.stale], [], true);

    expect(plan.toOpen).toEqual([local.held, local.stale]);
    expect(plan.toDrop).toEqual([]);
  });

  it('a stale local seed against an existing profile drops local-only entries without opening them', () => {
    const plan = reconcileUserConversations([local.stale], [server.held], false);

    expect(plan.toOpen).toEqual([server.held]);
    expect(plan.toDrop).toEqual(['stale']);
  });

  it('server-only entries are opened against an existing profile', () => {
    const plan = reconcileUserConversations([local.held], [server.held, server.fresh], false);

    expect(plan.toOpen).toEqual([server.fresh]);
    expect(plan.toDrop).toEqual([]);
  });

  it('mixed overlap partitions exactly under a fresh profile', () => {
    const current = [local.held, local.stale];
    const truth = [server.held, server.fresh];

    const plan = reconcileUserConversations(current, truth, true);

    // The union of both sets, each conversation exactly once.
    expect(plan.toOpen.map((s) => s.conversationId).sort()).toEqual(['fresh', 'held', 'stale']);
    expect(plan.toDrop).toEqual([]);
  });

  it('mixed overlap partitions exactly against an existing profile', () => {
    const current = [local.held, local.stale];
    const truth = [server.held, server.fresh];

    const plan = reconcileUserConversations(current, truth, false);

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

describe('user_conversations_changed — one-time local mirror clear', () => {
  // Runs alone in this file: the module-level clear flag is one-shot per page.
  it('clears pimote:activeConversations on the first event and never touches it again', () => {
    const remote = { conversationId: 'office~held', workspacePath: '/.pimote/office/repos/held' };
    localStorage.setItem('pimote:activeConversations', JSON.stringify([local.held, remote]));

    const c = new ConnectionStore();
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({ data: JSON.stringify({ type: 'server_capabilities', serverId: 'home', voice: false, tagSnippets: [] }) });
    ws.onmessage!({ data: JSON.stringify({ type: 'user_conversations_changed', conversations: [], fresh: true }) });
    expect([...c.subscribedConversations.keys()]).toEqual(['home~held', 'office~held']);
    expect(localStorage.getItem('pimote:activeConversations')).toBeNull();

    // A value written after the clear survives the next event: no re-read,
    // no re-write.
    localStorage.setItem('pimote:activeConversations', 'kept');
    ws.onmessage!({ data: JSON.stringify({ type: 'user_conversations_changed', conversations: [], fresh: false }) });
    expect(localStorage.getItem('pimote:activeConversations')).toBe('kept');

    c.disconnect();
  });
});

describe('user_conversations_changed — user conversation facts', () => {
  it('hands the order, the selection and the epoch to the facts consumer', () => {
    const c = new ConnectionStore();
    const seen: Array<{ order: ReadonlyArray<string>; selectedConversationId: string | null; orderVersion: number }> = [];
    c.onUserConversationFacts = (facts) => seen.push({ ...facts });
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({
      data: JSON.stringify({
        type: 'user_conversations_changed',
        conversations: [server.fresh, server.held],
        order: [server.held.conversationId, server.fresh.conversationId],
        selectedConversationId: server.fresh.conversationId,
        orderVersion: 6,
        fresh: false,
      }),
    });

    expect(seen).toEqual([{ order: ['held', 'fresh'], selectedConversationId: 'fresh', orderVersion: 6 }]);
    c.disconnect();
  });

  it('delivers the facts after the reconcile adopted the conversations they name', () => {
    const c = new ConnectionStore();
    let subscribedAtDelivery: Array<string> = [];
    c.onUserConversationFacts = () => {
      subscribedAtDelivery = [...c.subscribedConversations.keys()];
    };
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({
      data: JSON.stringify({
        type: 'user_conversations_changed',
        conversations: [server.fresh],
        order: [server.fresh.conversationId],
        selectedConversationId: server.fresh.conversationId,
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
    c.onUserConversationFacts = (facts) => seen.push({ ...facts });
    c.connect();
    const ws = instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({ data: JSON.stringify({ type: 'user_conversations_changed', conversations: [server.held], fresh: false }) });

    expect(seen).toEqual([{ order: [], selectedConversationId: null, orderVersion: 0 }]);
    c.disconnect();
  });
});
