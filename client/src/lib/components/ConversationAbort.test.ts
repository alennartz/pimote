// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse } from '@pimote/shared';
import InputBar from './InputBar.svelte';
import LoginDialog from './LoginDialog.svelte';
import MessageList from './MessageList.svelte';
import { loginStore } from '#lib/stores/login-store.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { editorTextRequest } from '#lib/stores/input-bar.svelte.js';

const mounted: Array<ReturnType<typeof mount>> = [];

function setupConversation(conversationId = 's1') {
  conversationRegistry.addConversation(conversationId, `/workspace/${conversationId}`, conversationId);
  conversationRegistry.switchTo(conversationId);
  const conversation = conversationRegistry.conversations[conversationId];
  conversation.isStreaming = true;
  conversation.status = 'working';
  connection.ready = true;
  return conversation;
}

function render(withMessageList = false) {
  const target = document.createElement('div');
  document.body.append(target);
  if (withMessageList) {
    mounted.push(mount(MessageList, { target }));
  }
  const inputTarget = document.createElement('div');
  target.append(inputTarget);
  mounted.push(mount(InputBar, { target: inputTarget }));
  return { target, inputTarget };
}

function messageTextarea(target: HTMLElement) {
  return target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
}

async function enterDraft(target: HTMLElement, text: string) {
  const textarea = messageTextarea(target);
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

function deferredResponse() {
  let resolve!: (response: PimoteResponse) => void;
  const promise = new Promise<PimoteResponse>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function receiveResponse(response: ReturnType<typeof deferredResponse>, value: PimoteResponse) {
  response.resolve(value);
  await response.promise;
  await tick();
  await tick();
}

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  loginStore.close();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  editorTextRequest.conversationId = '';
  editorTextRequest.text = '';
  editorTextRequest.seq = 0;
});

describe('login while a conversation is streaming', () => {
  async function renderLogin(begin?: Promise<PimoteResponse>) {
    const conversation = setupConversation();
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'login_list') {
        return { id: 'list', success: true, data: { providers: [{ id: 'test', name: 'Test provider', loggedIn: false }] } };
      }
      if (command.type === 'login_begin') {
        return begin ?? { id: 'begin', success: true, data: { ok: true } };
      }
      return { id: 'response', success: true };
    });
    const view = render();
    mounted.push(mount(LoginDialog, { target: view.target }));
    await tick();
    return { conversation, send, view };
  }

  it.each(['composer', 'dialog', 'outside'] as const)('cancels login without aborting the conversation when focus is in the %s', async (focus) => {
    const { conversation, send, view } = await renderLogin();
    const composer = messageTextarea(view.target);
    composer.focus();
    await enterDraft(view.target, '/login');
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(document.activeElement).toBe(composer);
    expect(view.target.textContent).toContain('Test provider');

    let focused: HTMLElement = composer;
    if (focus === 'dialog') {
      focused = Array.from(view.target.querySelectorAll('button')).find((button) => button.textContent === 'Test provider')!;
    }
    if (focus === 'outside') {
      focused = document.createElement('button');
      document.body.append(focused);
    }
    focused.focus();
    expect(document.activeElement).toBe(focused);
    focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();

    expect(send.mock.calls.map(([command]) => command.type)).not.toContain('abort');
    expect(send.mock.calls.map(([command]) => command.type)).toContain('login_cancel');
    expect(view.target.textContent).not.toContain('Test provider');
    expect(conversation.isStreaming).toBe(true);
  });

  it('does not show a late busy response from a cancelled login in a reopened dialog', async () => {
    const begin = deferredResponse();
    const { view } = await renderLogin(begin.promise);
    await loginStore.open();
    await tick();
    Array.from(view.target.querySelectorAll('button'))
      .find((button) => button.textContent === 'Test provider')!
      .click();
    Array.from(view.target.querySelectorAll('button'))
      .find((button) => button.textContent === 'Close')!
      .click();
    await loginStore.open();
    begin.resolve({ id: 'begin', success: true, data: { ok: false } });
    await begin.promise;
    await tick();
    await tick();

    expect(view.target.textContent).toContain('Test provider');
    expect(view.target.textContent).not.toContain('Another login is already in progress');
  });

  it('closes a finished login with Escape without cancelling it or aborting the conversation', async () => {
    const { send, view } = await renderLogin();
    await loginStore.open();
    await loginStore.begin('test');
    loginStore.handleStep({ kind: 'done', success: true, providerName: 'Test provider' });
    await tick();
    const done = Array.from(view.target.querySelectorAll('button')).find((button) => button.textContent === 'Done')!;
    done.focus();
    done.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();

    expect(view.target.textContent).not.toContain('Logged in successfully.');
    expect(send.mock.calls.map(([command]) => command.type)).not.toContain('login_cancel');
    expect(send.mock.calls.map(([command]) => command.type)).not.toContain('abort');
  });

  it.each(['composer', 'dialog'] as const)('leaves Escape to IME composition when focus is in the %s', async (focus) => {
    const { send, view } = await renderLogin();
    await loginStore.open();
    await loginStore.begin('test');
    loginStore.handleStep({ kind: 'prompt', requestId: 'prompt-1', message: 'Paste the code' });
    await tick();
    const focused = focus === 'composer' ? messageTextarea(view.target) : view.target.querySelector<HTMLInputElement>('input[type="text"]')!;
    focused.focus();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
    focused.dispatchEvent(event);
    await tick();

    expect(event.defaultPrevented).toBe(false);
    expect(view.target.textContent).toContain('Paste the code');
    expect(send.mock.calls.map(([command]) => command.type)).not.toContain('login_cancel');
    expect(send.mock.calls.map(([command]) => command.type)).not.toContain('abort');

    if (focused instanceof HTMLInputElement) {
      focused.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
      focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await tick();
      expect(view.target.textContent).toContain('Paste the code');

      focused.value = '1234';
      focused.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
      focused.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'login_input', requestId: 'prompt-1', value: '1234' }));
    }
  });
});

