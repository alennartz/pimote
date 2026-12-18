/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import * as smd from 'streaming-markdown';
import { createRenderer } from './smd-renderer.js';
import { ensureHljs } from './code-highlight.js';

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));

afterEach(() => {
  vi.useRealTimers();
  viewport.mobile = false;
});

/** Helper: render complete markdown in one shot */
function renderComplete(markdown: string): HTMLDivElement {
  const container = document.createElement('div');
  const renderer = createRenderer(container);
  const p = smd.parser(renderer);
  smd.parser_write(p, markdown);
  smd.parser_end(p);
  return container;
}

/** Helper: render markdown by streaming one character at a time */
function renderStreamed(markdown: string, options?: Parameters<typeof createRenderer>[1]): HTMLDivElement {
  const container = document.createElement('div');
  const renderer = createRenderer(container, options);
  const p = smd.parser(renderer);
  for (const char of markdown) {
    smd.parser_write(p, char);
  }
  smd.parser_end(p);
  return container;
}

describe('createRenderer', () => {
  // ---------------------------------------------------------------------------
  // Basic rendering
  // ---------------------------------------------------------------------------
  describe('basic markdown rendering', () => {
    it('opens streamed file links relative to the conversation, without intercepting web links', () => {
      const openFile = vi.fn();
      const container = renderStreamed('[source](src/main.ts) [notes](/work/project/notes.md) [report](/s/demo/) [web](https://example.org)', { cwd: '/work/project', openFile });
      expect(openFile).not.toHaveBeenCalled();
      for (const button of container.querySelectorAll('button')) {
        button.click();
      }
      expect(openFile.mock.calls).toEqual([['/work/project/src/main.ts'], ['/work/project/notes.md']]);
      expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/s/demo/', 'https://example.org']);
    });

    it('leaves remote, malformed and unsafe targets inert even with a file editor', () => {
      const container = renderStreamed(
        '[host](file://other/tmp/x) [bad](file:///tmp/%zz) [null](file:///tmp/%00) [url](//other/x) [js](javascript:bad) [data](data:text/plain,bad)',
        { cwd: '/work/project', openFile: vi.fn() },
      );
      expect(container.querySelector('button, [href]')).toBeNull();
    });

    it('proxies inline file images without exposing file URLs to the browser', () => {
      const url = 'file:///tmp/my%20plot%23.png';
      const container = renderStreamed(`![plot](${url}) [file](${url})`);
      const src = new URL(container.querySelector('img')!.src);
      expect(src.pathname).toBe('/api/images/file');
      expect(src.searchParams.get('url')).toBe(url);
      expect(container.querySelector('a')!.hasAttribute('href')).toBe(false);
    });

    it('renders a paragraph from plain text', () => {
      const container = renderComplete('Hello world');
      const p = container.querySelector('p');
      expect(p).not.toBeNull();
      expect(p!.textContent).toBe('Hello world');
    });

    it('renders bold text', () => {
      const container = renderComplete('**bold**');
      const strong = container.querySelector('strong');
      expect(strong).not.toBeNull();
      expect(strong!.textContent).toBe('bold');
    });

    it('renders italic text', () => {
      const container = renderComplete('*italic*');
      const em = container.querySelector('em');
      expect(em).not.toBeNull();
      expect(em!.textContent).toBe('italic');
    });

    it('renders inline code', () => {
      const container = renderComplete('use `foo()` here');
      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.textContent).toBe('foo()');
    });

    it('renders headings', () => {
      const container = renderComplete('# Heading 1\n\n## Heading 2');
      expect(container.querySelector('h1')?.textContent).toBe('Heading 1');
      expect(container.querySelector('h2')?.textContent).toBe('Heading 2');
    });

    it('renders unordered lists', () => {
      const container = renderComplete('- one\n- two\n- three');
      const items = container.querySelectorAll('li');
      expect(items.length).toBe(3);
      expect(items[0].textContent).toBe('one');
      expect(items[1].textContent).toBe('two');
      expect(items[2].textContent).toBe('three');
    });

    it('renders links', () => {
      const container = renderComplete('[click here](https://example.com)');
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.textContent).toBe('click here');
      expect(link!.getAttribute('href')).toBe('https://example.com');
    });

    it('opens external links in a new tab', () => {
      const container = renderComplete('[external](https://example.com)');
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('target')).toBe('_blank');
      expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('opens root-relative links in a new tab', () => {
      const container = renderComplete('[Hello Page](/s/hello-pimote/)');
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('href')).toBe('/s/hello-pimote/');
      expect(link!.getAttribute('target')).toBe('_blank');
      expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('opens static reports in the current tab on mobile', () => {
      viewport.mobile = true;
      const container = renderComplete('[Report](/s/hello-pimote/)');
      const link = container.querySelector('a');
      expect(link?.getAttribute('target')).toBeNull();
      expect(link?.getAttribute('rel')).toBeNull();
    });

    it('keeps external links in a new tab on mobile', () => {
      viewport.mobile = true;
      const container = renderComplete('[External](https://example.com)');
      const link = container.querySelector('a');
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('keeps absolute same-origin static report links in the current tab on mobile', () => {
      viewport.mobile = true;
      const container = renderComplete(`[Report](${window.location.origin}/s/hello-pimote/)`);
      const link = container.querySelector('a');
      expect(link?.getAttribute('target')).toBeNull();
      expect(link?.getAttribute('rel')).toBeNull();
    });

    it('keeps non-report same-origin links in a new tab on mobile', () => {
      viewport.mobile = true;
      const container = renderComplete('[Download](/d/file-id)');
      const link = container.querySelector('a');
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('drops javascript: URLs', () => {
      const container = renderComplete('[click](javascript:alert(1))');
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('href')).toBeNull();
    });

    it('drops protocol-relative URLs', () => {
      const container = renderComplete('[click](//example.com/x)');
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('href')).toBeNull();
    });

    it('renders blockquotes', () => {
      const container = renderComplete('> quoted text');
      const bq = container.querySelector('blockquote');
      expect(bq).not.toBeNull();
      expect(bq!.textContent).toContain('quoted text');
    });
  });

  // ---------------------------------------------------------------------------
  // Code blocks with syntax highlighting
  // ---------------------------------------------------------------------------
  describe('code block syntax highlighting', () => {
    it('renders a fenced code block with language and applies highlighting', () => {
      const md = '```typescript\nconst x: number = 42;\n```';
      const container = renderComplete(md);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();

      const code = pre!.querySelector('code');
      expect(code).not.toBeNull();
      // highlight.js adds the hljs class when it highlights an element
      expect(code!.classList.contains('hljs')).toBe(true);
      // The content should still contain the source text
      expect(code!.textContent).toContain('const');
      expect(code!.textContent).toContain('42');

      const copyButton = container.querySelector<HTMLButtonElement>('.code-copy-btn');
      expect(copyButton?.classList.contains('copy-button')).toBe(true);
      expect(copyButton?.textContent).toBe('');
      expect(copyButton?.querySelector('.lucide-copy')).not.toBeNull();
    });

    it('highlights TypeScript tokens in a ts fence', async () => {
      await ensureHljs();
      const container = renderComplete('```ts\ninterface Point { x: number }\n```');
      expect(container.querySelector('pre code .hljs-built_in')?.textContent).toBe('number');
    });

    it('renders a code block without a language specifier', () => {
      const md = '```\nsome code\n```';
      const container = renderComplete(md);
      const code = container.querySelector('pre code');
      expect(code).not.toBeNull();
      // Should still have content, even without language-specific highlighting
      expect(code!.textContent).toContain('some code');
    });

    it('applies highlighting for python code blocks', () => {
      const md = '```python\ndef greet(name):\n    print(f"Hello {name}")\n```';
      const container = renderComplete(md);
      const code = container.querySelector('pre code');
      expect(code).not.toBeNull();
      expect(code!.classList.contains('hljs')).toBe(true);
      expect(code!.textContent).toContain('def greet');
    });

    it('renders multiple code blocks independently', () => {
      const md = '```js\nlet a = 1;\n```\n\nSome text\n\n```python\nx = 2\n```';
      const container = renderComplete(md);
      const codeBlocks = container.querySelectorAll('pre code');
      expect(codeBlocks.length).toBe(2);
      // Both should be highlighted
      expect(codeBlocks[0].classList.contains('hljs')).toBe(true);
      expect(codeBlocks[1].classList.contains('hljs')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Streaming behavior
  // ---------------------------------------------------------------------------
  describe('streaming behavior', () => {
    it('produces the same structure whether text is streamed or rendered at once', () => {
      const md = 'Hello **world**, this is `code`.\n\n- item 1\n- item 2';
      const complete = renderComplete(md);
      const streamed = renderStreamed(md);

      // Compare the structural output (element tags and text content)
      expect(streamed.querySelectorAll('p').length).toBe(complete.querySelectorAll('p').length);
      expect(streamed.querySelectorAll('strong').length).toBe(complete.querySelectorAll('strong').length);
      expect(streamed.querySelectorAll('code').length).toBe(complete.querySelectorAll('code').length);
      expect(streamed.querySelectorAll('li').length).toBe(complete.querySelectorAll('li').length);
      // Text content should match
      expect(streamed.textContent).toBe(complete.textContent);
    });

    it('applies syntax highlighting on streamed code blocks when they close', () => {
      const md = '```typescript\nconst x: number = 42;\n```';
      const container = renderStreamed(md);
      const code = container.querySelector('pre code');
      expect(code).not.toBeNull();
      expect(code!.classList.contains('hljs')).toBe(true);
    });

    it('highlights fenced code mid-stream, before the closing fence arrives', async () => {
      // The headline markdown-surface behavior: fenced code highlights WHILE it
      // streams, not only once the fence closes. Open a fence with a language
      // and stream code into it WITHOUT a closing fence, then let the throttle
      // window elapse — the <code> should already carry hljs span markup.
      await ensureHljs();
      vi.useFakeTimers();
      const container = document.createElement('div');
      const renderer = createRenderer(container);
      const p = smd.parser(renderer);

      smd.parser_write(p, '```typescript\nconst x: number = 42;\n');

      // Advance past the (~100ms) trailing-edge throttle window mid-stream.
      vi.advanceTimersByTime(200);

      const code = container.querySelector('pre code');
      expect(code).not.toBeNull();
      // hljs span markup is present before end_token — highlighted while streaming.
      expect(code!.innerHTML).toContain('hljs-');

      // Fence is still open; closing it must not throw or lose content.
      smd.parser_end(p);
      expect(container.querySelector('pre code')!.textContent).toContain('const x');
    });

    it('incrementally builds DOM — feeding partial text creates partial output', () => {
      const container = document.createElement('div');
      const renderer = createRenderer(container);
      const p = smd.parser(renderer);

      smd.parser_write(p, 'Hello ');
      // Should have started building content
      expect(container.textContent).toContain('Hello');

      smd.parser_write(p, '**world**');
      expect(container.textContent).toContain('world');

      smd.parser_end(p);
      // Final state should have bold
      expect(container.querySelector('strong')?.textContent).toBe('world');
    });

    it('only appends — existing text nodes are not modified by later writes', () => {
      const container = document.createElement('div');
      const renderer = createRenderer(container);
      const p = smd.parser(renderer);

      smd.parser_write(p, 'First sentence. ');
      const initialNodes = container.querySelectorAll('*').length;
      const initialText = container.textContent;

      smd.parser_write(p, 'Second sentence.');
      // Should have at least as many nodes (only adding)
      expect(container.querySelectorAll('*').length).toBeGreaterThanOrEqual(initialNodes);
      // Initial text should still be there
      expect(container.textContent).toContain(initialText);

      smd.parser_end(p);
    });
  });

  // ---------------------------------------------------------------------------
  // Equations
  // ---------------------------------------------------------------------------
  describe('equation rendering', () => {
    it.each([
      ['inline dollar delimiters', 'Inline $x^2$ here', 'equation-inline'],
      ['inline slash delimiters', String.raw`Inline \(x^2\) here`, 'equation-inline'],
      ['block dollar delimiters', '$$\nE = mc^2\n$$', 'equation-block'],
      ['block slash delimiters', '\\[\nE = mc^2\n\\]', 'equation-block'],
    ])('renders %s with KaTeX', async (_name, markdown, selector) => {
      const container = renderComplete(markdown);
      await vi.waitFor(() => expect(container.querySelector(`${selector} .katex`)).not.toBeNull());
    });

    it('preserves a closing parenthesis after inline dollar math', () => {
      const container = renderStreamed('Inline ($x^2$), then text.');
      expect(container.textContent).toContain('), then text.');
    });

    it('keeps an open equation as source text until its delimiter closes', async () => {
      const container = document.createElement('div');
      const renderer = createRenderer(container);
      const p = smd.parser(renderer);

      smd.parser_write(p, 'Before $x^2');
      const equation = container.querySelector('equation-inline');
      expect(equation?.textContent).toContain('x^');
      expect(equation?.querySelector('.katex')).toBeNull();

      smd.parser_write(p, '$');
      smd.parser_end(p);
      await vi.waitFor(() => expect(equation?.querySelector('.katex')).not.toBeNull());
      renderer.dispose();
    });

    it('keeps a table and heading between streamed same-line display equations', async () => {
      const container = renderStreamed(
        '$$R = \\frac{1}{1 + \\text{daysAgo}/3}$$\n\n| Last activity | Recency |\n|---|---:|\n| Now | 100% |\n\n### Frequency\n\n$$F = \\frac{W}{2+W}$$\n\n**After**',
      );
      expect(container.querySelector('td')?.textContent?.trim()).toBe('Now');
      expect(container.querySelector('h3')?.textContent).toBe('Frequency');
      expect(container.querySelector('strong')?.textContent).toBe('After');
      await vi.waitFor(() => expect(container.querySelectorAll('.katex-display mfrac')).toHaveLength(2));
    });

    it('keeps unmatched same-line dollars literal without consuming the next paragraph', () => {
      const container = renderStreamed('Cost: $$ per person\n\n**Next**');
      expect(container.textContent).toContain('Cost: $$ per person');
      expect(container.querySelector('strong')?.textContent).toBe('Next');
    });

    it('leaves invalid math readable instead of rendering a KaTeX error', async () => {
      const container = renderComplete('$x^{2$ and $y^2$');
      await vi.waitFor(() => expect(container.querySelector('.katex')).not.toBeNull());
      expect(container.querySelector('.katex-error')).toBeNull();
      expect(container.textContent).toContain('x^{2');
    });

    it('does not parse dollar delimiters inside fenced code', () => {
      const container = renderComplete('```text\n$x^2$\n```');
      expect(container.querySelector('equation-inline')).toBeNull();
      expect(container.querySelector('pre code')?.textContent).toContain('$x^2$');
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases
  // ---------------------------------------------------------------------------
  describe('edge cases', () => {
    it('handles empty text', () => {
      const container = renderComplete('');
      expect(container.children.length).toBe(0);
    });

    it('handles text with only whitespace', () => {
      const container = renderComplete('   \n\n   ');
      // Should not crash, content may be empty
      expect(container).toBeDefined();
    });

    it('handles markdown with special HTML characters safely', () => {
      const container = renderComplete('Use <script>alert("xss")</script> tags');
      // smd uses createTextNode for text content — inherently safe
      expect(container.textContent).toContain('alert');
    });

    it('handles a code block with no closing fence gracefully', () => {
      const container = document.createElement('div');
      const renderer = createRenderer(container);
      const p = smd.parser(renderer);

      smd.parser_write(p, '```typescript\nconst x = 1;\n');
      // No closing fence yet — should still have content
      expect(container.textContent).toContain('const x = 1;');

      smd.parser_end(p);
      // After end, content should still be present
      expect(container.textContent).toContain('const x = 1;');
    });

    it('handles deeply nested markdown structures', () => {
      const md = '> - **bold in a list in a blockquote**\n> - *italic*';
      const container = renderComplete(md);
      expect(container.querySelector('blockquote')).not.toBeNull();
      expect(container.querySelector('li')).not.toBeNull();
      expect(container.querySelector('strong')?.textContent).toBe('bold in a list in a blockquote');
    });
  });
});
