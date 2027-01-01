<script lang="ts">
  import * as smd from 'streaming-markdown';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import ImagePreview from './ImagePreview.svelte';
  import { createRawSnippet, mount, unmount } from 'svelte';
  import { ScrollArea } from './ui/scroll-area/index.js';
  import { createRenderer } from '#lib/smd-renderer.js';
  import type { PassageSource, ReplyChip } from '#lib/rich/interactive/replies.js';
  import { richBlocks } from '../rich/blocks.js';
  import '#lib/highlight-theme.css';

  let {
    text,
    cwd,
    streaming = false,
    decorate,
    rich = false,
    openFile = (path) => void fileEditorStore.openLinkedFile(path),
    addToReply,
    interactionKey,
    savedInteractionKey,
    passageSource,
  }: {
    cwd?: string | null;
    rich?: boolean;
    openFile?: (path: string) => void;
    addToReply?: (chip: ReplyChip) => void;
    interactionKey?: string;
    savedInteractionKey?: string;
    passageSource?: PassageSource;
    text: string;
    streaming?: boolean;
    decorate?: (node: HTMLElement, text: string) => (() => void) | undefined;
  } = $props();

  let container: HTMLDivElement;

  function mountImage(host: HTMLElement, image: string, alt: string): () => void {
    const preview = mount(ImagePreview, { target: host, props: { image, alt } });
    return () => void unmount(preview);
  }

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

  function makeRenderer() {
    const openBlock = rich ? richBlocks({ addToReply, key: interactionKey, savedKey: savedInteractionKey }) : undefined;
    return createRenderer(container, { mountScrollArea, openBlock, mountImage, cwd, openFile });
  }

  $effect(() => {
    if (!container) return;

    const decorateSettled = decorate;
    let cleanup: (() => void) | undefined;
    let renderer = makeRenderer();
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
        renderer = makeRenderer();
        parser = smd.parser(renderer);
        writtenText = '';
        ended = false;
      }
      if (ended) return;

      if (nextText.length > writtenText.length) {
        smd.parser_write(parser, nextText.slice(writtenText.length));
        writtenText = nextText;
      }

      if (isStreaming) {
        renderer.preview();
      } else {
        smd.parser_end(parser);
        renderer.discardPreview();
        ended = true;
        cleanup = decorateSettled?.(container, nextText);
      }
    });

    return () => {
      cleanup?.();
      // Flushing the parser can mount new components. On teardown only dispose what was already rendered.
      renderer.dispose();
      // eslint-disable-next-line svelte/no-dom-manipulating -- smd owns the container's DOM; cleanup is intentional
      container.innerHTML = '';
    };
  });
</script>

<div
  class="text-block markdown-content"
  bind:this={container}
  data-passage-conversation={passageSource?.conversationId}
  data-passage-message={passageSource?.message}
  data-passage-block={passageSource?.block}
></div>

<style>
  :global(::highlight(quoted-passage)) {
    background-color: color-mix(in srgb, var(--link) 30%, transparent);
  }

  .text-block {
    line-height: 1.6;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }

  /* Markdown content styles */
  .markdown-content :global(img) {
    max-width: 100%;
    height: auto;
  }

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
  .markdown-content :global(ol:not(.rich-block *)) {
    margin: 0.5em 0;
    padding-left: 1.5em;
  }

  .markdown-content :global(li:not(.rich-block *)) {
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
    border-left: 2px solid color-mix(in srgb, var(--primary) 55%, transparent);
    padding-left: 1em;
    margin: 0.5em 0;
    color: color-mix(in srgb, var(--foreground) 78%, transparent);
  }

  .markdown-content :global(hr) {
    border: none;
    border-top: 1px solid var(--border);
    margin: 1em 0;
  }

  .markdown-content :global(.file-link) {
    display: inline;
    cursor: pointer;
    text-align: inherit;
    overflow-wrap: anywhere;
  }

  .markdown-content :global(a),
  .markdown-content :global(.file-link) {
    color: var(--link);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .markdown-content :global(a:hover),
  .markdown-content :global(.file-link:hover) {
    color: var(--link-hover);
  }

  /* Inline code */
  .markdown-content :global(code:not(.rich-block *)) {
    background: var(--surface-subtle);
    padding: 0.15em 0.4em;
    border-radius: 4px;
    font-size: 0.9em;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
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
  }

  /* A multi-line payload can be much taller than its first rendered record. */
  .markdown-content :global([data-pending-visual] > .horizontal-scroll-area) {
    display: none;
  }

  .markdown-content :global([data-pending-visual]::before) {
    content: attr(data-pending-visual) '…';
    display: block;
    color: var(--muted-foreground);
    text-transform: capitalize;
    font-size: 0.8em;
    padding: 6px 12px;
  }

  .markdown-content :global(.patch-header pre) {
    max-height: calc(1.6em + 24px);
    overflow: hidden;
  }

  .markdown-content :global(.diagram-source pre) {
    max-height: 6rem;
    overflow-y: auto;
  }

  .markdown-content :global(pre) {
    margin: 0;
    padding: 12px;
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
  .markdown-content :global(table:not(.rich-block *)) {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.9em;
  }

  .markdown-content :global(th:not(.rich-block *)),
  .markdown-content :global(td:not(.rich-block *)) {
    padding: 8px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--border) 50%, transparent);
    text-align: left;
  }

  .markdown-content :global(th:not(.rich-block *)) {
    background: var(--surface-sunken);
  }

  .markdown-content :global(strong) {
    font-weight: 600;
  }

  .markdown-content :global(em) {
    font-style: italic;
  }
</style>
