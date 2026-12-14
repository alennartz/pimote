<script lang="ts">
  // Render per-line colors immediately, even while the edit is still streaming.
  import { buildEditLines, type EditEntry } from '#lib/edit-diff.js';
  import CollapsibleText from './CollapsibleText.svelte';
  import '#lib/highlight-theme.css';

  let { entries, streaming = false }: { entries: ReadonlyArray<EditEntry>; streaming?: boolean } = $props();
</script>

<div class="edit-diff-frame">
  <CollapsibleText tool {streaming} collapsedHeight="none" horizontalScrollLabel="Edit preview" autoExpand={streaming} autoCollapseOffscreen>
    {#snippet body()}
      <div>
        {#each entries as entry, i (i)}
          {@const lines = buildEditLines(entry)}
          <pre class="edit-diff"><code class="hljs language-diff"
              >{#each lines as line, j (j)}<span class={`hljs-${line.kind}`}>{line.text}</span>{j < lines.length - 1 ? '\n' : ''}{/each}</code
            ></pre>
        {/each}
      </div>
    {/snippet}
  </CollapsibleText>
</div>

<style>
  .edit-diff-frame :global(.collapsible-scroll-area) {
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
</style>
