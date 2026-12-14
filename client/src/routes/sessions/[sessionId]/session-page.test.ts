// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import SessionPage from './+page.svelte';

vi.mock('$app/state', () => ({ page: { params: { sessionId: 'root' } } }));

it('keeps the desktop composer mounted as a draft becomes a conversation', async () => {
  sessionRegistry.addSession('root', '/work/app', 'app');
  sessionRegistry.bindSessionWorkspace('root', {
    path: '/work/app',
    name: 'app',
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 1,
    externalProcessCount: 0,
  });
  sessionRegistry.switchTo('root');
  const page = mount(SessionPage, { target: document.body });
  try {
    await tick();
    const composer = document.querySelector('textarea[aria-label="Message"]');
    expect(composer).toBeTruthy();
    expect(document.body.textContent).toContain('What are we working on?');
    expect(document.body.textContent).not.toContain('No messages yet');
    const session = sessionRegistry.viewed!;
    session.messages.push({ role: 'user', content: [{ type: 'text', text: 'Review the changes' }] });
    await tick();
    expect(document.body.textContent).not.toContain('What are we working on?');
    expect(document.querySelector('[aria-label="Conversation transcript"]')?.textContent).toContain('Review the changes');
    expect(document.querySelector('textarea[aria-label="Message"]')).toBe(composer);
  } finally {
    await unmount(page);
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
  }
});
