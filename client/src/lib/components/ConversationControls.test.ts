// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { createMobileConversationNavigation } from '#lib/mobile-conversation-navigation.js';
import type { SubagentNodeSnapshot } from '@pimote/shared';
import ConversationControls from './ConversationControls.svelte';
import DesktopTeamPane from './DesktopTeamPane.svelte';
import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { downloadUi } from '#lib/stores/download-ui.svelte.js';
import { panelStore } from '#lib/stores/panel-store.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

const node: SubagentNodeSnapshot = {
  path: ['worker'],
  incarnation: 'inc-1',
  conversationId: 'child',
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

  return createMobileConversationNavigation({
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
  conversationRegistry.addConversation('root', '/workspace/root', 'root');
  conversationRegistry.addConversation('other', '/workspace/other', 'other');
  conversationRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  removePopstateListener?.();
  vi.restoreAllMocks();
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.clearSubagentRoot('other');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  downloadUi.clearConversation('root');
  downloadUi.clearConversation('other');
  panelStore.reset();
  connection.phase = 'idle';
  desktopPanes.closeRight();
  document.body.replaceChildren();
});

async function render(url = '/conversations/root'): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(ConversationControls, { target, props: { navigation: browserNavigation(url) } });
  await tick();
  return target;
}

function setSubagents(conversationId: string, sequence: number, nodes: Array<SubagentNodeSnapshot>): void {
  conversationRegistry.handleEvent({ type: 'subagent_snapshot', conversationId, sequence, ready: true, nodes });
}

