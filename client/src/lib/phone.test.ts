import { afterEach, expect, it, vi } from 'vitest';
import { Phone } from './phone.svelte.js';

const assign = vi.fn();
const origin = 'https://phone.example';
const ports: Array<MessagePort> = [];

function transfer(phone: Phone, source = 'android-app://phone.example/com.pimote.android') {
  vi.stubGlobal('location', { origin, hostname: 'phone.example', assign });
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const received: Array<string> = [];
  port2.onmessage = ({ data }: MessageEvent<string>) => received.push(data);
  phone.attach(new MessageEvent('message', { origin: source, ports: [port1] }));
  return {
    received,
    post: (body: {
      type: string;
      debug?: boolean;
      request?: string;
      settings?: { user?: string; notifications?: boolean; siteCalls?: unknown };
      call?: { phase: string; errorId?: string };
    }) => port2.postMessage(JSON.stringify({ pimote: 1, channel: 'tab', ...body })),
  };
}

afterEach(() => {
  for (const port of ports.splice(0)) {
    port.close();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  assign.mockClear();
});

const state = {
  type: 'state',
  settings: { user: 'default', access: 'network', permission: true, current: true, notifications: false, notificationStatus: 'Off', watch: null },
  call: {
    phase: 'idle',
    id: null,
    conversationId: null,
    startedAt: null,
    micMuted: false,
    queue: false,
    held: false,
    systemMuted: false,
    route: null,
    routes: [],
    lastError: null,
  },
};

it('requires native calling from Android launch through a reload even before the first handshake', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', { referrer: '' });
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal('location', { search: '' });
  expect(new Phone().requiresNativeCall).toBe(false);
  location.search = '?pimoteAndroid=1';
  expect(new Phone().requiresNativeCall).toBe(true);
  location.search = '';
  expect(new Phone().requiresNativeCall).toBe(true);
});

it.each([true, false])('keeps dismissed failures hidden on resume but reports a new call failure (error IDs: %s)', async (withIds) => {
  const phone = new Phone();
  const tab = transfer(phone);
  tab.post({ type: 'hello' });
  const failed = { ...state.call, lastError: 'peer_failed', errorId: withIds ? 'first' : undefined };
  tab.post({ ...state, call: failed });
  await vi.waitFor(() => expect(phone.call?.lastError).toBe('peer_failed'));
  phone.dismissCallError();
  expect(phone.call?.lastError).toBeNull();
  tab.post({ ...state, call: failed, settings: { ...state.settings, notifications: true } });
  await vi.waitFor(() => expect(phone.settings?.notifications).toBe(true));
  expect(phone.call?.lastError).toBeNull();
  if (!withIds) {
    expect(phone.open('call.start', { queue: true })).toBe(true);
  }
  tab.post({ ...state, call: { ...failed, errorId: withIds ? 'second' : undefined } });
  await vi.waitFor(() => expect(phone.settings?.notifications).toBe(false));
  await vi.waitFor(() => expect(phone.call?.lastError).toBe('peer_failed'));
});

it('sends only pending IDs and the viewed conversation for the matching phone profile', async () => {
  const phone = new Phone();
  const tab = transfer(phone);
  tab.post({ type: 'hello' });
  tab.post({ ...state, settings: { ...state.settings, notifications: true } });
  await vi.waitFor(() => expect(phone.connected).toBe(true));
  const pending = [{ notificationId: 12, conversationId: 'other', reason: 'interaction' as const, itemId: 'private' }];
  phone.syncNotifications({ type: 'notification_state', user: 'default', version: 15, pending }, 'reading');
  phone.syncNotifications({ type: 'notification_state', user: 'another', version: 18, pending }, 'other');
  await vi.waitFor(() => expect(tab.received).toHaveLength(3));
  expect(JSON.parse(tab.received[1])).toEqual({ channel: 'tab', action: 'notifications', data: { user: 'default', version: 15, ids: [12], viewedConversationId: 'reading' } });
  expect(JSON.parse(tab.received[2])).toEqual({ channel: 'tab', action: 'notifications', data: { user: 'default', viewedConversationId: null } });
  expect(assign).not.toHaveBeenCalled();
});

it('negotiates the phone channel before exposing controls and keeps call details out of the Android intent', async () => {
  const phone = new Phone();
  const other = transfer(phone, 'https://other.example');
  other.post({ type: 'hello' });
  const tab = transfer(phone);
  tab.post({ type: 'hello', debug: true });
  await vi.waitFor(() => expect(tab.received).toHaveLength(1));
  expect(other.received).toHaveLength(0);
  expect(JSON.parse(tab.received[0])).toEqual({ action: 'ready', channel: 'tab' });
  expect(phone.connected).toBe(false);
  expect(phone.requiresNativeCall).toBe(true);
  tab.post(state);
  await vi.waitFor(() => expect(phone.connected).toBe(true));
  expect(phone.open('call.start', { conversationId: 'private-conversation' })).toBe(true);
  await vi.waitFor(() => expect(tab.received).toHaveLength(2));
  const start: unknown = JSON.parse(tab.received[1]);
  if (!start || typeof start !== 'object' || !('request' in start) || typeof start.request !== 'string') {
    throw new Error('Missing request ID');
  }
  expect(start).toMatchObject({ action: 'call.start', data: { conversationId: 'private-conversation' } });
  expect(assign).toHaveBeenCalledWith(`intent://bridge/${start.request}#Intent;scheme=pimote-android-debug;package=com.pimote.android.debug;end`);
  tab.post({ type: 'ack', request: start.request });
  tab.post({ ...state, settings: { ...state.settings, user: 'another' } });
  await vi.waitFor(() => expect(phone.settings?.user).toBe('another'));
  expect(phone.open('call.start', { queue: true })).toBe(false);
  expect(phone.send('call.end', { id: 'other' })).toBe(false);
  vi.useFakeTimers();
  expect(phone.open('settings.servers')).toBe(true);
  vi.runAllTimers();
  expect(phone.settings?.error).toContain('Could not reach Android');
  vi.useRealTimers();
  tab.post({ ...state, settings: { ...state.settings, siteCalls: true } });
  await vi.waitFor(() => expect(phone.settings?.siteCalls).toBe(true));
  tab.post({ ...state, settings: { ...state.settings, siteCalls: 'false' } });
  await vi.waitFor(() => expect(phone.connected).toBe(false));
  expect(phone.requiresNativeCall).toBe(true);
});
