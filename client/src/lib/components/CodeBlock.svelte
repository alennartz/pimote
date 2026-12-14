<script lang="ts">
  import { createIncrementalHighlighter } from '#lib/code-highlight.js';
  import CollapsibleText from './CollapsibleText.svelte';
  import TextBlock from './TextBlock.svelte';
  import Copy from '@lucide/svelte/icons/copy';
  import Check from '@lucide/svelte/icons/check';
  import '#lib/highlight-theme.css';

  let {
    content,
    mode,
    language,
    streaming = false,
    decorateMarkdown,
    copyable = true,
    copyLabel = 'Copy contents',
    copyText,
    tool = false,
  }: {
    /** Source content (streaming or finalized). */
    content: string;
    /** Render strategy. */
    mode: 'code' | 'markdown';
    /** hljs language id used in 'code' mode. */
    language: string | null;
    /** Follow incoming source while true. */
    streaming?: boolean;
    decorateMarkdown?: (node: HTMLElement) => () => void;
    copyable?: boolean;
    /** Accessible name and tooltip for the copy button. */
    copyLabel?: string;
    /** Original text when the display is pretty-printed. */
    copyText?: string;
    tool?: boolean;
  } = $props();

  const MAX_COLLAPSED_LINES = 20;

  let codeEl: HTMLElement | undefined = $state();
  let bodyEl = $state<HTMLDivElement | null>(null);

  let countedText = '';
  let countedLines = 1;
  function countLinesIncremental(text: string): number {
    let count: number;
    let start: number;
    if (countedText.length > 0 && text.length >= countedText.length && text.startsWith(countedText)) {
      count = countedLines;
      start = countedText.length;
    } else {
      count = 1;
      start = 0;
    }
    for (let index = text.indexOf('\n', start); index !== -1; index = text.indexOf('\n', index + 1)) {
      count += 1;
    }
    countedText = text;
    countedLines = count;
    return count;
  }

  // Render the first chunk and the final value without waiting for a frame.
  let frameText = $state('');
  const liveCode = $derived(mode === 'code' && streaming);
  const source = $derived(liveCode ? frameText : content);
  $effect(() => {
    if (!liveCode) return;
    let frame: number | undefined;
    frameText = '';
    $effect(() => {
      if (!frameText) {
        frameText = content;
        return;
      }
      if (content === frameText || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        frameText = content;
      });
    });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  });

  let lineCount = $derived(countLinesIncremental(source));
  let needsCollapse = $derived(lineCount > MAX_COLLAPSED_LINES);

  const highlighter = createIncrementalHighlighter();
  $effect(() => () => highlighter.dispose());
  $effect(() => {
    if (!codeEl) return;
    highlighter.schedule(codeEl, source, language);
    // Batch full-document highlighting once a live script outgrows the preview.
    if (!liveCode || !needsCollapse) highlighter.flush();
  });

  $effect(() => {
    if (!streaming || !bodyEl) return;
    if (typeof ResizeObserver === 'undefined') return;
    const body = bodyEl;
    const target = body.firstElementChild ?? body;
    const observer = new ResizeObserver(() => {
      body.scrollTop = body.scrollHeight;
    });
    observer.observe(target);
    body.scrollTop = body.scrollHeight;
    return () => observer.disconnect();
  });

  let copied = $state(false);
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => {
    if (resetTimer) clearTimeout(resetTimer);
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(copyText ?? content);
      copied = true;
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => (copied = false), 1200);
    } catch {
      // Clipboard unavailable — leave button as-is.
    }
  }
</script>

<div class="code-block" data-mode={mode} class:tool class:copyable>
  {#if copyable}
    <button type="button" class="copy-button code-copy-btn" class:copied aria-label={copied ? 'Copied' : copyLabel} title={copyLabel} onclick={copy}>
      {#if copied}
        <Check size={14} />
      {:else}
        <Copy size={14} />
      {/if}
    </button>
  {/if}

  <CollapsibleText
    {tool}
    {streaming}
    bind:bodyEl
    {needsCollapse}
    {lineCount}
    collapsedHeight={mode === 'code' ? `calc(${MAX_COLLAPSED_LINES} * 1lh + 24px)` : 'calc(20 * 1.5 * 0.875em + 24px)'}
    autoExpand={streaming}
    horizontalScrollLabel={mode === 'code' ? 'Source code' : undefined}
    autoCollapseOffscreen
  >
    {#snippet body()}
      {#if mode === 'code'}
        <pre class="code-block-body code-block-code"><code class="hljs" bind:this={codeEl}></code></pre>
      {:else}
        <div class="code-block-body code-block-markdown">
          <TextBlock text={content} {streaming} decorate={decorateMarkdown} />
        </div>
      {/if}
    {/snippet}
  </CollapsibleText>
</div>

<style>
  .code-block {
    position: relative;
  }

  .code-block[data-mode='code'] {
    font-size: 0.875em;
    line-height: 1.5em;
  }

  .code-block :global(.collapsible-body),
  .code-block :global(.collapsible-scroll-area) {
    background: var(--surface-sunken);
  }

  .code-block.tool :global(.collapsible > :is(.collapsible-scroll-area, .collapsible-body)) {
    border-radius: 8px;
    border: 1px solid var(--border);
  }

  .code-block-body {
    margin: 0;
    padding: 12px;
  }

  .copyable .code-block-body {
    padding-right: 56px;
  }

  .code-block-code {
    white-space: pre;
  }

  .code-block-code code {
    background: none;
    padding: 0;
    border-radius: 0;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    display: block;
    white-space: pre;
  }

  .code-copy-btn {
    position: absolute;
    top: 6px;
    right: 6px;
    z-index: 1;
  }
</style>
