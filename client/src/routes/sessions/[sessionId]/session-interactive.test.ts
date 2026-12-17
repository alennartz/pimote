// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PimoteAgentMessage } from '@pimote/shared';
import MessageList from '#lib/components/MessageList.svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { pushSharedImages } from '#lib/stores/input-bar.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import SessionPage from './+page.svelte';

vi.mock('$app/state', () => ({ page: { params: { sessionId: 'root' } } }));

const text = '```interactive\nchosen = pick(["Tea", "Coffee"], "Drinks")\nreply("Drinks", chosen)\n```';
const question: PimoteAgentMessage = { role: 'assistant', content: [{ type: 'text', text }] };
let page: ReturnType<typeof mount>;

beforeEach(() => {
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  connection.ready = true;
  sessionRegistry.addSession('root', '/work', 'work');
  sessionRegistry.switchTo('root');
  const root = sessionRegistry.viewed!;
  root.messages = [question];
  root.messageKeys = sessionRegistry.generateMessageKeys(1);
});

afterEach(async () => {
  await unmount(page);
  sessionRegistry.sessions = {};
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.viewedSessionId = null;
  connection.ready = false;
  vi.restoreAllMocks();
});

function composer() {
  return document.querySelector<HTMLTextAreaElement>('#session-composer')!;
}

function control(label: string) {
  return [...document.querySelectorAll<HTMLElement>('button, label')].find((el) => el.textContent?.trim() === label);
}

it('adds an editable reply to the current draft without steering a running agent or disturbing attachments', async () => {
  const root = sessionRegistry.viewed!;
  root.isStreaming = true;
  page = mount(SessionPage, { target: document.body });
  await tick();
  const editor = composer();
  editor.value = 'Please also bring milk.\n';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  editor.select();
  pushSharedImages(['data:image/png;base64,AAAA']);
  await tick();
  vi.mocked(connection.send).mockClear();
  control('Tea')!.click();
  await tick();
  expect(editor.value).toBe('Please also bring milk.\n');
  const add = control('Add to reply')!;
  add.focus();
  add.click();
  await tick();
  expect(editor.value).toBe('Please also bring milk.\n\nDrinks: Tea');
  expect(root.draftText).toBe(editor.value);
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(editor.value.length);
  expect(document.querySelector('img[alt="Staged"]')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  expect(connection.send).not.toHaveBeenCalled();
});

it('keeps a selection when the final message revises prose around an unchanged streamed fence', async () => {
  const root = sessionRegistry.viewed!;
  root.messages = [];
  root.messageKeys = [];
  sessionRegistry.handleEvent({ type: 'message_start', sessionId: 'root', cursor: 1, role: 'assistant' });
  sessionRegistry.handleEvent({ type: 'message_update', sessionId: 'root', cursor: 2, subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' } });
  sessionRegistry.handleEvent({
    type: 'message_update',
    sessionId: 'root',
    cursor: 3,
    subtype: 'delta',
    contentIndex: 0,
    content: { type: 'text', text: `${text}\n\nAlmost done…` },
  });
  page = mount(SessionPage, { target: document.body });
  await tick();
  control('Tea')!.click();
  await tick();
  sessionRegistry.handleEvent({ type: 'message_end', sessionId: 'root', cursor: 4, message: { ...question, entryId: 'saved-answer' } });
  await tick();
  // A transcript snapshot replaces local row keys, but not persisted entry identities.
  const rootSession = sessionRegistry.viewed!;
  rootSession.messageKeys = sessionRegistry.generateMessageKeys(rootSession.messages.length);
  await tick();
  control('Add to reply')!.click();
  await tick();
  expect(composer().value).toBe('Drinks: Tea');
});

it('keeps answers and drafts with their original transcript across a subagent switch and remount', async () => {
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: 'root',
    childSessionId: 'child',
    path: ['worker'],
    incarnation: 'inc',
    viewCursor: 0,
    state: {
      sessionId: 'child',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'high',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 1,
    },
    messages: [question],
  });
  page = mount(SessionPage, { target: document.body });
  await tick();
  control('Tea')!.click();
  await tick();
  const rootButton = control('Add to reply')!;
  sessionRegistry.selectSubagentView('root', ['worker']);
  rootButton.click(); // The root DOM is still mounted until the next tick.
  await tick();
  expect(composer().value).toBe('');
  control('Coffee')!.click();
  await tick();
  control('Add to reply')!.click();
  await tick();
  expect(composer().value).toBe('Drinks: Coffee');
  sessionRegistry.selectSubagentView('root', null);
  await tick();
  expect(composer().value).toBe('');
  control('Add to reply')!.click();
  await tick();
  expect(composer().value).toBe('Drinks: Tea');
  expect(sessionRegistry.getSessionState('child')?.draftText).toBe('Drinks: Coffee');
});

it.each(['!echo hello', '/compact'])('does not append generated text to a command draft (%s)', async (command) => {
  sessionRegistry.viewed!.draftText = command;
  page = mount(SessionPage, { target: document.body });
  await tick();
  control('Tea')!.click();
  await tick();
  control('Add to reply')!.click();
  await tick();
  expect(composer().value).toBe(command);
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/clear the command/i);
});

it.each(['read-only', 'detached', 'user-authored', 'without a composer'])('offers no draft action for transcript content that is %s', async (mode) => {
  if (mode === 'user-authored') {
    sessionRegistry.viewed!.messages = [{ role: 'user', content: question.content }];
  }
  page = mount(MessageList, {
    target: document.body,
    props: {
      readOnly: mode === 'read-only',
      source: mode === 'detached' ? sessionRegistry.viewed : null,
      onAddToReply: mode === 'without a composer' ? undefined : vi.fn(),
    },
  });
  await tick();
  expect(document.body.textContent).toContain('Drinks');
  expect(control('Add to reply')).toBeUndefined();
});