describe('explicit conversation abort restoration', () => {
  it.each(['desktop', 'escape', 'mobile'] as const)('%s abort restores the response queues only after notification, preserving the latest draft', async (entryPoint) => {
    const conversation = setupConversation();
    conversation.draftText = 'initial draft';
    conversation.pendingSteeringMessages = ['queued first', 'queued second'];
    const response = deferredResponse();
    const send = vi.spyOn(connection, 'send').mockReturnValue(response.promise);
    const view = render(entryPoint === 'mobile');
    await tick();

    if (entryPoint === 'escape') {
      messageTextarea(view.target).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    } else {
      const abortTarget = entryPoint === 'mobile' ? view.target : view.inputTarget;
      abortTarget.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    }
    await tick();

    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'abort', conversationId: 's1' });
    expect(messageTextarea(view.target).value).toBe('initial draft');
    expect(conversation.draftText).toBe('initial draft');
    expect(conversation.pendingSteeringMessages).toEqual(['queued first', 'queued second']);

    await enterDraft(view.target, 'latest draft\nwith whitespace  ');
    // Settled can precede the command response. It does not own queue recovery.
    conversationRegistry.handleEvent({ type: 'agent_settled', conversationId: 's1', cursor: 1 });
    await tick();
    expect(messageTextarea(view.target).value).toBe('latest draft\nwith whitespace  ');
    expect(conversation.pendingSteeringMessages).toEqual(['queued first', 'queued second']);
    conversationRegistry.handleEvent({ type: 'queue_update', conversationId: 's1', cursor: 2, steering: [], followUp: [] });

    await receiveResponse(response, {
      id: 'abort-1',
      success: true,
      data: { steering: ['queued first', 'queued second'], followUp: ['follow first', 'follow second'] },
    });

    const restored = 'queued first\nqueued second\nfollow first\nfollow second\nlatest draft\nwith whitespace  ';
    expect(messageTextarea(view.target).value).toBe(restored);
    expect(conversation.draftText).toBe(restored);
    expect(conversation.pendingSteeringMessages).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['desktop', 'mobile'])('aborts from Escape outside the composer on a %s viewport', async (viewport) => {
    vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(viewport === 'mobile');
    setupConversation();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true });
    render();
    await tick();

    const unrelatedButton = document.createElement('button');
    unrelatedButton.type = 'button';
    document.body.append(unrelatedButton);
    unrelatedButton.focus();
    expect(document.activeElement).toBe(unrelatedButton);

    unrelatedButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();

    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'abort', conversationId: 's1' });
    expect(document.activeElement).toBe(unrelatedButton);
  });

  it('restores follow-ups without relying on the local steering list and keeps the draft across remounts', async () => {
    const conversation = setupConversation();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true, data: { steering: [], followUp: ['first follow-up', 'second follow-up'] } });
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await Promise.resolve();
    await tick();

    expect(conversation.draftText).toBe('first follow-up\nsecond follow-up');
    expect(messageTextarea(view.target).value).toBe(conversation.draftText);
    expect(send).toHaveBeenCalledTimes(1);

    for (const component of mounted.splice(0)) {
      await unmount(component);
    }
    const remounted = render();
    await tick();
    expect(messageTextarea(remounted.target).value).toBe('first follow-up\nsecond follow-up');
  });

  it('restores cleared queues from a failed abort response without falsely marking the conversation idle', async () => {
    const conversation = setupConversation();
    conversation.draftText = 'keep draft';
    conversation.pendingSteeringMessages = ['queued'];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: false, error: 'abort_timeout', data: { steering: ['queued'], followUp: ['follow-up'] } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    conversationRegistry.handleEvent({ type: 'queue_update', conversationId: 's1', cursor: 1, steering: [], followUp: [] });
    await Promise.resolve();
    await tick();

    expect(messageTextarea(view.target).value).toBe('queued\nfollow-up\nkeep draft');
    expect(conversation.draftText).toBe('queued\nfollow-up\nkeep draft');
    expect(conversation.pendingSteeringMessages).toEqual([]);
    expect(conversation.isStreaming).toBe(true);
    expect(conversation.status).toBe('working');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['rejected response', 'connection loss'] as const)('does not clear pending messages or send again on %s without queue data', async (failure) => {
    const conversation = setupConversation();
    conversation.draftText = 'keep draft';
    conversation.pendingSteeringMessages = ['queued'];
    const send = vi.spyOn(connection, 'send');
    if (failure === 'connection loss') {
      send.mockRejectedValue(new Error('WebSocket closed'));
    } else {
      send.mockResolvedValue({ id: 'abort-1', success: false, error: 'internal_error' });
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await Promise.resolve();
    await tick();

    expect(messageTextarea(view.target).value).toBe('keep draft');
    expect(conversation.draftText).toBe('keep draft');
    expect(conversation.pendingSteeringMessages).toEqual(['queued']);
    expect(conversation.isStreaming).toBe(true);
    expect(conversation.status).toBe('working');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([null, { steering: ['queued'] }, { steering: ['queued'], followUp: [42] }])('does not change the draft or pending list for invalid queue data %j', async (data) => {
    const conversation = setupConversation();
    conversation.draftText = 'keep draft';
    conversation.pendingSteeringMessages = ['queued'];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true, data });
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await Promise.resolve();
    await tick();

    expect(messageTextarea(view.target).value).toBe('keep draft');
    expect(conversation.draftText).toBe('keep draft');
    expect(conversation.pendingSteeringMessages).toEqual(['queued']);
    expect(conversation.isStreaming).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('restores to the originating conversation after switching away, using its current registry snapshot', async () => {
    const before = setupConversation();
    before.draftText = 'original draft';
    const response = deferredResponse();
    const send = vi.spyOn(connection, 'send').mockReturnValue(response.promise);
    const view = render();
    await tick();
    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await tick();

    const other = setupConversation('s2');
    other.draftText = 'other draft';
    // A full resync replaces the per-conversation object while abort is in flight.
    conversationRegistry.conversations.s1 = { ...before, draftText: 'latest original draft' };
    await tick();
    expect(messageTextarea(view.target).value).toBe('other draft');

    await receiveResponse(response, { id: 'abort-1', success: true, data: { steering: ['returned'], followUp: ['follow-up'] } });

    expect(messageTextarea(view.target).value).toBe('other draft');
    expect(other.draftText).toBe('other draft');
    expect(conversationRegistry.conversations.s1.draftText).toBe('returned\nfollow-up\nlatest original draft');
    conversationRegistry.switchTo('s1');
    await tick();
    expect(messageTextarea(view.target).value).toBe('returned\nfollow-up\nlatest original draft');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['new steering', 'queued steering'])('preserves %s submitted while abort is awaiting its response', async (newText) => {
    const conversation = setupConversation();
    conversation.pendingSteeringMessages = ['queued steering'];
    const response = deferredResponse();
    const send = vi.spyOn(connection, 'send').mockImplementation((command) => {
      if (command.type === 'abort') {
        return response.promise;
      }
      return Promise.resolve({ id: 'steer-1', success: true, data: { outcome: 'queued' } });
    });
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    // clearQueue broadcasts the empty snapshot before the abort response.
    conversationRegistry.handleEvent({ type: 'queue_update', conversationId: 's1', cursor: 1, steering: [], followUp: [] });
    await tick();
    expect(conversation.pendingSteeringMessages).toEqual([]);
    await enterDraft(view.target, newText);
    view.target.querySelector<HTMLButtonElement>('button[title="Steer"]')!.click();
    await tick();
    await tick();
    expect(conversation.pendingSteeringMessages).toEqual([newText]);
    conversationRegistry.handleEvent({ type: 'queue_update', conversationId: 's1', cursor: 2, steering: [newText], followUp: [] });
    expect(conversation.draftText).toBe('');

    await receiveResponse(response, { id: 'abort-1', success: true, data: { steering: ['queued steering'], followUp: [] } });

    expect(conversation.pendingSteeringMessages).toEqual([newText]);
    expect(messageTextarea(view.target).value).toBe('queued steering');
    expect(conversation.draftText).toBe('queued steering');
    expect(send.mock.calls.map(([command]) => command.type)).toEqual(['abort', 'submit_chat_message']);
  });

  it('preserves the existing draft and unacknowledged pending messages when the returned queue is empty', async () => {
    const conversation = setupConversation();
    conversation.draftText = '  untouched draft\n';
    conversation.pendingSteeringMessages = ['unacknowledged steering'];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true, data: { steering: [], followUp: [] } });
    const view = render();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await Promise.resolve();
    await tick();

    expect(messageTextarea(view.target).value).toBe('  untouched draft\n');
    expect(conversation.draftText).toBe('  untouched draft\n');
    expect(conversation.pendingSteeringMessages).toEqual(['unacknowledged steering']);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
