// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ToolCall from './ToolCall.svelte';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
  vi.unstubAllGlobals();
});

describe('tool results', () => {
  it('keeps a long single-line result bounded', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_result',
          toolName: 'codemode',
          toolCallId: 'codemode-result-1',
          result: 'A'.repeat(10_000),
        },
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelector('.tool-content [data-state]')?.getAttribute('data-state')).toBe('capped');
  });

  it('offers copy on the arguments and result sections', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_result',
          toolName: 'grep',
          toolCallId: 'copy-wiring-1',
          args: { pattern: 'x' },
          result: 'done',
        },
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelectorAll('.output-copy-btn').length).toBe(2);
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])('renders live read output for %s', async (mimeType) => {
    const target = document.createElement('div');
    const note = `Read image file [${mimeType}]`;
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-live', args: { path: 'image' } },
        result: note,
        data: { type: 'image', data: 'AQIDBA==', mimeType, note },
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe(`data:${mimeType};base64,AQIDBA==`);
    expect(target.querySelector('.tool-image-indicator')?.nextElementSibling).toBe(target.querySelector('.tool-name'));
    expect(target.querySelector('.tool-content')?.textContent?.trim()).toBe('');
    expect(target.querySelector('.tool-content .tool-section-label')).toBeNull();
    expect(target.querySelector('.tool-image-caption')).toBeNull();
  });

  it('renders a content-addressed read image from tool result data', async () => {
    const target = document.createElement('div');
    const url = `/i/${'a'.repeat(64)}`;
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-ref', args: { path: 'image' } },
        result: 'Read image file [image/png]',
        data: { type: 'image', url, mimeType: 'image/png' },
      },
    });
    destroy = () => unmount(component);
    await tick();
    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe(url);
  });

  it('renders replayed read images from the tool result projection', async () => {
    const target = document.createElement('div');
    const note = 'Read image file [image/png]';
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-replay', args: { path: 'image' } },
        result: note,
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
    expect(target.querySelector('.tool-image-indicator')?.nextElementSibling).toBe(target.querySelector('.tool-name'));
    expect(target.querySelector('.tool-content')?.textContent?.trim()).toBe('');
    expect(target.querySelector('.tool-content .tool-section-label')).toBeNull();
    expect(target.querySelector('.tool-image-caption')).toBeNull();
  });

  it.each(['call', 'result'] as const)('renders text and images from a non-read tool %s', async (kind) => {
    const target = document.createElement('div');
    const url = `/i/${'b'.repeat(64)}`;
    const image = { url, mimeType: 'image/png' };
    const component = mount(ToolCall, {
      target,
      props:
        kind === 'call'
          ? { content: { type: 'tool_call', toolName: 'ssh_read', toolCallId: 'remote-image', args: { path: 'remote.png' } }, result: 'Remote output', images: [image] }
          : { content: { type: 'tool_result', toolName: 'ssh_read', toolCallId: 'remote-image', result: 'Remote output', images: [image] } },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe(url);
    expect(target.textContent).toContain('Remote output');
  });

  it('does not show stale partial output instead of a completed structured result', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'ssh_read', toolCallId: 'structured', args: {} },
        completed: true,
        partialResult: 'Stale partial output',
        data: { answer: 42 },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.textContent).toContain('42');
    expect(target.textContent).not.toContain('Stale partial output');
    expect(target.textContent).toContain('completed');
  });

  it('renders an image-only result from a non-read tool', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_result', toolName: 'ssh_read', toolCallId: 'remote-image', images: [{ data: 'AQIDBA==', mimeType: 'image/png' }] },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
  });

  it('keeps a settled read image open when it scrolls out of view', async () => {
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
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-image-stay', args: { path: 'chart.png' } },
        result: 'Read image file [image/png]',
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();
    expect(target.querySelector('.tool-content img')).not.toBeNull();

    // The reader scrolled the settled block out of view: the image stays open.
    emit?.([{ isIntersecting: true } as IntersectionObserverEntry]);
    emit?.([{ isIntersecting: false } as IntersectionObserverEntry]);
    await tick();
    expect(target.querySelector('.tool-content img')).not.toBeNull();

    // The reader can still fold it.
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector('.tool-content')).toBeNull();
  });

  it('keeps arguments and result sections for text-only read calls', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-text', args: { path: 'notes.txt' } },
        result: 'Text file contents',
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelectorAll('.tool-content .tool-section-label')).toHaveLength(0);
    expect(target.querySelector('.tool-content')?.textContent).toContain('notes.txt');
    expect(target.querySelector('.tool-content')?.textContent).toContain('Text file contents');
    expect(target.querySelector('.tool-image-indicator')).toBeNull();
  });

  it('opens a read result image in the full-screen viewer', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-viewer', args: { path: 'image.png' } },
        result: 'Read image file [image/png]',
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();

    target.querySelector<HTMLButtonElement>('.tool-image-body [aria-label="Open image full screen"]')?.click();
    await tick();

    expect(target.querySelector('.image-viewer-overlay .image-viewer-image')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
  });

  it('renders ANSI colors in agent bash results and escapes markup', async () => {
    const target = document.createElement('div');
    const result = '\u001b[31mred\u001b[0m <img src=x onerror=alert(1)>';
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'bash', toolCallId: 'bash-ansi', args: { command: 'printf red' } },
        result,
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    const pre = target.querySelector('.tool-content pre.bounded-output-text');
    const colored = pre?.querySelector('span[style*="color"]');
    expect(colored?.textContent).toBe('red');
    expect(colored?.getAttribute('style')).toContain('color:');
    expect(pre?.innerHTML).toContain('&lt;img src=x');
    expect(target.querySelector('.tool-content img')).toBeNull();
  });
});
