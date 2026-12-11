// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import TextBlock from './TextBlock.svelte';

let component: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
});

function render(initialText: string, initialStreaming = false) {
  const text = fromStore(writable(initialText));
  const streaming = fromStore(writable(initialStreaming));
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(TextBlock, {
    target,
    props: {
      get text() {
        return text.current;
      },
      get streaming() {
        return streaming.current;
      },
    },
  });
  flushSync();
  return { target, text, streaming };
}

describe('TextBlock', () => {
  it('renders successive replacements after the text has settled', () => {
    const { target, text } = render('Original');
    expect(target.textContent).toBe('Original');

    text.current = 'Replace!';
    flushSync();
    expect(target.textContent).toBe('Replace!');

    text.current = '';
    flushSync();
    expect(target.textContent).toBe('');

    text.current = '# A longer replacement';
    flushSync();
    expect(target.querySelector('h1')?.textContent).toBe('A longer replacement');
  });

  it('keeps streamed code and tables in their named scroll regions', () => {
    const { target, text, streaming } = render('```text\nfirst line\n', true);
    const codeRegion = target.querySelector('[role="region"][aria-label="Code block"]');
    expect(codeRegion?.querySelector('code')?.textContent).toContain('first line');

    text.current += 'last line\n```\n\n| Name |\n| --- |\n| Value |\n';
    streaming.current = false;
    flushSync();
    expect(codeRegion?.querySelector('code')?.textContent).toContain('last line');
    expect(target.querySelector('[role="region"][aria-label="Table"] td')?.textContent?.trim()).toBe('Value');

    text.current = 'Replacement';
    flushSync();
    expect(target.querySelector('[role="region"]')).toBeNull();
    expect(target.textContent).toBe('Replacement');
  });

  it('renders replacement text delivered with the end of a stream', () => {
    const { target, text, streaming } = render('First ', true);
    expect(target.textContent).toContain('First');

    text.current = '# Final replacement';
    streaming.current = false;
    flushSync();
    expect(target.querySelector('h1')?.textContent).toBe('Final replacement');
  });

  it('preserves focused content as markdown streams, then renders replacements', () => {
    const { target, text, streaming } = render('[link](https://example.com) ', true);
    const link = target.querySelector<HTMLAnchorElement>('a')!;
    link.focus();
    expect(document.activeElement).toBe(link);

    text.current += '**bo';
    flushSync();
    text.current += 'ld**';
    flushSync();
    expect(document.activeElement).toBe(link);
    expect(target.querySelector('strong')?.textContent).toBe('bold');

    streaming.current = false;
    flushSync();
    text.current = 'New text';
    flushSync();
    expect(target.textContent).toBe('New text');

    streaming.current = true;
    text.current = 'Another ';
    flushSync();
    text.current += '**stream**';
    flushSync();
    expect(target.querySelector('strong')?.textContent).toBe('stream');
    streaming.current = false;
    flushSync();
    expect(target.textContent).toBe('Another stream');
  });
});
