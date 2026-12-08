// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import MessageList from './MessageList.svelte';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';

function setupSession(kind: 'project' | 'manager' = 'project') {
  const name = kind === 'manager' ? 'manager-root' : 'project';
  const folderPath = `/workspace/${name}`;
  if (kind === 'manager') {
    connection.managerRoot = folderPath;
  }
  sessionRegistry.addSession('s1', folderPath, name);
  sessionRegistry.switchTo('s1');
  return sessionRegistry.sessions.s1;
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

afterEach(() => {
  vi.restoreAllMocks();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  connection.managerRoot = null;
});

describe('MessageList native bash display boundary', () => {
  it.each(['project', 'manager'] as const)('persists redone message text in the %s session draft', async (kind) => {
    const session = setupSession(kind);
    session.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Redo point' }] }];
    session.messageKeys = ['msg-1'];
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

    expect(sessionRegistry.viewedSessionId).toBe('s1');
    expect(sessionRegistry.sessions.s1.draftText).toBe('redone message');
    view.destroy();
  });

  it('does not offer a fork action in a read-only transcript', async () => {
    const session = setupSession();
    session.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    session.messageKeys = ['msg-1'];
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

  it.each(['project', 'manager'] as const)('forks through a saved %s assistant message without restoring a prompt', async (kind) => {
    const session = setupSession(kind);
    session.draftText = 'Continue from this answer';
    session.messages = [{ role: 'assistant', entryId: 'answer', content: [{ type: 'text', text: 'Saved answer' }] }];
    session.messageKeys = ['msg-1'];
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'fork') {
        sessionRegistry.replaceSession('s1', 's2', session.folderPath, session.projectName);
        return { id: 'fork-1', success: true, data: { cancelled: false, sessionId: 's2' } };
      }
      return { id: 'tree-1', success: true, data: { tree: [], currentLeafId: null } };
    });

    const view = render();
    view.target.querySelector<HTMLButtonElement>('button.assistant-icon')!.click();
    await tick();
    const fork = view.target.querySelector<HTMLButtonElement>('button[aria-label="Fork from this message"]');
    expect(fork).not.toBeNull();
    fork!.click();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'fork', sessionId: 's1', entryId: 'answer' }));
    expect(sessionRegistry.viewedSessionId).toBe('s2');
    await tick();
    expect(sessionRegistry.sessions.s2.draftText).toBe('Continue from this answer');
    view.destroy();
  });

  it('forks from a user message and restores the selected text on the replacement session', async () => {
    const session = setupSession();
    session.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    session.messageKeys = ['msg-1'];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type !== 'fork') {
        throw new Error(`unexpected command: ${command.type}`);
      }
      expect(command).toMatchObject({ type: 'fork', sessionId: 's1', entryId: 'entry-1' });
      // The fork replaces the session: rekey and view the new identity before resolving.
      sessionRegistry.replaceSession('s1', 's2', '/workspace/project', 'project');
      sessionRegistry.sessions.s2.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
      sessionRegistry.sessions.s2.messageKeys = ['msg-1'];
      return { id: 'fork-1', success: true, data: { cancelled: false, selectedText: 'forked message text' } };
    });

    const view = render();
    const userIcon = view.target.querySelector<HTMLButtonElement>('button.user-icon');
    expect(userIcon).not.toBeNull();
    userIcon!.click();
    await tick();

    const fork = view.target.querySelector<HTMLButtonElement>('button[title="Fork from this message"]');
    expect(fork).not.toBeNull();
    fork!.click();
    await Promise.resolve();
    await tick();
    await Promise.resolve();
    await tick();

    expect(sessionRegistry.viewedSessionId).toBe('s2');
    expect(sessionRegistry.sessions.s2.draftText).toBe('forked message text');
    view.destroy();
  });

  it('prompts for draft combination when the pre-fork editor has text', async () => {
    const session = setupSession();
    session.draftText = 'existing draft';
    session.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
    session.messageKeys = ['msg-1'];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type !== 'fork') {
        throw new Error(`unexpected command: ${command.type}`);
      }
      sessionRegistry.replaceSession('s1', 's2', '/workspace/project', 'project');
      sessionRegistry.sessions.s2.messages = [{ role: 'user', entryId: 'entry-1', content: [{ type: 'text', text: 'Fork point' }] }];
      sessionRegistry.sessions.s2.messageKeys = ['msg-1'];
      return { id: 'fork-2', success: true, data: { cancelled: false, selectedText: 'forked message text' } };
    });

    const view = render();
    const userIcon = view.target.querySelector<HTMLButtonElement>('button.user-icon');
    userIcon!.click();
    await tick();

    view.target.querySelector<HTMLButtonElement>('button[title="Fork from this message"]')!.click();
    await Promise.resolve();
    await tick();
    await Promise.resolve();
    await tick();

    const replace = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Replace');
    expect(replace).toBeDefined();
    replace!.click();
    await Promise.resolve();
    await tick();

    expect(sessionRegistry.sessions.s2.draftText).toBe('forked message text');
    view.destroy();
  });

  it('renders a running bash entry after persisted chat and cancels it without aborting the model', async () => {
    const session = setupSession();
    session.messages = [{ role: 'user', content: [{ type: 'text', text: 'Inspect the project' }] }];
    session.messageKeys = ['msg-1'];
    session.isStreaming = true;
    session.bashExecutions = {
      'bash-1': {
        id: 'bash-1',
        command: 'pwd',
        excludeFromContext: false,
        output: '/workspace/project\n',
        status: 'running',
      },
    };
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort-1', success: true });
    const view = render();

    const chatIndex = view.target.textContent.indexOf('Inspect the project');
    const bashIndex = view.target.textContent.indexOf('$ pwd');
    expect(chatIndex).toBeGreaterThanOrEqual(0);
    expect(bashIndex).toBeGreaterThan(chatIndex);
    expect(view.target.querySelector('[data-testid="bash-execution"]')).not.toBeNull();

    const cancel = Array.from(view.target.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Cancel');
    expect(cancel).toBeDefined();
    cancel!.click();
    await tick();

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'abort_bash', sessionId: 's1' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort' }));

    view.destroy();
  });

  it('keeps a failed dispatch visible as a non-context bash entry', () => {
    const session = setupSession();
    session.bashExecutions = {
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
    const session = setupSession();
    session.messages = [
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
    session.messageKeys = ['msg-bash'];
    const view = render();

    expect(view.target.querySelector('[data-testid="bash-execution"]')).not.toBeNull();
    expect(view.target.textContent).toContain('$ git status --short');
    expect(view.target.textContent).toContain(' M src/index.ts');

    view.destroy();
  });
});
