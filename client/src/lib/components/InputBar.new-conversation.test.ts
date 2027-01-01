// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteCommand, PimoteResponse } from '@pimote/shared';
import type InputBarComponent from './InputBar.svelte';
import { commandStore } from '#lib/stores/command-store.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

// The composer owns `/new`: it starts a fresh conversation in the viewed conversation's
// workspace, then detaches the old id at user level. The text never dispatches
// to pi as a prompt, and pi's command stays out of the composer's list.

type ChangeListener = (event: { matches: boolean }) => void;
const changeListeners = new Set<ChangeListener>();
vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({
    get matches() {
      return false;
    },
    addEventListener: (_type: 'change', listener: ChangeListener) => changeListeners.add(listener),
    removeEventListener: (_type: 'change', listener: ChangeListener) => changeListeners.delete(listener),
  })),
);

let InputBar: typeof InputBarComponent;
const mounted: Array<ReturnType<typeof mount>> = [];

beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  ({ default: InputBar } = await import('./InputBar.svelte'));
});

function setupConversation(streaming = false) {
  conversationRegistry.addConversation('s1', '/workspace/s1', 's1');
  conversationRegistry.switchTo('s1');
  const conversation = conversationRegistry.conversations['s1'];
  conversation.isStreaming = streaming;
  conversation.status = streaming ? 'working' : 'idle';
  connection.ready = true;
  return conversation;
}

async function render() {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(InputBar, { target }));
  for (let i = 0; i < 3; i++) {
    await tick();
  }
  return target;
}

async function submit(text: string) {
  const target = await render();
  const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  target.querySelector<HTMLButtonElement>('button[title="Send"], button[title="Steer"]')!.click();
  for (let i = 0; i < 6; i++) {
    await tick();
  }
  return textarea;
}

function sendSpy(openResponse?: PimoteResponse) {
  const sent: Array<PimoteCommand> = [];
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    sent.push(command);
    if (command.type === 'open_conversation') {
      return openResponse ?? { id: 'open', success: true, data: { conversationId: 's2', workspacePath: '/workspace/s1' } };
    }
    return { id: 'ack', success: true, data: {} };
  });
  return sent;
}

function flowVerbs(sent: Array<PimoteCommand>) {
  return sent.flatMap((command) => (['open_conversation', 'view_conversation', 'detach_conversation'].includes(command.type) ? [command.type] : []));
}

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  commandStore.clear();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
});

afterAll(() => vi.unstubAllGlobals());

describe('composer-owned /new', () => {
  it.each(['/new', '/handoff'])('keeps an Agent conversation pinned and leaves %s editable', async (command) => {
    const conversation = setupConversation();
    conversation.durable = true;
    conversation.features = ['pimoteNewConversation', 'handoff'];
    const sent = sendSpy();
    const textarea = await submit(command);

    expect(textarea.value).toBe(command);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Agent conversations');
    expect(flowVerbs(sent)).toEqual([]);
    expect(sent.some((command) => command.type === 'submit_chat_message')).toBe(false);
  });

  it('opens a fresh conversation in the workspace, then detaches the old id, in order', async () => {
    setupConversation();
    const sent = sendSpy();
    await submit('/new');

    expect(flowVerbs(sent)).toEqual(['open_conversation', 'view_conversation', 'detach_conversation']);
    const open = sent.find((command) => command.type === 'open_conversation');
    expect(open).toMatchObject({ type: 'open_conversation', workspacePath: '/workspace/s1' });
    expect(open).not.toHaveProperty('conversationId');
    expect(sent.find((command) => command.type === 'detach_conversation')).toMatchObject({ type: 'detach_conversation', conversationId: 's1' });
  });

  it('offers Pimote /new without native commands and opens the Pimote default', async () => {
    const conversation = setupConversation();
    conversation.harnessId = 'registered-tool';
    conversation.features = ['pimoteNewConversation'];
    commandStore.setCommands('s1', [{ name: 'reload', description: 'Reload Pi', hasArgCompletions: false }]);
    const sent = sendSpy();
    const target = await render();
    const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    textarea.value = '/';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(target.textContent).not.toContain('Reload Pi');
    const choice = [...target.querySelectorAll('button')].find((button) => button.textContent?.includes('Start a new conversation'));
    expect(choice).toBeDefined();
    choice!.click();
    await tick();
    expect(textarea.value).toBe('/new ');
    target.querySelector<HTMLButtonElement>('button[title="Send"]')!.click();

    await vi.waitFor(() => expect(flowVerbs(sent)).toEqual(['open_conversation', 'view_conversation', 'detach_conversation']));
    expect(sent.find((command) => command.type === 'open_conversation')).toEqual({ type: 'open_conversation', workspacePath: '/workspace/s1' });
  });

  it('never sends /new to pi as a prompt, even while streaming', async () => {
    setupConversation(true);
    const sent = sendSpy();
    await submit('/new');

    expect(sent.some((command) => command.type === 'submit_chat_message')).toBe(false);
    expect(flowVerbs(sent)).toEqual(['open_conversation', 'view_conversation', 'detach_conversation']);
  });

  it('keeps the old conversation when the open fails', async () => {
    setupConversation();
    const sent = sendSpy({ id: 'open', success: false, error: 'workspace missing' });
    await submit('/new');

    expect(flowVerbs(sent)).toEqual(['open_conversation']);
    expect(conversationRegistry.conversations['s1']).toBeDefined();
  });

  it('intercepts /new with trailing text the same way', async () => {
    setupConversation();
    const sent = sendSpy();
    await submit('/new scratch that');

    expect(flowVerbs(sent)).toEqual(['open_conversation', 'view_conversation', 'detach_conversation']);
    expect(sent.some((command) => command.type === 'submit_chat_message')).toBe(false);
  });

  it('keeps pi’s /new out of the composer command list', async () => {
    setupConversation();
    commandStore.setCommands('s1', [
      { name: 'new', description: 'Start a new conversation', hasArgCompletions: false },
      { name: 'compact', description: 'Compact context', hasArgCompletions: false },
    ]);
    const target = await render();
    const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    textarea.value = '/';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 3; i++) {
      await tick();
    }

    const listed = [...target.querySelectorAll('button span.font-medium')].map((span) => span.textContent);
    expect(listed).toContain('compact');
    expect(listed).not.toContain('new');
  });
});
