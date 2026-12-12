// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteEvent, SessionInvitationEvent } from '@pimote/shared';
import SessionInvitationBanner from './SessionInvitationBanner.svelte';

const { open, listeners } = vi.hoisted(() => ({ open: vi.fn(), listeners: new Set<(event: PimoteEvent) => void>() }));
vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: {
    ready: true,
    onEvent: (listener: (event: PimoteEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
}));
vi.mock('#lib/stores/session-registry.svelte.js', () => ({ openExistingSession: open }));

let component: ReturnType<typeof mount>;
afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
  open.mockReset();
});

async function receive(sessionId: string) {
  const invitation: SessionInvitationEvent = { type: 'session_invitation', fromUser: 'Ada', sessionId, sessionName: `Chat ${sessionId}`, workspacePath: `/work/${sessionId}` };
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
  component = mount(SessionInvitationBanner, { target: document.body });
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
  component = mount(SessionInvitationBanner, { target: document.body });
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
