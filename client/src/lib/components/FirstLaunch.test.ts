/**
 * @vitest-environment jsdom
 */
import type { PimoteResponse } from '@pimote/shared';
import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { connection } from '#lib/stores/connection.svelte.js';
import { loginStore } from '#lib/stores/login-store.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import FirstLaunch from './FirstLaunch.svelte';
import InlineSelect from './InlineSelect.svelte';
import LoginDialog from './LoginDialog.svelte';

const workspacePath = '/manager';
const sessionId = 'setup';
const components: Array<ReturnType<typeof mount>> = [];
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const shell = document.createElement('main');

async function launch(status = { pending: true, managerReady: true }, submission: PimoteResponse | Promise<PimoteResponse> = { id: 'send', success: true }) {
  connection.managerRoot = workspacePath;
  connection.ready = true;
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    switch (command.type) {
      case 'get_onboarding_status':
        return { id: 'check', success: true, data: { ...status } };
      case 'open_session':
        return { id: 'open', success: true, data: { sessionId, workspacePath } };
      case 'submit_chat_message':
        return submission;
      case 'login_list':
        return { id: 'list', success: true, data: { providers: [{ id: 'test', name: 'Example provider', loggedIn: false }] } };
      case 'login_begin':
        return { id: 'start', success: true, data: { ok: true } };
      default:
        return { id: 'ok', success: true };
    }
  });
  const target = document.body;
  target.append(shell);
  const props = {
    get visible() {
      return shell.hasAttribute('inert');
    },
    set visible(value: boolean) {
      shell.toggleAttribute('inert', value);
    },
  };
  components.push(mount(FirstLaunch, { target, props }), mount(LoginDialog, { target }));
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'get_onboarding_status' }));
  await tick();
  return send;
}

function button(name: string) {
  const element = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === name);
  expect(element, name).toBeDefined();
  return element!;
}

function managerReplies() {
  sessionRegistry.handleEvent({ type: 'agent_start', sessionId, cursor: 1 });
  sessionRegistry.handleEvent({ type: 'message_start', sessionId, cursor: 2, role: 'assistant' });
  sessionRegistry.handleEvent({ type: 'message_end', sessionId, cursor: 3, message: { role: 'assistant', content: [{ type: 'text', text: 'Welcome!' }] } });
}

afterEach(async () => {
  for (const component of components.splice(0)) {
    await unmount(component);
  }
  loginStore.close();
  if (sessionRegistry.sessions[sessionId]) {
    sessionRegistry.removeSessionQuietly(sessionId);
  }
  connection.removeSubscribedSession(sessionId);
  connection.ready = false;
  connection.managerRoot = null;
  vi.restoreAllMocks();
  if (clipboard) {
    Object.defineProperty(navigator, 'clipboard', clipboard);
  } else {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
  document.body.replaceChildren();
});

it('does not interrupt existing installs or start Manager on launch', async () => {
  const send = await launch({ pending: false, managerReady: true });
  expect(send).toHaveBeenCalledWith({ type: 'get_onboarding_status' });
  expect(document.querySelector('h1')).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it('lets a first-time user skip without provider credentials or a workspace', async () => {
  const send = await launch({ pending: true, managerReady: false });
  expect(document.querySelector('h1')?.textContent).toContain('Welcome to Pimote');
  button('Skip for now').click();
  await tick();
  expect(send).toHaveBeenCalledWith({ type: 'dismiss_onboarding' });
  expect(document.querySelector('h1')).toBeNull();
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
});

it('lets the user retry a disconnected skip after reconnecting', async () => {
  const send = await launch();
  send.mockRejectedValueOnce(new Error('Disconnected'));
  button('Skip for now').click();
  connection.ready = false;
  await vi.waitFor(() => expect(button('Retry saving').disabled).toBe(true));
  connection.ready = true;
  await tick();
  button('Retry saving').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  expect(send.mock.calls.filter(([c]) => c.type === 'dismiss_onboarding')).toHaveLength(2);
  expect(document.querySelector('h1')).toBeNull();
});

it('allows an inline confirmation before the send acknowledgement and restores setup on rejection', async () => {
  const submission = Promise.withResolvers<PimoteResponse>();
  const send = await launch(undefined, submission.promise);
  const events = vi.spyOn(connection, 'onEvent');
  components.push(mount(InlineSelect, { target: shell }));
  expect(shell.hasAttribute('inert')).toBe(true);
  button('Start setup with Manager').click();
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' })));
    for (const [emit] of events.mock.calls) {
      emit({ type: 'extension_ui_request', sessionId, requestId: 'preflight', method: 'confirm', title: 'Proceed?' });
    }
    await tick();
    expect(button('Yes').closest('[inert]')).toBeNull();
    expect(document.querySelector('h1')).toBeNull();
    button('Yes').click();
    expect(send).toHaveBeenCalledWith({ type: 'extension_ui_response', sessionId, requestId: 'preflight', confirmed: true });
  } finally {
    submission.resolve({ id: 'send', success: false });
  }
  await vi.waitFor(() => expect(button('Retry setup with Manager').disabled).toBe(false));
  expect(shell.hasAttribute('inert')).toBe(true);
});

it('rechecks external configuration, previews the request and sends it exactly once on explicit approval', async () => {
  const status = { pending: true, managerReady: false };
  const send = await launch(status);
  expect(document.body.textContent).not.toContain('Start setup with Manager');
  status.managerReady = true;
  button('Check again').click();
  await vi.waitFor(() => expect(document.querySelector('blockquote')).not.toBeNull());
  expect(send).toHaveBeenCalledTimes(2);
  const request = document.querySelector('blockquote')?.textContent.trim();
  expect(request).toMatch(/Help me get started with Pimote/);
  const start = button('Start setup with Manager');
  start.click();
  start.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'submit_chat_message', sessionId, message: request, delivery: 'steer' }));
  expect(document.querySelector('h1')).toBeNull();
  expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath });
  expect(send.mock.calls.filter(([c]) => c.type === 'submit_chat_message')).toHaveLength(1);
  expect(sessionRegistry.viewedSessionId).toBe(sessionId);
  expect(send).not.toHaveBeenCalledWith({ type: 'dismiss_onboarding' });
  managerReplies();
  await tick();
  expect(send).not.toHaveBeenCalledWith({ type: 'dismiss_onboarding' });
  sessionRegistry.handleEvent({ type: 'agent_settled', sessionId, cursor: 4 });
  await tick();
  expect(send).toHaveBeenCalledWith({ type: 'dismiss_onboarding' });
});

