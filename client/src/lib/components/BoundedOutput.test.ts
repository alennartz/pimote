// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { cssColor, renderedColor, tokenElement } from '../../test/rendering-fixtures.js';
import BoundedOutput from './BoundedOutput.svelte';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
});

function bodyState(target: HTMLElement): string | null | undefined {
  return target.querySelector('[data-state]')?.getAttribute('data-state');
}

function showMoreButton(target: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.startsWith('Show more'));
}

function stubClipboard(): Array<string> {
  const writes: Array<string> = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => writes.push(text) },
  });
  return writes;
}

function copyButton(target: HTMLElement): HTMLButtonElement | undefined {
  return target.querySelector<HTMLButtonElement>('.output-copy-btn') ?? undefined;
}

describe('BoundedOutput', () => {
  it('keeps a bounded single-line result capped and scrollable', async () => {
    const target = document.createElement('div');
    const component = mount(BoundedOutput, {
      target,
      props: { text: 'A'.repeat(10_000), bounded: true },
    });
    destroy = () => unmount(component);

    await tick();

    expect(bodyState(target)).toBe('capped');
  });

  it('renders ANSI styles and escapes text when enabled', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    const text = fromStore(writable('\u001b[31mred\u001b[0m <img src=x onerror=alert(1)>'));
    const component = mount(BoundedOutput, {
      target,
      props: {
        get text() {
          return text.current;
        },
        renderAnsi: true,
      },
    });
    destroy = () => {
      void unmount(component);
      target.remove();
    };
    await tick();

    const pre = target.querySelector('pre');
    expect(renderedColor(tokenElement(pre!, 'red'))).toBe(cssColor('#aa0000'));
    expect(pre?.textContent).toBe('red <img src=x onerror=alert(1)>');
    expect(target.querySelector('img')).toBeNull();

    text.current = '\u001b[32mgreen\u001b[0m <svg onload=alert(1)>';
    await tick();
    expect(renderedColor(tokenElement(pre!, 'green'))).toBe(cssColor('#00aa00'));
    expect(pre?.textContent).toBe('green <svg onload=alert(1)>');
    expect(pre?.querySelector('svg')).toBeNull();
  });

  it('offers expansion when a single line exceeds the bounded height', async () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });

    try {
      const target = document.createElement('div');
      const component = mount(BoundedOutput, {
        target,
        props: { text: 'A single long line', bounded: true },
      });
      destroy = () => unmount(component);

      await tick();

      expect(showMoreButton(target)).toBeDefined();
    } finally {
      if (scrollHeight) {
        Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeight);
      } else {
        delete (Element.prototype as { scrollHeight?: number }).scrollHeight;
      }
    }
  });

  it('clamps collapsed output and expands to the rest of it', async () => {
    const target = document.createElement('div');
    const text = Array.from({ length: 11 }, (_, index) => `line ${index + 1}`).join('\n');
    const component = mount(BoundedOutput, {
      target,
      props: { text, bounded: true },
    });
    destroy = () => unmount(component);

    await tick();

    expect(target.textContent).not.toContain('line 11');

    showMoreButton(target)!.click();
    await tick();

    expect(target.textContent).toContain('line 11');
    expect(target.textContent).toContain('Show less');
  });

  it('shows a collapsed preview when live output finishes', async () => {
    const target = document.createElement('div');
    const streaming = fromStore(writable(true));
    const component = mount(BoundedOutput, {
      target,
      props: {
        text: Array.from({ length: 11 }, (_, index) => `line ${index + 1}`).join('\n'),
        bounded: true,
        get streaming() {
          return streaming.current;
        },
      },
    });
    destroy = () => unmount(component);
    await tick();
    expect(target.textContent).toContain('line 11');

    streaming.current = false;
    await tick();
    expect(target.textContent).not.toContain('line 11');
    showMoreButton(target)!.click();
    await tick();
    expect(target.textContent).toContain('line 11');
  });

  it('copies the full text even when the view is collapsed', async () => {
    const writes = stubClipboard();
    const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n');
    const target = document.createElement('div');
    const component = mount(BoundedOutput, {
      target,
      props: { text, bounded: true, copyable: true },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.textContent).not.toContain('line 30');

    copyButton(target)!.click();
    await tick();

    expect(writes).toEqual([text]);
  });

  it('copies plain text for ANSI-styled output', async () => {
    const writes = stubClipboard();
    const target = document.createElement('div');
    const component = mount(BoundedOutput, {
      target,
      props: { text: '\u001b[31mred\u001b[0m plain', renderAnsi: true, copyable: true },
    });
    destroy = () => unmount(component);
    await tick();

    copyButton(target)!.click();
    await tick();

    expect(writes).toEqual(['red plain']);
  });

  it('renders no copy button by default', async () => {
    const target = document.createElement('div');
    const component = mount(BoundedOutput, { target, props: { text: 'hi' } });
    destroy = () => unmount(component);
    await tick();

    expect(copyButton(target)).toBeUndefined();
  });
});
