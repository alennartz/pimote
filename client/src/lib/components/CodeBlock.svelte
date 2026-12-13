<script lang="ts">
  /**
   * Renders source content inside collapsible, copyable chrome, in one of
   * two modes. ToolCall uses it for write files, codemode scripts, and bash
   * commands.
   *
   *   - `code`     — syntax-highlighted `<pre><code>` via `code-highlight.ts`
   *                  (throttled while `streaming`, flushed when it ends).
   *   - `markdown` — rendered through `TextBlock` (which inherits incremental
   *                  fenced-code highlighting for free).
   *
   * Owns the copy chrome and the auto-expand-while-streaming behavior for both
   * modes. Instead of re-clamping the moment streaming ends, a settled block
   * stays expanded until it first fully scrolls out of view. In both modes, the
   * copy button copies `content` verbatim (raw source, never rendered text),
   * and `CollapsibleText` bounds long content.
   */
  import type { Snippet } from 'svelte';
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
    heading,
    lineNumbers = false,
  }: {
    /** Source content (streaming or finalized). */
    content: string;
    /** Render strategy. */
    mode: 'code' | 'markdown';
    /** hljs language id used in 'code' mode. */
    language: string | null;
    /** Drives throttled highlight + auto-scroll while true. */
    streaming?: boolean;
    decorateMarkdown?: (node: HTMLElement) => () => void;
    copyable?: boolean;
    /** Accessible name and tooltip for the copy button. */
    copyLabel?: string;
    heading?: Snippet;
    lineNumbers?: boolean;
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

  let gutterBuiltCount = 0;
  let gutterText = '';
  function buildGutter(count: number): string {
    if (count <= 0) return '';
    if (count === gutterBuiltCount) return gutterText;
    if (count > gutterBuiltCount) {
      const parts: Array<string> = gutterBuiltCount > 0 ? [gutterText] : [];
      for (let i = gutterBuiltCount + 1; i <= count; i += 1) {
        parts.push(String(i));
      }
      gutterText = parts.join('\n');
      gutterBuiltCount = count;
      return gutterText;
    }
    const parts: Array<string> = [];
    for (let i = 1; i <= count; i += 1) {
      parts.push(String(i));
    }
    gutterText = parts.join('\n');
    gutterBuiltCount = count;
    return gutterText;
  }

  let lineCount = $derived(countLinesIncremental(content));
  let needsCollapse = $derived(lineCount > MAX_COLLAPSED_LINES);
  let compactCode = $derived(heading !== undefined || lineNumbers);
  let gutter = $derived(lineNumbers ? buildGutter(lineCount) : '');

  // Code mode: drive the <code> element via the throttled highlighter.
  const highlighter = createIncrementalHighlighter();
  $effect(() => () => highlighter.dispose());

  $effect(() => {
    if (mode !== 'code') return;
    const el = codeEl;
    if (!el) return;
    el.classList.add('hljs');
    // Track reactive deps explicitly.
    const text = content;
    const lang = language;
    if (streaming) {
      highlighter.schedule(el, text, lang);
    } else {
      // Final synchronous render.
      highlighter.schedule(el, text, lang);
      highlighter.flush();
    }
  });

  // Auto-scroll the body to the bottom while streaming. Reacting to `content`
  // is not enough: in code mode the DOM update is deferred by the throttled
  // highlighter, so we'd scroll against a stale height. Observe the rendered
  // content's actual size instead and pin to the bottom whenever it grows.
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
      await navigator.clipboard.writeText(content);
      copied = true;
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => (copied = false), 1200);
    } catch {
      // Clipboard unavailable — leave button as-is.
    }
  }
</script>

{#snippet copyControl()}
  <button type="button" class="copy-button code-copy-btn" class:copied aria-label={copied ? 'Copied' : copyLabel} title={copyLabel} onclick={copy}>
    {#if copied}
      <Check size={14} />
    {:else}
      <Copy size={14} />
    {/if}
  </button>
{/snippet}

<div class="code-block" data-mode={mode}>
  {#if heading}
    <div class="code-heading">
      {@render heading()}
      {#if copyable}{@render copyControl()}{/if}
    </div>
  {:else if copyable}
    {@render copyControl()}
  {/if}

  <CollapsibleText
    bind:bodyEl
    {needsCollapse}
    {lineCount}
    collapsedHeight={mode === 'code' ? `calc(${MAX_COLLAPSED_LINES} * 1lh + ${compactCode ? 12 : 24}px)` : 'calc(20 * 1.5 * 0.875em + 24px)'}
    autoExpand={streaming}
    horizontalScrollLabel={mode === 'code' ? 'Source code' : undefined}
    autoCollapseOffscreen
  >
    {#snippet body()}
      {#if mode === 'code'}
        <pre class="code-block-body code-block-code" class:compact-code={compactCode} class:numbered={lineNumbers} class:streaming>{#if lineNumbers}<span
              class="code-gutter"
              aria-hidden="true">{gutter}</span
            >{/if}<code class="hljs" bind:this={codeEl}></code></pre>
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
    border-radius: 0;
    background: var(--surface-sunken);
  }

  .code-block-body {
    margin: 0;
    padding: 12px;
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

  .code-heading {
    display: flex;
    min-height: 28px;
    align-items: center;
    justify-content: space-between;
    padding: 5px 8px 0 11px;
  }

  .code-heading .code-copy-btn {
    position: static;
    width: 24px;
    height: 22px;
    padding: 3px;
  }

  .code-heading .code-copy-btn:not(:hover, :focus-visible, .copied) {
    border-color: transparent;
    background: transparent;
    opacity: 1;
  }

  .compact-code {
    padding: 2px 8px 10px 11px;
  }

  .numbered {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .code-gutter,
  .numbered code {
    flex: none;
    font-family: var(--font-mono);
  }

  .code-gutter {
    min-width: 0.7rem;
    color: var(--muted-foreground);
    font-size: 0.625rem;
    text-align: right;
    user-select: none;
  }

  .numbered.streaming code::after {
    content: '';
    display: inline-block;
    width: 2px;
    height: 1em;
    background: var(--status-active);
    vertical-align: text-bottom;
  }
</style>
