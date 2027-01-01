// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import StatusBar from './StatusBar.svelte';
import ConversationActions from './ConversationActions.svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  conversationRegistry.addConversation('s1', '/workspace/ada', 'ada');
  conversationRegistry.switchTo('s1');
  connection.ready = true;
  connection.status = 'connected';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  connection.status = 'disconnected';
  await drainBodyScrollLockCleanup();
});

async function renderControl(surface: string, onExit = () => {}): Promise<HTMLButtonElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = surface === 'desktop' ? mount(StatusBar, { target }) : mount(ConversationActions, { target, props: { onClose: onExit } });
  await tick();
  if (surface === 'desktop') {
    target.querySelector<HTMLButtonElement>('button[aria-label="Conversation actions"]')!.click();
    await tick();
  }
  const button = document.querySelector<HTMLButtonElement>('button[aria-label="Edit workspace AGENTS.md"]');
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('workspace instructions control not found');
  }
  return button;
}

describe.each(['desktop', 'mobile'])('%s workspace instructions control', (surface) => {
  it('opens instructions for the viewed conversation workspace', async () => {
    const onExit = vi.fn();
    let exitedBeforeOpen = false;
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockImplementation(async () => {
      exitedBeforeOpen = onExit.mock.calls.length > 0;
    });
    const button = await renderControl(surface, onExit);
    button.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('/workspace/ada'));
    if (surface === 'mobile') {
      expect(exitedBeforeOpen).toBe(true);
    }
  });

  it.each(['disconnected', 'no workspace', 'restoring', 'pending'])('blocks editing while %s', async (state) => {
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockResolvedValue();
    const conversation = conversationRegistry.viewed!;
    if (state === 'disconnected') {
      connection.status = 'disconnected';
    }
    if (state === 'no workspace') {
      conversation.workspacePath = '';
    }
    if (state === 'restoring') {
      conversation.isRestoring = true;
    }
    if (state === 'pending') {
      conversation.conversationId = 'pending-1';
    }
    const button = await renderControl(surface);
    expect(button.disabled).toBe(true);
    button.click();
    await tick();
    expect(open).not.toHaveBeenCalled();
  });
});
