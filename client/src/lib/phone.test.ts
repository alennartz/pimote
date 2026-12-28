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
    post: (body: { type: string; debug?: boolean; request?: string; settings?: { user?: string }; call?: { phase: string } }) =>
      port2.postMessage(JSON.stringify({ pimote: 1, channel: 'tab', ...body })),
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
  const state = {
    type: 'state',
    settings: { user: 'default', access: 'network', permission: true, current: true, notifications: false, notificationStatus: 'Off', watch: null },
    call: {
      phase: 'idle',
      id: null,
      sessionId: null,
      startedAt: null,
      micMuted: false,
      interpreter: false,
      held: false,
      systemMuted: false,
      route: null,
      routes: [],
      lastError: null,
    },
  };
  tab.post(state);
  await vi.waitFor(() => expect(phone.connected).toBe(true));
  expect(phone.open('call.start', { sessionId: 'private-session' })).toBe(true);
  await vi.waitFor(() => expect(tab.received).toHaveLength(2));
  const start: unknown = JSON.parse(tab.received[1]);
  if (!start || typeof start !== 'object' || !('request' in start) || typeof start.request !== 'string') {
    throw new Error('Missing request ID');
  }
  expect(start).toMatchObject({ action: 'call.start', data: { sessionId: 'private-session' } });
  expect(assign).toHaveBeenCalledWith(`intent://bridge/${start.request}#Intent;scheme=pimote-android-debug;package=com.pimote.android.debug;end`);
  tab.post({ type: 'ack', request: start.request });
  tab.post({ ...state, settings: { ...state.settings, user: 'another' } });
  await vi.waitFor(() => expect(phone.settings?.user).toBe('another'));
  expect(phone.open('call.start', { sessionId: null })).toBe(false);
  expect(phone.send('call.end', { id: 'other' })).toBe(false);
  vi.useFakeTimers();
  expect(phone.open('settings.servers')).toBe(true);
  vi.runAllTimers();
  expect(phone.settings?.error).toContain('Could not reach Android');
  vi.useRealTimers();
  tab.post({ ...state, settings: {} });
  await vi.waitFor(() => expect(phone.connected).toBe(false));
});
