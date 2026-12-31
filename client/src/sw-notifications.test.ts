import { afterEach, expect, it, vi } from 'vitest';
import type { NotificationStateEvent, PendingNotification } from '@pimote/shared';

vi.mock('workbox-core', () => ({ clientsClaim: () => undefined }));

interface Displayed extends NotificationOptions {
  title: string;
  close(): void;
}

function browser({ shown = new Map<string, Displayed>(), saved = new Map<string, Response>(), platform = 'Chrome' } = {}) {
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (key: string) => saved.get(key)?.clone(),
      put: async (key: string, value: Response) => saved.set(key, value),
    }),
  });
  const client = { id: 'window', focused: false, visibilityState: 'visible', postMessage: vi.fn(), focus: async () => undefined };
  const clients = [client];
  const matchAll = vi.fn(async () => clients);
  const openWindow = vi.fn(async (_url: string) => null);
  const showNotification = vi.fn(async (title: string, options: NotificationOptions) => {
    const tag = options.tag ?? '';
    const item = {
      ...options,
      title,
      close: () => {
        if (shown.get(tag) === item) {
          shown.delete(tag);
        }
      },
    };
    shown.set(tag, item);
  });
  const worker = Object.assign(new EventTarget(), {
    navigator: { userAgent: platform },
    skipWaiting: async () => undefined,
    registration: { showNotification, getNotifications: async () => [...shown.values()] },
    clients: { matchAll, openWindow },
  });
  vi.stubGlobal('self', worker);
  function dispatch(type: string, fields: { data: unknown; source?: typeof client } | { notification: Displayed }) {
    const tasks: Array<Promise<unknown>> = [];
    worker.dispatchEvent(Object.assign(new Event(type), fields, { waitUntil: (task: Promise<unknown>) => tasks.push(task) }));
    return Promise.all(tasks);
  }
  return {
    client,
    clients,
    matchAll,
    openWindow,
    restart: async () => {
      vi.resetModules();
      const next = browser({ shown, saved, platform });
      await import('./sw.js');
      return next;
    },
    displayed: () => [...shown.values()],
    showNotification,
    push: (payload: unknown) => dispatch('push', { data: { json: () => payload } }),
    message: (data: unknown, source = client) => dispatch('message', { data, source }),
    activate: () => dispatch('activate', { data: null }),
    click: (notification: Displayed) => dispatch('notificationclick', { notification }),
  };
}

function idle(conversationId: string, notificationId: number) {
  return { reason: 'idle' as const, user: 'alice', workspacePath: '/app', workspaceName: 'App', conversationName: `Work ${conversationId}`, conversationId, notificationId };
}

function state(version: number, pending: Array<PendingNotification> = [], user = 'alice'): NotificationStateEvent {
  return { type: 'notification_state', user, version, pending };
}

