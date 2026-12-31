// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ChangeHistoryBranchPreview, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import ConversationChangesButton from './ConversationChangesButton.svelte';

const empty = { addedFiles: 0, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, unknownContents: false };
const link = () => document.querySelector('a');
let component: ReturnType<typeof mount>;

function response(preview: ChangeHistoryBranchPreview | null): PimoteResponse {
  return { id: 'preview', success: true, data: { preview } };
}

function attachWorker() {
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child-worker',
    path: ['worker'],
    incarnation: 'inc-worker',
    viewCursor: 1,
    state: {
      conversationId: 'child-worker',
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
}

beforeEach(() => {
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.switchTo('root');
  conversationRegistry.viewed!.gitScope = 'hub';
  connection.status = 'connected';
});

afterEach(async () => {
  await unmount(component);
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.removeConversation('root');
  conversationRegistry.viewedConversationId = null;
  connection.status = 'disconnected';
  vi.restoreAllMocks();
});

it('requests a preview only after a conversation advertises change history', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue(response({ historyId: 'root', repositories: [{ label: '.', counts: empty }] }));
  conversationRegistry.viewed!.features = [];
  component = mount(ConversationChangesButton, { target: document.body });
  await tick();
  expect(send).not.toHaveBeenCalled();
  conversationRegistry.viewed!.features = ['changeHistory'];
  await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/change-history/root/root'));
});

it('keeps the desktop branch visible without history and opens details before review when files change', async () => {
  const events = vi.spyOn(connection, 'onEvent');
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValueOnce(response(null))
    .mockResolvedValue(response({ historyId: 'root', repositories: [{ label: '.', branch: 'feature', counts: { ...empty, modifiedFiles: 2 } }] }));
  component = mount(ConversationChangesButton, { target: document.body, props: { desktop: true, branch: 'feature' } });
  await tick();
  const trigger = document.querySelector('button')!;
  expect(trigger.textContent?.trim()).toBe('feature');
  for (const [listener] of events.mock.calls) {
    listener({ type: 'change_history_changed', conversationId: 'root', historyId: 'root' });
  }
  await vi.waitFor(() => expect(trigger.getAttribute('aria-label')).toBe('Git branch info: feature · 2 files'));
  expect(link()).toBeNull();
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ details: true }));
  trigger.click();
  await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/change-history/root/root'));
  expect(document.body.textContent).toContain('2 modified');
});

it('links directly to the recorded hub timeline and refreshes compact file counts even from zero', async () => {
  const events = vi.spyOn(connection, 'onEvent');
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValueOnce(response({ historyId: 'root', repositories: [{ label: '.', counts: empty }] }))
    .mockResolvedValue(
      response({
        historyId: 'root',
        repositories: [
          { label: '.', counts: { ...empty, addedFiles: 1, modifiedFiles: 2 } },
          { label: 'member', counts: { ...empty, deletedFiles: 1, renamedFiles: 1 } },
        ],
      }),
    );
  component = mount(ConversationChangesButton, { target: document.body });
  await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/change-history/root/root'));
  expect(link()?.textContent?.trim()).toBe('0');
  expect(send.mock.calls).toEqual([[{ type: 'get_change_history_preview', conversationId: 'root' }]]);
  for (const [listener] of events.mock.calls) {
    listener({ type: 'change_history_changed', conversationId: 'root', historyId: 'root' });
  }
  await vi.waitFor(() => expect(link()?.textContent?.trim()).toBe('5'));
  expect(link()?.getAttribute('aria-label')).toBe('Review conversation changes · 5 files');
  connection.status = 'disconnected';
  await tick();
  expect(link()).toBeNull();
});

it('hides root history while the selected child attaches and opens only its hub member, even when counts are unavailable', async () => {
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValueOnce(response({ historyId: 'root', repositories: [{ label: '.', counts: empty }] }))
    .mockResolvedValue(response({ historyId: 'root', repoIds: ['b'], repositories: [{ label: 'member', counts: null }] }));
  component = mount(ConversationChangesButton, { target: document.body });
  await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/change-history/root/root'));
  conversationRegistry.selectSubagentView('root', ['worker']);
  await tick();
  expect(link()).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  attachWorker();
  await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/change-history/root/root?repo=b'));
  expect(send).toHaveBeenLastCalledWith({ type: 'get_change_history_preview', conversationId: 'root', childConversationId: 'child-worker' });
  expect(link()?.textContent?.trim()).toBe('?');
});

it('never substitutes a late root response for an attached child with no history', async () => {
  const root = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockReturnValueOnce(root.promise).mockResolvedValue(response(null));
  component = mount(ConversationChangesButton, { target: document.body });
  await tick();
  attachWorker();
  conversationRegistry.selectSubagentView('root', ['worker']);
  await tick();
  expect(send).toHaveBeenLastCalledWith({ type: 'get_change_history_preview', conversationId: 'root', childConversationId: 'child-worker' });
  root.resolve(response({ historyId: 'root', repositories: [{ label: '.', counts: empty }] }));
  await root.promise;
  await tick();
  expect(link()).toBeNull();
});
