/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { appsStore } from '#lib/stores/apps-store.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { managerDraft } from '#lib/home/manager-draft.svelte.js';
import Home from '../../routes/+page.svelte';

let destroy: (() => Promise<void>) | undefined;

async function renderManagerDraft(): Promise<HTMLDivElement> {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(Home, { target });
  destroy = () => unmount(component);
  await tick();
  return target;
}

afterEach(async () => {
  await destroy?.();
  destroy = undefined;
  managerDraft.text = '';
  managerDraft.error = '';
  appsStore.reset();
  for (const conversationId of Object.keys(conversationRegistry.conversations)) {
    conversationRegistry.removeConversation(conversationId);
    connection.removeSubscribedConversation(conversationId);
  }
  conversationRegistry.applyUserConversationFacts({ order: [], selectedConversationId: null, orderVersion: 0 });
  connection.ready = false;
  connection.freshProfile = false;
  connection.managerRoot = null;
  connection.remoteManagers = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Manager draft', () => {
  it('invites a fresh profile to get started without filling the composer', async () => {
    connection.ready = true;
    connection.managerRoot = '/w/manager';
    connection.freshProfile = true;
    const target = await renderManagerDraft();
    const composer = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Manager"]')!;
    expect(composer.placeholder).toContain('how to get started');
    expect(composer.value).toBe('');

    connection.freshProfile = false;
    await tick();
    expect(composer.placeholder).toBe('Ask Manager…');
  });
  it('opens nothing while composing and sends only once, to the pinned Manager conversation, on Enter', async () => {
    connection.ready = true;
    connection.managerRoot = '/w/manager';
    connection.remoteManagers = [{ id: 'office', name: 'Office', managerRoot: '/.pimote/office/manager' }];
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
      id: 'test',
      success: true,
      data: command.type === 'open_conversation' ? { conversationId: 'manager', workspacePath: '/w/manager' } : {},
    }));
    const target = await renderManagerDraft();
    const input = target.querySelector('textarea')!;
    const enter = (options: KeyboardEventInit = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options }));
    enter();
    input.value = '  Plan release  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    enter({ shiftKey: true });
    enter({ isComposing: true });
    expect(send).not.toHaveBeenCalled();
    expect(conversationRegistry.viewedConversationId).toBeNull();
    enter();
    enter();
    await vi.waitFor(() => expect(input.value).toBe(''));
    expect(send.mock.calls.filter(([cmd]) => ['open_conversation', 'submit_chat_message'].includes(cmd.type)).map(([cmd]) => cmd)).toEqual([
      { type: 'open_conversation', workspacePath: '/w/manager' },
      { type: 'submit_chat_message', conversationId: 'manager', message: 'Plan release', delivery: 'steer', clientMessageId: expect.any(String) },
    ]);
  });

  it('keeps the local draft across a failed open and remount', async () => {
    connection.ready = true;
    connection.managerRoot = '/w/manager';
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open', success: false, error: 'No conversation' });
    const target = await renderManagerDraft();
    const input = target.querySelector('textarea')!;
    input.value = 'Keep me';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    await destroy?.();
    const restored = await renderManagerDraft();
    await vi.waitFor(() => expect(restored.querySelector('[role=alert]')?.textContent).toMatch(/could not open/i));
    expect(restored.querySelector('textarea')!.value).toBe('Keep me');
  });

  it.each(['server rejection', 'transport error'])('moves the draft to the opened Manager conversation after a %s', async (failure) => {
    const managerRoot = '/w/manager';
    const conversationId = `manager-${failure.replace(' ', '-')}`;
    connection.ready = true;
    connection.managerRoot = managerRoot;
    let failed = false;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_conversation') {
        return { id: 'open', success: true, data: { conversationId, workspacePath: managerRoot } };
      }
      if (command.type === 'submit_chat_message' && !failed) {
        failed = true;
        if (failure === 'transport error') {
          throw new Error('Connection lost');
        }
        return { id: 'rejected', success: false, error: 'Message rejected' };
      }
      return { id: 'ack', success: true, data: {} };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const target = await renderManagerDraft();
    const draft = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Manager"]')!;
    draft.value = '  Check release notes  ';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    const sendButton = () => target.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    const chatCommand = { type: 'submit_chat_message', conversationId, message: 'Check release notes', delivery: 'steer' };
    sendButton()!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining(chatCommand)));
    await vi.waitFor(() => expect(conversationRegistry.viewed?.draftText).toBe('  Check release notes  '));
    expect(conversationRegistry.viewedConversationId).toBe(conversationId);
    expect(draft.value).toBe('');
  });
});

describe('Manager draft Apps cleanup warning', () => {
  it('warns while disabled routes are pending and removes the warning after cleanup', async () => {
    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({
      type: 'apps_changed',
      apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4173', url: 'https://demo.example.com', createdAt: '2026-06-01', updatedAt: '2026-06-01' }],
      sync: { status: 'error', error: 'Caddy offline' },
    });
    const target = await renderManagerDraft();

    expect(target.querySelector('[role="alert"]')?.textContent).toMatch(/disabled.*routes.*reachable/is);
    expect(target.querySelector('a[href="https://demo.example.com"]')).toBeNull();
    expect(target.textContent).not.toMatch(/add app|resync/i);

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: true, voice: false, tagSnippets: [] });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
    const apps = target.querySelector<HTMLButtonElement>('button[aria-label="Apps"]');
    expect(apps).not.toBeNull();
    apps!.click();
    await vi.waitFor(() => expect(document.querySelector('a[href="https://demo.example.com"]')).not.toBeNull());

    serverCapabilities.handleEvent({ type: 'server_capabilities', apps: false, voice: false, tagSnippets: [] });
    appsStore.handleEvent({ type: 'apps_changed', apps: [], sync: { status: 'synced' } });
    await tick();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });
});
