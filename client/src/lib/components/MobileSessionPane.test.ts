// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { createMobileSessionNavigation } from '#lib/mobile-session-navigation.js';
import type { SubagentNodeSnapshot } from '@pimote/shared';
import MobileSessionPaneHost from '../../test/MobileSessionPaneHost.svelte';
import { downloadUi } from '#lib/stores/download-ui.svelte.js';
import { panelStore } from '#lib/stores/panel-store.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { updateStore } from '#lib/stores/update.svelte.js';

const node: SubagentNodeSnapshot = {
  path: ['worker'],
  incarnation: 'inc-1',
  sessionId: 'child',
  state: 'idle',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
  channels: [],
  waitingFor: [],
  hasSubgroup: false,
  held: false,
};

let component: ReturnType<typeof mount> | undefined;
let removePopstateListener: (() => void) | undefined;

function browserNavigation(url: string) {
  history.replaceState(null, '', url);
  const readRoute = () => ({ url: new URL(location.href), history: window.history.state });
  const route = fromStore(writable(readRoute()));
  const sync = () => (route.current = readRoute());
  window.addEventListener('popstate', sync);
  removePopstateListener = () => window.removeEventListener('popstate', sync);

  return createMobileSessionNavigation({
    readRoute: () => route.current,
    navigate(url, { replace, history: paneHistory }) {
      if (replace) {
        history.replaceState(paneHistory, '', url);
      } else {
        history.pushState(paneHistory, '', url);
      }
      sync();
    },
    go: (delta) => history.go(delta),
  });
}

beforeEach(() => {
  panelStore.reset();
  panelStore.setContainerWidth(390);
  panelStore.closePanel();
  sessionRegistry.addSession('root', '/workspace/root', 'root');
  sessionRegistry.addSession('other', '/workspace/other', 'other');
  sessionRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  removePopstateListener?.();
  vi.restoreAllMocks();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.clearSubagentRoot('other');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  downloadUi.clearSession('root');
  downloadUi.clearSession('other');
  panelStore.reset();
  panelStore.setContainerWidth(1000);
  document.body.replaceChildren();
});

async function render(url = '/sessions/root'): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(MobileSessionPaneHost, { target, props: { navigation: browserNavigation(url) } });
  await tick();
  return target;
}

function hasMarker(target: HTMLElement): boolean {
  const button = target.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button).not.toBeNull();
  return button!.querySelector('span[aria-hidden="true"]') !== null;
}

function setSubagents(sessionId: string, sequence: number, nodes: Array<SubagentNodeSnapshot>): void {
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId, sequence, ready: true, nodes });
}

function setPanels(sessionId: string, present: boolean): void {
  sessionRegistry.handleEvent({
    type: 'panel_update',
    sessionId,
    cards: present ? [{ id: 'report', header: { title: 'Report' } }] : [],
  });
}

function button(label: string, target: ParentNode = document.body): HTMLButtonElement {
  const match = [...target.querySelectorAll<HTMLButtonElement>('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label);
  expect(match).toBeDefined();
  return match!;
}

function dialog(): HTMLElement | null {
  return document.body.querySelector('[role="dialog"]');
}

it('shows names in the existing Session pane, not in its closed trigger', async () => {
  sessionRegistry.handleEvent({ type: 'session_chat', sessionId: 'root', cursor: 1, chat: { participants: ['Ada', 'Sam'], pending: [] } });
  const target = await render();
  expect(document.body.textContent).not.toContain('Ada');
  button('Session', target).click();
  await tick();
  const presence = dialog()?.querySelector('section[aria-labelledby="session-pane-presence"]');
  expect(presence?.textContent).toContain('Ada');
  expect(presence?.textContent).toContain('Sam');
});

it('traverses Session and details with browser Back and Forward', async () => {
  const target = await render('/sessions/root?keep=1');
  button('Session', target).click();
  await tick();
  expect(location.search).toBe('?keep=1&pane=session');

  button('root details', dialog()!).click();
  await tick();
  expect(location.search).toBe('?keep=1&pane=details');
  expect(dialog()?.textContent).toContain('Diagnostics');

  history.back();
  await vi.waitFor(() => expect(location.search).toBe('?keep=1&pane=session'));
  expect(dialog()?.textContent).not.toContain('Diagnostics');
  expect(document.activeElement).toBe(button('root details', dialog()!));

  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('?keep=1');

  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('Conversations'));
  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('Diagnostics'));

  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await vi.waitFor(() => expect(location.search).toBe('?keep=1&pane=session'));
  expect(dialog()?.textContent).toContain('Conversations');
});

