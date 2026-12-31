// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteAgentMessage } from '@pimote/shared';
import Message from './Message.svelte';

let destroy: (() => void) | undefined;

function customMessage(text: string): PimoteAgentMessage {
  return {
    role: 'custom',
    customType: 'note',
    content: [{ type: 'text', text }],
  };
}

afterEach(() => {
  destroy?.();
  destroy = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each(['user', 'assistant'] as const)('links inline conversation references in %s messages', async (role) => {
  const target = document.createElement('div');
  document.body.append(target);
  const message: PimoteAgentMessage = { role, content: [{ type: 'text', text: 'Ask [#Auth migration](conversation:office~abc-123).' }] };
  const component = mount(Message, { target, props: { message } });
  destroy = () => unmount(component);
  await tick();
  expect(target.querySelector('a[href="/conversations/office~abc-123"]')?.textContent).toBe('#Auth migration');
  expect(target.textContent).not.toContain('office~abc-123');
});

describe('custom messages', () => {
  it('links an incoming conversation message to its sender and copies the ID from the context menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const target = document.createElement('div');
    document.body.append(target);
    const message: PimoteAgentMessage = {
      role: 'custom',
      customType: 'pimote:conversation-message',
      content: [
        { type: 'text', text: 'Message from agent conversation "Review" (conversationId: sender-123):\n\n' },
        { type: 'text', text: 'The checks passed.' },
      ],
      details: { conversationId: 'sender-123', conversationName: 'Review', workspacePath: '/repos/pimote' },
    };
    const component = mount(Message, { target, props: { message } });
    destroy = () => unmount(component);
    await tick();

    const sender = target.querySelector('a[href="/conversations/sender-123"]');
    expect(sender?.textContent).toContain('Review');
    expect(sender?.textContent).toContain('pimote');
    expect(target.textContent).toContain('The checks passed.');
    expect(target.textContent).not.toContain('sender-123');
    sender!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Copy conversation ID'));
    const copy = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes('Copy conversation ID'));
    copy!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('sender-123'));
  });

  it('uses the conversation portion of a qualified ID as the fallback sender name but links to the whole ID', async () => {
    const target = document.createElement('div');
    const message: PimoteAgentMessage = {
      role: 'custom',
      customType: 'pimote:conversation-message',
      content: [
        { type: 'text', text: 'Message from agent conversation' },
        { type: 'text', text: 'Hello' },
      ],
      details: { conversationId: 'office-id~12345678-rest', workspacePath: '/project' },
    };
    const component = mount(Message, { target, props: { message } });
    destroy = () => unmount(component);
    await tick();
    expect(target.querySelector('a[href="/conversations/office-id~12345678-rest"]')?.textContent).toContain('Conversation 12345678');
  });

  it('lets the header hide and restore a short body', async () => {
    const target = document.createElement('div');
    const component = mount(Message, {
      target,
      props: { message: customMessage('short body') },
    });
    destroy = () => unmount(component);

    await tick();

    const header = target.querySelector<HTMLButtonElement>('.custom-header');
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(target.querySelector('.custom-content')).not.toBeNull();

    header?.click();
    await tick();

    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('.custom-content')).toBeNull();

    header?.click();
    await tick();

    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(target.querySelector('.custom-content')).not.toBeNull();
  });

  it('keeps header collapse separate from the long-body show-more toggle', async () => {
    const target = document.createElement('div');
    const text = Array.from({ length: 11 }, (_, index) => `line ${index + 1}`).join('\n');
    const component = mount(Message, {
      target,
      props: { message: customMessage(text) },
    });
    destroy = () => unmount(component);

    await tick();

    const header = target.querySelector<HTMLButtonElement>('.custom-header');
    const showMore = Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.includes('Show more'));
    expect(showMore).toBeDefined();
    expect(target.querySelector('.custom-content [data-state="clamped"]')).not.toBeNull();

    header?.click();
    await tick();

    expect(target.querySelector('.custom-content')).toBeNull();

    header?.click();
    await tick();

    expect(target.querySelector('.custom-content [data-state="clamped"]')).not.toBeNull();
    const restoredShowMore = Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.includes('Show more'));
    restoredShowMore?.click();
    await tick();

    expect(target.querySelector('.custom-content [data-state="expanded"]')).not.toBeNull();
    header?.click();
    await tick();

    expect(target.querySelector('.custom-content')).toBeNull();
  });

  it('auto-collapses after the body scrolls fully out of view', async () => {
    let emit: ((entries: ReadonlyArray<IntersectionObserverEntry>) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: ReadonlyArray<IntersectionObserverEntry>) => void) {
          emit = callback;
        }
        observe() {}
        disconnect() {}
      },
    );

    const target = document.createElement('div');
    const component = mount(Message, {
      target,
      props: { message: customMessage('visible until it scrolls away') },
    });
    destroy = () => unmount(component);

    await tick();
    expect(target.querySelector('.custom-content')).not.toBeNull();

    emit?.([{ isIntersecting: true } as IntersectionObserverEntry]);
    emit?.([{ isIntersecting: false } as IntersectionObserverEntry]);
    await tick();

    expect(target.querySelector('.custom-content')).toBeNull();
    expect(target.querySelector('.custom-header')?.getAttribute('aria-expanded')).toBe('false');
  });
});
