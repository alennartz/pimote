<script lang="ts">
  /**
   * Renders an edit tool's `{ oldText, newText }[]` as a `<pre><code>`
   * block styled identically to what highlight.js produces for the
   * `diff` language. The key advantage over routing through
   * streaming-markdown + hljs-on-close is that each `-`/`+` line gets
   * its background color the instant it arrives — no waiting for a
   * closing code fence.
   *
   * Visual parity with hljs: emits `<pre><code class="hljs language-diff">`
   * with one `<span class="hljs-deletion">` or `<span class="hljs-addition">`
   * per line, lines separated by `\n` text nodes. The existing rules in
   * `#lib/highlight-theme.css` style those classes.
   *
   * Multiple edits render as separate `<pre>` blocks stacked with a gap,
   * matching the previous two-block-with-blank-line layout.
   */
  import { buildEditLines, type EditEntry } from '#lib/edit-diff.js';
  import { ScrollArea } from './ui/scroll-area/index.js';
  import '#lib/highlight-theme.css';

  let { entries }: { entries: ReadonlyArray<EditEntry> } = $props();
</script>

{#each entries as entry, i (i)}
  {#if i > 0}
    <div class="edit-diff-gap"></div>
  {/if}
  {@const lines = buildEditLines(entry)}
  <ScrollArea orientation="horizontal" class="edit-diff-frame" viewportProps={{ role: 'region', 'aria-label': 'Edit preview' }}>
    <pre class="edit-diff"><code class="hljs language-diff"
        >{#each lines as line, j (j)}<span class={`hljs-${line.kind}`}>{line.text}</span>{j < lines.length - 1 ? '\n' : ''}{/each}</code
      ></pre>
  </ScrollArea>
{/each}

<style>
  :global(.edit-diff-frame) {
    border-radius: 8px;
    background: var(--surface-sunken);
    border: 1px solid var(--border);
  }

  .edit-diff {
    margin: 0;
    padding: 12px;
  }

  .edit-diff code {
    background: none;
    padding: 0;
    border-radius: 0;
    font-size: 0.875em;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    line-height: 1.5;
    white-space: pre;
    display: block;
  }

  .edit-diff-gap {
    height: 0.75em;
  }
</style>