it('opens boards without child views, keeps the draft on browser Back, and signals new posts on the closed Session trigger', async () => {
  sessionRegistry.handleEvent({
    type: 'subagent_boards',
    sessionId: 'root',
    boards: [{ boardId: 'history', parentPath: [], latest: 0, members: ['parent'] }],
  });
  const target = await render('/sessions/root?keep=1');
  button('Session', target).click();
  await tick();
  button('Team boards', dialog()!).click();
  await tick();
  expect(location.search).toBe('?keep=1&pane=boards');
  button('Mention parent', dialog()!).click();
  history.back();
  await vi.waitFor(() => expect(location.search).toBe('?keep=1&pane=session'));
  expect(document.activeElement).toBe(button('Team boards', dialog()!));
  history.forward();
  await vi.waitFor(() => expect(dialog()?.querySelector<HTMLTextAreaElement>('[aria-label="Board message"]')?.value).toBe('@parent '));
  button('Back to Session', dialog()!).click();
  await vi.waitFor(() => expect(location.search).toBe('?keep=1&pane=session'));
  button('Back to chat', dialog()!).click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  sessionRegistry.handleEvent({
    type: 'subagent_board_post',
    cursor: 1,
    sessionId: 'root',
    post: { boardId: 'history', sequence: 1, timestamp: 1000, message: 'Ready for review', author: 'parent', kind: 'post', mentions: [] },
  });
  await tick();
  expect(button('Session', target).textContent).toContain('1 unread team post');
});

it('expands and collapses an inspector inline without adding browser history', async () => {
  setSubagents('root', 1, [node]);
  const target = await render();
  button('Session', target).click();
  await tick();
  const inspect = button('Inspect worker', dialog()!);
  expect(inspect.getAttribute('aria-expanded')).toBe('false');

  inspect.click();
  await tick();
  expect(inspect.getAttribute('aria-expanded')).toBe('true');
  expect(inspect.closest('li')?.querySelector('[aria-label="Activity"]')).not.toBeNull();
  expect(button('Back to chat', dialog()!)).toBeDefined();
  expect(location.search).toBe('?pane=session');

  inspect.click();
  await tick();
  expect(inspect.getAttribute('aria-expanded')).toBe('false');
  expect(dialog()?.querySelector('[aria-label="Activity"]')).toBeNull();

  inspect.click();
  await tick();
  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.pathname + location.search).toBe('/sessions/root');

  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('Conversations'));
});

it('returns to the parent screens without leaving the session when opened from a details link', async () => {
  await render('/sessions/root?pane=details');
  expect(dialog()?.textContent).toContain('Diagnostics');

  button('Back to Session', dialog()!).click();
  await tick();
  expect(location.search).toBe('?pane=session');

  button('Back to chat', dialog()!).click();
  await tick();
  expect(location.pathname + location.search).toBe('/sessions/root');
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('keeps the desktop pane open when a viewport resize unmounts the mobile drawer', async () => {
  const target = await render();
  target.querySelector<HTMLButtonElement>('button[aria-label="Session"]')!.click();
  await tick();
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

  panelStore.setContainerWidth(1440);
  await tick();

  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(panelStore.open).toBe(true);
});

describe('mobile Session pane marker', () => {
  it('shows and clears the marker as subagents appear and disappear', async () => {
    const target = await render();
    expect(hasMarker(target)).toBe(false);

    setSubagents('root', 1, [node]);
    await tick();
    expect(hasMarker(target)).toBe(true);

    setSubagents('root', 2, []);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('shows and clears the marker as panels appear and disappear', async () => {
    const target = await render();
    expect(hasMarker(target)).toBe(false);

    setPanels('root', true);
    await tick();
    expect(hasMarker(target)).toBe(true);

    setPanels('root', false);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('follows the viewed root and keeps the marker until all its sources are gone', async () => {
    const target = await render();
    setSubagents('other', 1, [node]);
    setPanels('other', true);
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.switchTo('other');
    await tick();
    expect(hasMarker(target)).toBe(true);

    setSubagents('other', 2, []);
    await tick();
    expect(hasMarker(target)).toBe(true);

    sessionRegistry.switchTo('root');
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.switchTo('other');
    setPanels('other', false);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('keeps the root marker when a child conversation is selected', async () => {
    setSubagents('root', 1, [node]);
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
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
    const target = await render();
    sessionRegistry.selectSubagentView('root', ['worker']);
    await tick();
    expect(hasMarker(target)).toBe(true);
  });

  it('continues to show the marker for viewed-session downloads', async () => {
    const target = await render();
    const download = { id: 'file', filename: 'report.pdf', sizeBytes: 1, href: '/d/file' };
    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'other', cause: 'restored', downloads: [download] });
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'root', cause: 'restored', downloads: [download] });
    await tick();
    expect(hasMarker(target)).toBe(true);

    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'root', cause: 'consumed', downloads: [] });
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('continues to show the marker when an update is available', async () => {
    vi.spyOn(updateStore, 'showMarker', 'get').mockReturnValue(true);
    const target = await render();
    expect(hasMarker(target)).toBe(true);
  });
});
