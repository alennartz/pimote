// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteEvent } from '@pimote/shared';
import { phone } from '#lib/phone.svelte.js';
import type { PhoneCall } from '#lib/phone-call.js';
import { abortConversation } from '#lib/stores/conversation-registry.svelte.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import VoiceCallBar from './VoiceCallBar.svelte';
import CallButton from './CallButton.svelte';
import QueueCallButton from './QueueCallButton.svelte';
import CallHeader from './CallHeader.svelte';
import CallGestureZone from './CallGestureZone.svelte';

const web = vi.hoisted(() => ({ send: vi.fn(), disconnect: vi.fn<() => void>(), event: vi.fn<(event: PimoteEvent) => void>() }));
vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: {
    serverId: 'home',
    send: web.send,
    onDisconnect: (listener: () => void) => web.disconnect.mockImplementation(listener),
    onEvent: (listener: (event: PimoteEvent) => void) => web.event.mockImplementation(listener),
  },
}));
vi.mock('#lib/stores/server-capabilities.svelte.js', () => ({ serverCapabilities: { voice: true } }));
vi.mock('#lib/stores/conversation-registry.svelte.js', () => ({ conversationRegistry: { conversations: {} }, abortConversation: vi.fn() }));
vi.mock('#lib/phone.svelte.js', async () => {
  const { writable, fromStore } = await import('svelte/store');
  const snapshot = fromStore(writable<PhoneCall | null>(null));
  return {
    phone: {
      get connected() {
        return !!snapshot.current;
      },
      requiresNativeCall: false,
      settings: { user: 'default', access: 'network' },
      get call() {
        return snapshot.current;
      },
      set call(value: PhoneCall | null) {
        snapshot.current = value;
      },
      dismissCallError: vi.fn(),
      open: vi.fn(() => true),
      send: vi.fn(() => true),
    },
  };
});

const cues = vi.hoisted(() => ({ playMuteOn: vi.fn(), playMuteOff: vi.fn(), playAbortConfirm: vi.fn(), dispose: vi.fn() }));
vi.mock('#lib/call-audio-cues.js', () => ({ createCallAudioCues: () => cues }));

const idle: PhoneCall = {
  phase: 'idle',
  id: null,
  conversationId: null,
  queue: false,
  micMuted: false,
  held: false,
  systemMuted: false,
  route: null,
  routes: [],
  startedAt: null,
  lastError: null,
};
const active: PhoneCall = { ...idle, phase: 'connected', id: 'native', conversationId: 'conversation', route: 'earpiece', routes: ['earpiece', 'speaker'] };
function snapshot(call: PhoneCall | null) {
  Object.assign(phone, { call });
}
function button(label: string) {
  return document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}
function gesture(deltaY: number) {
  const zone = document.querySelector('[aria-label^="Call gesture zone"]')!;
  zone.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, clientY: 120 }));
  zone.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, clientY: 120 + deltaY }));
}

const mounted: Array<ReturnType<typeof mount>> = [];
beforeEach(() => {
  snapshot(idle);
  mounted.push(mount(VoiceCallBar, { target: document.body }));
});
afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  userIdentity.name = null;
  phone.settings!.access = 'network';
  snapshot(null);
  Object.assign(phone, { requiresNativeCall: false });
  vi.clearAllMocks();
});

it('launches in the pane click and keeps native call controls alive across web displacement and disconnect', async () => {
  const onAction = vi.fn();
  mounted.push(mount(CallButton, { target: document.body, props: { conversationId: 'conversation', variant: 'pane-row', onAction } }));
  button('Start voice call').click();
  expect(onAction).toHaveBeenCalled();
  expect(phone.open).toHaveBeenCalledWith('call.start', { conversationId: 'conversation' });
  snapshot(active);
  await tick();
  web.event({ type: 'call_ended', conversationId: 'conversation', reason: 'displaced' });
  web.disconnect();
  await tick();
  button('Abort current response').click();
  expect(phone.send).toHaveBeenCalledExactlyOnceWith('call.abort', { id: 'native' });
  expect(abortConversation).not.toHaveBeenCalled();
  button('End voice call').click();
  expect(phone.send).toHaveBeenCalledWith('call.end', { id: 'native' });
  snapshot({ ...idle, lastError: 'displaced' });
  await tick();
  expect(button('Start voice call')).toBeTruthy();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Another device took over');
  button('Dismiss call error').click();
  await tick();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(web.send).not.toHaveBeenCalled();
});

it('reattaches to an existing call and sends gestures and audio output changes to its current Android instance', async () => {
  snapshot(active);
  mounted.push(
    mount(CallHeader, {
      target: document.body,
      props: { conversationDisplayName: 'Conversation', workspacePath: null, startedAt: null, micMuted: false, agentState: 'listening', remoteAudioLevel: 0 },
    }),
    mount(CallGestureZone, { target: document.body }),
  );
  await tick();
  expect(phone.open).not.toHaveBeenCalled();
  const output = document.querySelector<HTMLSelectElement>('[aria-label="Call audio output"]')!;
  output.value = 'speaker';
  output.dispatchEvent(new Event('change', { bubbles: true }));
  expect(phone.send).toHaveBeenCalledWith('call.route', { id: 'native', route: 'speaker' });
  gesture(0);
  expect(phone.send).toHaveBeenCalledWith('call.mute', { id: 'native', muted: true });
  expect(cues.playMuteOn).not.toHaveBeenCalled();
  snapshot({ ...active, micMuted: true, systemMuted: true });
  await tick();
  expect(cues.playMuteOn).toHaveBeenCalled();
  expect(button('Unmute microphone').disabled).toBe(true);
  gesture(0);
  expect(phone.send).not.toHaveBeenCalledWith('call.mute', { id: 'native', muted: false });
  expect(cues.playMuteOff).not.toHaveBeenCalled();
  gesture(120);
  expect(phone.send).toHaveBeenLastCalledWith('call.abort', { id: 'native' });
  expect(abortConversation).not.toHaveBeenCalled();
  snapshot({ ...active, id: 'redial' });
  await tick();
  gesture(-120);
  expect(phone.send).toHaveBeenLastCalledWith('call.end', { id: 'redial' });
  expect(web.send).not.toHaveBeenCalled();
});

