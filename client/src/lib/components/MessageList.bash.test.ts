// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import MessageList from './MessageList.svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';

function setupConversation(kind: 'repository' | 'manager' = 'repository') {
  const name = kind === 'manager' ? 'manager-root' : 'repository';
  const workspacePath = `/workspace/${name}`;
  if (kind === 'manager') {
    connection.managerRoot = workspacePath;
  }
  conversationRegistry.addConversation('s1', workspacePath, name);
  conversationRegistry.switchTo('s1');
  return conversationRegistry.conversations.s1;
}

function render(readOnly = false) {
  const target = document.createElement('div');
  const component = mount(MessageList, { target, props: { readOnly } });
  return {
    target,
    destroy: () => {
      void unmount(component);
    },
  };
}

async function openForkDialog(target: HTMLElement, role: 'user' | 'assistant') {
  target.querySelector<HTMLButtonElement>(role === 'user' ? 'button.user-icon' : 'button[aria-label="Assistant message actions"]')!.click();
  await tick();
  target.querySelector<HTMLButtonElement>('button[aria-label="Fork from this message"]')!.click();
  await tick();
  return document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
}

async function submitFork(form: HTMLFormElement) {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  await tick();
}

afterEach(() => {
  vi.restoreAllMocks();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.managerRoot = null;
});

