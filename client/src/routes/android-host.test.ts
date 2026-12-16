// @vitest-environment jsdom
import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../theme-bootstrap-entry.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { getSessionDraft, setSessionDraft } from '#lib/stores/persistence.js';
import { consumeSharedImages } from '#lib/stores/input-bar.svelte.js';
import { pushSubscription } from '#lib/stores/push-subscription.svelte.js';
import { themeRuntime } from '#lib/stores/theme-store-runtime.svelte.js';
import HomeToolbar from '#lib/components/HomeToolbar.svelte';
import Layout from './+layout.svelte';

vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$app/state', () => ({ navigating: {}, page: { route: { id: '/' }, params: {} } }));
const sent = vi.hoisted(() => {
  const messages: Array<unknown> = [];
  localStorage.setItem('pimote:user', 'previous');
  localStorage.setItem('pimote:activeSessions', JSON.stringify([{ sessionId: 'private', workspacePath: '/old' }]));
  window.__pimoteHost = { version: 1, user: 'ada', capabilities: ['servers', 'notifications', 'share', 'downloads', 'external', 'calls'] };
  window.PimoteAndroid = { onmessage: null, postMessage: (data) => messages.push(JSON.parse(data)) };
  return messages;
});

const sockets: Array<URL> = [];
class Socket {
  static readonly CONNECTING = 0;
  readyState = Socket.CONNECTING;
  close() {
    this.readyState = 3;
  }
  constructor(url: string) {
    sockets.push(new URL(url));
  }
}

let layout: ReturnType<typeof mount>;
const receive = (message: unknown) => window.PimoteAndroid!.onmessage!(new MessageEvent('message', { data: JSON.stringify(message) }));

beforeEach(async () => {
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(pushSubscription, 'start');
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  sent.length = 0;
  sockets.length = 0;
  layout = mount(Layout, { target: document.body, props: { children: createRawSnippet(() => ({ render: () => '<div></div>' })) } });
  await tick();
});

afterEach(async () => {
  await unmount(layout);
  connection.pendingAdopt = null;
  connection.clearSubscribedSessions();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  consumeSharedImages();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('uses the native profile before theme restoration and the first socket, never adopting a previous browser seed', () => {
  expect(themeRuntime.user).toBe('ada');
  expect(localStorage.getItem('pimote:user')).toBe('ada');
  expect(sockets[0].searchParams.get('user')).toBe('ada');
  expect(connection.subscribedSessions.size).toBe(0);
  expect(pushSubscription.start).not.toHaveBeenCalled();
  expect(sent[0]).toEqual({ type: 'ready', version: 1 });
  setSessionDraft('a', { text: 'unfinished' });
  sessionStorage.clear();
  expect(getSessionDraft('a').text).toBe('unfinished');
});

it('defers a cold download tap and uses normal session navigation for a warm tap', async () => {
  const intent = { sessionId: 's1', workspacePath: '/work', openDownloads: true };
  receive({ type: 'notification', ...intent });
  expect(connection.pendingAdopt).toEqual(intent);
  expect(sockets).toHaveLength(1);
  sessionRegistry.addSession('s2', '/work', 'work');
  connection.ready = true;
  receive({ type: 'notification', sessionId: 's2', workspacePath: '/work' });
  await tick();
  expect(sessionRegistry.viewedSessionId).toBe('s2');
  expect(vi.mocked(connection.send).mock.calls.some(([command]) => command.type === 'acknowledge_notification')).toBe(false);
});

it('forwards current subscription and snapshot state and ignores another profile’s pushes', async () => {
  const state = { type: 'notification_state', user: 'ada', version: 4, pending: [] } as const;
  sessionRegistry.addSession('a', '/work', 'work');
  connection.addSubscribedSession('a', '/work');
  connection.notificationState = { ...state, pending: [] };
  connection.ready = true;
  await tick();
  expect(sent).toContainEqual({ type: 'focus', focused: true, ready: true, sessionIds: ['a'], dirty: false });
  expect(sent).toContainEqual({ type: 'notificationState', state });
  receive({ type: 'push', payload: { user: 'other', sessionId: 'a' } });
  expect(sessionRegistry.sessions.a.needsAttention).toBe(false);
  receive({ type: 'push', payload: { user: 'ada', sessionId: 'a' } });
  expect(sessionRegistry.sessions.a.needsAttention).toBe(true);
});

it('signals unsent Home text before opening the native server picker', async () => {
  const toolbar = mount(HomeToolbar, { target: document.body });
  try {
    const input = document.querySelector('textarea')!;
    input.value = 'ask Manager';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    document.querySelector<HTMLButtonElement>('button[aria-label="Switch server"]')!.click();
    expect(sent.slice(-2)).toEqual([expect.objectContaining({ type: 'focus', dirty: true }), { type: 'servers' }]);
  } finally {
    await unmount(toolbar);
  }
});

it('stages only shared images, once, and drops late deliveries after leaving the document', () => {
  const images = ['data:image/jpeg;base64,AQID', 'data:image/png;base64,BA=='];
  receive({ type: 'share', images: [...images, 'file:///private'] });
  expect(consumeSharedImages()).toEqual([]);
  receive({ type: 'share', images });
  expect(consumeSharedImages()).toEqual(images);
  const stale = window.PimoteAndroid!.onmessage!;
  window.dispatchEvent(new Event('pagehide'));
  stale(new MessageEvent('message', { data: JSON.stringify({ type: 'share', images }) }));
  expect(consumeSharedImages()).toEqual([]);
});

it('hands off a one-shot offer without navigating or fetching it and opens reports outside the shell', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const anchor = document.createElement('a');
  anchor.href = '/d/abc-1';
  anchor.download = 'app.zip';
  document.body.append(anchor);
  const click = () => anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click()).toBe(false);
  expect(sent.at(-1)).toEqual({ type: 'download', href: '/d/abc-1', filename: 'app.zip' });
  expect(fetch).not.toHaveBeenCalled();
  anchor.href = '/s/~prod/demo/';
  expect(click()).toBe(false);
  expect(sent.at(-1)).toEqual({ type: 'openExternal', url: anchor.href });
});
