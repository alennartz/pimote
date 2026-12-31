// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse, SubagentBoard, SubagentBoardPost } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { fromStore, writable } from 'svelte/store';
import TeamPane from './TeamPane.svelte';

const { isMobileViewport, closeDrawer } = vi.hoisted(() => ({ isMobileViewport: vi.fn(() => false), closeDrawer: vi.fn() }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport }));
vi.mock('#lib/mobile-conversation-router.js', () => ({ mobileConversationNavigation: { close: closeDrawer } }));

const root: SubagentBoard = { boardId: 'a', parentPath: [], latest: 0, members: ['parent', 'worker'] };
const nested: SubagentBoard = { boardId: 'b', parentPath: ['worker', 'design'], latest: 0, members: ['parent', 'scout'] };
let component: ReturnType<typeof mount>;

function directory(...boards: Array<SubagentBoard>): void {
  conversationRegistry.handleEvent({ type: 'subagent_boards', conversationId: 'root', boards });
}

function post(sequence: number, message: string, extra: Partial<SubagentBoardPost> = {}): SubagentBoardPost {
  return { boardId: root.boardId, sequence, message, author: 'worker', mentions: [], kind: 'post', timestamp: 1000 * sequence, ...extra };
}

function page(...posts: Array<SubagentBoardPost>): PimoteResponse {
  return { id: 'read', success: true, data: { posts } };
}

function push(value: SubagentBoardPost): void {
  conversationRegistry.handleEvent({ type: 'subagent_board_post', conversationId: 'root', cursor: value.sequence, post: value });
}

function button(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent?.trim()) === label);
  expect(match, label).toBeDefined();
  return match!;
}

function composer(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Board message"]')!;
}

function write(message: string): void {
  composer().value = message;
  composer().dispatchEvent(new Event('input', { bubbles: true }));
}

const nestedLabel = 'worker / design board';

async function choose(team: string): Promise<void> {
  button('Switch board').click();
  await tick();
  button(team).click();
  await tick();
}

const closePane = vi.fn();

function mountPane(mobile = false) {
  isMobileViewport.mockReturnValue(mobile);
  const agents = fromStore(writable(false));
  const expanded = fromStore(writable(false));
  return mount(TeamPane, {
    target: document.body,
    props: {
      rootConversationId: 'root',
      get agents() {
        return agents.current;
      },
      get expanded() {
        return expanded.current;
      },
      onAgents: () => (agents.current = true),
      onBack: () => (agents.current = false),
      onClose: closePane,
      onExpand: mobile ? undefined : () => (expanded.current = !expanded.current),
    },
  });
}

function messages(): Array<string> {
  return [...document.querySelectorAll('[role="log"] article > p:last-child')].map((item) => item.textContent.trim());
}

beforeEach(() => {
  connection.ready = true;
  conversationRegistry.addConversation('root', '/workspace', 'project');
  conversationRegistry.switchTo('root');
  vi.clearAllMocks();
  component = mountPane();
});

afterEach(async () => {
  await unmount(component);
  vi.restoreAllMocks();
  connection.ready = false;
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  sessionStorage.clear();
  document.body.replaceChildren();
});

it('reads a nested team from the root, refreshes its roster and keeps each draft on its own board', async () => {
  const assignment = post(1, 'Check the route', { boardId: nested.boardId, author: 'parent', kind: 'assignment', mentions: ['scout'] });
  const send = vi.spyOn(connection, 'send').mockResolvedValue(page(assignment));
  directory({ ...nested, latest: 1 }, root);
  await tick();
  expect(button('Switch board').textContent).toContain('1 unread');
  expect(send).not.toHaveBeenCalled();
  write('Root draft');
  button('Switch board').click();
  await tick();
  expect(button(nestedLabel).textContent).toContain('1 unread');
  expect(button(nestedLabel).textContent).toContain('design · scout');
  button(nestedLabel).click();
  await vi.waitFor(() => expect(messages()).toEqual(['Check the route']));
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'subagent_board_read', conversationId: 'root', boardId: nested.boardId });
  expect(document.querySelector('[role="log"]')?.textContent).toContain('Assignment');
  expect(composer().value).toBe('');
  button('Mention scout').click();
  expect(composer().value).toBe('@scout ');
  directory(root, { ...nested, latest: 1, members: ['parent', 'writer'] });
  await tick();
  expect(button('Mention writer')).toBeDefined();
  expect(document.querySelector('[aria-label="Mention scout"]')).toBeNull();
  expect(composer().value).toBe('@scout ');
  await choose('Root board');
  expect(composer().value).toBe('Root draft');
  expect(messages()).toEqual([]);
  expect(button('Switch board').textContent).not.toContain('unread');
});

