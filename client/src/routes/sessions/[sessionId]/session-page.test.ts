// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { EditorView } from '@codemirror/view';
import ExtensionDialog from '#lib/components/ExtensionDialog.svelte';
import { getExtensionEditorHost } from '#lib/stores/extension-editor-host.svelte.js';
import { sessionBrowsers } from '#lib/stores/session-browsers.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { voiceCallStore } from '#lib/stores/voice-call-store.js';
import { domRect } from '../../../test/dom-fixtures.js';
import SessionPage from './+page.svelte';

Element.prototype.scrollTo ??= () => {};

vi.mock('$app/state', () => ({ page: { params: { sessionId: 'root' }, url: new URL('https://example.test/sessions/root?review=1#point') } }));

const { viewport, sendResponse } = vi.hoisted(() => ({ viewport: { mobile: false }, sendResponse: vi.fn(async () => true) }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));
vi.mock('#lib/stores/extension-editor-host.svelte.js', async () => {
  const { ExtensionEditorWorkspaceHost } = await import('#lib/extension-editor-workspace.js');
  const host = new ExtensionEditorWorkspaceHost({ sendResponse });
  return { getExtensionEditorHost: () => host };
});

it('replaces a legacy local bookmark with its qualified URL before opening a session', async () => {
  const page = mount(SessionPage, { target: document.body });
  try {
    await tick();
    connection.serverId = 'home';
    await tick();
    expect(goto).toHaveBeenCalledWith('/sessions/home~root?review=1#point', expect.objectContaining({ replace: true }));
    expect(sessionRegistry.sessions.root).toBeUndefined();
  } finally {
    await unmount(page);
    connection.serverId = undefined;
  }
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

it.each(['coding', 'Agent'])('keeps the desktop %s chat in place while the composer mic starts and ends a direct call', async (kind) => {
  vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
  const idle = voiceCallStore.state;
  const start = vi.spyOn(voiceCallStore, 'startCall').mockImplementation(async (sessionId) => {
    voiceCallStore.state = { ...idle, sessionId, phase: 'connected' };
  });
  const end = vi.spyOn(voiceCallStore, 'endCall').mockImplementation(async () => {
    voiceCallStore.state = idle;
  });
  sessionRegistry.addSession('root', '/work/app', 'app');
  sessionRegistry.switchTo('root');
  if (kind === 'Agent') {
    sessionRegistry.updateMeta('root', { durable: true, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
  }
  const page = mount(SessionPage, { target: document.body });
  try {
    await tick();
    const composer = document.querySelector('textarea[aria-label="Message"]');
    const transcript = document.querySelector('[aria-label="Conversation transcript"]');
    const mic = document.querySelector<HTMLButtonElement>('[aria-label="Start voice call"]')!;
    mic.click();
    await tick();
    expect(start).toHaveBeenCalledWith('root');
    expect(composer?.isConnected).toBe(true);
    expect(transcript?.isConnected).toBe(true);
    expect(mic.getAttribute('aria-label')).toBe('End voice call');
    mic.click();
    await tick();
    expect(end).toHaveBeenCalledOnce();
    expect(mic.getAttribute('aria-label')).toBe('Start voice call');
  } finally {
    await unmount(page);
    voiceCallStore.state = idle;
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
    vi.restoreAllMocks();
  }
});

it('shows a read-only browser preview only while the desktop gutter and visibility allow it', async () => {
  const sockets: Array<Socket> = [];
  class Socket {
    close = vi.fn();
    constructor(readonly url: string) {
      sockets.push(this);
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  let gutter = 288;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return domRect({ x: this.classList.contains('session-composer') ? 48 + gutter : 48 });
  });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  sessionRegistry.addSession('other', '/work/other', 'other');
  sessionRegistry.addSession('root', '/work/app', 'app');
  sessionRegistry.switchTo('root');
  sessionBrowsers.current = { sessionId: 'root', key: 'session-key', names: ['work'] };
  const page = mount(SessionPage, { target: document.body });
  const link = () => document.querySelector<HTMLAnchorElement>('a[aria-label="Open live browser in a new tab"]');
  try {
    await tick();
    expect(link()?.querySelector('canvas')).toBeTruthy();
    expect(link()?.target).toBe('_blank');
    expect(new URL(sockets[0].url).searchParams.get('mode')).toBe('preview');
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    const press = (key: string) => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    composer.focus();
    press('ArrowLeft');
    expect(document.activeElement).toBe(link());
    press('ArrowUp');
    await tick();
    expect(document.activeElement).toBe(document.querySelector('nav[aria-label="Work queue"] button[aria-label="other"]'));
    press('Tab');
    expect(document.activeElement).toBe(composer);

    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(sockets[0].close).toHaveBeenCalledOnce();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(sockets).toHaveLength(2);

    gutter = 16;
    window.dispatchEvent(new Event('resize'));
    await tick();
    expect(sockets[1].close).toHaveBeenCalledOnce();
    expect(link()?.closest('[data-session-navigation]')).toBeTruthy();
    expect(link()?.querySelector('canvas')).toBeNull();
    press('ArrowLeft');
    await tick();
    expect(document.activeElement).toBe(document.querySelector('nav[aria-label="Work queue"] button[aria-current]'));
    sessionBrowsers.current = undefined;
    await tick();
    expect(link()).toBeNull();
  } finally {
    await unmount(page);
    sessionBrowsers.current = undefined;
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('opens the browser shown in the current conversation and never substitutes a sibling for a missing child browser', async () => {
  const sockets: Array<URL> = [];
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor(url: string) {
        sockets.push(new URL(url));
      }
      close() {}
    },
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return domRect({ x: this.classList.contains('session-composer') ? 320 : 48 });
  });
  sessionRegistry.addSession('root', '/work/app', 'app');
  sessionRegistry.switchTo('root');
  const path = ['team', 'bob'];
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: 'root',
    path,
    childSessionId: 'child',
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      sessionId: 'child',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  });
  sessionBrowsers.current = { sessionId: 'root', key: 'key', names: ['alice', 'root', 'team-bob'], children: { '["team","bob"]': 'team-bob' } };
  const page = mount(SessionPage, { target: document.body });
  const preview = () => document.querySelector<HTMLAnchorElement>('a[data-browser-preview]');
  async function expectBrowser(name: string) {
    await tick();
    expect(sockets.at(-1)?.searchParams.get('sessionId')).toBe('root');
    expect(sockets.at(-1)?.searchParams.get('name')).toBe(name);
    expect(new URLSearchParams(preview()?.hash.slice(1)).get('name')).toBe(name);
  }
  try {
    await expectBrowser('root');
    sessionRegistry.selectSubagentView('root', path);
    await expectBrowser('team-bob');
    sessionBrowsers.current = { sessionId: 'root', key: 'key', names: ['alice', 'root'] };
    await tick();
    expect(preview()).toBeNull();
    sessionRegistry.selectSubagentView('root', null);
    await expectBrowser('root');
  } finally {
    await unmount(page);
    sessionBrowsers.current = undefined;
    sessionRegistry.clearSubagentRoot('root');
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
  const main = document.createElement('main');
  document.body.append(main);
  const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return domRect({ x: this.hasAttribute('data-queue-anchor') ? 400 : 0, width: this === main ? 1652 : 852 });
  });
  const page = mount(SessionPage, { target: main });
  try {
    await tick();
    const composer = document.querySelector('textarea[aria-label="Message"]');
    expect(composer).toBeTruthy();
    expect(document.body.textContent).toContain('What are we working on?');
    const queue = () => main.querySelector<HTMLElement>('nav[aria-label="Work queue"]');
    const toggle = () => [...main.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Work queue');
    expect(queue()?.hidden).toBe(true);
    toggle()!.click();
    await tick();
    expect(queue()?.hidden).toBe(false);
    toggle()!.click();
    await tick();
    expect(document.body.textContent).not.toContain('No messages yet');
    const session = sessionRegistry.viewed!;
    session.messages.push({ role: 'user', content: [{ type: 'text', text: 'Review the changes' }] });
    await tick();
    expect(document.body.textContent).not.toContain('What are we working on?');
    expect(toggle()).toBeUndefined();
    expect(queue()?.hidden).toBe(false);
    expect(document.querySelector('[aria-label="Conversation transcript"]')?.textContent).toContain('Review the changes');
    expect(document.querySelector('textarea[aria-label="Message"]')).toBe(composer);

    main.querySelector<HTMLButtonElement>('button[aria-label="Minimize work queue"]')!.click();
    await tick();
    expect(queue()?.hidden).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(toggle()));
    toggle()!.click();
    await tick();
    expect(toggle()).toBeUndefined();
    expect(queue()?.hidden).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(queue()?.querySelector('button[aria-current]')));
  } finally {
    await unmount(page);
    bounds.mockRestore();
    main.remove();
    sessionRegistry.sessions = {};
    sessionRegistry.viewedSessionId = null;
  }
});
