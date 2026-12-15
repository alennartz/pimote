// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { EditorView } from '@codemirror/view';
import ExtensionDialog from '#lib/components/ExtensionDialog.svelte';
import { getExtensionEditorHost } from '#lib/stores/extension-editor-host.svelte.js';
import SessionPage from './+page.svelte';

Element.prototype.scrollTo ??= () => {};

vi.mock('$app/state', () => ({ page: { params: { sessionId: 'root' } } }));

const { viewport, sendResponse } = vi.hoisted(() => ({ viewport: { mobile: false }, sendResponse: vi.fn(async () => true) }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));
vi.mock('#lib/stores/extension-editor-host.svelte.js', async () => {
  const { ExtensionEditorWorkspaceHost } = await import('#lib/extension-editor-workspace.js');
  const host = new ExtensionEditorWorkspaceHost({ sendResponse });
  return { getExtensionEditorHost: () => host };
});

it.each(['desktop', 'mobile'])('minimizes the %s editor to read the conversation and resumes the same edit', async (device) => {
  viewport.mobile = device === 'mobile';
  const host = getExtensionEditorHost();
  const key = { sessionId: 'root', requestId: 'edit' };
  sessionRegistry.addSession('root', '/work/app', 'app');
  sessionRegistry.switchTo('root');
  sessionRegistry.viewed!.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Enter your notes' }] });
  const dialogs = mount(ExtensionDialog, { target: document.body });
  const page = mount(SessionPage, { target: document.body });
  try {
    host.ingestRequest({ key, title: 'Notes' });
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).toBeTruthy());
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!;
    view.dispatch({ changes: { from: 0, insert: 'draft' }, selection: { anchor: 2 } });
    document.querySelector<HTMLButtonElement>('[aria-label="Minimize editor"]')!.click();
    await tick();

    expect(view.dom.closest('[hidden]')).toBeTruthy();
    const transcript = document.querySelector('[aria-label="Conversation transcript"]')!;
    expect(transcript.textContent).toContain('Enter your notes');
    expect(transcript.closest('.hidden, [hidden], [inert]')).toBeNull();
    expect(document.querySelector('textarea[aria-label="Message"]')).toBeTruthy();
    expect(sendResponse).not.toHaveBeenCalled();
    const reopen = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Reopen editor'))!;
    expect(reopen.textContent).toContain('Notes');
    reopen.click();
    await tick();

    expect(view.dom.closest('[hidden]')).toBeNull();
    expect(view.state.selection.main.head).toBe(2);
    view.dispatch({ changes: { from: 5, insert: ' notes' } });
    await tick();
    view.dom.closest('form')!.requestSubmit();
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith(key, { value: 'draft notes' }));
  } finally {
    await unmount(page);
    await unmount(dialogs);
    host.sessionClosed('root');
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
    viewport.mobile = false;
    sendResponse.mockClear();
  }
});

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