it('merges pages with live and replayed posts, pauses unread progress while scrolled up, and fills a reconnect gap', async () => {
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValueOnce(page(post(3, 'Three')))
    .mockResolvedValueOnce(page(post(1, 'One'), post(2, 'Two')));
  directory({ ...root, latest: 3 });
  await tick();
  await vi.waitFor(() => expect(messages()).toEqual(['Three']));
  button('Load earlier posts').click();
  await vi.waitFor(() => expect(messages()).toEqual(['One', 'Two', 'Three']));
  expect(send).toHaveBeenLastCalledWith({ type: 'subagent_board_read', conversationId: 'root', boardId: root.boardId, before: 3 });
  const log = document.querySelector<HTMLElement>('[role="log"]')!;
  Object.defineProperties(log, { clientHeight: { value: 180 }, scrollHeight: { value: 900 } });
  log.scrollTop = 0;
  log.dispatchEvent(new Event('scroll'));
  push(post(4, 'Four'));
  conversationRegistry.handleEvent({
    type: 'buffered_events',
    conversationId: 'root',
    events: [{ type: 'subagent_board_post', conversationId: 'root', cursor: 7, post: post(4, 'Four') }],
  });
  await tick();
  expect(log.scrollTop).toBe(0);
  expect(messages()).toEqual(['One', 'Two', 'Three', 'Four']);
  button('1 new').click();
  await tick();
  expect(log.scrollTop).toBeGreaterThan(0);
  connection.ready = false;
  directory({ ...root, latest: 6 });
  await tick();
  expect(send).toHaveBeenCalledTimes(2);
  send.mockResolvedValueOnce(page(post(4, 'Four'), post(5, 'Five'), post(6, 'Six')));
  connection.ready = true;
  await vi.waitFor(() => expect(messages()).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Six']));
  expect(conversationRegistry.subagentRoots.root.boards.unread).toBe(0);
});

it('posts only to the chosen board, preserves failed drafts and deduplicates the live echo and confirmation', async () => {
  const sent = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce({ id: 'a', success: false, error: 'Please try again' }).mockReturnValueOnce(sent.promise);
  directory(root, nested);
  await tick();
  await choose(nestedLabel);
  button('Mention all').click();
  const message = composer().value + 'What’s left?';
  write(message);
  await tick();
  button(`Post to ${nestedLabel}`).click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Please try again'));
  expect(composer().value).toBe('@all What’s left?');
  composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  expect(send).toHaveBeenLastCalledWith({ type: 'subagent_board_post', conversationId: 'root', boardId: nested.boardId, message });
  const published = post(1, message, { boardId: nested.boardId, author: 'user', mentions: ['parent', 'scout'] });
  push(published);
  write('Next question');
  sent.resolve({ id: 'b', success: true, data: { post: published } });
  await tick();
  expect(messages()).toEqual([message]);
  expect(composer().value).toBe('Next question');
  await choose('Root board');
  expect(messages()).toEqual([]);
  expect(conversationRegistry.viewed?.messages).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps posts received while history is loading and highlights only the confirmed local mention', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockReturnValueOnce(pending.promise);
  directory({ ...root, latest: 1 });
  await tick();
  const update = '@parent Check the @external package';
  push(post(2, update, { mentions: ['parent'] }));
  pending.resolve(page(post(1, 'Initial review')));
  await vi.waitFor(() => expect(messages()).toEqual(['Initial review', update]));
  expect([...document.querySelectorAll('[role="log"] mark')].map((element) => element.textContent)).toEqual(['@parent']);
  expect(send).toHaveBeenCalledTimes(1);
});

it('retries failed history and ignores late responses and events for a replacement team at the same path', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  vi.spyOn(connection, 'send').mockResolvedValueOnce({ id: 'read', success: false, error: 'History not available' }).mockReturnValueOnce(pending.promise);
  directory({ ...root, latest: 1 });
  await tick();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('History not available'));
  button('Retry').click();
  write('Unsent draft');
  directory({ ...root, boardId: 'replacement' });
  await tick();
  pending.resolve(page(post(1, 'Previous team')));
  push(post(2, 'Late'));
  await tick();
  expect(composer().value).toBe('');
  expect(messages()).toEqual([]);
  expect(conversationRegistry.subagentRoots.root.boards.unread).toBe(0);
});

