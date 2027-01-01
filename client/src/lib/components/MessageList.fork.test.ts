// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ComponentProps } from 'svelte';
import type { PimoteAgentMessage, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import MessageList from './MessageList.svelte';

const workspacePath = '/workspace/project';
const question: PimoteAgentMessage = { role: 'user', entryId: 'question', content: [{ type: 'text', text: 'Saved prompt' }] };
const earlier: PimoteAgentMessage = { role: 'assistant', entryId: 'earlier', content: [{ type: 'text', text: 'Earlier answer' }] };
const answer: PimoteAgentMessage = { role: 'assistant', entryId: 'answer', content: [{ type: 'text', text: 'Final answer' }] };
const forked = { id: 'fork', success: true, data: { conversationId: 'forked', workspacePath } };
const opened = { id: 'open', success: true, data: { conversationId: 'forked', workspacePath } };
const forkSelector = 'button[aria-label="Fork from this message"]';

function setup(messages = [question, earlier, answer]) {
  conversationRegistry.addConversation('source', workspacePath, 'project', { features: ['forkConversation'] });
  conversationRegistry.switchTo('source');
  const conversation = conversationRegistry.conversations.source;
  conversation.messages = messages;
  conversation.messageKeys = conversationRegistry.generateMessageKeys(messages.length);
  conversation.draftText = 'Keep this draft';
  return conversation;
}

let component: ReturnType<typeof mount> | undefined;
function render(props: ComponentProps<typeof MessageList> = {}) {
  const target = document.createElement('div');
  component = mount(MessageList, { target, props });
  return target;
}

async function openMenus(target: HTMLElement) {
  for (const button of target.querySelectorAll<HTMLButtonElement>('button[aria-label="Message actions"], button[aria-label="Assistant message actions"]')) {
    button.click();
  }
  await tick();
  return [...target.querySelectorAll<HTMLButtonElement>(forkSelector)];
}

function mockCommands(fork: Promise<PimoteResponse> = Promise.resolve(forked), open: Promise<PimoteResponse> = Promise.resolve(opened)) {
  return vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'fork_conversation') {
      return fork;
    }
    if (command.type === 'open_conversation') {
      return open;
    }
    if (command.type === 'view_conversation' || command.type === 'fork') {
      return { id: 'ack', success: true };
    }
    throw new Error(`Unexpected command: ${command.type}`);
  });
}

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  vi.restoreAllMocks();
  conversationRegistry.clearSubagentRoot('source');
  conversationRegistry.conversations = {};
  conversationRegistry.conversationOrder = [];
  conversationRegistry.viewedConversationId = null;
  conversationRegistry.selectedConversationId = null;
  conversationRegistry.openError = null;
  connection.removeSubscribedConversation('forked');
});

