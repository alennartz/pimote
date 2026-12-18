// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { createMobileSessionNavigation } from '#lib/mobile-session-navigation.js';
import type { SubagentNodeSnapshot } from '@pimote/shared';
import SessionControls from './SessionControls.svelte';
import DesktopTeamPane from './DesktopTeamPane.svelte';
import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { downloadUi } from '#lib/stores/download-ui.svelte.js';
import { panelStore } from '#lib/stores/panel-store.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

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
  connection.phase = 'ready';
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
  connection.phase = 'idle';
  desktopPanes.closeRight();
  document.body.replaceChildren();
});

async function render(url = '/sessions/root'): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(SessionControls, { target, props: { navigation: browserNavigation(url) } });
  await tick();
  return target;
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

function addTeam() {
  setSubagents('root', 1, [node]);
  sessionRegistry.handleEvent({ type: 'subagent_boards', sessionId: 'root', boards: [{ boardId: 'team', parentPath: [], latest: 0, members: ['parent', 'worker'] }] });
}

it('only opens the desktop pane on request and forgets the request when the last registered agent leaves or the root changes', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(SessionControls, { target });
  const pane = mount(DesktopTeamPane, { target, props: { visible: true } });
  try {
    setPanels('root', true);
    await tick();
    expect(target.querySelector('[aria-label="Team board"]')).toBeNull();
    addTeam();
    await tick();
    expect(button('Team board').getAttribute('aria-expanded')).toBe('false');
    button('Team board').click();
    await tick();
    button('Agents').click();
    await tick();
    expect(button('Inspect worker')).toBeDefined();
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: 'root', sequence: 2, ready: false, nodes: [] });
    await tick();
    expect(desktopPanes.rightOpen).toBe(true);
    setSubagents('root', 3, [node]);
    await tick();
    expect(button('Inspect worker')).toBeDefined();
    setSubagents('root', 4, []);
    await tick();
    expect(target.querySelector('[aria-label="Team board"]')).toBeNull();
    setSubagents('root', 5, [node]);
    await tick();
    expect(button('Team board').getAttribute('aria-expanded')).toBe('false');
    button('Team board').click();
    await tick();
    button('Expand board').click();
    await tick();
    expect(button('Collapse board')).toBeDefined();
    sessionRegistry.switchTo('other');
    await tick();
    sessionRegistry.switchTo('root');
    await tick();
    expect(button('Team board').getAttribute('aria-expanded')).toBe('false');
  } finally {
    await unmount(pane);
  }
});

it('opens the board directly, preserves a draft across the agent tree and follows browser Back and Forward', async () => {
  addTeam();
  const target = await render('/sessions/root?keep=1');
  button('Team board', target).click();
  await tick();
  expect(location.search).toBe('?keep=1&pane=boards');
  button('Post to Root team', dialog()!).click();
  await tick();
  button('Mention parent', dialog()!).click();
  button('Agents', dialog()!).click();
  await tick();
  expect(location.search).toContain('pane=agents');
  button('Inspect worker', dialog()!).click();
  await tick();
  expect(button('Inspect worker', dialog()!).getAttribute('aria-expanded')).toBe('true');
  history.back();
  await vi.waitFor(() => expect(dialog()?.querySelector<HTMLTextAreaElement>('[aria-label="Board message"]')?.value).toBe('@parent '));
  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('?keep=1');
  sessionRegistry.handleEvent({
    type: 'subagent_board_post',
    cursor: 1,
    sessionId: 'root',
    post: { boardId: 'team', sequence: 1, timestamp: 1000, message: 'Review', author: 'parent', kind: 'post', mentions: [] },
  });
  await tick();
  expect(button('Team board', target).textContent).toContain('1 unread');
  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('Agents'));
  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('All subagents'));
  setSubagents('root', 2, []);
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('?keep=1');
});

it('opens the tree directly for a provider without boards and supports a rightward swipe back to chat', async () => {
  setSubagents('root', 1, [node]);
  const target = await render();
  button('All subagents', target).click();
  await tick();
  const inspect = button('Inspect worker', dialog()!);
  function touch(type: string, x: number, y: number, id = 1) {
    inspect.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y, bubbles: true }));
  }
  touch('pointerdown', 20, 10);
  touch('pointerup', 120, 210);
  touch('pointerdown', 10, 10);
  touch('pointercancel', 100, 10);
  touch('pointerup', 130, 10);
  touch('pointerdown', 10, 10);
  touch('pointerdown', 35, 12, 2);
  touch('pointerup', 130, 10);
  await tick();
  expect(dialog()).not.toBeNull();
  touch('pointerdown', 20, 10);
  touch('pointermove', 60, 10);
  touch('pointerup', 130, 10);
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('opens desktop session actions with outputs and details but no duplicate composer or workspace controls', async () => {
  vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
  sessionRegistry.viewed!.gitBranch = 'main';
  setPanels('root', true);
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(SessionControls, { target });
  const trigger = button('Session actions', target);
  trigger.click();
  await tick();

  const actions = dialog()!;
  expect(actions.textContent).toContain('Report');
  expect(button('Edit workspace AGENTS.md', actions)).toBeDefined();
  expect(button('Git branch info: main', actions)).toBeDefined();
  expect(button('Copy session id', actions)).toBeDefined();
  expect(actions.textContent).not.toContain('Run settings');
  expect(actions.textContent).not.toContain('Workspace');
  expect(actions.querySelector('[aria-label="Start voice call"]')).toBeNull();

  trigger.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('keeps session actions independent of the team and supports legacy details links', async () => {
  addTeam();
  setPanels('root', true);
  const target = await render('/sessions/root?pane=details');
  expect(dialog()?.textContent).toContain('Report');
  expect(dialog()?.textContent).toContain('Run settings');
  expect(dialog()?.textContent).toContain('Session details');
  expect(dialog()?.textContent).not.toContain('All subagents');
  setSubagents('root', 2, []);
  await tick();
  button('Back to chat', dialog()!).click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('');
  button('Session actions', target).click();
  await tick();
  expect(location.search).toBe('?pane=session');
  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('opens the root download inbox on explicit notification action only', async () => {
  await render();
  const download = { id: 'file', filename: 'report.pdf', sizeBytes: 1, href: '/d/file' };
  sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'root', cause: 'restored', downloads: [download] });
  await tick();
  expect(dialog()).toBeNull();
  downloadUi.openDownloadInbox('root');
  await tick();
  expect(dialog()?.textContent).toContain('report.pdf');
  expect(downloadUi.inboxOpenSessionId).toBeNull();
});
