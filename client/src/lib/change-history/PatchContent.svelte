<script lang="ts">
  import type { ChangeHistoryFile, ChangeHistoryPatch } from '@pimote/shared';
  import { formatDownloadSize } from '$lib/download-presentation.js';
  import '$lib/highlight-theme.css';

  let { patch, file }: { patch: ChangeHistoryPatch; file?: ChangeHistoryFile } = $props();
  const lines = $derived('patch' in patch ? patch.patch.split('\n') : []);

  function lineClass(line: string): string {
    if (line.startsWith('+') && !line.startsWith('+++')) return 'hljs-addition';
    if (line.startsWith('-') && !line.startsWith('---')) return 'hljs-deletion';
    if (line.startsWith('@@')) return 'hljs-meta';
    return '';
  }
</script>

{#if file && (file.beforeSize != null || file.afterSize != null)}
  <p class="notice">
    Before: {file.beforeSize == null ? 'unknown' : formatDownloadSize(file.beforeSize)} · After: {file.afterSize == null ? 'unknown' : formatDownloadSize(file.afterSize)}
  </p>
{/if}
{#if patch.kind === 'binary'}
  <p class="notice">Binary file. Text patch unavailable.</p>
{:else if patch.kind === 'omitted'}
  <p class="notice">File contents were omitted from this recording.</p>
{:else if patch.kind === 'unavailable'}
  <p class="notice">Patch unavailable for this capture.</p>
{:else}
  {#if patch.kind === 'preview'}<p class="notice">Preview only. The patch exceeds the display limit.</p>{/if}
  <pre class="patch"><code class="hljs language-diff"
      >{#each lines as line, index (index)}<span class={lineClass(line)}>{line}</span>{index < lines.length - 1 ? '\n' : ''}{/each}</code
    ></pre>
{/if}

<style>
  .notice {
    padding: 0.75rem;
    color: var(--muted-foreground);
    font-size: 0.8125rem;
  }
  .patch {
    overflow-x: auto;
    margin: 0;
    padding: 0.75rem;
    font: 0.75rem/1.65 var(--font-mono, monospace);
    white-space: pre;
  }
  .patch code {
    background: none;
    padding: 0;
    font: inherit;
  }
</style>