function viewing(conversationId: string) {
  return { type: 'focus_state', user: 'alice', viewedConversationId: conversationId, hasFocus: true, connectionReady: true, subscribedConversationIds: [conversationId] };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('serializes pushes and snapshots, clearing only this user’s acknowledged items through the snapshot version', async () => {
  const app = browser();
  await import('./sw.js');
  await Promise.all([
    app.push(idle('old', 1)),
    app.push({ ...idle('old', 1), user: 'bob' }),
    app.push(idle('new', 4)),
    app.message(state(3, [idle('pending', 2)])),
    app.push(idle('pending', 2)),
    app.push(idle('old', 1)),
  ]);
  expect(
    app
      .displayed()
      .map((n) => n.title)
      .sort(),
  ).toEqual(['Work new', 'Work old', 'Work pending']);
  await app.message(state(5));
  expect(app.displayed()).toMatchObject([{ data: { user: 'bob' } }]);
});

it('remembers acknowledgements across worker restarts and ignores older snapshots and delayed pushes', async () => {
  const first = browser();
  await import('./sw.js');
  await first.message(state(5));
  const next = await first.restart();
  await next.message(state(4, [idle('old', 3)]));
  await next.push(idle('old', 3));
  expect(next.displayed()).toEqual([]);
  await next.push(idle('old', 6));
  expect(next.displayed()).toMatchObject([{ data: { notificationId: 6 } }]);
});

it('never repopulates the tray from pending state after a local dismissal', async () => {
  const app = browser();
  await import('./sw.js');
  const push = idle('unread', 1);
  await app.push(push);
  app.displayed()[0].close();
  await app.message(state(2, [push]));
  const next = await app.restart();
  await next.push(push);
  expect(next.displayed()).toEqual([]);
});

it('keeps questions and files independently actionable alongside the latest completion', async () => {
  const app = browser();
  await import('./sw.js');
  const question = { ...idle('s', 2), reason: 'interaction' as const, interaction: { method: 'input', title: 'Which file?' } };
  const file = { ...idle('s', 3), reason: 'download' as const, download: { downloadId: 'id', filename: 'notes.md', sizeBytes: 12 } };
  const latest = idle('s', 4);
  await app.push(idle('s', 1));
  await app.push(question);
  await app.push(file);
  await app.push(latest);
  await app.push(idle('s', 1));
  expect(app.displayed()).toHaveLength(3);
  expect(app.displayed()).toContainEqual(expect.objectContaining({ body: 'Which file?' }));
  await app.message(state(5, [file, latest]));
  expect(app.displayed()).toMatchObject([{ silent: true, data: { notificationId: 4 } }, { data: { openDownloads: true } }]);
  await app.message(state(6, [latest]));
  expect(app.displayed()).toMatchObject([{ data: { notificationId: 4 } }]);
});

it('removes obsolete text immediately, even if the replacement is delayed or suppressed', async () => {
  const app = browser();
  await import('./sw.js');
  await app.push(idle('s', 1));
  await app.message(state(3, [idle('s', 2)]));
  expect(app.displayed()).toEqual([]);
  await app.push(idle('s', 2));
  expect(app.displayed()).toMatchObject([{ silent: true, data: { notificationId: 2 } }]);
  app.client.focused = true;
  await app.message(viewing('s'));
  await app.push(idle('s', 4));
  expect(app.displayed()).toEqual([]);
  const next = await app.restart();
  await next.push(idle('s', 3));
  await next.push(idle('s', 4));
  expect(next.displayed()).toEqual([]);
});

it('applies inline snapshots before delivery and preserves silent replacements in the same workspace', async () => {
  const app = browser();
  await import('./sw.js');
  await app.push(idle('a', 1));
  await app.push(idle('b', 2));
  await app.push({ ...idle('a', 3), state: { version: 4, ids: [2, 3] } });
  expect(app.displayed()).toMatchObject([{ title: 'Work b' }, { title: 'Work a', silent: true, data: { notificationId: 3 } }]);
  await app.push(idle('c', 5));
  await app.push({ ...idle('b', 6), state: { version: 7, ids: [3, 5, 6] } });
  expect(app.displayed()).toMatchObject([{ body: 'Work b\nWork c\nWork a', silent: true }]);
  await app.push({ ...idle('x', 8), state: { version: 9, ids: [] } });
  expect(app.displayed()).toEqual([]);
  const next = await app.restart();
  await next.push({ ...idle('c', 5), state: { version: 7, ids: [3, 5, 6] } });
  await next.push({ ...idle('x', 8), user: 'bob' });
  expect(next.displayed()).toMatchObject([{ data: { user: 'bob' } }]);
});

it('drops a push if a newer snapshot clears it while the worker locates a target window', async () => {
  const app = browser();
  await import('./sw.js');
  const lookup = Promise.withResolvers<typeof app.clients>();
  const started = Promise.withResolvers<void>();
  app.matchAll.mockImplementationOnce(() => {
    started.resolve();
    return lookup.promise;
  });
  const push = app.push({ ...idle('a', 1), state: { version: 2, ids: [1] } });
  await started.promise;
  const cleared = app.message(state(3));
  lookup.resolve(app.clients);
  await Promise.all([push, cleared]);
  expect(app.showNotification).not.toHaveBeenCalled();
  expect(app.client.postMessage).not.toHaveBeenCalled();
});

it('rejects late deliveries by reason and explicit expiry, but still applies their snapshots', async () => {
  const app = browser();
  await import('./sw.js');
  const now = Date.now();
  const minute = 60_000;
  const question = { ...idle('q', 2), reason: 'interaction', interaction: { method: 'input', title: 'Which file?' } };
  await app.push({ ...question, sentAt: now - 20 * minute });
  await app.push({ ...question, notificationId: 3, sentAt: now - 31 * minute });
  await app.push({ ...idle('idle', 4), sentAt: now - 11 * minute });
  await app.push(idle('legacy', now - 11 * minute));
  await app.push({ ...idle('file', 5), reason: 'download', download: { downloadId: 'file', filename: 'notes.md', sizeBytes: 12 }, sentAt: now - 11 * minute });
  expect(app.displayed()).toMatchObject([{ body: 'Which file?' }]);
  await app.push({ ...question, notificationId: 6, sentAt: now, expiresAt: now, state: { version: 7, ids: [6] } });
  expect(app.displayed()).toEqual([]);
});

it('retires older text on a delayed replacement without a snapshot, leaving other conversations alone', async () => {
  const app = browser();
  await import('./sw.js');
  await app.push(idle('a', 1));
  await app.push(idle('b', 2));
  await app.push({ ...idle('a', 3), sentAt: Date.now() - 11 * 60_000 });
  expect(app.displayed()).toMatchObject([{ title: 'Work b' }]);
});

it('prunes expired grouped and standalone alerts on worker wake, without aging out still-actionable cards at the delivery deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const app = browser();
  await import('./sw.js');
  const sentAt = Date.now();
  const hour = 3_600_000;
  await app.push({ ...idle('a', 1), sentAt });
  await app.push({ ...idle('b', 2), sentAt });
  await app.push({ ...idle('c', 3), sentAt, expiresAt: sentAt + hour });
  await app.push({ ...idle('q', 4), reason: 'interaction', interaction: { method: 'input', title: 'Answer?' }, sentAt });
  expect(app.displayed()).toHaveLength(2);
  vi.setSystemTime(sentAt + hour);
  const next = await app.restart();
  await next.activate();
  expect(next.displayed()).toMatchObject([{ body: 'Answer?' }, { title: 'Work b', silent: true }, { title: 'Work a', silent: true }]);
  vi.setSystemTime(sentAt + 2 * hour);
  await next.message(viewing('a'));
  expect(next.displayed()).toMatchObject([{ body: 'Answer?' }]);
  vi.setSystemTime(sentAt + 12 * hour);
  await next.push({ ...idle('old', 5), sentAt });
  expect(next.displayed()).toEqual([]);
});

