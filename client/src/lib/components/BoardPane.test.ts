// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse, SubagentBoard, SubagentBoardPost } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import Panel from './Panel.svelte';

const root: SubagentBoard = { boardId: 'a', parentPath: [], latest: 0, members: ['parent', 'worker'] };
const nested: SubagentBoard = { boardId: 'b', parentPath: ['worker', 'design'], latest: 0, members: ['parent', 'scout'] };
let component: ReturnType<typeof mount>;

function directory(...boards: Array<SubagentBoard>): void {
  sessionRegistry.handleEvent({ type: 'subagent_boards', sessionId: 'root', boards });
}

function post(sequence: number, message: string, extra: Partial<SubagentBoardPost> = {}): SubagentBoardPost {
  return { boardId: root.boardId, sequence, message, author: 'worker', mentions: [], kind: 'post', timestamp: 1000 * sequence, ...extra };
}

function page(...posts: Array<SubagentBoardPost>): PimoteResponse {
  return { id: 'read', success: true, data: { posts } };
}

function push(value: SubagentBoardPost): void {
  sessionRegistry.handleEvent({ type: 'subagent_board_post', sessionId: 'root', cursor: value.sequence, post: value });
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

async function choose(boardId: string): Promise<void> {
  const selector = document.querySelector<HTMLSelectElement>('select[aria-label="Team"]')!;
  selector.value = boardId;
  selector.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
}

function messages(): Array<string> {
  return [...document.querySelectorAll('[role="log"] article > p:last-child')].map((item) => item.textContent.trim());
}

beforeEach(() => {
  connection.ready = true;
  sessionRegistry.addSession('root', '/workspace', 'project');
  sessionRegistry.switchTo('root');
  component = mount(Panel, { target: document.body });
});

afterEach(async () => {
  await unmount(component);
  vi.restoreAllMocks();
  connection.ready = false;
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  sessionStorage.clear();
  document.body.replaceChildren();
});

it('reads a nested team from the root, refreshes its roster and keeps each draft on its own board', async () => {
  const assignment = post(1, 'Check the route', { boardId: nested.boardId, author: 'parent', kind: 'assignment', mentions: ['scout'] });
  const send = vi.spyOn(connection, 'send').mockResolvedValue(page(assignment));
  directory({ ...nested, latest: 1 }, root);
  await tick();
  expect(button('Team boards').textContent).toContain('1 unread');
  button('Team boards').click();
  await tick();
  expect(send).not.toHaveBeenCalled();
  write('Root draft');
  button('Go to worker / design team, 1 unread').click();
  await vi.waitFor(() => expect(messages()).toEqual(['Check the route']));
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'subagent_board_read', sessionId: 'root', boardId: nested.boardId });
  expect(document.querySelector('[role="log"]')?.textContent).toContain('Assignment');
  expect(composer().value).toBe('');
  button('Mention scout').click();
  expect(composer().value).toBe('@scout ');
  directory(root, { ...nested, latest: 1, members: ['parent', 'writer'] });
  await tick();
  expect(button('Mention writer')).toBeDefined();
  expect(document.querySelector('[aria-label="Mention scout"]')).toBeNull();
  expect(composer().value).toBe('@scout ');
  await choose(root.boardId);
  expect(composer().value).toBe('Root draft');
  expect(messages()).toEqual([]);
  button('Back to panels').click();
  await tick();
  expect(button('Team boards').textContent).not.toContain('unread');
});

it('merges pages with live and replayed posts, pauses unread progress while scrolled up, and fills a reconnect gap', async () => {
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValueOnce(page(post(3, 'Three')))
    .mockResolvedValueOnce(page(post(1, 'One'), post(2, 'Two')));
  directory({ ...root, latest: 3 });
  await tick();
  button('Team boards').click();
  await vi.waitFor(() => expect(messages()).toEqual(['Three']));
  button('Load earlier posts').click();
  await vi.waitFor(() => expect(messages()).toEqual(['One', 'Two', 'Three']));
  expect(send).toHaveBeenLastCalledWith({ type: 'subagent_board_read', sessionId: 'root', boardId: root.boardId, before: 3 });
  const log = document.querySelector<HTMLElement>('[role="log"]')!;
  Object.defineProperties(log, { clientHeight: { value: 180 }, scrollHeight: { value: 900 } });
  log.scrollTop = 0;
  log.dispatchEvent(new Event('scroll'));
  push(post(4, 'Four'));
  sessionRegistry.handleEvent({ type: 'buffered_events', sessionId: 'root', events: [{ type: 'subagent_board_post', sessionId: 'root', cursor: 7, post: post(4, 'Four') }] });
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
  expect(button('Team boards').textContent).not.toContain('unread');
});

it('posts only to the chosen board, preserves failed drafts and deduplicates the live echo and confirmation', async () => {
  const sent = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce({ id: 'a', success: false, error: 'Please try again' }).mockReturnValueOnce(sent.promise);
  directory(root, nested);
  await tick();
  button('Team boards').click();
  await tick();
  await choose(nested.boardId);
  button('Mention all').click();
  const message = composer().value + 'What’s left?';
  write(message);
  await tick();
  button('Post').click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Please try again'));
  expect(composer().value).toBe('@all What’s left?');
  composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  expect(send).toHaveBeenLastCalledWith({ type: 'subagent_board_post', sessionId: 'root', boardId: nested.boardId, message });
  const published = post(1, message, { boardId: nested.boardId, author: 'user', mentions: ['parent', 'scout'] });
  push(published);
  write('Next question');
  sent.resolve({ id: 'b', success: true, data: { post: published } });
  await tick();
  expect(messages()).toEqual([message]);
  expect(composer().value).toBe('Next question');
  await choose(root.boardId);
  expect(messages()).toEqual([]);
  expect(sessionRegistry.viewed?.messages).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps posts received while history is loading and highlights only the confirmed local mention', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockReturnValueOnce(pending.promise);
  directory({ ...root, latest: 1 });
  await tick();
  button('Team boards').click();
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
  button('Team boards').click();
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
  expect(button('Team boards').textContent).not.toContain('unread');
});