it('keeps the reader’s place and draft while Subagents is open, without marking either board read', async () => {
  const first = post(1, 'First');
  const next = post(2, 'New');
  vi.spyOn(connection, 'send').mockResolvedValueOnce(page(first)).mockResolvedValueOnce(page(first, next));
  directory({ ...root, latest: 1 }, nested);
  await vi.waitFor(() => expect(messages()).toEqual(['First']));
  write('Draft');
  const log = document.querySelector<HTMLElement>('[role="log"]')!;
  Object.defineProperties(log, { clientHeight: { value: 180 }, scrollHeight: { value: 900 } });
  log.scrollTop = 150;
  log.dispatchEvent(new Event('scroll'));
  button('Subagents').click();
  await tick();
  expect(document.querySelector('[role="log"]')).toBeNull();
  expect(button('Subagents').getAttribute('aria-pressed')).toBe('true');
  push(next);
  push(post(1, 'Nested', { boardId: nested.boardId }));
  await tick();
  expect(document.body.textContent).toContain('2 unread');
  button('Subagent board').click();
  await vi.waitFor(() => expect(messages()).toEqual(['First', 'New']));
  expect(composer().value).toBe('Draft');
  expect(document.querySelector('[role="log"]')?.scrollTop).toBe(150);
  expect(button('Switch board').textContent).toContain('1 unread');
  button('1 new').click();
  await tick();
  expect(conversationRegistry.subagentRoots.root.boards.unread).toBe(1);
});

it('switches boards in the maximized pane and restores the Subagents tab without losing either draft', async () => {
  directory(root, nested);
  await tick();
  write('Root draft');
  button('Subagents').click();
  await tick();
  button('Maximize pane').click();
  await tick();
  expect(composer().value).toBe('Root draft');
  await choose(nestedLabel);
  write('Nested draft');
  button('Restore right pane').click();
  await tick();
  expect(button('Subagents').getAttribute('aria-pressed')).toBe('true');
  expect(composer()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(button('Maximize pane')));
  button('Subagent board').click();
  await tick();
  expect(composer().value).toBe('Nested draft');
  await choose('Root board');
  expect(composer().value).toBe('Root draft');
  button('Maximize pane').click();
  await tick();
  composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  expect(button('Subagent board').getAttribute('aria-pressed')).toBe('true');
  expect(closePane).not.toHaveBeenCalled();
});

it('opens the current child and parent by their full paths on mobile, not former members or the user', async () => {
  await unmount(component);
  component = mountPane(true);
  const open = vi.spyOn(conversationRegistry, 'openSubagentView').mockResolvedValue(null);
  const authors = ['scout', 'parent', 'former', 'user'];
  vi.spyOn(connection, 'send').mockResolvedValue(page(...authors.map((author, index) => post(index + 1, author, { boardId: nested.boardId, author }))));
  directory({ ...nested, latest: authors.length });
  await vi.waitFor(() => expect(messages()).toEqual(authors));
  expect(document.querySelectorAll('article button')).toHaveLength(2);
  button('Open worker/design/scout chat').click();
  expect(open).toHaveBeenCalledWith('root', ['worker', 'design', 'scout']);
  button('Open worker/design chat').click();
  expect(open).toHaveBeenCalledWith('root', ['worker', 'design']);
  expect(closeDrawer).toHaveBeenCalledTimes(2);
  button('Back to chat').click();
  expect(closePane).toHaveBeenCalledOnce();
});

it('shows the tree without boards and reveals the root chat from an expanded board', async () => {
  const select = vi.spyOn(conversationRegistry, 'selectSubagentView');
  expect(button('Show root conversation')).toBeDefined();
  vi.spyOn(connection, 'send').mockResolvedValue(page(post(1, 'Welcome', { author: 'parent' })));
  directory({ ...root, latest: 1 });
  await vi.waitFor(() => expect(messages()).toEqual(['Welcome']));
  write('Wait for review');
  button('Maximize pane').click();
  await tick();
  await vi.waitFor(() => expect(document.activeElement).toBe(button('Restore right pane')));
  expect(document.querySelector('[aria-label="Close pane"]')).toBeNull();
  expect(document.querySelector('[aria-label="Show root conversation"]')).toBeNull();
  expect(composer().value).toBe('Wait for review');
  button('Root chat').click();
  await tick();
  expect(select).toHaveBeenCalledWith('root', null);
  expect(button('Subagent board').getAttribute('aria-pressed')).toBe('true');
  expect(composer().value).toBe('Wait for review');
  button('Close pane').click();
  expect(closePane).toHaveBeenCalledOnce();
});

it('clears a confirmed draft and keeps the composer ready for a follow-up', async () => {
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'post', success: true, data: { post: post(1, 'Ready', { author: 'user' }) } });
  directory(root);
  await tick();
  write('Ready');
  await tick();
  button('Post to Root board').click();
  await vi.waitFor(() => expect(messages()).toEqual(['Ready']));
  expect(composer().value).toBe('');
  expect(button('Post to Root board').disabled).toBe(true);
  expect(document.activeElement).toBe(composer());
});