it('groups three distinct conversations only in the same workspace and user, and opens the latest remaining conversation', async () => {
  const app = browser();
  await import('./sw.js');
  const otherWorkspace = { ...idle('other', 1), workspacePath: '/other/app' };
  await app.push(otherWorkspace);
  await app.push({ ...idle('someone', 2), user: 'bob' });
  const a = idle('a', 3);
  const b = idle('b', 4);
  const c = idle('c', 5);
  await app.push(a);
  await app.push(b);
  expect(app.displayed()).toHaveLength(4);
  await app.push(c);
  expect(app.displayed()).toHaveLength(3);
  await app.push(idle('d', 7));
  await app.push(idle('a', 6));
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'App — 4 conversations updated', body: 'Work d\nWork a\nWork c\nand 1 more' }));
  await app.message(state(8, [otherWorkspace, idle('a', 6), b, c]));
  const summary = app.displayed().find((entry) => entry.title === 'App — 3 conversations updated');
  expect(summary).toMatchObject({ silent: true, body: 'Work a\nWork c\nWork b' });
  await app.click(summary!);
  expect(app.client.postMessage).toHaveBeenCalledWith({ type: 'notification_click', user: 'alice', conversationId: 'a', workspacePath: '/app' });
  expect(app.displayed()).toHaveLength(4);
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'Work b', silent: true }));
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'Work c', silent: true }));
});

it('does not resurrect cleared conversations or replace newer pushes when a click on an old summary arrives late', async () => {
  const app = browser();
  await import('./sw.js');
  const entries = ['a', 'b', 'c', 'd'].map((id, index) => idle(id, index + 1));
  for (const entry of entries) {
    await app.push(entry);
  }
  const old = app.displayed()[0];
  await Promise.all([app.message(state(5, entries.slice(1))), app.push(idle('e', 6)), app.click(old)]);
  expect(app.displayed()).toMatchObject([{ body: 'Work e\nWork c\nWork b', silent: true }]);
  expect(app.client.postMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'd' }));
  await app.message(state(7));
  const next = await app.restart();
  await next.click(old);
  expect(next.client.postMessage).not.toHaveBeenCalled();
});

it('silently dissolves a summary on acknowledgement and never groups locally dismissed conversations again', async () => {
  const app = browser();
  await import('./sw.js');
  const entries = ['a', 'b', 'c'].map((id, index) => idle(id, index + 1));
  for (const entry of entries) {
    await app.push(entry);
  }
  await app.message(state(4, entries.slice(0, 2)));
  expect(app.displayed()).toMatchObject([
    { title: 'Work b', silent: true },
    { title: 'Work a', silent: true },
  ]);
  await app.push(idle('d', 5));
  expect(app.displayed()).toHaveLength(1);
  app.displayed()[0].close();
  await app.message(state(6, [...entries.slice(0, 2), idle('d', 5)]));
  await app.push(idle('e', 7));
  expect(app.displayed()).toMatchObject([{ title: 'Work e' }]);
});

