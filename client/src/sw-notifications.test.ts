import { afterEach, expect, it, vi } from 'vitest';
import type { NotificationStateEvent, PendingNotification } from '@pimote/shared';

vi.mock('workbox-core', () => ({ clientsClaim: () => undefined }));

interface Displayed extends NotificationOptions {
  title: string;
  close(): void;
}

function browser() {
  const shown = new Map<string, Displayed>();
  const saved = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (key: string) => saved.get(key)?.clone(),
      put: async (key: string, value: Response) => saved.set(key, value),
    }),
  });
  const client = { id: 'window', focused: false, postMessage: vi.fn(), focus: async () => undefined };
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
    navigator: { userAgent: 'Chrome' },
    skipWaiting: async () => undefined,
    registration: { showNotification, getNotifications: async () => [...shown.values()] },
    clients: { matchAll: async () => [client] },
  });
  vi.stubGlobal('self', worker);
  function dispatch(type: string, fields: { data: unknown; source?: typeof client } | { notification: Displayed }) {
    const tasks: Array<Promise<unknown>> = [];
    worker.dispatchEvent(Object.assign(new Event(type), fields, { waitUntil: (task: Promise<unknown>) => tasks.push(task) }));
    return Promise.all(tasks);
  }
  return {
    client,
    displayed: () => [...shown.values()],
    showNotification,
    push: (payload: unknown) => dispatch('push', { data: { json: () => payload } }),
    message: (data: unknown) => dispatch('message', { data, source: client }),
    click: (notification: Displayed) => dispatch('notificationclick', { notification }),
  };
}

function idle(sessionId: string, notificationId: number) {
  return { reason: 'idle' as const, user: 'alice', workspacePath: '/app', workspaceName: 'App', sessionName: `Work ${sessionId}`, sessionId, notificationId };
}

function state(version: number, pending: Array<PendingNotification> = [], user = 'alice'): NotificationStateEvent {
  return { type: 'notification_state', user, version, pending };
}

afterEach(() => {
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
  const cache = globalThis.caches;
  vi.resetModules();
  const next = browser();
  vi.stubGlobal('caches', cache);
  await import('./sw.js');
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
  expect(app.displayed()).toEqual([]);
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

it('leaves the card in place while a replacement push is in flight, and removes it for foreground delivery', async () => {
  const app = browser();
  await import('./sw.js');
  await app.push(idle('s', 1));
  const original = app.displayed()[0];
  await app.message(state(3, [idle('s', 2)]));
  expect(app.displayed()[0]).toBe(original);
  await app.push(idle('s', 2));
  expect(app.displayed()).toMatchObject([{ silent: true, data: { notificationId: 2 } }]);
  await app.message(state(5, [idle('s', 4)]));
  app.client.focused = true;
  await app.push(idle('s', 4));
  expect(app.displayed()).toEqual([]);
});

it('groups three distinct sessions only in the same workspace and user, and opens the latest remaining session', async () => {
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
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'App — 4 sessions updated', body: 'Work d\nWork a\nWork c\nand 1 more' }));
  await app.message(state(8, [otherWorkspace, idle('a', 6), b, c]));
  const summary = app.displayed().find((entry) => entry.title === 'App — 3 sessions updated');
  expect(summary).toMatchObject({ silent: true, body: 'Work a\nWork c\nWork b' });
  await app.click(summary!);
  expect(app.client.postMessage).toHaveBeenCalledWith({ type: 'notification_click', sessionId: 'a', workspacePath: '/app' });
  expect(app.displayed()).toHaveLength(4);
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'Work b', silent: true }));
  expect(app.displayed()).toContainEqual(expect.objectContaining({ title: 'Work c', silent: true }));
});

it('does not resurrect cleared sessions or replace newer pushes when a click on an old summary arrives late', async () => {
  const app = browser();
  await import('./sw.js');
  const entries = ['a', 'b', 'c', 'd'].map((id, index) => idle(id, index + 1));
  for (const entry of entries) {
    await app.push(entry);
  }
  const old = app.displayed()[0];
  await Promise.all([app.message(state(5, entries.slice(1))), app.push(idle('e', 6)), app.click(old)]);
  expect(app.displayed()).toMatchObject([{ body: 'Work e\nWork c\nWork b', silent: true }]);
});

it('silently dissolves a summary on acknowledgement and never groups locally dismissed sessions again', async () => {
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

it('keeps foreground delivery and shows downloads only if the focused socket cannot deliver the offer', async () => {
  const app = browser();
  await import('./sw.js');
  app.client.focused = true;
  await app.push(idle('session', 1));
  expect(app.client.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'push_notification', sessionId: 'session' }));
  const file = { ...idle('session', 2), reason: 'download', download: { downloadId: 'id', filename: 'notes.md', sizeBytes: 12, href: '/secret' } };
  await app.message({ type: 'focus_state', hasFocus: true, connectionReady: true, subscribedSessionIds: ['session'] });
  await app.push(file);
  expect(app.displayed()).toEqual([]);
  await app.message({ type: 'focus_state', hasFocus: true, connectionReady: false });
  await app.push({ ...file, notificationId: 3 });
  expect(app.displayed()).toMatchObject([{ data: { openDownloads: true, sessionId: 'session', notificationId: 3 } }]);
  expect(JSON.stringify(app.displayed())).not.toContain('/secret');
  await app.click(app.displayed()[0]);
  expect(app.client.postMessage).toHaveBeenLastCalledWith({ type: 'notification_click', sessionId: 'session', workspacePath: '/app', openDownloads: true });
});