describe('whole-conversation fork from the message menu', () => {
  it('offers the action only on the final assistant and attaches a separate conversation', async () => {
    setup();
    const send = mockCommands();
    const buttons = await openMenus(render());
    expect(buttons).toHaveLength(1);
    expect(buttons[0].closest('[data-message-key]')?.textContent).toContain('Final answer');
    buttons[0].click();

    await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('forked'));
    expect(send).toHaveBeenCalledWith({ type: 'fork_conversation', conversationId: 'source', entryId: 'answer' });
    expect(send).toHaveBeenCalledWith({ type: 'open_conversation', conversationId: 'forked', workspacePath });
    expect(conversationRegistry.activeConversations.map((conversation) => conversation.conversationId)).toEqual(['source', 'forked']);
    expect(conversationRegistry.conversations.source.draftText).toBe('Keep this draft');
    expect(conversationRegistry.conversations.forked.draftText).toBe('');
  });

  it('offers the action on earlier assistant messages marked canFork', async () => {
    setup([question, { ...earlier, canFork: true }, answer]);
    const send = mockCommands();
    const buttons = await openMenus(render());
    expect(buttons).toHaveLength(2);
    expect(buttons[0].closest('[data-message-key]')?.textContent).toContain('Earlier answer');
    buttons[0].click();

    await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('forked'));
    expect(send).toHaveBeenCalledWith({ type: 'fork_conversation', conversationId: 'source', entryId: 'earlier' });
  });

  it.each([
    { role: 'user', entryId: 'later-user', content: [{ type: 'text', text: 'Another prompt' }] },
    { role: 'toolResult', entryId: 'later-tool', content: [] },
    { role: 'custom', entryId: 'hidden', display: false, content: [] },
    { ...answer, entryId: undefined },
    { ...answer, aborted: true },
    { ...answer, errorMessage: 'Failed turn' },
  ] satisfies Array<PimoteAgentMessage>)('does not fall back to an earlier assistant if the last record is $entryId', async (tip) => {
    setup([question, earlier, tip]);
    expect(await openMenus(render())).toHaveLength(0);
  });

  it('withholds the action during an active turn', async () => {
    const conversation = setup();
    conversation.isStreaming = true;
    expect(await openMenus(render())).toHaveLength(0);
  });

  it.each(['readonly', 'detached'] as const)('withholds the action on a %s transcript', async (surface) => {
    const conversation = setup();
    const target = render(surface === 'readonly' ? { readOnly: true } : { source: conversation });
    expect(await openMenus(target)).toHaveLength(0);
  });

  it('withholds the action on a child transcript even if the child advertises it', async () => {
    setup();
    conversationRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      conversationId: 'source',
      childConversationId: 'child',
      path: ['worker'],
      incarnation: 'worker-1',
      viewCursor: 0,
      state: {
        conversationId: 'child',
        features: ['forkConversation'],
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 1,
      },
      messages: [answer],
    });
    conversationRegistry.selectSubagentView('source', ['worker']);
    const target = render();
    expect(await openMenus(target)).toHaveLength(0);
    expect(target.textContent).toContain('Final answer');
  });

  it('keeps the native action when both features are advertised', async () => {
    setup().features = ['fork', 'forkConversation'];
    const send = mockCommands();
    const buttons = await openMenus(render());
    expect(buttons).toHaveLength(3);
    buttons.find((button) => button.closest('[data-message-key]')?.textContent?.includes('Final answer'))!.click();
    await tick();
    document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!.click();
    expect(send).toHaveBeenCalledWith({ type: 'fork', conversationId: 'source', entryId: 'answer', workspacePath });
  });

  it('does not follow the fork if the user leaves and returns before confirmation', async () => {
    setup();
    conversationRegistry.addConversation('other', workspacePath, 'project');
    const request = Promise.withResolvers<PimoteResponse>();
    const send = mockCommands(request.promise);
    const target = render();
    const [button] = await openMenus(target);
    button.click();
    conversationRegistry.switchTo('other');
    await tick();
    conversationRegistry.switchTo('source');
    await tick();
    expect(await openMenus(target)).toHaveLength(0);

    request.resolve(forked);
    await vi.waitFor(() => expect(target.querySelector(forkSelector)).not.toBeNull());
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
    expect(conversationRegistry.viewedConversationId).toBe('source');
  });

  it('does not switch views if the user leaves while the fork is attaching', async () => {
    setup();
    conversationRegistry.addConversation('other', workspacePath, 'project');
    const request = Promise.withResolvers<PimoteResponse>();
    const send = mockCommands(Promise.resolve(forked), request.promise);
    const [button] = await openMenus(render());
    button.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', conversationId: 'forked', workspacePath }));
    conversationRegistry.switchTo('other');
    request.resolve({ ...opened, data: { ...opened.data, workspacePath: '/workspace/canonical-project' } });
    await vi.waitFor(() => expect(conversationRegistry.conversations.forked?.workspacePath).toBe('/workspace/canonical-project'));
    expect(conversationRegistry.viewedConversationId).toBe('other');
  });

  it('reports a server rejection and keeps the original conversation open', async () => {
    setup();
    const send = mockCommands(Promise.resolve({ id: 'fork', success: false, error: 'The conversation has moved on.' }));
    const [button] = await openMenus(render());
    button.click();
    await vi.waitFor(() => expect(conversationRegistry.openError).toContain('The conversation has moved on.'));
    expect(conversationRegistry.viewedConversationId).toBe('source');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('reports lost confirmation and sends no second fork request', async () => {
    setup();
    const request = Promise.withResolvers<PimoteResponse>();
    const send = mockCommands(request.promise);
    const [button] = await openMenus(render());
    button.click();
    request.reject(new Error('Disconnected'));
    await vi.waitFor(() => expect(conversationRegistry.openError).toContain('Could not confirm'));
    expect(conversationRegistry.viewedConversationId).toBe('source');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