it('ignores an expired click on wake but routes a fresh summary target even if another member expired', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const app = browser();
  await import('./sw.js');
  const end = Date.now() + 1000;
  await app.push({ ...idle('a', 1), expiresAt: end });
  await app.push(idle('b', 2));
  await app.push(idle('c', 3));
  await app.push({ ...idle('q', 4), reason: 'interaction', expiresAt: end, interaction: { method: 'input', title: 'Which file?' } });
  const [summary, question] = app.displayed();
  const next = await app.restart();
  vi.setSystemTime(end);
  await next.click(question);
  expect(next.client.postMessage).not.toHaveBeenCalled();
  await next.click(summary);
  expect(next.client.postMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'c' }));
  expect(next.displayed()).toMatchObject([{ title: 'Work b' }]);
});

it('routes clicks to the owning profile or opens a guarded intent without sending it to a different profile', async () => {
  const app = browser();
  await import('./sw.js');
  app.client.focused = true;
  await app.message({ ...viewing('s'), user: 'bob' });
  const owner = { ...app.client, id: 'owner', focused: false, postMessage: vi.fn() };
  app.clients.push(owner);
  await app.message({ ...viewing('s'), hasFocus: false }, owner);
  await app.push(idle('s', 1));
  await app.click(app.displayed()[0]);
  expect(owner.postMessage).toHaveBeenCalledWith({ type: 'notification_click', user: 'alice', conversationId: 's', workspacePath: '/app' });
  app.clients.pop();
  await app.push(idle('s', 2));
  await app.click(app.displayed()[0]);
  expect(app.client.postMessage).not.toHaveBeenCalled();
  expect(app.openWindow).toHaveBeenCalledWith('/?notificationUser=alice');
  app.clients.pop();
  await app.push(idle('s', 3));
  await app.click(app.displayed()[0]);
  const params = new URL(app.openWindow.mock.calls.at(-1)![0], 'https://example.test').searchParams;
  expect(Object.fromEntries(params)).toEqual({ notificationUser: 'alice', conversationId: 's', workspacePath: '/app' });
});

it('does not combine focus, identity and readiness from different windows', async () => {
  const app = browser();
  await import('./sw.js');
  app.client.focused = true;
  const background = { ...app.client, id: 'background', focused: false };
  app.clients.push(background);
  await app.message(viewing('s'), background);
  const wrongViews = [{ user: 'bob' }, { viewedConversationId: 'other' }, { viewedConversationId: null }, { connectionReady: false }, { subscribedConversationIds: [] }];
  for (const [index, change] of wrongViews.entries()) {
    await app.message({ ...viewing('s'), ...change });
    await app.push(idle('s', index + 1));
    expect(app.displayed()).toMatchObject([{ data: { notificationId: index + 1 } }]);
  }
  expect(app.client.postMessage).not.toHaveBeenCalled();
});

it('uses the exact visible window’s reported focus on Windows, never another tab’s most recent report', async () => {
  const app = browser({ platform: 'Windows' });
  await import('./sw.js');
  await app.message(viewing('s'));
  await app.message({ ...viewing('s'), hasFocus: false }, { ...app.client, id: 'closed' });
  await app.push(idle('s', 1));
  expect(app.displayed()).toEqual([]);
  expect(app.client.postMessage).toHaveBeenCalledOnce();
  app.client.visibilityState = 'hidden';
  await app.push(idle('s', 2));
  expect(app.displayed()).toMatchObject([{ data: { notificationId: 2 } }]);
});

it('keeps foreground delivery and shows downloads only if the focused socket cannot deliver the offer', async () => {
  const app = browser();
  await import('./sw.js');
  app.client.focused = true;
  await app.message(viewing('conversation'));
  await app.push(idle('conversation', 1));
  expect(app.client.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'push_notification', conversationId: 'conversation' }));
  const file = { ...idle('conversation', 2), reason: 'download', download: { downloadId: 'id', filename: 'notes.md', sizeBytes: 12, href: '/secret' } };
  await app.push(file);
  expect(app.displayed()).toEqual([]);
  await app.message({ ...viewing('conversation'), connectionReady: false });
  await app.push(file);
  expect(app.displayed()).toEqual([]);
  await app.push({ ...file, notificationId: 3 });
  expect(app.displayed()).toMatchObject([{ data: { openDownloads: true, conversationId: 'conversation', notificationId: 3 } }]);
  expect(JSON.stringify(app.displayed())).not.toContain('/secret');
  await app.click(app.displayed()[0]);
  expect(app.client.postMessage).toHaveBeenLastCalledWith({
    type: 'notification_click',
    user: 'alice',
    conversationId: 'conversation',
    workspacePath: '/app',
    openDownloads: true,
  });
});
