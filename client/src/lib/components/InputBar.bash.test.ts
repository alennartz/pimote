// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import InputBar from './InputBar.svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';

function setupConversation(streaming = false) {
  conversationRegistry.addConversation('s1', '/workspace/project', 'project');
  conversationRegistry.switchTo('s1');
  conversationRegistry.conversations.s1.isStreaming = streaming;
  connection.ready = true;
  return conversationRegistry.conversations.s1;
}

function render() {
  const target = document.createElement('div');
  const component = mount(InputBar, { target });
  return {
    target,
    destroy: () => {
      void unmount(component);
    },
  };
}

async function enterAndSubmit(target: HTMLElement, text: string) {
  const textarea = target.querySelector('textarea')!;
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  const send = target.querySelector('button[title="Send"], button[title="Steer"]') as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  send.click();
  for (let i = 0; i < 8; i++) {
    await tick();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
});

describe('InputBar native bang command boundary', () => {
  it('shows bash mode and disables mobile autocapitalization as soon as ! is typed', async () => {
    setupConversation();
    const view = render();
    document.body.append(view.target);
    await tick();
    const textarea = view.target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    textarea.selectionStart = textarea.selectionEnd = 0;

    textarea.value = '!';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    const bangTextarea = view.target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bash command"]')!;
    expect(bangTextarea).not.toBe(textarea);

    bangTextarea.value = '! ';
    bangTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    const bashTextarea = view.target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bash command"]')!;
    expect(bashTextarea).toBe(bangTextarea);
    expect(bashTextarea.className).toContain('border-warning');
    expect(bashTextarea.className).toContain('font-mono');
    expect(bashTextarea.getAttribute('autocapitalize')).toBe('none');
    expect(bashTextarea.getAttribute('autocorrect')).toBe('off');
    expect(bashTextarea.getAttribute('spellcheck')).toBe('false');

    bashTextarea.selectionStart = bashTextarea.selectionEnd = 2;
    const autoCapInput = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      data: 'E',
      inputType: 'insertText',
    });
    expect(bashTextarea.dispatchEvent(autoCapInput)).toBe(true);
    bashTextarea.value = '! E';
    bashTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(bashTextarea.value).toBe('! E');

    bashTextarea.value = '! echo first. ';
    bashTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    bashTextarea.selectionStart = bashTextarea.selectionEnd = bashTextarea.value.length;
    const punctuationAutoCap = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      data: 'E',
      inputType: 'insertText',
    });
    expect(bashTextarea.dispatchEvent(punctuationAutoCap)).toBe(true);
    bashTextarea.value = '! echo first. E';
    bashTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(bashTextarea.value).toBe('! echo first. E');

    bashTextarea.value = '! git status';
    bashTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    expect(document.activeElement).toBe(bashTextarea);
    expect(bashTextarea.selectionStart).toBe('! git status'.length);

    bashTextarea.value = 'ordinary prompt';
    bashTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    const ordinaryTextarea = view.target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    expect(ordinaryTextarea).not.toBe(bashTextarea);
    expect(ordinaryTextarea.getAttribute('autocapitalize')).toBe('sentences');
    expect(ordinaryTextarea.getAttribute('autocorrect')).toBeNull();
    expect(ordinaryTextarea.getAttribute('spellcheck')).toBe('true');

    view.destroy();
    view.target.remove();
  });

  it('starts a caller-correlated bash command while the model streams instead of steering it', async () => {
    const conversation = setupConversation(true);
    const send = vi.spyOn(connection, 'send').mockImplementation(() => new Promise(() => {}));
    const view = render();

    await enterAndSubmit(view.target, '!pwd');

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'bash',
        conversationId: 's1',
        command: 'pwd',
        excludeFromContext: false,
        id: expect.any(String),
      }),
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));

    const command = send.mock.calls[0][0] as Extract<Parameters<typeof connection.send>[0], { type: 'bash' }>;
    expect(conversation.bashExecutions[command.id!]).toMatchObject({ id: command.id, command: 'pwd', status: 'running' });

    view.destroy();
  });

  it('recognizes !! before ! and preserves context exclusion while streaming', async () => {
    setupConversation(true);
    const send = vi.spyOn(connection, 'send').mockImplementation(() => new Promise(() => {}));
    const view = render();

    await enterAndSubmit(view.target, '  !!   git status --short  ');

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'bash',
        conversationId: 's1',
        command: 'git status --short',
        excludeFromContext: true,
        id: expect.any(String),
      }),
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));

    view.destroy();
  });

  it('leaves a bare bang on the ordinary prompt path', async () => {
    setupConversation();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'prompt-1', success: true });
    const view = render();

    await enterAndSubmit(view.target, '!');

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', conversationId: 's1', message: '!' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bash' }));

    view.destroy();
  });

  it('keeps an unsuccessful bash response visible as a dispatch error', async () => {
    const conversation = setupConversation();
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'bash-error', success: false, error: 'bash_already_running' });
    const view = render();

    await enterAndSubmit(view.target, '!pwd');
    await Promise.resolve();
    await tick();

    expect(Object.values(conversation.bashExecutions)).toContainEqual(expect.objectContaining({ command: 'pwd', status: 'error', error: 'bash_already_running' }));

    view.destroy();
  });

  it('keeps a socket-drop outcome pending instead of converting it into a dispatch error', async () => {
    const conversation = setupConversation();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.spyOn(connection, 'send').mockRejectedValue(new Error('WebSocket closed'));
    const view = render();

    await enterAndSubmit(view.target, '!pwd');
    await Promise.resolve();
    await tick();

    const command = send.mock.calls.find(([request]) => request.type === 'bash')?.[0] as Extract<Parameters<typeof connection.send>[0], { type: 'bash' }>;
    expect(command).toBeDefined();
    expect(conversation.bashExecutions[command.id!]).toMatchObject({ command: 'pwd', status: 'running' });
    expect(conversation.bashExecutions[command.id!].error).toBeUndefined();

    view.destroy();
  });

  it('recovers an accepted command from a reconnect snapshot without re-dispatching it', async () => {
    const conversation = setupConversation();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi
      .spyOn(connection, 'send')
      .mockRejectedValueOnce(new Error('WebSocket closed'))
      .mockImplementation(async (request) => {
        if (request.type === 'get_messages') {
          return {
            id: request.id ?? 'messages',
            success: true,
            data: {
              messages: [
                {
                  role: 'bashExecution',
                  content: [{ type: 'text', text: '$ pwd\n/workspace/project' }],
                  command: 'pwd',
                  output: '/workspace/project',
                  cancelled: false,
                  truncated: false,
                  excludeFromContext: false,
                },
              ],
            },
          };
        }
        return { id: request.id ?? 'request', success: true };
      });
    const view = render();

    await enterAndSubmit(view.target, '!pwd');
    await Promise.resolve();
    await tick();
    const bashRequestCount = () => send.mock.calls.filter(([request]) => request.type === 'bash').length;
    expect(bashRequestCount()).toBe(1);

    connection.onReconnected?.();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await tick();

    expect(bashRequestCount()).toBe(1);
    expect(conversation.bashExecutions).toEqual({});
    expect(conversation.messages).toContainEqual(expect.objectContaining({ role: 'bashExecution', command: 'pwd', output: '/workspace/project' }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_messages', conversationId: 's1' }));

    view.destroy();
  });
});
