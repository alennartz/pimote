// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { androidHost } from '#lib/host/index.js';
import type { NativeCallState } from '#lib/host/index.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import SessionPage from './+page.svelte';

const commands = vi.hoisted(() => {
  const messages: Array<unknown> = [];
  window.__pimoteHost = { version: 1, user: 'ada', capabilities: ['calls'] };
  window.PimoteAndroid = { onmessage: null, postMessage: (data) => messages.push(JSON.parse(data)) };
  return messages;
});
vi.mock('$app/state', () => ({ page: { params: { sessionId: 'root' } } }));

let page: ReturnType<typeof mount>;
let stop: () => void;
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const idle: NativeCallState = { phase: 'idle', callId: null, sessionId: null, muted: false, startedAt: null };
const active: NativeCallState = { phase: 'connected', callId: 'call-a', sessionId: 'root', muted: false, startedAt: 1000 };

async function snapshot(state: NativeCallState) {
  window.PimoteAndroid!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'call', ...state }) }));
  await tick();
}

beforeEach(() => {
  stop = androidHost!.start({ notification: vi.fn(), push: vi.fn(), share: vi.fn() });
  commands.length = 0;
  vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  sessionRegistry.addSession('root', '/work', 'work');
  sessionRegistry.switchTo('root');
  sessionRegistry.viewed!.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Still reading' }] });
  page = mount(SessionPage, { target: document.body });
});

afterEach(async () => {
  await unmount(page);
  stop();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  vi.restoreAllMocks();
});

it('keeps the conversation mounted while the phone starts and controls the call', async () => {
  await snapshot(idle);
  const composer = document.querySelector('textarea[aria-label="Message"]');
  expect(composer).not.toBeNull();
  const start = button('Start voice call')!;
  start.click();
  start.click();
  await snapshot({ ...active, phase: 'connecting', startedAt: null });
  expect(document.body.textContent).toContain('Connecting…');
  await snapshot(active);
  expect(document.querySelector('[aria-label="Conversation transcript"]')?.textContent).toContain('Still reading');
  expect(document.querySelector('textarea[aria-label="Message"]')).toBe(composer);
  button('Return to call')!.click();
  button('Mute microphone')!.click();
  await snapshot({ ...active, muted: true });
  button('Unmute microphone')!.click();
  button('End voice call')!.click();
  await snapshot(idle);
  expect(button('Start voice call')?.disabled).toBe(false);
  expect(commands).toEqual([
    { type: 'callStart', sessionId: 'root' },
    { type: 'callShow', callId: 'call-a' },
    { type: 'callMute', callId: 'call-a', muted: true },
    { type: 'callMute', callId: 'call-a', muted: false },
    { type: 'callEnd', callId: 'call-a' },
  ]);
  expect(vi.mocked(connection.send).mock.calls.some(([command]) => command.type === 'call_bind' || command.type === 'call_end')).toBe(false);
});

it('allows another attempt after the phone declines a call', async () => {
  await snapshot(idle);
  button('Start voice call')!.click();
  await snapshot({ ...idle, error: 'Allow microphone access to call.' });
  expect(document.body.textContent).toContain('Allow microphone access to call.');
  button('Start voice call')!.click();
  await tick();
  expect(document.body.textContent).not.toContain('Allow microphone access to call.');
  expect(commands).toEqual([
    { type: 'callStart', sessionId: 'root' },
    { type: 'callStart', sessionId: 'root' },
  ]);
});

it('restores native controls without dialing and never exposes another server’s call', async () => {
  await snapshot(active);
  expect(button('End voice call')).not.toBeNull();
  await snapshot({ ...active, sessionId: 'other' });
  expect(button('Return to call')).not.toBeNull();
  expect(button('End voice call')).toBeNull();
  await snapshot({ ...idle, phase: 'busy' });
  expect(button('Return to call')).toBeNull();
  expect(button('Call on another server')?.disabled).toBe(true);
  expect(commands).toEqual([]);
});