function setPanels(conversationId: string, present: boolean): void {
  conversationRegistry.handleEvent({
    type: 'panel_update',
    conversationId,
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
  conversationRegistry.handleEvent({ type: 'subagent_boards', conversationId: 'root', boards: [{ boardId: 'team', parentPath: [], latest: 0, members: ['parent', 'worker'] }] });
}

it('only opens the desktop pane on request and forgets the request when the last registered agent leaves or the root changes', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(ConversationControls, { target });
  const pane = mount(DesktopTeamPane, { target, props: { visible: true } });
  try {
    setPanels('root', true);
    await tick();
    expect(target.querySelector('[aria-label="Subagent board"]')).toBeNull();
    addTeam();
    await tick();
    expect(button('Subagent board').getAttribute('aria-expanded')).toBe('false');
    button('Subagent board').click();
    await tick();
    button('Subagents').click();
    await tick();
    expect(button('Open worker chat')).toBeDefined();
    conversationRegistry.handleEvent({ type: 'subagent_snapshot', conversationId: 'root', sequence: 2, ready: false, nodes: [] });
    await tick();
    expect(desktopPanes.rightOpen).toBe(true);
    setSubagents('root', 3, [node]);
    await tick();
    expect(button('Open worker chat')).toBeDefined();
    setSubagents('root', 4, []);
    await tick();
    expect(target.querySelector('[aria-label="Subagent board"]')).toBeNull();
    setSubagents('root', 5, [node]);
    await tick();
    expect(button('Subagent board').getAttribute('aria-expanded')).toBe('false');
    button('Subagent board').click();
    await tick();
    button('Maximize pane').click();
    await tick();
    expect(button('Restore right pane')).toBeDefined();
    expect(button('Open worker chat')).toBeDefined();
    expect(button('Switch board')).toBeDefined();
    expect(dialog()).toBeNull();
    conversationRegistry.switchTo('other');
    await tick();
    conversationRegistry.switchTo('root');
    await tick();
    expect(button('Subagent board').getAttribute('aria-expanded')).toBe('false');
  } finally {
    await unmount(pane);
  }
});

it('keeps the roster available across board discovery and restores it when opening a child chat', async () => {
  setSubagents('root', 1, [node]);
  const open = vi.spyOn(conversationRegistry, 'openSubagentView').mockResolvedValue(null);
  desktopPanes.toggleRight();
  component = mount(DesktopTeamPane, { target: document.body, props: { visible: true } });
  await tick();
  expect(button('Open worker chat')).toBeDefined();
  expect(document.querySelector('[aria-label="Switch board"]')).toBeNull();
  button('Maximize pane').click();
  await tick();
  expect(button('Show root conversation')).toBeDefined();
  addTeam();
  await tick();
  expect(button('Switch board')).toBeDefined();
  expect(document.querySelector('[aria-label="Show root conversation"]')).toBeNull();
  setSubagents('root', 2, [node, { ...node, path: ['worker', 'scout'], incarnation: 'inc-2', conversationId: 'scout' }]);
  await tick();
  button('Collapse all').click();
  await tick();
  expect(document.querySelector('[aria-label="Open worker/scout chat"]')).toBeNull();
  button('Expand all').click();
  await tick();
  expect(button('Open worker/scout chat')).toBeDefined();
  button('Restore right pane').click();
  await tick();
  button('Subagents').click();
  await tick();
  button('Maximize pane').click();
  await tick();
  button('Open worker chat').click();
  await tick();
  expect(open).toHaveBeenCalledWith('root', ['worker']);
  expect(button('Subagents').getAttribute('aria-pressed')).toBe('true');
  expect(button('Open worker chat')).toBeDefined();
});

it('opens the board directly, preserves a draft across the agent tree and follows browser Back and Forward', async () => {
  addTeam();
  const target = await render('/conversations/root?keep=1');
  button('Subagent board', target).click();
  await tick();
  expect(location.search).toBe('?keep=1&pane=boards');
  expect(dialog()?.querySelector('[aria-label="Maximize pane"]')).toBeNull();
  button('Mention parent', dialog()!).click();
  expect(button('Subagents', dialog()!).textContent).toContain('1');
  button('Subagents', dialog()!).click();
  await tick();
  expect(location.search).toContain('pane=agents');
  expect(button('Open worker chat', dialog()!)).toBeDefined();
  history.back();
  await vi.waitFor(() => expect(dialog()?.querySelector<HTMLTextAreaElement>('[aria-label="Board message"]')?.value).toBe('@parent '));
  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('?keep=1');
  conversationRegistry.handleEvent({
    type: 'subagent_board_post',
    cursor: 1,
    conversationId: 'root',
    post: { boardId: 'team', sequence: 1, timestamp: 1000, message: 'Review', author: 'parent', kind: 'post', mentions: [] },
  });
  await tick();
  expect(button('Subagent board', target).textContent).toContain('1 unread');
  history.forward();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('Subagents'));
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
  const inspect = button('Open worker chat', dialog()!);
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

it('opens desktop conversation actions with outputs and details but no duplicate composer or workspace controls', async () => {
  vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
  conversationRegistry.viewed!.gitBranch = 'main';
  setPanels('root', true);
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(ConversationControls, { target });
  const trigger = button('Conversation actions', target);
  trigger.click();
  await tick();

  const actions = dialog()!;
  expect(actions.textContent).toContain('Report');
  expect(button('Edit workspace AGENTS.md', actions)).toBeDefined();
  expect(actions.querySelector('[aria-label="Git branch info: main"]')).toBeNull();
  expect(button('Copy conversation id', actions)).toBeDefined();
  expect(actions.textContent).not.toContain('Run settings');
  expect(actions.textContent).not.toContain('Workspace');
  expect(actions.querySelector('[aria-label="Start voice call"]')).toBeNull();

  trigger.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('keeps conversation actions independent of the team and supports legacy details links', async () => {
  addTeam();
  setPanels('root', true);
  const target = await render('/conversations/root?pane=details');
  expect(dialog()?.textContent).toContain('Report');
  expect(dialog()?.textContent).toContain('Run settings');
  expect(dialog()?.textContent).toContain('Conversation details');
  expect(dialog()?.textContent).not.toContain('All subagents');
  setSubagents('root', 2, []);
  await tick();
  button('Back to chat', dialog()!).click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(location.search).toBe('');
  button('Conversation actions', target).click();
  await tick();
  expect(location.search).toBe('?pane=conversation');
  history.back();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

it('opens the root download inbox on explicit notification action only', async () => {
  await render();
  const download = { id: 'file', filename: 'report.pdf', sizeBytes: 1, href: '/d/file' };
  conversationRegistry.handleEvent({ type: 'download_update', conversationId: 'root', cause: 'restored', downloads: [download] });
  await tick();
  expect(dialog()).toBeNull();
  downloadUi.openDownloadInbox('root');
  await tick();
  expect(dialog()?.textContent).toContain('report.pdf');
  expect(downloadUi.inboxOpenConversationId).toBeNull();
});