it('starts a queue call and interrupts Manager through the native holder', async () => {
  mounted.push(mount(QueueCallButton, { target: document.body, props: { variant: 'icon' } }));
  button('Call').click();
  expect(phone.open).toHaveBeenCalledWith('call.start', { queue: true });
  snapshot({ ...active, queue: true, conversationId: 'home~manager' });
  await tick();
  expect(button('Call')).toBeNull();
  button('Abort current response').click();
  expect(phone.send).toHaveBeenCalledWith('call.abort', { id: 'native' });
  expect(abortConversation).not.toHaveBeenCalled();
  expect(web.send).not.toHaveBeenCalled();
});

it.each([
  { user: 'other', access: 'network', hint: 'Settings → This phone' },
  { user: 'default', access: 'signedOut', hint: 'Sign in under Settings → This phone' },
] as const)('offers recovery without placing a call or falling back to WebRTC ($user / $access)', async ({ user, access, hint }) => {
  userIdentity.name = user;
  phone.settings!.access = access;
  mounted.push(mount(CallButton, { target: document.body, props: { conversationId: 'conversation' } }));
  button('Start voice call').click();
  await tick();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(hint);
  expect(phone.open).not.toHaveBeenCalled();
  expect(web.send).not.toHaveBeenCalled();
});

it('never binds in the page while the Android bridge is unavailable, then allows a fresh tap', async () => {
  snapshot(null);
  Object.assign(phone, { requiresNativeCall: true });
  mounted.push(
    mount(CallButton, { target: document.body, props: { conversationId: 'conversation' } }),
    mount(QueueCallButton, { target: document.body, props: { variant: 'icon' } }),
  );
  for (const label of ['Start voice call', 'Call']) {
    button(label).click();
    await tick();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not reach the phone');
    button('Dismiss call error').click();
    await tick();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  }
  expect(web.send).not.toHaveBeenCalled();
  snapshot(idle);
  await tick();
  expect(phone.open).not.toHaveBeenCalled();
  button('Start voice call').click();
  expect(phone.open).toHaveBeenCalledWith('call.start', { conversationId: 'conversation' });
});

it.each([{ queue: true }, { conversationId: 'conversation' }])('only forces a browser retry for the same target after explicit takeover: %j', async (target) => {
  snapshot(null);
  web.send.mockResolvedValue({ success: false, error: 'call_bind_failed_owned' });
  mounted.push(
    mount(CallButton, { target: document.body, props: { conversationId: 'conversation' } }),
    mount(QueueCallButton, { target: document.body, props: { variant: 'icon' } }),
  );
  button('queue' in target ? 'Call' : 'Start voice call').click();
  await vi.waitFor(() => expect(button('Take over')).toBeTruthy());
  expect(web.send).toHaveBeenCalledExactlyOnceWith({ type: 'call_bind', id: expect.any(String), ...target });
  button('Take over').click();
  await vi.waitFor(() => expect(button('Take over')).toBeNull());
  expect(web.send).toHaveBeenCalledTimes(2);
  expect(web.send).toHaveBeenLastCalledWith({ type: 'call_bind', id: expect.any(String), force: true, ...target });
  expect(web.send.mock.calls[1][0].id).not.toBe(web.send.mock.calls[0][0].id);
  button('Dismiss call error').click();
  await tick();
  web.send.mockReset();
});

it('keeps queue calling available when the server rejects a local conversation as unsupported', async () => {
  snapshot(null);
  web.send.mockResolvedValueOnce({ success: false, error: 'call_bind_failed_unsupported_conversation' });
  mounted.push(
    mount(CallButton, { target: document.body, props: { conversationId: 'home~external' } }),
    mount(QueueCallButton, { target: document.body, props: { variant: 'icon' } }),
  );
  button('Start voice call').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('does not support voice calls'));
  expect(web.send).toHaveBeenCalledExactlyOnceWith({ type: 'call_bind', id: expect.any(String), conversationId: 'home~external' });
  expect(button('Take over')).toBeNull();
  expect(button('Call')).toBeTruthy();
  button('Dismiss call error').click();
  await tick();
});

it('keeps a browser call on its original holder when the bridge arrives mid-bind', async () => {
  snapshot(null);
  const binding = Promise.withResolvers<{ success: boolean }>();
  web.send.mockReturnValueOnce(binding.promise);
  mounted.push(mount(CallButton, { target: document.body, props: { conversationId: 'conversation' } }));
  button('Start voice call').click();
  expect(web.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_bind', conversationId: 'conversation' }));
  snapshot(active);
  await tick();
  button('Hang up').click();
  binding.resolve({ success: true });
  await vi.waitFor(() => expect(web.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 'conversation' })));
  expect(phone.send).not.toHaveBeenCalled();
  expect(button('Mute microphone').disabled).toBe(false);
});
