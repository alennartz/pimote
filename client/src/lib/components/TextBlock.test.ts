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

function render(initialText: string, initialStreaming = false, rich = false) {
  const text = fromStore(writable(initialText));
  const streaming = fromStore(writable(initialStreaming));
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(TextBlock, {
    target,
    props: {
      rich,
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
  it('opens a streamed file image in the full-screen viewer and closes it on replacement', () => {
    const { target, text, streaming } = render('![Plot](file:///tmp/', true);
    text.current += 'plot.png)';
    streaming.current = false;
    flushSync();
    const thumbnail = target.querySelector<HTMLImageElement>('img[alt="Plot"]')!;
    thumbnail.click();
    flushSync();
    expect(target.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(thumbnail.getAttribute('src'));
    text.current = 'Updated';
    flushSync();
    expect(document.body.style.overflow).toBe('');
  });

  it('renders a latex fence as one display equation only after it closes', async () => {
    const { target, text, streaming } = render('```latex\nR = \\frac{1}{1 + \\text{daysAgo}/3}\n', true, true);
    expect(target.querySelector('.katex')).toBeNull();
    text.current += '```\n\n### Frequency';
    streaming.current = false;
    flushSync();
    await expect.poll(() => target.querySelector('.katex-display mfrac')).not.toBeNull();
    expect(target.querySelector('pre')).toBeNull();
    expect(target.querySelector('h3')?.textContent).toBe('Frequency');
  });

  it('keeps invalid LaTeX readable alongside a rendered fence', async () => {
    const { target } = render('```latex\nx^{2\n```\n\n```latex\ny^2\n```', false, true);
    await expect.poll(() => target.querySelector('.katex-display msup')).not.toBeNull();
    expect(target.textContent).toContain('x^{2');
    expect(target.querySelector('.katex-error')).toBeNull();
  });

  const metrics = '```metrics\n{"title":"Checks","items":[{"label":"Build","value":"Passed"}]}\n```';

  it('weaves visuals between paragraphs without resetting them as the answer streams', () => {
    const { target, text, streaming } = render('Before\n\n' + metrics.slice(0, -3), true, true);
    expect(target.querySelector('figure')?.textContent).toContain('Passed');
    text.current += '```\n\nAfter\n';
    flushSync();
    const figure = target.querySelector('figure')!;
    expect(target.textContent).toMatch(/Before.*Checks.*Passed.*After/s);
    figure.querySelector('button')!.click();
    text.current += '\n```chart\n{"type":"bar","title":"Time","items":[{"label":"Run","value":5}]}\n```';
    streaming.current = false;
    flushSync();
    expect(target.querySelectorAll('figure')).toHaveLength(2);
    expect(target.textContent).not.toContain('Passed');
    expect(target.querySelector('pre')).toBeNull();
    text.current = 'Replaced';
    flushSync();
    expect(target.textContent).toBe('Replaced');
  });

  it('grows the chart at record boundaries and preserves inspection through the closing fence', () => {
    const { target, text, streaming } = render(
      '```chart\n{"title":"Time","type":"line","items":[{"label":"A","value":5},{"label":"B","value":6},{"label":"C","value":1',
      true,
      true,
    );
    const figure = target.querySelector('figure')!;
    expect(figure.querySelector('strong')?.textContent).toBe('6');
    figure.querySelector<HTMLButtonElement>('[aria-label="A: 5"]')!.click();
    text.current += '2},';
    flushSync();
    expect(figure.querySelector('[aria-label="C: 12"]')).not.toBeNull();
    text.current += '{"label":"D","value":10}]}\n```';
    streaming.current = false;
    flushSync();
    expect(target.querySelector('figure')).toBe(figure);
    expect(figure.querySelector('[aria-label="D: 10"]')).not.toBeNull();
    expect(figure.querySelector('strong')?.textContent).toBe('5');
  });

  it('streams the patch and keeps split mode as new lines arrive', () => {
    const { target, text, streaming } = render('```diff\n--- a/file\n+++ b/file\n', true, true);
    expect(target.querySelector('code')?.textContent).toContain('a/file');
    text.current += '@@ -1 +1 @@\n-old\n';
    flushSync();
    expect(target.querySelector('table')?.textContent).toContain('old');
    Array.from(target.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'split')!
      .click();
    text.current += '+new\n';
    flushSync();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')?.textContent).toContain('new');
    text.current += '```';
    streaming.current = false;
    flushSync();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).not.toBeNull();
  });

  it.each(['', '\n```'])('restores source if an incomplete preview ends without a valid payload: %j', (ending) => {
    const { target, text, streaming } = render('```timeline\n{"events":[{"date":"May","title":"Launch"},', true, true);
    expect(target.querySelector('li')?.textContent).toContain('Launch');
    text.current += '{"date":"June"' + ending;
    streaming.current = false;
    flushSync();
    expect(target.querySelector('li')).toBeNull();
    expect(target.querySelector('code')?.textContent).toContain('June');
    expect(target.querySelector('[hidden] code')).toBeNull();
  });

  it('keeps examples, malformed blocks, and unfinished blocks readable as code', () => {
    const { target, text } = render('```metrics\n{}\n```', false, true);
    expect(target.querySelector('code')?.textContent).toContain('{}');
    text.current = metrics.slice(0, -3);
    flushSync();
    expect(target.querySelector('code')?.textContent).toContain('Checks');
    text.current = '````markdown\n' + metrics + '\n````';
    flushSync();
    expect(target.querySelector('figure')).toBeNull();
    expect(target.querySelector('code')?.textContent).toContain('Checks');
  });

  it('keeps an inconsistent diff intact instead of dropping lines outside the hunk counts', () => {
    const { target } = render('```diff\n@@ -1 +1 @@\n-a\n+b\n+c\n```', false, true);
    expect(target.querySelector('code')?.textContent).toContain('+c');
  });

  it('leaves user Markdown literal', () => {
    expect(render(metrics).target.querySelector('code')?.textContent).toContain('Checks');
  });

  it('switches between a numbered patch, split view and the original diff', () => {
    const { target } = render('```diff\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n```', false, true);
    expect(target.querySelector('table')?.textContent).toContain('old');
    expect(target.textContent).not.toMatch(/Changed hunks only|Before:|@@/);
    const click = (name: string) => {
      Array.from(target.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === name)!
        .click();
      flushSync();
    };
    click('split');
    expect(target.querySelector('[aria-label="Side-by-side diff"]')?.textContent).toContain('new');
    click('source');
    expect(target.querySelector('code')?.textContent).toContain('+++ b/file');
  });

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
    const tableRegion = target.querySelector('[role="region"][aria-label="Table"]');
    expect(tableRegion?.querySelector('td')?.textContent?.trim()).toBe('Value');
    for (const region of [codeRegion, tableRegion]) {
      expect(getComputedStyle(region!).overflowX).toMatch(/^(auto|scroll)$/);
    }

    text.current = 'Replacement';
    flushSync();
    expect(target.querySelector('[role="region"]')).toBeNull();
    expect(target.textContent).toBe('Replacement');
  });

  it('removes a streaming transcript with an unfinished code fence without rendering it during cleanup', async () => {
    const { target } = render('Before\n\n```text', true);
    expect(target.textContent).toContain('Before');
    expect(target.querySelector('[aria-label="Code block"]')).toBeNull();

    const mounted = component!;
    component = undefined;
    await unmount(mounted);
    expect(target.childElementCount).toBe(0);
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
