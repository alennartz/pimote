<script lang="ts">
  import * as smd from 'streaming-markdown';
  import { createRawSnippet, mount, unmount } from 'svelte';
  import { ScrollArea } from './ui/scroll-area/index.js';
  import { createRenderer } from '#lib/smd-renderer.js';
  import '#lib/highlight-theme.css';

  let { text, streaming = false, decorate }: { text: string; streaming?: boolean; decorate?: (node: HTMLElement) => () => void } = $props();

  let container: HTMLDivElement;

  function mountScrollArea(host: HTMLElement, content: HTMLElement, label: string): () => void {
    const area = mount(ScrollArea, {
      target: host,
      props: {
        orientation: 'horizontal',
        viewportProps: { role: 'region', 'aria-label': label },
        children: createRawSnippet(() => ({
          render: () => '<div></div>',
          setup: (node) => node.append(content),
        })),
      },
    });
    return () => void unmount(area);
  }

  $effect(() => {
    if (!container) return;

    const decorateSettled = decorate;
    let cleanup: (() => void) | undefined;
    let renderer = createRenderer(container, mountScrollArea);
    let parser = smd.parser(renderer);
    let writtenText = '';
    let ended = false;

    $effect(() => {
      const nextText = text;
      const isStreaming = streaming;
      // Live text is append-only. Check the settled value once for a replacement.
      const replaced = ended ? nextText !== writtenText : !isStreaming && !nextText.startsWith(writtenText);

      if (replaced) {
        if (!ended) smd.parser_end(parser);
        cleanup?.();
        cleanup = undefined;
        renderer.dispose();
        // eslint-disable-next-line svelte/no-dom-manipulating -- smd owns the container's DOM
        container.innerHTML = '';
        renderer = createRenderer(container, mountScrollArea);
        parser = smd.parser(renderer);
        writtenText = '';
        ended = false;
      }
      if (ended) return;

      if (nextText.length > writtenText.length) {
        smd.parser_write(parser, nextText.slice(writtenText.length));
        writtenText = nextText;
      }

      if (!isStreaming) {
        smd.parser_end(parser);
        ended = true;
        cleanup = decorateSettled?.(container);
      }
    });

    return () => {
      if (!ended) {
        smd.parser_end(parser);
      }
      cleanup?.();
      // Cancel the renderer's pending highlight timer so it can't fire into the
      // detached container after teardown.
      renderer.dispose();
      // eslint-disable-next-line svelte/no-dom-manipulating -- smd owns the container's DOM; cleanup is intentional
      container.innerHTML = '';
    };
  });
</script>

<div class="text-block markdown-content" bind:this={container}></div>

<style>
  .text-block {
    line-height: 1.6;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }

  /* Markdown content styles */
  .markdown-content :global(p) {
    margin: 0.5em 0;
  }

  .markdown-content :global(p:first-child) {
    margin-top: 0;
  }

  .markdown-content :global(p:last-child) {
    margin-bottom: 0;
  }

  .markdown-content :global(ul),
  .markdown-content :global(ol) {
    margin: 0.5em 0;
    padding-left: 1.5em;
  }

  .markdown-content :global(li) {
    margin: 0.25em 0;
  }

  .markdown-content :global(h1),
  .markdown-content :global(h2),
  .markdown-content :global(h3),
  .markdown-content :global(h4) {
    margin: 1em 0 0.5em;
    font-weight: 600;
  }

  .markdown-content :global(h1) {
    font-size: 1.25em;
  }

  .markdown-content :global(h2) {
    font-size: 1.15em;
  }

  .markdown-content :global(h3) {
    font-size: 1.05em;
  }

  .markdown-content :global(blockquote) {
    border-left: 3px solid var(--border);
    padding-left: 1em;
    margin: 0.5em 0;
    color: var(--muted-foreground);
  }

  .markdown-content :global(hr) {
    border: none;
    border-top: 1px solid var(--border);
    margin: 1em 0;
  }

  .markdown-content :global(a) {
    color: var(--link);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .markdown-content :global(a:hover) {
    color: var(--link-hover);
  }

  /* Inline code */
  .markdown-content :global(code) {
    background: var(--surface-subtle);
    padding: 0.15em 0.4em;
    border-radius: 4px;
    font-size: 0.9em;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
  }

  /* Math blocks — smd emits custom equation elements while they stream. */
  .markdown-content :global(equation-inline) {
    display: inline-block;
    max-width: 100%;
    vertical-align: middle;
  }

  .markdown-content :global(equation-block) {
    display: block;
    max-width: 100%;
    margin: 0.75em 0;
  }

  .markdown-content :global(equation-block .katex-display) {
    margin: 0;
  }

  .markdown-content :global(.code-block-wrapper),
  .markdown-content :global(.markdown-table-wrapper) {
    margin: 0.75em 0;
  }

  .markdown-content :global(.code-block-wrapper) {
    position: relative;
    border-radius: 8px;
    background: var(--surface-sunken);
    border: 1px solid var(--border);
  }

  .markdown-content :global(pre) {
    margin: 0;
    padding: 12px;
  }

  /* Reserve right padding inside the code block so single-line snippets don't
     sit underneath the copy button. */
  .markdown-content :global(pre.code-block-with-copy) {
    padding-right: 56px;
  }

  .markdown-content :global(.code-block-wrapper > .code-copy-btn) {
    position: absolute;
    top: 6px;
    right: 6px;
  }

  .markdown-content :global(pre code) {
    background: none;
    padding: 0;
    border-radius: 0;
    font-size: 0.875em;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    line-height: 1.5;
  }

  /* Tables */
  .markdown-content :global(table) {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.9em;
  }

  .markdown-content :global(th),
  .markdown-content :global(td) {
    padding: 6px 12px;
    border: 1px solid var(--border);
    text-align: left;
  }

  .markdown-content :global(th) {
    background: var(--surface-subtle);
    font-weight: 600;
  }

  @media (min-width: 48rem) {
    .markdown-content :global(blockquote) {
      border-left: 2px solid color-mix(in srgb, var(--primary) 55%, transparent);
      color: color-mix(in srgb, var(--foreground) 78%, transparent);
    }

    .markdown-content :global(th),
    .markdown-content :global(td) {
      padding-block: 8px;
      border: 0;
      border-bottom: 1px solid color-mix(in srgb, var(--border) 50%, transparent);
    }

    .markdown-content :global(th) {
      background: var(--surface-sunken);
    }
  }

  .markdown-content :global(strong) {
    font-weight: 600;
  }

  .markdown-content :global(em) {
    font-style: italic;
  }
</style>
