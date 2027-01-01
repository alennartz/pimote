// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteEvent, ConversationInvitationEvent } from '@pimote/shared';
import ConversationInvitationBanner from './ConversationInvitationBanner.svelte';

const { open, listeners } = vi.hoisted(() => ({ open: vi.fn(), listeners: new Set<(event: PimoteEvent) => void>() }));
vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: {
    ready: true,
    isLocalConversation: () => true,
    onEvent: (listener: (event: PimoteEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
}));
vi.mock('#lib/stores/conversation-registry.svelte.js', () => ({ openExistingConversation: open }));

let component: ReturnType<typeof mount>;
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
  open.mockReset();
});

async function receive(conversationId: string) {
  const invitation: ConversationInvitationEvent = {
    type: 'conversation_invitation',
    fromUser: 'Ada',
    conversationId,
    conversationName: `Chat ${conversationId}`,
    workspacePath: `/work/${conversationId}`,
  };
  for (const listener of listeners) {
    listener(invitation);
  }
  await tick();
}

function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  if (!button) {
    throw new Error(`Missing ${label}`);
  }
  button.click();
}

it('stays on the current page until Join and opens only the chosen chat', async () => {
  component = mount(ConversationInvitationBanner, { target: document.body });
  await tick();
  await receive('one');
  await receive('two');
  expect(document.body.textContent).toContain('Ada invited you to join Chat one');
  click('Dismiss');
  await tick();
  expect(document.body.textContent).toContain('Chat two');
  expect(open).not.toHaveBeenCalled();
  open.mockResolvedValue(true);
  click('Join');
  await tick();
  expect(open).toHaveBeenCalledWith('two', '/work/two', { switchTo: true });
  await vi.waitFor(() => expect(document.querySelector('button')).toBeNull());
});

it('keeps a failed invitation available for retry or dismissal', async () => {
  component = mount(ConversationInvitationBanner, { target: document.body });
  await tick();
  await receive('one');
  open.mockResolvedValue(false);
  click('Join');
  await tick();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not open'));
  click('Dismiss');
  await tick();
  expect(document.querySelector('button')).toBeNull();
});