describe('MessageList native bash display boundary', () => {
  it.each(['repository', 'manager'] as const)('persists redone message text in the %s conversation draft', async (kind) => {
    const conversation = setupConversation(kind);
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Redo point' }] }];
    conversation.messageKeys = ['msg-1'];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_tree') {
        return {
          id: 'tree-1',
          success: true,
          data: {
            tree: [
              {
                id: 'entry-1',
                type: 'message',
                role: 'user',
                preview: 'Redo point',
                conversationText: 'Redo point',
                timestamp: '2025-01-01T00:00:00.000Z',
                children: [],
              },
            ],
            currentLeafId: 'entry-1',
          },
        };
      }
      if (command.type !== 'navigate_tree') {
        throw new Error(`unexpected command: ${command.type}`);
      }
      return { id: 'navigate-1', success: true, data: { cancelled: false, editorText: 'redone message' } };
    });

    const view = render();
    const userIcon = view.target.querySelector<HTMLButtonElement>('button.user-icon');
    expect(userIcon).not.toBeNull();
    userIcon!.click();
    await tick();

    const redo = view.target.querySelector<HTMLButtonElement>('button[title="Redo from here"]');
    expect(redo).not.toBeNull();
    redo!.click();
    await Promise.resolve();
    await tick();
    await Promise.resolve();
    await tick();

    expect(conversationRegistry.viewedConversationId).toBe('s1');
    expect(conversationRegistry.conversations.s1.draftText).toBe('redone message');
    view.destroy();
  });

  it.each(['fork', 'treeNavigation'] as const)('exposes only the advertised %s message action', async (feature) => {
    const conversation = setupConversation();
    conversation.harnessId = 'transcript-test-harness';
    conversation.features = [feature];
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Saved prompt' }] }];
    conversation.messageKeys = ['msg-1'];
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'tree', success: true, data: { tree: [], currentLeafId: null } });
    const view = render();
    view.target.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!.click();
    await tick();

    expect(!!view.target.querySelector('button[aria-label="Fork from this message"]')).toBe(feature === 'fork');
    expect(!!view.target.querySelector('button[aria-label="Redo from here"]')).toBe(feature === 'treeNavigation');
    view.destroy();
  });

  it('does not offer a fork action in a read-only transcript', async () => {
    const conversation = setupConversation();
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    conversation.messageKeys = ['msg-1'];
    const send = vi.spyOn(connection, 'send');
    const view = render(true);
    await tick();

    for (const button of view.target.querySelectorAll('button')) {
      button.click();
    }
    await tick();
    const fork = view.target.querySelector<HTMLButtonElement>('button[title="Fork from this message"]');
    expect(fork).toBeNull();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'fork' }));
    view.destroy();
  });

  it.each(['repository', 'manager'] as const)('forks an assistant message into a separate %s conversation', async (kind) => {
    const conversation = setupConversation(kind);
    conversation.draftText = 'Continue from this answer';
    conversation.messages = [{ role: 'assistant', entryId: 'answer', content: [{ type: 'text', text: 'Saved answer' }] }];
    conversation.messageKeys = ['msg-1'];
    const send = vi
      .spyOn(connection, 'send')
      .mockImplementation(async (command) =>
        command.type === 'fork'
          ? { id: 'fork-1', success: true, data: { cancelled: false, conversationId: 's2', workspacePath: conversation.workspacePath } }
          : { id: 'other', success: false },
      );

    const view = render();
    const form = await openForkDialog(view.target, 'assistant');
    expect(form.querySelector('input')?.value).toBe(conversation.workspacePath);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'fork' }));
    await submitFork(form);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'fork', conversationId: 's1', entryId: 'answer', workspacePath: conversation.workspacePath }));
    expect(conversationRegistry.viewedConversationId).toBe('s2');
    expect(conversationRegistry.conversations.s1.draftText).toBe('Continue from this answer');
    expect(conversationRegistry.conversations.s2.draftText).toBe('Continue from this answer');
    view.destroy();
  });

  it('opens a user-message fork in the chosen workspace and restores the selected text', async () => {
    const conversation = setupConversation();
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    conversation.messageKeys = ['msg-1'];
    const destination = '/worktrees/feature';
    const send = vi
      .spyOn(connection, 'send')
      .mockImplementation(async (command) =>
        command.type === 'fork'
          ? { id: 'fork-1', success: true, data: { cancelled: false, conversationId: 's2', workspacePath: destination, selectedText: 'forked message text' } }
          : { id: 'other', success: false },
      );

    const view = render();
    const form = await openForkDialog(view.target, 'user');
    const input = form.querySelector('input')!;
    input.value = destination;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await submitFork(form);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'fork', conversationId: 's1', entryId: 'entry-1', workspacePath: destination }));
    expect(conversationRegistry.viewedConversationId).toBe('s2');
    expect(conversationRegistry.conversations.s1.messages).toHaveLength(1);
    expect(conversationRegistry.conversations.s2.workspacePath).toBe(destination);
    expect(conversationRegistry.conversations.s2.draftText).toBe('forked message text');
    view.destroy();
  });

  it('does not fork when the working directory dialog is cancelled', async () => {
    const conversation = setupConversation();
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    conversation.messageKeys = ['msg-1'];
    const send = vi.spyOn(connection, 'send');
    const view = render();
    const form = await openForkDialog(view.target, 'user');

    [...form.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!.click();
    await tick();

    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'fork' }));
    expect(conversationRegistry.viewedConversationId).toBe('s1');
    view.destroy();
  });

  it('combines drafts only on the fork', async () => {
    const conversation = setupConversation();
    conversation.draftText = 'existing draft';
    conversation.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    conversation.messageKeys = ['msg-1'];
    vi.spyOn(connection, 'send').mockImplementation(async (command) =>
      command.type === 'fork'
        ? { id: 'fork-2', success: true, data: { cancelled: false, conversationId: 's2', selectedText: 'forked message text' } }
        : { id: 'other', success: false },
    );

    const view = render();
    await submitFork(await openForkDialog(view.target, 'user'));

    const replace = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Replace');
    expect(replace).toBeDefined();
    replace!.click();
    await tick();

    expect(conversationRegistry.conversations.s1.draftText).toBe('existing draft');
    expect(conversationRegistry.conversations.s2.draftText).toBe('forked message text');
    view.destroy();
  });

  it('renders a running bash entry after persisted chat and cancels it without aborting the model', async () => {
    const conversation = setupConversation();
    conversation.messages = [{ role: 'user', content: [{ type: 'text', text: 'Inspect the repository' }] }];
    conversation.messageKeys = ['msg-1'];
    conversation.isStreaming = true;
    conversation.bashExecutions = {
      'bash-1': {
        id: 'bash-1',
        command: 'pwd',
        excludeFromContext: false,
        output: '/workspace/repository\n',
        status: 'running',
      },
    };
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true });
    const view = render();

    const chatIndex = view.target.textContent.indexOf('Inspect the repository');
    const bashIndex = view.target.textContent.indexOf('$ pwd');
    expect(chatIndex).toBeGreaterThanOrEqual(0);
    expect(bashIndex).toBeGreaterThan(chatIndex);
    expect(view.target.querySelector('[data-testid="bash-execution"]')).not.toBeNull();

    const cancel = Array.from(view.target.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Cancel');
    expect(cancel).toBeDefined();
    cancel!.click();
    await tick();

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'abort_bash', conversationId: 's1' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort' }));

    view.destroy();
  });

  it('keeps a failed dispatch visible as a non-context bash entry', () => {
    const conversation = setupConversation();
    conversation.bashExecutions = {
      'bash-error': {
        id: 'bash-error',
        command: 'pwd',
        excludeFromContext: false,
        output: '',
        status: 'error',
        error: 'WebSocket closed',
      },
    };
    const view = render();

    expect(view.target.querySelector('[data-testid="bash-execution"]')).not.toBeNull();
    expect(view.target.textContent).toContain('WebSocket closed');

    view.destroy();
  });

  it('renders a finalized persisted bashExecution through the dedicated presenter', () => {
    const conversation = setupConversation();
    conversation.messages = [
      {
        role: 'bashExecution',
        content: [{ type: 'text', text: '$ git status --short\n M src/index.ts' }],
        command: 'git status --short',
        output: ' M src/index.ts',
        exitCode: 0,
        cancelled: false,
        truncated: false,
      },
    ];
    conversation.messageKeys = ['msg-bash'];
    const view = render();

    expect(view.target.querySelector('[data-testid="bash-execution"]')).not.toBeNull();
    expect(view.target.textContent).toContain('$ git status --short');
    expect(view.target.textContent).toContain(' M src/index.ts');

    view.destroy();
  });
});