it('retries saving a completed setup without submitting another Manager request', async () => {
  const send = await launch();
  button('Start setup with Manager').click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' })));
  send.mockResolvedValueOnce({ id: 'dismiss', success: false, error: 'PRIVATE' });
  managerReplies();
  sessionRegistry.handleEvent({ type: 'agent_settled', sessionId, cursor: 4 });
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/save/));
  expect(document.body.textContent).not.toContain('PRIVATE');
  expect(shell.hasAttribute('inert')).toBe(false);
  button('Retry saving').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  expect(send.mock.calls.filter(([c]) => c.type === 'dismiss_onboarding')).toHaveLength(2);
  expect(send.mock.calls.filter(([c]) => c.type === 'submit_chat_message')).toHaveLength(1);
});

it.each(['rejected', 'kickoff', 'provider', 'empty reply'])('offers reconnection after a %s error without exposing secrets or auto-retrying', async (failure) => {
  const send = await launch(undefined, failure === 'rejected' ? { id: 'send', success: false, error: 'invalid API key: PRIVATE' } : undefined);
  button('Start setup with Manager').click();
  await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe(sessionId));
  if (failure === 'kickoff') {
    sessionRegistry.handleEvent({
      type: 'session_chat',
      sessionId,
      cursor: 1,
      chat: { participants: [], pending: [], kickoff: { held: false, startedAtMs: 0, deadlineMs: 0, error: 'Missing credentials: PRIVATE' } },
    });
  } else if (failure !== 'rejected') {
    sessionRegistry.handleEvent({ type: 'agent_start', sessionId, cursor: 1 });
    sessionRegistry.handleEvent({ type: 'message_start', sessionId, cursor: 2, role: 'assistant' });
    sessionRegistry.handleEvent({
      type: 'message_end',
      sessionId,
      cursor: 3,
      message: { role: 'assistant', content: [], errorMessage: failure === 'provider' ? 'Unauthorized: PRIVATE' : undefined },
    });
    sessionRegistry.handleEvent({ type: 'agent_settled', sessionId, cursor: 4 });
  }
  await tick();
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/Manager/);
  expect(document.body.textContent).not.toContain('PRIVATE');
  expect(button('Retry setup with Manager').disabled).toBe(false);
  button('Reconnect provider').click();
  (await vi.waitFor(() => button('Example provider'))).click();
  await tick();
  loginStore.handleStep({ kind: 'done', success: true, providerName: 'Example provider' });
  await tick();
  button('Done').click();
  await vi.waitFor(() => expect(button('Start setup with Manager').disabled).toBe(false));
  expect(send.mock.calls.filter(([c]) => c.type === 'submit_chat_message')).toHaveLength(1);
  expect(send).not.toHaveBeenCalledWith({ type: 'dismiss_onboarding' });
});

it('keeps a usable authorization link when the sandbox blocks both navigation and clipboard access', async () => {
  await launch({ pending: true, managerReady: false });
  button('Connect a provider').click();
  (await vi.waitFor(() => button('Example provider'))).click();
  await tick();
  const url = 'https://example.com/auth?state=test';
  loginStore.handleStep({ kind: 'auth', url });
  loginStore.handleStep({ kind: 'prompt', message: 'Code', requestId: '1' });
  (await vi.waitFor(() => button('Copy link'))).click();
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe(url));
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  loginStore.handleStep({ kind: 'done', success: false, providerName: 'Example provider' });
  loginStore.close();
  await loginStore.open();
  await loginStore.begin('test');
  loginStore.handleStep({ kind: 'device_code', verificationUri: 'https://example.com/device', userCode: '123' });
  await tick();
  button('Copy link').click();
  expect(writeText).toHaveBeenCalledWith('https://example.com/device');
});
